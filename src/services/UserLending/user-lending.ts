import { readItems } from '@directus/sdk';
import { Provider } from '@ethersproject/providers';
import {
    BigNumber,
    BigNumberish,
    BytesLike,
    ContractTransaction,
    ethers,
    Signer,
} from 'ethers';
import { defaultAbiCoder, formatUnits, parseUnits } from 'ethers/lib/utils';
import { GraphQLClient } from 'graphql-request';

import {
    IClearingCoordinatorAbi,
    IClearingCoordinatorAbi__factory,
    IKasuAllowListAbi__factory,
    ILendingPoolAbi__factory,
    ILendingPoolManagerAbi,
    ILendingPoolManagerAbi__factory,
    ILendingPoolTrancheAbi,
    ILendingPoolTrancheAbi__factory,
    ISystemVariablesAbi,
    ISystemVariablesAbi__factory,
    IUserLoyaltyRewardsAbi,
    IUserLoyaltyRewardsAbi__factory,
    IUserManagerAbi,
    IUserManagerAbi__factory,
} from '../../contracts';
import {
    resolvePerformanceFee,
    tranchePerformanceFee,
} from '../../domain/performance-fee';
import { SdkConfig } from '../../sdk-config';
import { DataService } from '../DataService/data-service';
import {
    createDirectusClient,
    KasuDirectusClient,
} from '../DataService/directus-client';
import { ChainNow } from '../DataService/performance-fees';
import { FEE_CHAIN } from '../fee-chain-internal';
import { epochNumberOf } from '../shared';

import { mapUserRequestEventType } from './helper';
import {
    currentEpochDepositedAmountQuery,
    currentEpochFtdAmountQuery,
    currentFtdBalanceQuery,
    lendingPoolUserDetailsQuery,
    portfolioUserTrancheDetailsQuery,
    totalUserLoyaltyRewardsQuery,
    trancheUserDetailsQuery,
    userRequestsQuery,
} from './queries';
import {
    CurrentEpochDepositedAmountSubgraph,
    CurrentEpochFtdAmountSubgraph,
    CurrentFtdBalanceSubgraph,
    LendingPoolUserDetailsSubgraph,
    PortfolioTrancheUserDetailsSubgraph,
    TotalUserLoyaltyRewardsSubgraph,
    TrancheUserDetailsSubgraph,
    UserRequestsSubgraph,
} from './subgraph-types';
import {
    PortfolioUserTrancheBalance,
    UserApyBonus,
    UserPoolBalance,
    UserRequest,
    UserRequestEvent,
    UserTrancheBalance,
} from './types';

/** Thrown when the subgraph reports a request type with no known unit. */
export const UNKNOWN_REQUEST_TYPE_MESSAGE =
    'UserLending: unknown request type, its amount unit is unknown';

const KNOWN_REQUEST_TYPES: readonly string[] = [
    'DepositRequest',
    'WithdrawalRequest',
];

const isKnownRequestType = (
    type: unknown,
): type is UserRequestsSubgraph['userRequests'][number]['type'] =>
    typeof type === 'string' && KNOWN_REQUEST_TYPES.includes(type);

export class UserLending {
    private readonly _graph: GraphQLClient;

    private readonly _directus: KasuDirectusClient;
    private _dataService: DataService;
    private readonly _userManagerAbi: IUserManagerAbi;
    private readonly _lendingPoolManagerAbi: ILendingPoolManagerAbi;
    private readonly _userLoyaltyRewardsAbi: IUserLoyaltyRewardsAbi;
    private readonly _clearingCoordinatorAbi: IClearingCoordinatorAbi;
    private readonly _systemVariablesAbi: ISystemVariablesAbi;

    readonly _signerOrProvider: Signer | Provider;

    constructor(
        private _kasuConfig: SdkConfig,
        signerOrProvider: Signer | Provider,
    ) {
        this._signerOrProvider = signerOrProvider;
        this._graph = new GraphQLClient(_kasuConfig.subgraphUrl);
        this._userManagerAbi = IUserManagerAbi__factory.connect(
            _kasuConfig.contracts.UserManager,
            signerOrProvider,
        );
        this._lendingPoolManagerAbi = ILendingPoolManagerAbi__factory.connect(
            _kasuConfig.contracts.LendingPoolManager,
            signerOrProvider,
        );
        this._userLoyaltyRewardsAbi = IUserLoyaltyRewardsAbi__factory.connect(
            _kasuConfig.contracts.UserLoyaltyRewards,
            signerOrProvider,
        );
        this._clearingCoordinatorAbi = IClearingCoordinatorAbi__factory.connect(
            _kasuConfig.contracts.ClearingCoordinator,
            signerOrProvider,
        );
        this._systemVariablesAbi = ISystemVariablesAbi__factory.connect(
            _kasuConfig.contracts.SystemVariables,
            signerOrProvider,
        );
        this._dataService = new DataService(_kasuConfig, signerOrProvider);
        this._directus = createDirectusClient(_kasuConfig.directusUrl);
    }

    async getUserTotalPendingAndActiveDepositedAmount(
        user: string,
    ): Promise<[BigNumber, BigNumber]> {
        return await this._userManagerAbi.userTotalPendingAndActiveDepositedAmount(
            user,
        );
    }

    async getUserTotalPendingAndActiveDepositedAmountForCurrentEpoch(
        user: string,
    ): Promise<[BigNumber, BigNumber]> {
        return await this._userManagerAbi.userTotalPendingAndActiveDepositedAmountForCurrentEpoch(
            user,
        );
    }

    async hasUserRKSU(user: string): Promise<boolean> {
        return await this._userManagerAbi.hasUserRKSU(user);
    }

    buildKycSignatureParams(
        userAddress: `0x${string}`,
        chainId: string,
    ): {
        contractAbi: IKasuAllowListAbi__factory;
        contractAddress: string;
        functionName: string;
        args: BytesLike[];
        userAddress: string;
        chainId: string;
    } {
        const address = userAddress.toLowerCase() as `0x${string}`;

        return {
            contractAbi: IKasuAllowListAbi__factory.abi,
            contractAddress:
                this._kasuConfig.contracts.KasuAllowList.toLowerCase() as `0x${string}`,
            functionName: 'verifyUserKyc',
            args: [address],
            userAddress: address,
            chainId,
        };
    }

    buildDepositSwapData(
        fromToken: string,
        fromAmount: string,
        routerAddress: string,
        swapCallData: string,
        minAmountOut: string,
    ): BytesLike {
        return defaultAbiCoder.encode(
            [
                'tuple(address[], uint256[], (address, address,bytes)[], uint256)',
            ],
            [
                [
                    [fromToken],
                    [fromAmount],
                    [[routerAddress, fromToken, swapCallData]],
                    minAmountOut,
                ],
            ],
        );
    }

    async requestDepositWithKyc(
        lendingPool: string,
        tranche: string,
        maxAmount: BigNumberish,
        swapData: BytesLike,
        fixedTermConfigId: BigNumberish,
        depositData: BytesLike,
        kycData: {
            blockExpiration: BigNumberish;
            signature: BytesLike;
        },
        ethValue: string,
    ): Promise<ContractTransaction> {
        return await this._lendingPoolManagerAbi.requestDepositWithKyc(
            lendingPool,
            tranche,
            maxAmount,
            swapData,
            fixedTermConfigId,
            depositData,
            kycData,
            {
                value: ethValue,
            },
        );
    }

    async requestDeposit(
        lendingPool: string,
        tranche: string,
        amount: BigNumberish,
        swapData: BytesLike,
        fixedTermConfigId: BigNumberish,
        depositData: BytesLike,
    ): Promise<ContractTransaction> {
        return await this._lendingPoolManagerAbi.requestDeposit(
            lendingPool,
            tranche,
            amount,
            swapData,
            fixedTermConfigId,
            depositData,
        );
    }

    async withdrawAtExpiry(
        lendingPool: string,
        fixedTermDepositId: string,
    ): Promise<ContractTransaction> {
        return await this._lendingPoolManagerAbi.requestFixedTermDepositWithdrawal(
            lendingPool,
            fixedTermDepositId,
        );
    }

    async lockDepositForFixedTerm(
        lendingPool: string,
        tranche: string,
        amount: BigNumberish,
        fixedTermConfigId: BigNumberish,
    ): Promise<ContractTransaction> {
        const trancheContract: ILendingPoolTrancheAbi =
            ILendingPoolTrancheAbi__factory.connect(
                tranche,
                this._signerOrProvider,
            );

        const shareAmount = await trancheContract.convertToShares(amount);

        return await this._lendingPoolManagerAbi.lockDepositForFixedTerm(
            lendingPool,
            tranche,
            shareAmount,
            fixedTermConfigId,
        );
    }

    async cancelDepositRequest(
        lendingPool: string,
        dNftID: BigNumberish,
    ): Promise<ContractTransaction> {
        return await this._lendingPoolManagerAbi.cancelDepositRequest(
            lendingPool,
            dNftID,
        );
    }

    async requestWithdrawal(
        lendingPool: string,
        tranche: string,
        amount: BigNumberish,
    ): Promise<ContractTransaction> {
        return await this._lendingPoolManagerAbi.requestWithdrawal(
            lendingPool,
            tranche,
            amount,
        );
    }

    /**
     * The tranche shares a withdrawal of `assetAmount` requests — the
     * tranche's own `convertToShares`, read now. `requestWithdrawalInAsset`
     * and the sponsored `kasu.calls.requestWithdrawal` both use this, so the
     * two paths cannot convert differently.
     */
    async getWithdrawalSharesForAssets(
        tranche: string,
        assetAmount: BigNumberish,
    ): Promise<BigNumber> {
        const trancheContract: ILendingPoolTrancheAbi =
            ILendingPoolTrancheAbi__factory.connect(
                tranche,
                this._signerOrProvider,
            );
        return await trancheContract.convertToShares(assetAmount);
    }

    /**
     * Every tranche share `user` holds — what a max withdrawal requests
     * (`balanceOf(user)` on the tranche, read now). Shared by
     * `requestWithdrawalMax` and the sponsored `kasu.calls.requestWithdrawal`.
     */
    async getWithdrawalSharesMax(
        tranche: string,
        user: string,
    ): Promise<BigNumber> {
        const trancheContract: ILendingPoolTrancheAbi =
            ILendingPoolTrancheAbi__factory.connect(
                tranche,
                this._signerOrProvider,
            );
        return await trancheContract['balanceOf(address)'](user);
    }

    async requestWithdrawalInAsset(
        lendingPool: string,
        tranche: string,
        assetAmount: BigNumberish,
    ): Promise<ContractTransaction> {
        const shareAmount = await this.getWithdrawalSharesForAssets(
            tranche,
            assetAmount,
        );

        return await this._lendingPoolManagerAbi.requestWithdrawal(
            lendingPool,
            tranche,
            shareAmount,
        );
    }

    /** @deprecated Use `requestWithdrawalInAsset` instead. */
    async requestWithdrawalInUSDC(
        lendingPool: string,
        tranche: string,
        amount: BigNumberish,
    ): Promise<ContractTransaction> {
        return this.requestWithdrawalInAsset(lendingPool, tranche, amount);
    }

    async requestWithdrawalMax(
        lendingPool: string,
        tranche: string,
        user: string,
    ): Promise<ContractTransaction> {
        const userShares = await this.getWithdrawalSharesMax(tranche, user);

        return await this._lendingPoolManagerAbi.requestWithdrawal(
            lendingPool,
            tranche,
            userShares,
        );
    }

    async cancelWithdrawalRequest(
        lendingPool: string,
        dNftID: BigNumberish,
    ): Promise<ContractTransaction> {
        return await this._lendingPoolManagerAbi.cancelWithdrawalRequest(
            lendingPool,
            dNftID,
        );
    }

    async claimRepaidLoss(
        lendingPool: string,
        tranche: string,
        lossId: BigNumberish,
    ): Promise<ContractTransaction> {
        return await this._lendingPoolManagerAbi.claimRepaidLoss(
            lendingPool,
            tranche,
            lossId,
        );
    }

    /**
     * A lender's HELD payouts in one pool, in the stable token's base units:
     * `LendingPoolManager.userClaimableAssets(lendingPool, user)` — withdrawal
     * payouts held in the lending pool plus deposit refunds held in the
     * pending pool.
     *
     * Since the 2026-11 contract upgrade a clearing that cannot transfer a
     * payout to a lender (the token refused it, e.g. a blocked address) books
     * it as paid and HOLDS it for the lender instead of stopping the clearing.
     * Read on-chain, never from the subgraph, so it works whatever subgraph
     * version is serving.
     */
    async getUserClaimableAssets(
        lendingPool: string,
        user: string,
    ): Promise<BigNumber> {
        return await this._lendingPoolManagerAbi.userClaimableAssets(
            lendingPool,
            user,
        );
    }

    /**
     * Claim every payout held for the CALLER in `lendingPool` (both pools'
     * balances, in one call): `LendingPoolManager.claimAssets(lendingPool)`.
     * The funds go to the connected wallet — the contract takes no recipient,
     * and there is deliberately none here. Reverts with `NoAssetsToClaim`
     * when nothing is held; read `getUserClaimableAssets` first.
     */
    async claimAssets(lendingPool: string): Promise<ContractTransaction> {
        return await this._lendingPoolManagerAbi.claimAssets(lendingPool);
    }

    /**
     * Every request of `userAddress`, with each request's and event's
     * tranche performance fee for `epochId`.
     *
     * Fees are returned only when `epochId` is the current epoch — the
     * chain's `currentEpochNumber()`, read at the same time; for a past,
     * future or sentinel epoch (e.g. `'0'`) the data is returned with every
     * fee `NaN` (`not-current-epoch`). The chain is read for that check on
     * every call.
     */
    async getUserRequests(
        userAddress: `0x${string}`,
        epochId: string,
    ): Promise<UserRequest[]> {
        return await this._getUserRequests(userAddress, epochId);
    }

    /**
     * INTERNAL (see `FEE_CHAIN`): `getUserRequests` with the facade's fresh
     * per-call chain read, so the chain is not asked twice.
     */
    readonly [FEE_CHAIN] = {
        getUserRequests: (
            userAddress: `0x${string}`,
            epochId: string,
            chain: ChainNow | Promise<ChainNow>,
        ): Promise<UserRequest[]> =>
            this._getUserRequests(userAddress, epochId, chain),
    };

    private async _getUserRequests(
        userAddress: `0x${string}`,
        epochId: string,
        chain?: ChainNow | Promise<ChainNow>,
    ): Promise<UserRequest[]> {
        const trancheNames: string[][] = [
            ['Senior'],
            ['Junior', 'Senior'],
            ['Junior', 'Mezzanine', 'Senior'],
        ];

        const currentEpoch = epochNumberOf(epochId);
        const [subgraphResult, directusResult, feeSchedule] = await Promise.all([
            this._graph.request<UserRequestsSubgraph>(userRequestsQuery, {
                userAddress: userAddress.toLowerCase(),
                unusedPools: this._kasuConfig.UNUSED_LENDING_POOL_IDS,
                epochId,
            }),
            // Directus supplies the display pool NAME only; without it the
            // raw subgraph name is used, which is what the fallback below
            // already does for a pool with no CMS entry.
            this._kasuConfig.directusUrl
                ? this._directus.request(
                      readItems('PoolOverview', {
                          fields: ['id', 'poolName', 'subheading'],
                      }),
                  )
                : [],
            // One schedule read per call, for every request's tranche fee.
            // Never rejects: unknown (every fee NaN) when unreadable or stale.
            chain === undefined
                ? this._dataService.getCurrentPerformanceFeeSchedule(epochId)
                : this._dataService[FEE_CHAIN].currentSchedule(epochId, chain),
        ]);

        const retn: UserRequest[] = [];

        for (const userRequest of subgraphResult.userRequests) {
            // A request type this SDK does not know has no known amount unit
            // (the schema also declares types no live deployment emits yet).
            // Skip that ONE row before anything is priced or read on chain,
            // rather than failing — and blanking — the lender's whole list.
            if (!isKnownRequestType(userRequest.type)) {
                console.error(
                    `${UNKNOWN_REQUEST_TYPE_MESSAGE}: ${String(userRequest.type)} (request ${userRequest.id}); row skipped`,
                );
                continue;
            }

            const directusPool = directusResult.find(
                ({ id }) => id === userRequest.lendingPool.id,
            );

            const trancheName =
                trancheNames[userRequest.lendingPool.tranches.length - 1][
                    parseInt(userRequest.tranche.orderId)
                ];

            const events: UserRequestEvent[] = [];

            for (const event of userRequest.userRequestEvents) {
                let totalRequested = '0';
                let totalAccepted = '0';
                let totalRejected = '0';

                const eventTrancheId = event.tranche.id;
                const eventTrancheName =
                    trancheNames[userRequest.lendingPool.tranches.length - 1][
                        parseInt(event.tranche.orderId)
                    ];

                if (eventTrancheId !== userRequest.tranche.id) {
                    event.type = 'DepositReallocated';
                }

                const assetAmount =
                    event.assetAmount ??
                    this.convertSharesToAssets(
                        event.sharesAmount,
                        userRequest.tranche.balance,
                        userRequest.tranche.shares,
                    ).toString();

                switch (event.type) {
                    case 'DepositAccepted':
                    case 'WithdrawalAccepted':
                    case 'DepositReallocated':
                    case 'ImmediateWithdrawalExecuted':
                        totalAccepted = assetAmount;
                        break;
                    case 'DepositCancelled':
                    case 'WithdrawalCancelled':
                    case 'DepositRejected':
                        totalRejected = assetAmount;
                        break;

                    case 'DepositInitiated':
                    case 'WithdrawalInitiated':
                    case 'DepositIncreased':
                    case 'WithdrawalIncreased':
                        totalRequested = assetAmount;
                        break;
                }

                const eventTranche =
                    userRequest.lendingPool.configuration.tranchesConfig.find(
                        (trancheConfig) =>
                            trancheConfig.id === event.tranche.id,
                    );

                // shouldn't be possible, just adding type checking here
                if (!eventTranche) continue;

                const interestRate = eventTranche
                    .lendingPoolTrancheInterestRateUpdates.length
                    ? eventTranche.lendingPoolTrancheInterestRateUpdates[0]
                          .epochInterestRate
                    : eventTranche.interestRate;

                const baseApy =
                    this._dataService.calculateApyForTranche(interestRate);

                events.push({
                    id: event.id,
                    requestType: mapUserRequestEventType(event.type),
                    timestamp: parseInt(event.createdOn),
                    totalRequested,
                    totalAccepted,
                    totalRejected,
                    assetAmount,
                    index: parseInt(event.index),
                    transactionHash: event.transactionHash,
                    trancheName: eventTrancheName,
                    trancheId: event.tranche.id,
                    apy: baseApy.toString(),
                    performanceFeePercent: resolvePerformanceFee(
                        feeSchedule,
                        userRequest.lendingPool.id,
                        event.tranche.id,
                        currentEpoch,
                    ),
                    epochId: event.epochId,
                });
            }

            const tranche =
                userRequest.lendingPool.configuration.tranchesConfig.find(
                    (trancheConfig) =>
                        trancheConfig.id === userRequest.tranche.id,
                );

            // shouldn't be possible, just adding type checking here
            if (!tranche) continue;

            const interestRate = tranche.lendingPoolTrancheInterestRateUpdates
                .length
                ? tranche.lendingPoolTrancheInterestRateUpdates[0]
                      .epochInterestRate
                : tranche.interestRate;

            const baseApy =
                this._dataService.calculateApyForTranche(interestRate);

            const ftdConfig = tranche.lendingPoolTrancheFixedTermConfigs.find(
                (config) => config.configId === userRequest.fixedTermConfigId,
            );

            let fixedTermConfig: UserRequest['fixedTermConfig'];

            if (ftdConfig) {
                const fixedTermApy = this._dataService.calculateApyForTranche(
                    ftdConfig.epochInterestRate,
                );

                fixedTermConfig = {
                    configId: ftdConfig.configId,
                    apy: fixedTermApy.toString(),
                    epochLockDuration: ftdConfig.epochLockDuration,
                    epochInterestRate: ftdConfig.epochInterestRate,
                };
            }

            const poolName =
                directusPool?.poolName ?? userRequest.lendingPool.name;

            const fee = tranchePerformanceFee(
                feeSchedule,
                userRequest.lendingPool.id,
                userRequest.tranche.id,
                currentEpoch,
            );

            const userRequestBase: UserRequest = {
                id: userRequest.id,
                userId: userRequest.user.id,
                lendingPool: {
                    id: userRequest.lendingPool.id,
                    name: directusPool?.subheading
                        ? `${poolName} - ${directusPool.subheading}`
                        : poolName,
                    tranches: userRequest.lendingPool.tranches,
                },
                requestType:
                    userRequest.type === 'DepositRequest'
                        ? 'Deposit'
                        : 'Withdrawal',
                trancheName: trancheName,
                trancheId: userRequest.tranche.id,
                requestedAmount: this.requestedAmountInAssets(userRequest),
                acceptedAmount: userRequest.amountAccepted,
                rejectedAmount: userRequest.amountRejected,
                status: userRequest.status,
                timestamp: parseInt(userRequest.createdOn),
                canCancel: await this.isCancelable(
                    userRequest.status,
                    userRequest.lendingPool.id,
                ),
                nftId: userRequest.nftId,
                events: events,
                fixedTermConfig,
                apy: baseApy.toString(),
                performanceFeePercent: fee.currentPercent,
                nextEpochPerformanceFeePercent: fee.nextPercent,
            };

            retn.push(userRequestBase);
        }

        return retn;
    }

    async getCurrentEpoch(): Promise<string> {
        const currentEpochNumber =
            await this._systemVariablesAbi.currentEpochNumber();

        return currentEpochNumber.toString();
    }

    async getCurrentFtdBalance(
        poolId: string,
        userId: string,
    ): Promise<Map<string, number[]>> {
        const currentFtdBalance: CurrentFtdBalanceSubgraph =
            await this._graph.request(currentFtdBalanceQuery, {
                userId: userId.toLowerCase(),
                poolId: poolId.toLowerCase(),
            });

        const trancheMap = new Map<string, number[]>();

        for (const userFTD of currentFtdBalance.userLendingPoolTrancheFixedTermDepositLocks) {
            const ftdID = parseFloat(
                userFTD.lendingPoolTrancheFixedTermConfig.configId,
            );

            const trancheID =
                userFTD.lendingPoolTrancheFixedTermConfig.lendingPoolTranche.id.toLowerCase();

            // The lock holds shares of ONE tranche, so they are worth that
            // tranche's share price — not the pool's average across tranches,
            // which differs whenever the tranches have earned differently.
            const lockTranche =
                userFTD.lendingPoolTrancheFixedTermConfig.lendingPoolTranche;

            const amount = this.convertSharesToAssets(
                userFTD.trancheShares,
                lockTranche.balance,
                lockTranche.shares,
            );

            const item = trancheMap.get(trancheID) ?? [];

            if (item[ftdID]) {
                item[ftdID] += parseFloat(amount);
            } else {
                item[ftdID] = parseFloat(amount);
            }

            trancheMap.set(trancheID, item);
        }

        return trancheMap;
    }

    async getCurrentEpochFtdAmount(
        poolIds: string[],
        userId: string,
        currentEpoch: string,
    ): Promise<Map<string, string[]>> {
        const currentEpochFtdAmountRes: CurrentEpochFtdAmountSubgraph =
            await this._graph.request(currentEpochFtdAmountQuery, {
                userId: userId.toLowerCase(),
                poolIds: poolIds.map((id) => id.toLowerCase()),
                currentEpoch: parseFloat(currentEpoch),
            });

        // Deposit requests only (the query filters on type): a deposit's
        // `amountRequested` is already an ASSET amount, so it is summed as it
        // is — never put through a share price. Summed, not assigned: a
        // cancelled request and its replacement share a tranche and a config
        // in one epoch, and the cancelled one's 0 must not overwrite the live
        // amount.
        const totals = new Map<string, Map<number, BigNumber>>();

        for (const userRequest of currentEpochFtdAmountRes.userRequests) {
            const ftdID = parseFloat(userRequest.fixedTermConfigId);
            if (!Number.isInteger(ftdID) || ftdID < 0) continue;

            const perConfig =
                totals.get(userRequest.tranche.id) ??
                new Map<number, BigNumber>();
            perConfig.set(
                ftdID,
                (perConfig.get(ftdID) ?? BigNumber.from(0)).add(
                    parseUnits(userRequest.amountRequested),
                ),
            );
            totals.set(userRequest.tranche.id, perConfig);
        }

        // A slot whose total is zero is left out — `'0.0'` is a truthy
        // string, and a caller testing the slot would read it as an amount.
        // A tranche with no non-zero slot is left out entirely.
        const currentEpochFtdAmounts = new Map<string, string[]>();

        for (const [trancheId, perConfig] of totals) {
            const ftdAmounts: string[] = [];
            for (const [ftdID, total] of perConfig) {
                if (total.gt(0)) ftdAmounts[ftdID] = formatUnits(total);
            }
            if (ftdAmounts.length) {
                currentEpochFtdAmounts.set(trancheId, ftdAmounts);
            }
        }

        return currentEpochFtdAmounts;
    }

    async getCurrentEpochDepositedAmount(
        lendingPoolIds: string[],
        userId: string,
    ): Promise<Map<string, string>> {
        const currentEpochDepositedAmountRes: CurrentEpochDepositedAmountSubgraph =
            await this._graph.request(currentEpochDepositedAmountQuery, {
                ids: lendingPoolIds.map((poolId) => `${poolId}-${userId}`),
            });

        const amountMap = new Map<string, string>();

        if (
            !currentEpochDepositedAmountRes.lendingPoolUserDetails_collection
                ?.length
        )
            return amountMap;

        const lendingPoolTrancheUserDetails =
            currentEpochDepositedAmountRes.lendingPoolUserDetails_collection.flatMap(
                ({ lendingPoolTrancheUserDetails }) =>
                    lendingPoolTrancheUserDetails,
            );

        for (const {
            tranche,
            totalPendingDepositAmount,
        } of lendingPoolTrancheUserDetails) {
            amountMap.set(tranche.id.toLowerCase(), totalPendingDepositAmount);
        }

        return amountMap;
    }

    /**
     * A request's outstanding amount in ASSETS (the deployment's stable token).
     *
     * The subgraph's `UserRequest.amountRequested` is denominated by request
     * type. A DEPOSIT request holds assets: the deposit NFT's `assetAmount`,
     * top-ups added, accepted and rejected amounts taken off. A WITHDRAWAL
     * request holds tranche SHARES: the withdrawal NFT's `sharesAmount`,
     * accepted shares taken off. So only a withdrawal is converted, at the
     * tranche's current share price; a deposit passes through unchanged —
     * pricing it as shares overstated it by the share price.
     */
    private requestedAmountInAssets(
        userRequest: UserRequestsSubgraph['userRequests'][number],
    ): string {
        switch (userRequest.type) {
            case 'DepositRequest':
                return userRequest.amountRequested;
            case 'WithdrawalRequest':
                return this.convertSharesToAssets(
                    userRequest.amountRequested,
                    userRequest.tranche.balance,
                    userRequest.tranche.shares,
                );
            default: {
                // Fail closed: a type this SDK does not know has no known
                // unit, and pricing it either way would print a wrong figure.
                const unknownType: string = userRequest.type;
                throw new Error(
                    `${UNKNOWN_REQUEST_TYPE_MESSAGE}: ${unknownType}`,
                );
            }
        }
    }

    convertSharesToAssets(
        sharesAmount: string,
        totalAssets: string,
        totalSupply: string,
    ): string {
        if (parseUnits(totalSupply).isZero()) return '0';

        return formatUnits(
            parseUnits(sharesAmount)
                .mul(parseUnits(totalAssets.toString()))
                .div(parseUnits(totalSupply.toString())),
        );
    }

    async isClearingPending(poolId: string): Promise<boolean> {
        return await this._clearingCoordinatorAbi.isLendingPoolClearingPending(
            poolId,
        );
    }

    async isCancelable(
        status: string,
        lendingPoolId: string,
    ): Promise<boolean> {
        if (status === 'Processed') return false;

        const isClearingPending = await this.isClearingPending(lendingPoolId);

        return !isClearingPending;
    }

    async getUserPoolBalance(
        user: string,
        poolIds: string[],
        provider?: Provider,
    ): Promise<UserPoolBalance[]> {
        const poolBalances: {
            poolId: string;
            balance: Promise<BigNumber>;
        }[] = [];

        for (const poolId of poolIds) {
            const lendingPool = ILendingPoolAbi__factory.connect(
                poolId,
                provider ?? this._signerOrProvider,
            );
            if (
                this._kasuConfig.UNUSED_LENDING_POOL_IDS.includes(
                    poolId.toLowerCase(),
                )
            ) {
                console.error('This pool is no longer in used');
                continue;
            }

            poolBalances.push({
                poolId,
                balance: lendingPool.userBalance(user),
            });
        }

        const [userDetailsSubgraph, balances] = await Promise.all([
            this._graph.request<LendingPoolUserDetailsSubgraph>(
                lendingPoolUserDetailsQuery,
                {
                    userAddress: user.toLowerCase(),
                },
            ),
            Promise.all(
                poolBalances.map(async ({ balance, poolId }) => ({
                    poolId,
                    balance: await balance,
                })),
            ),
        ]);

        if (!userDetailsSubgraph.user?.lendingPoolUserDetails) {
            return poolIds.map((poolId) => ({
                poolId,
                yieldEarned: 0,
                balance: BigNumber.from(0),
            }));
        }

        return userDetailsSubgraph.user.lendingPoolUserDetails.map(
            ({
                lendingPool,
                totalAcceptedDeposits,
                totalAcceptedWithdrawnAmount,
            }) => {
                const balance =
                    balances.find(
                        ({ poolId }) =>
                            poolId.toLowerCase() ===
                            lendingPool.id.toLowerCase(),
                    )?.balance ?? BigNumber.from(0);

                return {
                    poolId: lendingPool.id,
                    yieldEarned:
                        parseFloat(ethers.utils.formatUnits(balance, this._kasuConfig.stableAssetDecimals)) -
                        parseFloat(totalAcceptedDeposits) -
                        -parseFloat(totalAcceptedWithdrawnAmount),
                    balance,
                };
            },
        );
    }

    /**
     * The lender's ACTIVE assets in each tranche, read from the chain
     * (`LendingPoolTranche.userActiveAssets`), in the order of `trancheIds`,
     * in the stable token's base units. Active shares are the ones the lender
     * owns in the tranche — fixed-term-locked and withdrawal-pending shares
     * included — whatever path brought them there; `LendingPool.userBalance`
     * is their sum. One call per tranche.
     */
    async getUserTrancheActiveAssets(
        user: string,
        trancheIds: readonly string[],
        provider?: Provider,
        blockTag?: number,
    ): Promise<BigNumber[]> {
        return await Promise.all(
            trancheIds.map((trancheId) =>
                ILendingPoolTrancheAbi__factory.connect(
                    trancheId,
                    provider ?? this._signerOrProvider,
                ).userActiveAssets(user, { blockTag: blockTag ?? 'latest' }),
            ),
        );
    }

    /**
     * The lender's balance in each pool (`LendingPool.userBalance`, the sum
     * of its tranches' active assets), in the order of `poolIds`, in the
     * stable token's base units, at `blockTag` (default `latest`). One call
     * per pool.
     */
    async getUserPoolBalancesAt(
        user: string,
        poolIds: readonly string[],
        provider?: Provider,
        blockTag?: number,
    ): Promise<BigNumber[]> {
        return await Promise.all(
            poolIds.map((poolId) =>
                ILendingPoolAbi__factory.connect(
                    poolId,
                    provider ?? this._signerOrProvider,
                ).userBalance(user, { blockTag: blockTag ?? 'latest' }),
            ),
        );
    }

    async getPortfolioUserTrancheBalances(
        user: string,
    ): Promise<PortfolioUserTrancheBalance> {
        const userDetails: PortfolioTrancheUserDetailsSubgraph =
            await this._graph.request(portfolioUserTrancheDetailsQuery, {
                userAddress: user.toLowerCase(),
            });

        const mapper = new Map<
            string,
            {
                trancheId: string;
                yieldEarned: number;
                userBalance: string;
            }[]
        >();

        if (!userDetails.user) return mapper;

        for (const lendingPoolUserDetail of userDetails.user
            .lendingPoolUserDetails) {
            const tranches: {
                trancheId: string;
                yieldEarned: number;
                userBalance: string;
            }[] = [];

            for (const trancheDetail of lendingPoolUserDetail.lendingPoolTrancheUserDetails) {
                let yieldEarned = 0;

                let userBalance = '0';

                if (trancheDetail) {
                    userBalance = this.convertSharesToAssets(
                        trancheDetail.shares,
                        trancheDetail.tranche.balance,
                        trancheDetail.tranche.shares,
                    );

                    const totalAcceptedDeposits = parseFloat(
                        trancheDetail.totalAcceptedDeposits,
                    );

                    const totalAcceptedWithdrawals = parseFloat(
                        trancheDetail.totalAcceptedWithdrawnAmount,
                    );

                    yieldEarned =
                        parseFloat(userBalance) -
                        totalAcceptedDeposits -
                        -totalAcceptedWithdrawals;

                    tranches.push({
                        trancheId: trancheDetail.tranche.id,
                        yieldEarned,
                        userBalance,
                    });
                }
            }
            mapper.set(lendingPoolUserDetail.lendingPool.id, tranches);
        }

        return mapper;
    }

    async getUserTrancheBalance(
        user: string,
        poolId: string,
        trancheId: string,
    ): Promise<UserTrancheBalance> {
        const tranche = ILendingPoolTrancheAbi__factory.connect(
            trancheId,
            this._signerOrProvider,
        );

        const [availableToWithdraw, userDetails] = await Promise.all([
            tranche.maxWithdraw(user),
            this._graph.request(trancheUserDetailsQuery, {
                userAddress: `${poolId}-${user}-${trancheId}`,
            }),
        ]);

        const userDetailsSubgraph = userDetails as TrancheUserDetailsSubgraph;

        let yieldEarned = 0;

        let userBalance = '0';

        if (
            userDetailsSubgraph.lendingPoolTrancheUserDetails &&
            !parseUnits(
                userDetailsSubgraph.lendingPoolTrancheUserDetails.tranche
                    .shares,
            ).isZero()
        ) {
            userBalance = this.convertSharesToAssets(
                userDetailsSubgraph.lendingPoolTrancheUserDetails.shares,
                userDetailsSubgraph.lendingPoolTrancheUserDetails.tranche
                    .balance,
                userDetailsSubgraph.lendingPoolTrancheUserDetails.tranche
                    .shares,
            );

            const totalAcceptedDeposits = parseFloat(
                userDetailsSubgraph.lendingPoolTrancheUserDetails
                    .totalAcceptedDeposits,
            );

            const totalAcceptedWithdrawals = parseFloat(
                userDetailsSubgraph.lendingPoolTrancheUserDetails
                    .totalAcceptedWithdrawnAmount,
            );

            yieldEarned =
                parseFloat(userBalance) -
                totalAcceptedDeposits -
                -totalAcceptedWithdrawals;
        }

        return {
            userId: user,
            address: trancheId,
            yieldEarned,
            balance: userBalance,
            availableToWithdraw,
            trancheId,
        };
    }

    async getUserApyBonus(user: string): Promise<UserApyBonus> {
        const subgraphResult: TotalUserLoyaltyRewardsSubgraph =
            await this._graph.request(totalUserLoyaltyRewardsQuery, {
                userAddress: user,
            });
        if (!subgraphResult.user) {
            return {
                balance: BigNumber.from(0),
                lifetime: 0,
            };
        }
        const balance = await this._userLoyaltyRewardsAbi.userRewards(user);
        return {
            balance: balance,
            lifetime: parseFloat(subgraphResult.user.totalUserLoyaltyRewards),
        };
    }
}
