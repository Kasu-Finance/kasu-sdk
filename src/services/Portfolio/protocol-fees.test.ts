import { BigNumber, providers } from 'ethers';

import { PerformanceFeeSchedule } from '../../domain/performance-fee';
import { CHAIN_CONFIGS } from '../../facade/chain-configs';
import { SdkConfig } from '../../sdk-config';
import { performanceFeeScheduleQuery } from '../DataService/performance-fees';
import {
    TrancheConfigurationSubgraphResult,
    TrancheSubgraphResult,
} from '../DataService/subgraph-types';
import { KSULocking } from '../Locking/locking';
import { SystemVariables } from '../Locking/types';

import { Portfolio } from './portfolio';

// One pool, Junior / Senior, each with 1000 lent at 0.003 an epoch.
const POOL = '0x000000000000000000000000000000000000a001';
const JUNIOR = '0x000000000000000000000000000000000000a011';
const SENIOR = '0x000000000000000000000000000000000000a013';

const config = (): SdkConfig =>
    new SdkConfig({
        subgraphUrl: 'https://example.invalid/subgraph',
        contracts: CHAIN_CONFIGS.base.contracts,
        UNUSED_LENDING_POOL_IDS: [''],
    });
const provider = (): providers.Provider =>
    new providers.StaticJsonRpcProvider('https://example.invalid/rpc', 8453);

const trancheBalances = {
    lendingPoolTranches: [JUNIOR, SENIOR].map((id, i) => ({
        id,
        orderId: String(i),
        balance: '1000',
        totalInterestAmount: '0',
        lendingPool: { id: POOL },
    })),
} as TrancheSubgraphResult;

const trancheConfigurations = {
    lendingPoolTrancheConfigurations: [JUNIOR, SENIOR].map((id) => ({
        id,
        interestRate: '0.003',
        lendingPoolTrancheInterestRateUpdates: [],
    })),
} as unknown as TrancheConfigurationSubgraphResult;

const systemVariables = {
    systemVariables: {
        // The deprecated global field: deliberately different, and unread.
        performanceFee: '50',
        ecosystemFeeRate: '40',
    },
} as unknown as SystemVariables;

/** Junior 20%, Senior falls to the base 10%. */
const SCHEDULE: PerformanceFeeSchedule = {
    baseFeePercent: 10,
    baseFeeKnown: true,
    global: [],
    pool: [],
    tranche: [{ address: JUNIOR, startEpoch: 100, feePercent: 20, isFeeSet: true }],
    // As `DataService.getCurrentPerformanceFeeSchedule('120')` returns it.
    checkedForEpoch: 120,
    nextEpochFeeFresh: true,
};

describe('Portfolio.calculateWeeklyProtocolFees — each tranche at its own fee', () => {
    const portfolio = new Portfolio(config(), provider());
    const params = {
        trancheBalances,
        trancheConfigurations,
        systemVariables,
        lockingSummary: {
            lockingSummaries: [
                {
                    id: '1',
                    totalRKsuAmount: '1000',
                    totalKsuLockedAmount: '0',
                    totalFeesEmitted: '0',
                },
            ],
        },
        // A quarter of all rKSU.
        userRksuAmount: '250',
        performanceFeeSchedule: SCHEDULE,
        epochId: '120',
    };

    it('charges Junior at 20% and Senior at 10%, never the global field', () => {
        const weeklyInterest = 1000 * 0.003;
        const expected =
            (weeklyInterest * 0.2 + weeklyInterest * 0.1) * 0.4 * 0.25;
        expect(portfolio.calculateWeeklyProtocolFees(params)).toBeCloseTo(
            expected,
            12,
        );
        // One global 10% would have given less.
        const oneFee = (weeklyInterest * 2 * 0.1) * 0.4 * 0.25;
        expect(expected).not.toBeCloseTo(oneFee, 6);
    });

    it('is NaN for a schedule not checked for epochId: untagged, or checked for another epoch', () => {
        const { checkedForEpoch: _tag, ...untagged } = SCHEDULE;
        expect(
            portfolio.calculateWeeklyProtocolFees({
                ...params,
                performanceFeeSchedule: untagged,
            }),
        ).toBeNaN();
        expect(
            portfolio.calculateWeeklyProtocolFees({
                ...params,
                performanceFeeSchedule: { ...SCHEDULE, checkedForEpoch: 119 },
            }),
        ).toBeNaN();
    });

    it('is NaN when a tranche that earns interest has an unknown fee', () => {
        expect(
            portfolio.calculateWeeklyProtocolFees({
                ...params,
                performanceFeeSchedule: { ...SCHEDULE, baseFeeKnown: false },
            }),
        ).toBeNaN();
    });
});

describe('KSULocking.calculateUserLockProjectedProtocolFeeRewards — each tranche at its own fee', () => {
    const EPOCH_START = 1_800_000_000;
    let scheduleFails = false;
    let scheduleHangs = false;
    /** Checkpoints scheduled for the next epoch (121). */
    let pendingRows: unknown[] = [];
    const lockingWithGraph = (): KSULocking => {
        const locking = new KSULocking(config(), provider());
        const request = jest.fn((document: string) => {
            if (document === performanceFeeScheduleQuery) {
                if (scheduleFails) return Promise.reject(new Error('down'));
                if (scheduleHangs) return new Promise<never>(() => undefined);
                return Promise.resolve({
                    _meta: { block: { number: 1, timestamp: EPOCH_START + 60 } },
                    systemVariables: {
                        basePerformanceFee: '10',
                        basePerformanceFeeKnown: true,
                    },
                    global: [],
                    pool: [],
                    tranche: [
                        {
                            id: `TRANCHE-${JUNIOR}-100`,
                            address: JUNIOR,
                            fee: '20',
                            isFeeSet: true,
                            startEpoch: '100',
                        },
                        ...pendingRows,
                    ],
                });
            }
            if (document.includes('lockingSummaries')) {
                return Promise.resolve({
                    lockingSummaries: [{ id: '1', totalRKsuAmount: '900' }],
                });
            }
            if (document.includes('getSystemVariablesQuery')) {
                return Promise.resolve(systemVariables);
            }
            if (document.includes('getAllTrancheConfigurations')) {
                return Promise.resolve(trancheConfigurations);
            }
            if (document.includes('getAllTranches')) {
                return Promise.resolve(trancheBalances);
            }
            return Promise.reject(new Error('unexpected query'));
        });
        const internals = locking as unknown as {
            _graph: unknown;
            _systemVariablesAbi: unknown;
            _provider: unknown;
            lockDetails: unknown;
        };
        internals._graph = { request };
        // The chain's latest block: two minutes into epoch 120 (no network).
        internals._provider = {
            getBlock: (): Promise<{ timestamp: number }> =>
                Promise.resolve({ timestamp: EPOCH_START + 120 }),
        };
        internals._systemVariablesAbi = {
            // The chain is in epoch 120.
            currentEpochNumber: (): Promise<BigNumber> =>
                Promise.resolve(BigNumber.from(120)),
            epochStartTimestamp: (): Promise<BigNumber> =>
                Promise.resolve(BigNumber.from(EPOCH_START)),
        };
        internals.lockDetails = (): Promise<unknown> =>
            Promise.resolve({
                rKsuMultiplier: 1,
                ksuBonusMultiplier: 0,
                isActive: true,
            });
        return locking;
    };

    it('projects the year with Junior at 20% and Senior at 10%', async () => {
        scheduleFails = false;
        pendingRows = [];
        const locking = lockingWithGraph();
        // 100 KASU locked → 100 rKSU of 1000 after the lock.
        const result = await locking.calculateUserLockProjectedProtocolFeeRewards(
            '120',
            100,
            {} as never,
        );
        const yearly = 1000 * locking.calculateApy(0.003);
        const expected = (yearly * 0.2 + yearly * 0.1) * 0.4 * (100 / 1000);
        expect(result).toBeCloseTo(expected, 9);
    });

    it('a forward projection: uses each tranche fee for the NEXT epoch (Junior 30% from 121)', async () => {
        scheduleFails = false;
        pendingRows = [
            {
                id: `TRANCHE-${JUNIOR}-121`,
                address: JUNIOR,
                fee: '30',
                isFeeSet: true,
                startEpoch: '121',
            },
        ];
        const locking = lockingWithGraph();
        const result = await locking.calculateUserLockProjectedProtocolFeeRewards(
            '120',
            100,
            {} as never,
        );
        const yearly = 1000 * locking.calculateApy(0.003);
        expect(result).toBeCloseTo((yearly * 0.3 + yearly * 0.1) * 0.4 * 0.1, 9);
        pendingRows = [];
    });

    it('a subgraph that never answers the schedule read: NaN, no hang', async () => {
        scheduleHangs = true;
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            const locking = lockingWithGraph();
            (locking as unknown as { _subgraphTimeoutMs: unknown })._subgraphTimeoutMs = 50;
            await expect(
                locking.calculateUserLockProjectedProtocolFeeRewards(
                    '120',
                    100,
                    {} as never,
                ),
            ).resolves.toBeNaN();
        } finally {
            scheduleHangs = false;
            warn.mockRestore();
        }
    });

    it('is NaN when the fee schedule cannot be read — never the global fee', async () => {
        scheduleFails = true;
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            const locking = lockingWithGraph();
            await expect(
                locking.calculateUserLockProjectedProtocolFeeRewards(
                    '120',
                    100,
                    {} as never,
                ),
            ).resolves.toBeNaN();
        } finally {
            warn.mockRestore();
        }
    });
});
