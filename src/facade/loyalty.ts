import { Provider } from '@ethersproject/providers';
import { BigNumber, Contract, utils } from 'ethers';

import {
    IKSULockingAbi__factory,
    ISystemVariablesAbi__factory,
    IUserLoyaltyRewardsAbi__factory,
    IUserManagerAbi__factory,
} from '../contracts';
import {
    buildLoyaltyStatus,
    loyaltyLevelOf,
    LoyaltyStatus,
    MAX_ADDITIONAL_LOYALTY_LEVELS,
} from '../domain/loyalty';

/**
 * Multicall3 — the same address on every EVM chain it is deployed to
 * (https://www.multicall3.com). One `eth_call` to it reads everything below
 * in ONE block, which is what makes the figures consistent with each other.
 */
export const MULTICALL3_ADDRESS = '0xcA11bde05977b3631167028862bE2a173976CA11';

const MULTICALL3_ABI = [
    'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)',
    'function getBlockNumber() view returns (uint256 blockNumber)',
];

/** The SDK's own reading disagreed with `UserManager.userLoyaltyLevel` at the same block. */
export class LoyaltyLevelMismatchError extends Error {
    constructor(
        public readonly chainLevel: number,
        public readonly computedLevel: number,
        public readonly blockNumber: number,
    ) {
        super(
            `loyalty: the contract reports level ${String(chainLevel)} but the SDK computes ${String(computedLevel)} at block ${String(blockNumber)}`,
        );
        this.name = 'LoyaltyLevelMismatchError';
    }
}

export interface LoyaltyFacadeConfig {
    /** The provider to read through (resolved per call, so `connect` is honoured). */
    provider: () => Provider;
    isLiteDeployment: boolean;
    contracts: {
        SystemVariables: string;
        UserManager: string;
        IKSULocking: string;
        UserLoyaltyRewards: string;
    };
    stableAssetDecimals: number;
    /** Defaults to `MULTICALL3_ADDRESS`. */
    multicall3Address?: string;
}

interface Aggregate3Result {
    success: boolean;
    returnData: string;
}

/**
 * Loyalty level for one lender — the level, every level's threshold, what
 * reaching each one takes, and each level's KSU bonus rate.
 *
 * Base only: Lite deployments (XDC) have no KSU, no locking and no levels, and
 * `getStatus` says so (`{ supported: false }`) without touching the network.
 */
export class LoyaltyFacade {
    constructor(private readonly _config: LoyaltyFacadeConfig) {}

    /**
     * The lender's loyalty status, every figure read from chain in ONE
     * Multicall3 call, so from the same block. (A first, small multicall
     * reads the epoch schedule, to know which second's rKSU the level counts;
     * the main call reads that schedule again and is retried once if an
     * epoch boundary fell between the two.)
     *
     * Reads: `SystemVariables.loyaltyThresholds`, `ksuEpochTokenPriceFresh`
     * (the price the contract's own level read uses),
     * `nextEpochStartTimestamp` and `clearingPeriodLength`;
     * `KSULocking.rKSUBalanceAt(user, T)` (the rKSU the level counts — T is
     * the second before this epoch's clearing window opens, as
     * `UserManager._loyaltyParameters` sets it), `balanceOf` (rKSU held now)
     * and `userTotalDeposits` (KASU locked);
     * `UserManager.userTotalPendingAndActiveDepositedAmountForCurrentEpoch`
     * (the lent amount the level counts now), `userTotalPendingAndActiveDepositedAmount`
     * (pending up to the NEXT epoch — the requirements use the larger) and
     * `userLoyaltyLevel`; `UserLoyaltyRewards.loyaltyEpochRewardRates` for
     * levels 0..10. The level is computed from those inputs exactly as
     * `UserManager._userLoyaltyLevel` does and checked against
     * `userLoyaltyLevel`; a disagreement throws `LoyaltyLevelMismatchError`
     * rather than show requirements the contract would not honour.
     *
     * The level counts LOCKED KASU (rKSU), never KASU held in a wallet:
     * buying KASU alone does not change it. `levels[n].additionalKsu` is the
     * extra KASU to lock at full weight (the 720-day lock, 1 rKSU per KSU) to
     * reach level n at `requirementLentUsd` and today's price — a MINIMUM:
     * interest, new deposits and price moves raise it before the next
     * clearing records the level, and buying costs fees, so pre-fill with
     * headroom and net off KASU already held unlocked. For a lock with another
     * rKSU multiplier, `ksuToLockFor(additional rKSU, multiplier)` gives the
     * exact amount (never a float division — `_lock` floors what it mints).
     *
     * ```ts
     * const status = await kasu.loyalty.getStatus(address);
     * if (status.supported) {
     *     const gold = status.levels[2];
     *     prefillBuy(gold.additionalKsu); // exact decimal string, or null
     * }
     * ```
     *
     * @throws on an invalid address, a failed read, or a chain state outside
     *   what the contract allows (`RangeError`).
     */
    async getStatus(user: string): Promise<LoyaltyStatus> {
        if (!utils.isAddress(user)) {
            throw new Error(`loyalty.getStatus: invalid address "${user}"`);
        }
        if (this._config.isLiteDeployment) {
            return { supported: false, reason: 'lite-deployment' };
        }
        const address = utils.getAddress(user);
        const { contracts } = this._config;
        const systemVariables = ISystemVariablesAbi__factory.createInterface();
        const userManager = IUserManagerAbi__factory.createInterface();
        const locking = IKSULockingAbi__factory.createInterface();
        const rewards = IUserLoyaltyRewardsAbi__factory.createInterface();
        const multicallAddress =
            this._config.multicall3Address ?? MULTICALL3_ADDRESS;
        const multicall = new Contract(
            multicallAddress,
            MULTICALL3_ABI,
            this._config.provider(),
        );
        const multicallInterface = multicall.interface;

        const rateLevels = Array.from(
            { length: MAX_ADDITIONAL_LOYALTY_LEVELS + 1 },
            (_, level) => level,
        );
        const calls = [
            {
                target: multicallAddress,
                callData:
                    multicallInterface.encodeFunctionData('getBlockNumber'),
            },
            {
                target: contracts.SystemVariables,
                callData:
                    systemVariables.encodeFunctionData('loyaltyThresholds'),
            },
            {
                target: contracts.SystemVariables,
                callData: systemVariables.encodeFunctionData(
                    'ksuEpochTokenPriceFresh',
                ),
            },
            {
                target: contracts.IKSULocking,
                callData: locking.encodeFunctionData('balanceOf', [address]),
            },
            {
                target: contracts.IKSULocking,
                callData: locking.encodeFunctionData('userTotalDeposits', [
                    address,
                ]),
            },
            {
                target: contracts.UserManager,
                callData: userManager.encodeFunctionData(
                    'userTotalPendingAndActiveDepositedAmountForCurrentEpoch',
                    [address],
                ),
            },
            {
                target: contracts.UserManager,
                callData: userManager.encodeFunctionData('userLoyaltyLevel', [
                    address,
                ]),
            },
            {
                target: contracts.UserManager,
                callData: userManager.encodeFunctionData(
                    'userTotalPendingAndActiveDepositedAmount',
                    [address],
                ),
            },
            ...rateLevels.map((level) => ({
                target: contracts.UserLoyaltyRewards,
                callData: rewards.encodeFunctionData(
                    'loyaltyEpochRewardRates',
                    [level],
                ),
            })),
        ];

        const run = async (
            batch: { target: string; callData: string }[],
        ): Promise<string[]> => {
            const withFlags = batch.map((call) => ({
                ...call,
                allowFailure: false,
            }));
            const results = (await multicall.callStatic.aggregate3(
                withFlags,
            )) as Aggregate3Result[];
            if (results.length !== withFlags.length) {
                throw new Error(
                    'loyalty.getStatus: multicall returned the wrong number of results',
                );
            }
            return results.map((r) => r.returnData);
        };
        const scheduleCalls = [
            {
                target: contracts.SystemVariables,
                callData: systemVariables.encodeFunctionData(
                    'nextEpochStartTimestamp',
                ),
            },
            {
                target: contracts.SystemVariables,
                callData: systemVariables.encodeFunctionData(
                    'clearingPeriodLength',
                ),
            },
        ];
        const decodeSchedule = (
            next: string,
            clearing: string,
        ): { next: BigNumber; clearing: BigNumber } => ({
            next: (
                systemVariables.decodeFunctionResult(
                    'nextEpochStartTimestamp',
                    next,
                ) as unknown as [BigNumber]
            )[0],
            clearing: (
                systemVariables.decodeFunctionResult(
                    'clearingPeriodLength',
                    clearing,
                ) as unknown as [BigNumber]
            )[0],
        });
        // `UserManager._loyaltyParameters`: the rKSU held just before this
        // epoch's clearing window opens (REFIX-5). While that second is still
        // ahead, `rKSUBalanceAt` answers the current balance.
        const rKsuTimestamp = (schedule: {
            next: BigNumber;
            clearing: BigNumber;
        }): BigNumber => schedule.next.sub(schedule.clearing).sub(1);

        const first = await run(scheduleCalls);
        let schedule = decodeSchedule(first[0], first[1]);
        let data: string[] = [];
        for (let attempt = 0; ; attempt++) {
            const timestamp = rKsuTimestamp(schedule);
            data = await run([
                ...calls,
                ...scheduleCalls,
                {
                    target: contracts.IKSULocking,
                    callData: locking.encodeFunctionData('rKSUBalanceAt', [
                        address,
                        timestamp,
                    ]),
                },
            ]);
            const seenSchedule = decodeSchedule(
                data[calls.length],
                data[calls.length + 1],
            );
            if (rKsuTimestamp(seenSchedule).eq(timestamp)) break;
            // An epoch boundary fell between the two reads: read again with
            // the schedule of the block the main call saw.
            if (attempt >= 1) {
                throw new Error(
                    'loyalty.getStatus: the epoch schedule moved between reads',
                );
            }
            schedule = seenSchedule;
        }
        const [levelRksu] = locking.decodeFunctionResult(
            'rKSUBalanceAt',
            data[calls.length + 2],
        ) as unknown as [BigNumber];

        const big = (v: BigNumber): bigint => BigInt(v.toString());
        const [blockNumber] = multicallInterface.decodeFunctionResult(
            'getBlockNumber',
            data[0],
        ) as unknown as [BigNumber];
        const [thresholds] = systemVariables.decodeFunctionResult(
            'loyaltyThresholds',
            data[1],
        ) as unknown as [BigNumber[]];
        const [ksuPrice] = systemVariables.decodeFunctionResult(
            'ksuEpochTokenPriceFresh',
            data[2],
        ) as unknown as [BigNumber];
        const [rKsu] = locking.decodeFunctionResult(
            'balanceOf',
            data[3],
        ) as unknown as [BigNumber];
        const [lockedKsu] = locking.decodeFunctionResult(
            'userTotalDeposits',
            data[4],
        ) as unknown as [BigNumber];
        const [activeLent, pendingLent] = userManager.decodeFunctionResult(
            'userTotalPendingAndActiveDepositedAmountForCurrentEpoch',
            data[5],
        ) as unknown as [BigNumber, BigNumber];
        const [epoch, chainLevel] = userManager.decodeFunctionResult(
            'userLoyaltyLevel',
            data[6],
        ) as unknown as [BigNumber, number];
        const [, pendingLentNextEpoch] = userManager.decodeFunctionResult(
            'userTotalPendingAndActiveDepositedAmount',
            data[7],
        ) as unknown as [BigNumber, BigNumber];
        const epochRewardRates = rateLevels.map((level) => {
            const [rate] = rewards.decodeFunctionResult(
                'loyaltyEpochRewardRates',
                data[8 + level],
            ) as unknown as [BigNumber];
            return big(rate);
        });

        const state = {
            thresholdsBps: thresholds.map(big),
            ksuPrice: big(ksuPrice),
            rKsu: big(rKsu),
            levelRksu: big(levelRksu),
            lockedKsu: big(lockedKsu),
            activeLent: big(activeLent),
            pendingLent: big(pendingLent),
            pendingLentNextEpoch: big(pendingLentNextEpoch),
            epochRewardRates,
            stableDecimals: this._config.stableAssetDecimals,
        };
        const block = blockNumber.toNumber();
        const computed = loyaltyLevelOf(
            state.levelRksu,
            state.ksuPrice,
            state.activeLent + state.pendingLent,
            state.thresholdsBps,
        );
        if (computed !== Number(chainLevel)) {
            throw new LoyaltyLevelMismatchError(
                Number(chainLevel),
                computed,
                block,
            );
        }
        return buildLoyaltyStatus(state, {
            blockNumber: block,
            epoch: epoch.toNumber(),
        });
    }
}
