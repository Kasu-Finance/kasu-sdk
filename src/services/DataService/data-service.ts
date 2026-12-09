import { readItems, readSingleton } from '@directus/sdk';
import { Provider } from '@ethersproject/abstract-provider';
import { BigNumber, providers, Signer } from 'ethers';
import { formatUnits, isAddress } from 'ethers/lib/utils';
import { GraphQLClient } from 'graphql-request';

import {
    ISystemVariablesAbi,
    ISystemVariablesAbi__factory,
    KasuPoolExternalTVLAbi,
    KasuPoolExternalTVLAbi__factory,
} from '../../contracts';
import {
    PerformanceFeeSchedule,
    performanceFeeScheduleForEpoch,
    resolvePerformanceFee,
    tranchePerformanceFee,
} from '../../domain/performance-fee';
import { poolTvl, PoolTvlHistoryEntry } from '../../domain/pool-tvl';
import { epochRateToApy } from '../../domain/rates';
import { SdkConfig } from '../../sdk-config';
import { FEE_CHAIN } from '../fee-chain-internal';
import { getSystemVariablesQuery } from '../Locking/queries';
import { SystemVariables } from '../Locking/types';
import { epochNumberOf, filterArray, isEmptyHistoryError } from '../shared';

import {
    createDirectusClient,
    KasuDirectusClient,
} from './directus-client';
import {
    BadAndDoubtfulDebtsItems,
    FinancialReportingDocumentsItemsDirectus,
    KeyCreditMetricsDirectus,
    NftBoostDirectus,
    PlatformOverviewDirectus,
    PoolDelegateProfileAndHistoryDirectus,
    PoolOverviewDirectus,
    PoolRepaymentItemsDirectus,
    RiskManagementGroupDirectus,
} from './directus-types';
import {
    ChainNow,
    CheckedPerformanceFeeReads,
    fetchCheckedPerformanceFeeSchedule,
    fetchCurrentPerformanceFeeSchedule,
    fetchPerformanceFeeSchedule,
    PERFORMANCE_FEE_CHAIN_READ_TIMEOUT_MS,
    PERFORMANCE_FEE_SUBGRAPH_TIMEOUT_MS,
    readChainNow,
    withTimeout,
} from './performance-fees';
import {
    getAllTrancheConfigurationsQuery,
    getAllTranchesQuery,
    getLendingPoolWithdrawalAndDepositsQuery,
    getPoolNameQuery,
    getPoolOverviewQuery,
} from './queries';
import {
    LendingPoolConfigurationSubgraph,
    LendingPoolSubgraph,
    LendingPoolSubgraphReturn,
    LendingPoolWithdrawalAndDepositSubgraph,
    TrancheConfigurationSubgraphResult,
    TrancheSubgraphResult,
} from './subgraph-types';
import {
    buildPoolTvlHistory,
    Cancellation,
    ClearingsScope,
    createOffChainTvlReader,
    distinctBlocks,
    fetchClearingBefore,
    fetchClearingBeforeBlock,
    fetchOffChainTvlAtBlocks,
    fetchPoolBalancesAtBlocks,
    fetchPoolClearings,
    GraphRequest,
    needsClearingBeforeBlock,
    OffChainTvlReader,
    PastBlockCache,
    pickOpeningClearing,
    PoolTvlHistoryOptions,
    PoolTvlHistoryResult,
    resolvePoolTvlHistoryWindow,
    runCancellable,
    TVL_HISTORY_CACHE_DEPTH,
    TVL_HISTORY_DEFAULT_TIMEOUT_MS,
    TVL_HISTORY_RPC_TIMEOUT_MS,
    validatePoolTvlHistoryOptions,
} from './tvl-history';
import {
    BadAndDoubtfulDebts,
    FinancialReportingDocuments,
    LendingTotals,
    PoolCreditMetrics,
    PoolDelegateProfileAndHistory,
    PoolOverview,
    PoolRepayment,
    PoolTranche,
    RiskManagement,
    RiskManagementItem,
    TrancheData,
} from './types';

/** Thrown by `getPoolTvlHistory` when no provider that serves past state is configured. */
export const NO_HISTORY_PROVIDER_MESSAGE =
    'getPoolTvlHistory: no history provider; pass historyProvider or set historyRpcUrls to RPCs that serve past state';

export class DataService {
    private readonly _graph: GraphQLClient;
    private readonly _externalTvlAbi: KasuPoolExternalTVLAbi;
    private readonly _systemVariablesAbi: ISystemVariablesAbi;
    private readonly _directus: KasuDirectusClient;
    private _directusPoolOverview: PoolOverviewDirectus[] | undefined;
    private readonly _explicitHistoryProvider: Provider | undefined;
    private _builtHistoryProviders: Provider[] | undefined;
    /** The chain, for a block's time when the subgraph reports none. */
    private readonly _provider: Provider | undefined;
    /** `epochStartTimestamp` per epoch (immutable); failures are dropped. */
    private readonly _epochStarts = new Map<number, Promise<number>>();
    /** How long a chain read for the fee checks may take, milliseconds. */
    private readonly _chainReadTimeoutMs = PERFORMANCE_FEE_CHAIN_READ_TIMEOUT_MS;
    /** How long the whole fee-schedule subgraph read may take, milliseconds. */
    private readonly _subgraphTimeoutMs = PERFORMANCE_FEE_SUBGRAPH_TIMEOUT_MS;
    /** Immutable past-block reads, kept for the life of this instance. */
    private readonly _tvlHistoryCache = new PastBlockCache();

    /**
     * @param historyProvider - a provider that SERVES PAST STATE (an archive
     * RPC), used only by `getPoolTvlHistory` for the off-chain TVL at old
     * blocks. Without one, providers are built on `SdkConfig.historyRpcUrls`
     * (tried in order); with neither, that one call throws
     * `NO_HISTORY_PROVIDER_MESSAGE`. Never the default provider: a pruned
     * node refuses old blocks.
     */
    constructor(
        private _kasuConfig: SdkConfig,
        signerOrProvider: Signer | Provider,
        historyProvider?: Provider,
    ) {
        this._provider = Signer.isSigner(signerOrProvider)
            ? signerOrProvider.provider
            : signerOrProvider;
        this._externalTvlAbi = KasuPoolExternalTVLAbi__factory.connect(
            _kasuConfig.contracts.ExternalTVL,
            signerOrProvider,
        );
        this._systemVariablesAbi = ISystemVariablesAbi__factory.connect(
            _kasuConfig.contracts.SystemVariables,
            signerOrProvider,
        );
        this._graph = new GraphQLClient(_kasuConfig.subgraphUrl);
        this._explicitHistoryProvider = historyProvider;

        this._directus = createDirectusClient(_kasuConfig.directusUrl);
    }

    private getUrlFromFile(fileName: string): string {
        return `${this._kasuConfig.directusUrl}assets/${fileName}`;
    }

    /**
     * Maps a pool ID to its metadata source pool ID.
     * Used for chains (XDC, Plume) that share Directus metadata with Base pools.
     */
    private getMetadataPoolId(poolId: string): string {
        const normalizedId = poolId.toLowerCase();
        return this._kasuConfig.poolMetadataMapping[normalizedId] ?? normalizedId;
    }

    /**
     * Maps an array of pool IDs to their metadata source pool IDs.
     */
    private getMetadataPoolIds(poolIds: string[]): string[] {
        return poolIds.map((id) => this.getMetadataPoolId(id));
    }

    calculatePoolCapacity(
        poolCapacities: number[],
        poolCapacityPercentages: number[],
        index: number,
        spillOver: number,
        lendingPoolSubgraph: LendingPoolSubgraph,
        lendingPoolConfig: LendingPoolConfigurationSubgraph,
    ): { poolCapacity: number[]; poolCapacityPercentage: number[] } {
        const desiredDrawAmount = lendingPoolConfig.desiredDrawAmount; // subgraph
        const desiredTrancheRatio =
            lendingPoolConfig.tranchesConfig[index].desiredRatio;

        const targetDrawAmount =
            parseFloat(desiredDrawAmount) *
            (parseFloat(desiredTrancheRatio) / 100);

        const pendingDeposits =
            parseFloat(
                lendingPoolSubgraph.pendingPool.totalPendingDepositAmounts[
                    index
                ],
            ) - spillOver;

        const balance = parseFloat(lendingPoolSubgraph.tranches[index].balance); // subgraph

        const targetAmount = balance + targetDrawAmount;

        const remainingCapacity = Math.max(
            targetDrawAmount - pendingDeposits,
            0,
        );

        const remainingCapacityPercentage =
            targetAmount != 0 ? remainingCapacity / targetAmount : 0;

        const remainingCapacitySpillover = Math.min(
            targetDrawAmount - pendingDeposits,
            0,
        );

        poolCapacities.push(remainingCapacity);
        poolCapacityPercentages.push(remainingCapacityPercentage);
        if (index === lendingPoolConfig.tranchesConfig.length - 1) {
            return {
                poolCapacity: poolCapacities,
                poolCapacityPercentage: poolCapacityPercentages,
            };
        }
        return this.calculatePoolCapacity(
            poolCapacities,
            poolCapacityPercentages,
            index + 1,
            remainingCapacitySpillover,
            lendingPoolSubgraph,
            lendingPoolConfig,
        );
    }

    /**
     * The subgraph's per-epoch `interestRate` compounded into an APY.
     * Unchanged arithmetic — `EPOCHS_IN_YEAR` and the formula now come from
     * `domain/rates` so this file and `KSULocking` cannot drift apart.
     */
    calculateApyForTranche(interestRate: string): number {
        return epochRateToApy(parseFloat(interestRate));
    }

    async getPlatformOverview(): Promise<PlatformOverviewDirectus> {
        return await this._directus.request(readSingleton('PlatformOverview'));
    }

    async getNftBoost(): Promise<Omit<NftBoostDirectus, 'id'>> {
        return await this._directus.request(readSingleton('NftBoost'));
    }

    async getOffChainTvl(poolIds: string[]): Promise<Map<string, string>> {
        const tvlMap = new Map<string, string>();

        try {
            const results = await Promise.all(
                poolIds.map(
                    async (id) =>
                        [
                            id,
                            await this._externalTvlAbi.externalTVLOfPool(id),
                        ] as const,
                ),
            );

            for (const [id, tvl] of results) {
                tvlMap.set(id, formatUnits(tvl, this._kasuConfig.stableAssetDecimals));
            }
        } catch (error) {
            console.error('getOffChainTvl :', error);
        }

        return tvlMap;
    }

    /**
     * The pool's TVL — the total lent into it by everyone — at every cycle
     * boundary, then as of now: the data behind a TVL chart.
     *
     * One `clearing` point per FINISHED clearing, read at the block it
     * finished in (`LendingPoolClearing.endBlockNumber`), then one `current`
     * point. Every point is `poolTvl(onChain, offChain)`, the definition
     * `getPoolOverview` uses for `totalValueLocked.total`:
     *
     * - on-chain: `lendingPool.balance` from the subgraph, read with
     *   time-travel queries (`block: { number }`);
     * - off-chain: `ExternalTVL.externalTVLOfPool(pool)` at the same block,
     *   through the HISTORY providers (see the constructor). 0 before the
     *   contract was deployed (decided by `getCode`, and only if the same
     *   provider shows the pool's own code there); any failed read throws.
     *
     * The `current` point mixes two sources: the subgraph's latest balance
     * (and its latest block time) and `externalTVLOfPool` at `latest` on the
     * history provider. `getPoolOverview` reads the same two, the off-chain
     * one on the default provider, so the last point equals
     * `totalValueLocked.total` when both reads succeed. They can differ when
     * `getPoolOverview`'s off-chain read FAILS — it then falls back to 0 —
     * or when the figure moves between the two calls.
     *
     * Units: `tvl` in display units of the deployment's own stable token
     * (USDC on Base and XDC USDC, AUDD on XDC AUDD); `timestamp` in unix
     * seconds. Ascending in time. See `PoolTvlHistoryEntry`.
     *
     * Cost: one subgraph request for the clearings (per thousand), one per
     * hundred distinct uncached clearing blocks, a `currentEpochNumber` read;
     * then, on the history providers, one `externalTVLOfPool` per distinct
     * uncached block plus the latest, and one to about log2(n) `getCode`s —
     * at most `TVL_HISTORY_RPC_CONCURRENCY` in flight. Final blocks are
     * cached on this instance, so a second call reads only what is new.
     * `timeoutMs` (default 30 s) bounds the whole call.
     *
     * `[]` for a pool the subgraph does not know, for a window with no epoch
     * in it, and on a LITE deployment whose subgraph lacks the entities. On a
     * full deployment that schema error throws, like every network, indexing
     * or past-state failure.
     *
     * @throws RangeError / TypeError on a malformed option or a pool id that
     * is not an address, and `NO_HISTORY_PROVIDER_MESSAGE` when the
     * deployment has an `ExternalTVL` contract but no history provider — all
     * before any network read. `PoolTvlHistoryTimeoutError` /
     * `PoolTvlHistoryAbortedError` on the deadline or the signal,
     * `PastStateUnavailableError` from a pruned history provider.
     */
    async getPoolTvlHistory(
        poolId: string,
        options: PoolTvlHistoryOptions = {},
    ): Promise<PoolTvlHistoryEntry[]> {
        return (await this._poolTvlHistory(poolId, options, false)).entries;
    }

    /**
     * `getPoolTvlHistory` — the same options, errors and `entries` — plus
     * `opening`: the pool's value just before the window, so a strategy
     * summed across deployments (`combineTvlHistories`) knows what each leg
     * held before its first point instead of counting it 0.
     *
     * `opening` is the newest finished clearing STRICTLY before the window's
     * first block (by `pickOpeningClearing`), read at its own block exactly
     * like every other point and through the same past-block cache; `null`
     * when the pool has no clearing before the window. Extra cost over
     * `getPoolTvlHistory`:
     *
     * - `count` only: one more clearing row in the same request (`count + 1`,
     *   which always reaches past the window when older history exists);
     * - `fromEpoch` above 0: one more one-row subgraph request, in parallel
     *   with the clearings;
     * - only when every left-out clearing finished in the window's first
     *   block (a catch-up block that closed several epochs at once): one
     *   more one-row request by block (`fetchClearingBeforeBlock`), after
     *   the clearings — the common case never makes it;
     * - either way, the opening's block in the same batched time-travel read
     *   and one more `externalTVLOfPool` read (cached once final).
     *
     * `{ entries: [], opening: null }` wherever `getPoolTvlHistory` returns
     * `[]`.
     */
    async getPoolTvlHistoryWindow(
        poolId: string,
        options: PoolTvlHistoryOptions = {},
    ): Promise<PoolTvlHistoryResult> {
        return await this._poolTvlHistory(poolId, options, true);
    }

    private async _poolTvlHistory(
        poolId: string,
        options: PoolTvlHistoryOptions,
        withOpening: boolean,
    ): Promise<PoolTvlHistoryResult> {
        validatePoolTvlHistoryOptions(options);
        if (!isAddress(poolId)) {
            throw new TypeError(
                `getPoolTvlHistory: poolId must be an address, got ${String(poolId)}`,
            );
        }
        const pool = poolId.toLowerCase();
        const externalTvl = this._externalTvlAddress();
        const rpcs = externalTvl ? this._historyRpcs() : [];
        if (externalTvl && rpcs.length === 0) {
            throw new Error(NO_HISTORY_PROVIDER_MESSAGE);
        }

        return await runCancellable(
            options.timeoutMs ?? TVL_HISTORY_DEFAULT_TIMEOUT_MS,
            options.signal,
            (cancellation) =>
                this._readPoolTvlHistory(
                    pool,
                    options,
                    externalTvl
                        ? this._createOffChainTvlReader({
                              externalTvl,
                              pool,
                              rpcs,
                              cancellation,
                          })
                        : null,
                    externalTvl ?? '',
                    cancellation,
                    withOpening,
                ),
        );
    }

    private async _readPoolTvlHistory(
        pool: string,
        options: PoolTvlHistoryOptions,
        reader: OffChainTvlReader | null,
        externalTvl: string,
        cancellation: Cancellation,
        withOpening: boolean,
    ): Promise<PoolTvlHistoryResult> {
        const nothing: PoolTvlHistoryResult = { entries: [], opening: null };
        const graph: GraphRequest = <T>(
            document: string,
            variables: Record<string, unknown>,
            signal?: AbortSignal,
        ): Promise<T> =>
            this._graph.request<T>({ document, variables, signal });
        const scope: ClearingsScope =
            options.fromEpoch === undefined && options.count !== undefined
                ? {
                      kind: 'newest',
                      // One past the window: the opening, when there is one.
                      count: options.count + (withOpening ? 1 : 0),
                  }
                : { kind: 'from', fromEpoch: options.fromEpoch ?? 0 };

        try {
            const [currentEpochNumber, { clearings, snapshot }, before] =
                await Promise.all([
                    this._systemVariablesAbi.currentEpochNumber(),
                    fetchPoolClearings(graph, pool, scope, cancellation),
                    withOpening && scope.kind === 'from' && scope.fromEpoch > 0
                        ? fetchClearingBefore(
                              graph,
                              pool,
                              scope.fromEpoch,
                              cancellation,
                          )
                        : Promise.resolve(null),
                ]);
            const currentEpoch = currentEpochNumber.toNumber();

            const window = resolvePoolTvlHistoryWindow(options, currentEpoch);
            const poolNow = snapshot.pool;
            if (!window || !poolNow) return nothing;
            const head = snapshot.meta?.block;
            if (!head || typeof head.timestamp !== 'number') {
                throw new Error(
                    'getPoolTvlHistory: the subgraph returned no latest block time',
                );
            }

            const inWindow = clearings.filter(
                (c) =>
                    c.epochId >= window.fromEpoch &&
                    c.epochId <= window.toEpoch,
            );
            // Clearings the window left out, older by epoch: the extra row of
            // a count fetch, or the one-row read below `fromEpoch`.
            const older =
                scope.kind === 'newest'
                    ? clearings.filter((c) => c.epochId < window.fromEpoch)
                    : before === null
                      ? []
                      : [before];
            let opening = withOpening
                ? pickOpeningClearing(older, inWindow)
                : null;
            // The left-out clearings all sat in the first in-window block (a
            // catch-up block): ask for the newest one before it, by block.
            if (withOpening && needsClearingBeforeBlock(older, opening)) {
                opening = await fetchClearingBeforeBlock(
                    graph,
                    pool,
                    Math.min(...inWindow.map((c) => c.block)),
                    cancellation,
                );
            }
            const blocks = distinctBlocks(
                opening ? [...inWindow, opening] : inWindow,
            );
            const withCurrent = window.toEpoch >= currentEpoch;
            const cacheable = (block: number): boolean =>
                block <= head.number - TVL_HISTORY_CACHE_DEPTH;

            const [balances, offChainRead] = await Promise.all([
                this._balancesAtBlocks(graph, pool, blocks, cacheable, cancellation),
                reader
                    ? fetchOffChainTvlAtBlocks(reader, blocks, {
                          withLatest: withCurrent,
                          cancellation,
                          cache: this._tvlHistoryCache,
                          cacheKey: (kind, block) =>
                              `${kind}|${externalTvl}|${pool}|${String(block)}`,
                          cacheable,
                      })
                    : {
                          offChain: new Map(
                              blocks.map((b) => [b, BigNumber.from(0)]),
                          ),
                          latest: null,
                      },
            ]);

            const entries = buildPoolTvlHistory({
                clearings: inWindow,
                balances,
                offChain: offChainRead.offChain,
                current: withCurrent
                    ? {
                          epochId: currentEpoch,
                          timestamp: head.timestamp,
                          balance: poolNow.balance,
                          offChain: offChainRead.latest ?? BigNumber.from(0),
                      }
                    : null,
                decimals: this._kasuConfig.stableAssetDecimals,
            });
            // The same function as every other point, so the opening cannot
            // be computed another way.
            const [openingEntry] = opening
                ? buildPoolTvlHistory({
                      clearings: [opening],
                      balances,
                      offChain: offChainRead.offChain,
                      current: null,
                      decimals: this._kasuConfig.stableAssetDecimals,
                  })
                : [null];
            return { entries, opening: openingEntry };
        } catch (error) {
            if (isEmptyHistoryError(error, this._kasuConfig.isLiteDeployment)) {
                return nothing;
            }
            throw error;
        }
    }

    /** The pool's balance at each block: cached final blocks, then one batch. */
    private async _balancesAtBlocks(
        graph: GraphRequest,
        pool: string,
        blocks: readonly number[],
        cacheable: (block: number) => boolean,
        cancellation: Cancellation,
    ): Promise<Map<number, string>> {
        const key = (block: number): string =>
            `balance|${this._kasuConfig.subgraphUrl}|${pool}|${String(block)}`;
        const balances = new Map<number, string>();
        const missing: number[] = [];
        for (const block of blocks) {
            const hit = cacheable(block)
                ? this._tvlHistoryCache.get<string>(key(block))
                : undefined;
            if (hit === undefined) missing.push(block);
            else balances.set(block, hit);
        }
        if (missing.length > 0) {
            const read = await fetchPoolBalancesAtBlocks(
                graph,
                pool,
                missing,
                cancellation,
            );
            for (const [block, balance] of read.balances) {
                balances.set(block, balance);
                if (cacheable(block)) this._tvlHistoryCache.set(key(block), balance);
            }
        }
        return balances;
    }

    /** `null` when the deployment has no `ExternalTVL` contract. */
    private _externalTvlAddress(): string | null {
        const address = this._kasuConfig.contracts.ExternalTVL;
        if (!address || /^0x0{40}$/i.test(address)) return null;
        return address.toLowerCase();
    }

    /** Seam for tests: the real reader over the history RPCs. */
    private _createOffChainTvlReader(
        args: Parameters<typeof createOffChainTvlReader>[0],
    ): OffChainTvlReader {
        return createOffChainTvlReader(args);
    }

    /**
     * The history RPCs, in fallback order: the explicit provider, else ONE
     * provider per `historyRpcUrls` entry — built here and nowhere else,
     * pinned to `SdkConfig.chainId` when known, each with a per-call timeout.
     * Built once per instance.
     */
    private _historyRpcs(): Provider[] {
        if (this._explicitHistoryProvider) return [this._explicitHistoryProvider];
        if (!this._builtHistoryProviders) {
            // Through the `ethers` namespace, so the consumer's own build
            // (Node or browser) is used — see `defaultProvider` in the facade.
            this._builtHistoryProviders = this._kasuConfig.historyRpcUrls.map(
                (url) =>
                    new providers.StaticJsonRpcProvider(
                        { url, timeout: TVL_HISTORY_RPC_TIMEOUT_MS },
                        this._kasuConfig.chainId,
                    ),
            );
        }
        return this._builtHistoryProviders;
    }

    /**
     * Every enabled pool with its tranches, for the CURRENT epoch `epochId`.
     *
     * Each tranche carries `performanceFeePercent` (fee for `epochId`) and
     * `nextEpochPerformanceFeePercent`. When the fee schedule cannot be read,
     * or the subgraph is behind the start of `epochId`, those fields are
     * `NaN` and the pools are still returned.
     *
     * Fees are returned only when `epochId` is the current epoch — the
     * chain's `currentEpochNumber()`, read at the same time; for a past,
     * future or sentinel epoch (e.g. `'0'`) the data is returned with every
     * fee `NaN` (`not-current-epoch`).
     *
     * @param feeSchedule optional: a schedule (or its pending read) from
     *   `getCurrentPerformanceFeeSchedule(epochId)`, so a caller that needs it
     *   again (portfolio positions) reads it once. A schedule not checked for
     *   `epochId` — untagged (a raw `getPerformanceFeeSchedule()` result) or
     *   checked for another epoch — gives unknown fees (`NaN`).
     */
    async getPoolOverview(
        epochId: string,
        id_in?: string[],
        feeSchedule?: PerformanceFeeSchedule | Promise<PerformanceFeeSchedule>,
    ): Promise<PoolOverview[]> {
        const trancheNames: string[][] = [
            ['Senior'],
            ['Junior', 'Senior'],
            ['Junior', 'Mezzanine', 'Senior'],
        ];

        const currentEpoch = epochNumberOf(epochId);
        // One schedule read per call, shared by every tranche.
        const [poolOverviewResults, suppliedOrRead] = await Promise.all([
            this._graph.request<LendingPoolSubgraphReturn>(
                getPoolOverviewQuery(id_in),
                {
                    unusedPools: this._kasuConfig.UNUSED_LENDING_POOL_IDS,
                    epochId,
                },
            ),
            feeSchedule ?? this.getCurrentPerformanceFeeSchedule(epochId),
        ]);
        const fees = performanceFeeScheduleForEpoch(
            suppliedOrRead,
            currentEpoch,
        );

        if (!this._directusPoolOverview) {
            if (this._kasuConfig.directusUrl) {
                try {
                    this._directusPoolOverview = await this._directus.request(
                        readItems('PoolOverview', {
                            filter: {
                                enabled: {
                                    _eq: true,
                                },
                            },
                        }),
                    );
                } catch (error) {
                    console.warn(
                        'Directus fetch failed, falling back to on-chain data only:',
                        error,
                    );
                    this._directusPoolOverview = [];
                }
            } else {
                this._directusPoolOverview = [];
            }
        }

        const offchainTvlMap = await this.getOffChainTvl(
            poolOverviewResults.lendingPools.map(({ id }) => id),
        );

        const retn: PoolOverview[] = [];
        for (const lendingPoolSubgraph of poolOverviewResults.lendingPools) {
            // Use metadata mapping if available (for XDC/Plume pools that share metadata with Base)
            const metadataPoolId =
                this._kasuConfig.poolMetadataMapping[lendingPoolSubgraph.id] ??
                lendingPoolSubgraph.id;

            const lendingPoolDirectus: PoolOverviewDirectus | undefined =
                this._directusPoolOverview.find(
                    (r) => r.id.toLowerCase() === metadataPoolId,
                );

            const lendingPoolConfig = lendingPoolSubgraph.configuration;

            if (!lendingPoolDirectus) {
                console.warn(
                    "Couldn't find directus pool for id: ",
                    lendingPoolSubgraph.id,
                    metadataPoolId !== lendingPoolSubgraph.id
                        ? `(mapped from ${metadataPoolId})`
                        : '',
                );
                // When Directus is unavailable or pool has no CMS entry,
                // use a fallback so the pool is still returned with on-chain data.
            }
            const poolCapacities = this.calculatePoolCapacity(
                [],
                [],
                0,
                0,
                lendingPoolSubgraph,
                lendingPoolConfig,
            );
            const tranches: TrancheData[] = lendingPoolSubgraph.tranches
                .map((tranche) => {
                    const trancheConfig =
                        lendingPoolSubgraph.configuration.tranchesConfig.find(
                            (r) => r.id == tranche.id,
                        );
                    if (!trancheConfig) {
                        console.warn(
                            "Couldn't find tranche config for id: ",
                            tranche.id,
                        );
                        return null;
                    }

                    const interestUpdates =
                        trancheConfig.lendingPoolTrancheInterestRateUpdates;

                    const interestRate = interestUpdates.length
                        ? interestUpdates[0].epochInterestRate
                        : trancheConfig.interestRate;

                    const baseApy = this.calculateApyForTranche(interestRate);

                    let minApy = baseApy;
                    let maxApy = baseApy;

                    const fixedTermConfig =
                        trancheConfig.lendingPoolTrancheFixedTermConfigs.map(
                            (fixedTermConfig) => {
                                const fixedTermApy =
                                    this.calculateApyForTranche(
                                        fixedTermConfig.epochInterestRate,
                                    );

                                minApy = Math.min(minApy, fixedTermApy);
                                maxApy = Math.max(maxApy, fixedTermApy);

                                return {
                                    configId: fixedTermConfig.configId,
                                    apy: fixedTermApy.toString(),
                                    epochLockDuration:
                                        fixedTermConfig.epochLockDuration,
                                    epochInterestRate:
                                        fixedTermConfig.epochInterestRate,
                                    fixedTermDepositStatus:
                                        fixedTermConfig.fixedTermDepositStatus,
                                    fixedTermDepositAllowlist:
                                        fixedTermConfig.fixedTermDepositAllowlist.map(
                                            (allowList) => ({
                                                isAllowlisted:
                                                    allowList.isAllowlisted,
                                                userId: allowList.user.id,
                                            }),
                                        ),
                                };
                            },
                        );

                    const averageApy = fixedTermConfig.length
                        ? fixedTermConfig.reduce(
                              (total, cur) => (total += parseFloat(cur.apy)),
                              0,
                          ) / fixedTermConfig.length
                        : baseApy;

                    const fee = tranchePerformanceFee(
                        fees,
                        lendingPoolSubgraph.id,
                        tranche.id,
                        currentEpoch,
                    );

                    return {
                        id: tranche.id,
                        balance: tranche.balance,
                        apy: baseApy.toString(),
                        minApy: minApy.toString(),
                        maxApy: maxApy.toString(),
                        averageApy: averageApy.toString(),
                        interestRate,
                        maximumDeposit: trancheConfig.maxDepositAmount,
                        minimumDeposit: trancheConfig.minDepositAmount,
                        poolCapacityPercentage:
                            poolCapacities.poolCapacityPercentage[
                                parseInt(tranche.orderId)
                            ].toString(),
                        poolCapacity:
                            poolCapacities.poolCapacity[
                                parseInt(tranche.orderId)
                            ].toString(),
                        name: trancheNames[
                            lendingPoolSubgraph.tranches.length - 1
                        ][parseInt(tranche.orderId)],
                        fixedTermConfig,
                        performanceFeePercent: fee.currentPercent,
                        nextEpochPerformanceFeePercent: fee.nextPercent,
                    };
                })
                .filter((tranche) => tranche !== null);

            const poolCapacitySum = poolCapacities.poolCapacity.reduce(
                (a, b) => a + b,
                0,
            );

            const poolCapacityPercentageSum =
                poolCapacities.poolCapacityPercentage.reduce(
                    (a, b) => a + b,
                    0,
                ) / poolCapacities.poolCapacity.length;

            const trancheBalanceSum = lendingPoolSubgraph.tranches.reduce(
                (a, b) => a + parseFloat(b.balance),
                0,
            );

            let averageApy = 0;
            for (const tranche of lendingPoolSubgraph.tranches) {
                const trancheData = tranches.find(
                    (r) => r.id.toLowerCase() == tranche.id,
                );
                if (!trancheData) {
                    console.warn(
                        "Couldn't find tranche directus for id: ",
                        tranche.id,
                    );
                    continue;
                }
                const weight =
                    trancheBalanceSum == 0
                        ? 0
                        : parseFloat(tranche.balance) / trancheBalanceSum;
                averageApy += parseFloat(trancheData.averageApy) * weight;
            }

            const offChainTvl =
                offchainTvlMap.get(lendingPoolSubgraph.id) ?? '0';

            const poolOverview: PoolOverview = {
                id: lendingPoolSubgraph.id,
                security: lendingPoolDirectus?.security ?? [],
                enabled: lendingPoolDirectus?.enabled ?? true,
                isOversubscribed:
                    lendingPoolDirectus?.oversubscribed ?? false,
                apy: averageApy,
                description: lendingPoolDirectus?.description ?? '',
                liteDescription: lendingPoolDirectus?.liteDescription ?? '',
                thumbnailImageUrl: lendingPoolDirectus?.thumbnailImage
                    ? this.getUrlFromFile(lendingPoolDirectus.thumbnailImage)
                    : '',
                bannerImageUrl: lendingPoolDirectus?.bannerImage
                    ? this.getUrlFromFile(lendingPoolDirectus.bannerImage)
                    : '',
                strategyDeckUrl: lendingPoolDirectus?.strategyDeck
                    ? this.getUrlFromFile(lendingPoolDirectus.strategyDeck)
                    : '',
                assetClass: lendingPoolDirectus?.assetClass ?? '',
                industryExposure:
                    lendingPoolDirectus?.industryExposure ?? '',
                poolApyStructure:
                    lendingPoolDirectus?.poolApyStructure ?? 'Variable',
                apyExpiryDate:
                    lendingPoolDirectus?.apyExpiryDate ?? null,
                poolInvestmentTerm:
                    lendingPoolDirectus?.poolInvestmentTerm ?? '',
                loanStructure: lendingPoolDirectus?.loanStructure ?? '',
                poolName:
                    lendingPoolDirectus?.poolName ??
                    lendingPoolSubgraph.name,
                subheading: lendingPoolDirectus?.subheading,
                operatingSince: lendingPoolDirectus?.operatingSince,
                totalValueLocked: {
                    // The one TVL definition, shared with getPoolTvlHistory.
                    total: poolTvl(
                        lendingPoolSubgraph.balance,
                        offChainTvl,
                    ).toString(),
                    offchain: offChainTvl,
                },
                loansUnderManagement:
                    lendingPoolDirectus?.loansUnderManagement ?? '0',
                yieldEarned: lendingPoolSubgraph.totalUserInterestAmount,
                poolCapacity: poolCapacitySum.toString(),
                poolCapacityPercentage: poolCapacityPercentageSum.toString(),
                activeLoans: lendingPoolDirectus?.activeLoans ?? '0',
                loanFundsOriginated:
                    lendingPoolDirectus?.loanFundsOriginated ?? '0',
                tranches: tranches,
                isActive: !lendingPoolSubgraph.isStopped,
                requestEpochsInAdvance:
                    lendingPoolSubgraph.configuration
                        .lendingPoolWithdrawalConfig.requestEpochsInAdvance,
            };

            // When Directus is available, show only enabled pools.
            // When Directus is unavailable, include all pools.
            if (poolOverview.enabled) {
                retn.push(poolOverview);
            }
        }

        return retn;
    }

    /**
     * The subgraph's `SystemVariables.performanceFee`, percent (0..100).
     *
     * @deprecated This is the latest GLOBAL fee SET, not the fee charged.
     * Since the 2026-11 contract upgrade a change is set one epoch before it
     * applies, so this can be a fee that is still PENDING, and it ignores
     * every pool and tranche override. Read each tranche's own
     * `performanceFeePercent` (and `nextEpochPerformanceFeePercent`) from
     * `getPoolOverview`, or `kasu.strategies.getTranchePerformanceFee` /
     * `getPerformanceFeeSchedule`.
     */
    async getPerformanceFee(): Promise<number> {
        const systemVariables: SystemVariables = await this._graph.request(
            getSystemVariablesQuery,
        );

        return parseFloat(systemVariables.systemVariables.performanceFee);
    }

    /**
     * The deployment's whole performance-fee schedule, UNCHECKED: the base fee
     * and every global, pool and tranche checkpoint (all pages, pinned to one
     * block), with `asOfBlock` / `asOfTimestamp`. Resolve a tranche's fee from
     * it with `resolvePerformanceFee` / `tranchePerformanceFee`, after checking
     * it with `checkPerformanceFeeSchedule` — or use
     * `getCurrentPerformanceFeeSchedule`, which does both. Passed to
     * `getPoolOverview` / `getPortfolioSummary` as it is, it gives unknown
     * fees: it carries no `checkedForEpoch`.
     *
     * Needs the 2026-11 subgraph schema (kasu-base v1.0.15, kasu-xdc v1.0.2,
     * kasu-xdc-usdc v1.0.2 or later). REJECTS when the read fails — there is
     * deliberately no fallback to the old global `performanceFee`.
     */
    async getPerformanceFeeSchedule(): Promise<PerformanceFeeSchedule> {
        return await fetchPerformanceFeeSchedule(this._feeRequest, {
            blockTimestamp: this._blockTimestamp,
            subgraphTimeoutMs: this._subgraphTimeoutMs,
        });
    }

    /**
     * INTERNAL (see `FEE_CHAIN`): the per-call chain read and the schedule
     * reads that take it, for the facades and services only. A `ChainNow`
     * is read fresh for each call and passed straight on — it is never
     * accepted on a public signature, so a held one cannot be replayed.
     */
    readonly [FEE_CHAIN] = {
        /**
         * What the chain says now: its current epoch
         * (`SystemVariables.currentEpochNumber()`) and its latest block's
         * time — one round trip (two calls in parallel), each bounded by a
         * 10 s timeout. NEVER rejects: a part that fails or times out is
         * `NaN`.
         */
        readChainNow: (): Promise<ChainNow> => this._readChainNow(),
        currentSchedule: (
            currentEpoch: string | number,
            chain: ChainNow | Promise<ChainNow>,
        ): Promise<PerformanceFeeSchedule> =>
            this._currentSchedule(currentEpoch, chain),
        checkedSchedule: (
            currentEpoch: string | number,
            chain: ChainNow | Promise<ChainNow>,
        ): Promise<PerformanceFeeSchedule> =>
            this._checkedSchedule(currentEpoch, chain),
    };

    private async _readChainNow(): Promise<ChainNow> {
        return await readChainNow(
            {
                currentEpochNumber: () =>
                    this._systemVariablesAbi.currentEpochNumber(),
                latestBlockTimestamp: async () => {
                    if (!this._provider) throw new Error('no provider');
                    return (await this._provider.getBlock('latest')).timestamp;
                },
            },
            this._chainReadTimeoutMs,
        );
    }

    private async _currentSchedule(
        currentEpoch: string | number,
        chain?: ChainNow | Promise<ChainNow>,
    ): Promise<PerformanceFeeSchedule> {
        const epoch = epochNumberOf(currentEpoch);
        return await fetchCurrentPerformanceFeeSchedule(
            this._feeRequest,
            epoch,
            this._feeReads(epoch, chain),
        );
    }

    private async _checkedSchedule(
        currentEpoch: string | number,
        chain?: ChainNow | Promise<ChainNow>,
    ): Promise<PerformanceFeeSchedule> {
        const epoch = epochNumberOf(currentEpoch);
        return await fetchCheckedPerformanceFeeSchedule(
            this._feeRequest,
            epoch,
            this._feeReads(epoch, chain),
        );
    }

    /**
     * The fee schedule CHECKED for `currentEpoch` against the chain — what
     * every read that resolves the current epoch's fees uses. It reads the
     * chain's `currentEpochNumber()` and latest block time itself, now.
     * NEVER rejects:
     * - the chain in another epoch (`currentEpochNumber()` ≠ `currentEpoch`)
     *   → unknown (`not-current-epoch`);
     * - the chain's epoch or latest block time unreadable or timed out, or
     *   the subgraph more than 30 s ahead of that time → unknown
     *   (`clock-unavailable`); no device clock is used instead;
     * - the subgraph not yet indexed up to the start of `currentEpoch`
     *   (`isScheduleCurrentFor`) → unknown (`stale`);
     * - older than `PERFORMANCE_FEE_NEXT_EPOCH_MAX_AGE_SECONDS` by chain
     *   time → next-epoch fees unknown (`nextEpochFeeFresh: false`), current
     *   ones known. Judged once, now: a result held or cached must be re-read
     *   within that window and on every epoch change;
     * - the schedule or the epoch start unreadable, or the subgraph not
     *   answering within 20 s → unknown (`unreadable`), with one warning.
     * Tagged `checkedForEpoch: currentEpoch`, so it can be passed to
     * `getPoolOverview` / `Portfolio.getPortfolioSummary` for that epoch.
     */
    async getCurrentPerformanceFeeSchedule(
        currentEpoch: string | number,
    ): Promise<PerformanceFeeSchedule> {
        return await this._currentSchedule(currentEpoch);
    }

    /**
     * `getCurrentPerformanceFeeSchedule`, but REJECTS when the subgraph
     * schedule or the epoch start cannot be read (or the subgraph does not
     * answer within 20 s). A chain epoch or time that cannot be read does
     * NOT reject: it gives the unknown schedule (`clock-unavailable`), as a
     * stale subgraph gives `stale`.
     */
    async getCheckedPerformanceFeeSchedule(
        currentEpoch: string | number,
    ): Promise<PerformanceFeeSchedule> {
        return await this._checkedSchedule(currentEpoch);
    }

    /**
     * Unix SECONDS at which `epoch` starts
     * (`SystemVariables.epochStartTimestamp`). Immutable, so it is read once
     * per epoch and kept for the life of this instance; a failed read is not
     * kept, and the next call reads again. Rejects for an epoch that is not
     * a non-negative integer.
     */
    async getEpochStartTimestamp(epoch: string | number): Promise<number> {
        const n = epochNumberOf(epoch);
        if (!Number.isSafeInteger(n) || n < 0) {
            throw new Error(`getEpochStartTimestamp: not an epoch: ${String(epoch)}`);
        }
        const cached = this._epochStarts.get(n);
        if (cached) return await cached;
        // Bounded, so a hanging RPC takes the failure path (and the hung read
        // is dropped from the memo like any failed one).
        const read = withTimeout(
            this._systemVariablesAbi.epochStartTimestamp(n),
            this._chainReadTimeoutMs,
            'epochStartTimestamp',
        ).then((start) => start.toNumber());
        this._epochStarts.set(n, read);
        read.catch(() => {
            if (this._epochStarts.get(n) === read) this._epochStarts.delete(n);
        });
        return await read;
    }

    /**
     * A RAW schedule lookup: the performance fee of one tranche in ANY
     * `epoch`, history included, percent (0..100) — tranche override, else
     * pool override, else global (`resolvePerformanceFee`); `NaN` when it
     * cannot be resolved. NO epoch, staleness or chain check of any kind.
     * For the fee in force now use `kasu.strategies.getTranchePerformanceFee`.
     * Rejects when the schedule read fails (or the subgraph does not answer
     * within 20 s).
     *
     * @param poolId the lending pool address (any case).
     * @param trancheId the tranche address (any case).
     * @param epoch the epoch number.
     */
    async resolveTranchePerformanceFeeRaw(
        poolId: string,
        trancheId: string,
        epoch: number | string,
    ): Promise<number> {
        const schedule = await this.getPerformanceFeeSchedule();
        return resolvePerformanceFee(
            schedule,
            poolId,
            trancheId,
            epochNumberOf(epoch),
        );
    }

    private readonly _feeRequest = <T>(
        document: string,
        variables: Record<string, unknown>,
    ): Promise<T> => this._graph.request<T>(document, variables);

    private readonly _blockTimestamp = async (
        blockNumber: number,
    ): Promise<number> => {
        if (!this._provider) {
            throw new Error('no provider to read the block time from');
        }
        const block = await withTimeout(
            this._provider.getBlock(blockNumber),
            this._chainReadTimeoutMs,
            'getBlock',
        );
        return block.timestamp;
    };

    private _feeReads(
        epoch: number,
        chain?: ChainNow | Promise<ChainNow>,
    ): CheckedPerformanceFeeReads {
        return {
            blockTimestamp: this._blockTimestamp,
            subgraphTimeoutMs: this._subgraphTimeoutMs,
            epochStartTimestamp: () => this.getEpochStartTimestamp(epoch),
            chainNow: () =>
                chain !== undefined
                    ? Promise.resolve(chain)
                    : this._readChainNow(),
        };
    }

    async getRiskManagement(id_in?: string[]): Promise<RiskManagement[]> {
        const [
            resultDirectusRiskManagement,
            resultDirectusRiskManagementItem,
            resultDirectusRiskManagementGroups,
        ] = await Promise.all([
            this._directus.request(readItems('RiskManagement')),
            this._directus.request(readItems('RiskManagementItems')),
            this._directus.request(readItems('RiskManagementGroups')),
        ]);

        const groupMapper: Partial<
            Record<string, RiskManagementGroupDirectus>
        > = resultDirectusRiskManagementGroups.reduce(
            (acc, cur) => ({ ...acc, [cur.name]: cur }),
            {},
        );

        const itemMapper: Partial<Record<string, RiskManagementItem>> =
            resultDirectusRiskManagementItem.reduce((acc, cur) => {
                const groupName = groupMapper[cur.group.key]?.name;

                if (!groupName) return acc;

                return {
                    ...acc,
                    [cur.name]: {
                        ...cur,
                        group: groupName,
                    },
                };
            }, {});

        const riskManagement = resultDirectusRiskManagement.map((risk) => {
            const items = risk.riskManagementItems
                .map((data) => {
                    const { riskManagementItem, ...rest } = data;

                    const item = itemMapper[riskManagementItem.key];

                    if (!item) return null;

                    return {
                        ...rest,
                        ...item,
                    };
                })
                .filter((item) => item !== null);

            return {
                id: risk.id,
                poolIdFK: risk.poolIdFK.toLowerCase(),
                items,
                riskPerformance: {
                    id: risk.id,
                    firstLossCapital: risk.firstLossCapital,
                    poolLossRate: risk.poolLossRate,
                    independentRiskScore: risk.independentRiskScore,
                    communityRating: risk.communityRating,
                },
            };
        });

        return filterArray(riskManagement, id_in);
    }

    async getPoolDelegateProfileAndHistory(
        id_in?: string[],
    ): Promise<PoolDelegateProfileAndHistory[]> {
        const poolDelegateProfileAndHistoryDirectus: PoolDelegateProfileAndHistoryDirectus[] =
            (await this._directus.request(
                readItems('PoolDelegateProfileAndHistory', {
                    fields: ['*', { otherPools: ['*'] }],
                }),
            )) as unknown as PoolDelegateProfileAndHistoryDirectus[];

        const [poolNames, directusPoolNames] = await Promise.all([
            this._graph.request<{
                lendingPools: Pick<
                    LendingPoolSubgraph,
                    'name' | 'id' | 'isStopped'
                >[];
            }>(getPoolNameQuery, {
                ids: poolDelegateProfileAndHistoryDirectus.flatMap((directus) =>
                    directus.otherPools.map(
                        (delegate) => delegate.PoolOverview_id,
                    ),
                ),
                unusedPools: this._kasuConfig.UNUSED_LENDING_POOL_IDS,
            }),
            this._directus.request(
                readItems('PoolOverview', {
                    fields: ['id', 'poolName', 'subheading', 'oversubscribed'],
                }),
            ),
        ]);

        const retn: PoolDelegateProfileAndHistory[] = [];
        for (const data of poolDelegateProfileAndHistoryDirectus) {
            const otherKASUPools: PoolDelegateProfileAndHistory['otherKASUPools'] =
                [];

            for (const otherPool of data.otherPools) {
                const found = poolNames.lendingPools.find(
                    ({ id }) => otherPool.PoolOverview_id === id,
                );

                if (!found) continue;

                const directusName = directusPoolNames.find(
                    ({ id }) => id === found.id,
                );

                const poolName = directusName?.poolName ?? found.name;

                otherKASUPools.push({
                    id: found.id,
                    name: directusName?.subheading
                        ? `${poolName} - ${directusName.subheading}`
                        : poolName,
                    isActive: !found.isStopped,
                    isOversubscribed: Boolean(directusName?.oversubscribed),
                });
            }

            retn.push({
                id: data.id,
                delegateLendingHistory: data.delegateLendingHistory,
                assetClasses: data.assetClasses,
                otherKASUPools,
                totalLoanFundsOriginated: data.totalLoanFundsOriginated,
                totalLoansOriginated: data.totalLoansOriginated,
                loansUnderManagement: data.loansUnderManagement,
                historicLossRate: data.historicLossRate,
                region: data.region,
                onTimeRate: data.onTimeRate,
            });
        }
        return filterArray(retn, id_in);
    }

    /**
     * Every tranche with its APY, deposit bounds and performance fees for
     * `epochId`.
     *
     * Fees are returned only when `epochId` is the current epoch — the
     * chain's `currentEpochNumber()`, read at the same time; for a past,
     * future or sentinel epoch (e.g. `'0'`) the data is returned with every
     * fee `NaN` (`not-current-epoch`).
     */
    async getPoolTranches(
        epochId: string,
        id_in?: string[],
    ): Promise<PoolTranche[]> {
        const [subgraphResults, subgraphConfigurationResults, feeSchedule] =
            await Promise.all([
                this._graph.request<TrancheSubgraphResult>(
                    getAllTranchesQuery,
                    {
                        unusedPools: this._kasuConfig.UNUSED_LENDING_POOL_IDS,
                    },
                ),
                this._graph.request<TrancheConfigurationSubgraphResult>(
                    getAllTrancheConfigurationsQuery,
                    {
                        unusedPools: this._kasuConfig.UNUSED_LENDING_POOL_IDS,
                        epochId,
                    },
                ),
                this.getCurrentPerformanceFeeSchedule(epochId),
            ]);
        const currentEpoch = epochNumberOf(epochId);
        const retn: PoolTranche[] = [];
        for (const trancheSubgraph of subgraphResults.lendingPoolTranches) {
            const configuration =
                subgraphConfigurationResults.lendingPoolTrancheConfigurations.find(
                    (r) => r.id == trancheSubgraph.id,
                );
            if (!configuration) {
                console.warn(
                    "Couldn't find tranche configuration for id: ",
                    trancheSubgraph.id,
                );
                continue;
            }

            const interestUpdates =
                configuration.lendingPoolTrancheInterestRateUpdates;

            const interestRate = interestUpdates.length
                ? interestUpdates[0].epochInterestRate
                : configuration.interestRate;

            const fee = tranchePerformanceFee(
                feeSchedule,
                trancheSubgraph.lendingPool.id,
                trancheSubgraph.id,
                currentEpoch,
            );
            const tranche: PoolTranche = {
                id: trancheSubgraph.id,
                poolIdFK: trancheSubgraph.lendingPool.id.toLowerCase(),
                apy: this.calculateApyForTranche(interestRate).toString(),
                minimalDepositThreshold: configuration.minDepositAmount,
                maximalDepositThreshold: configuration.maxDepositAmount,
                performanceFeePercent: fee.currentPercent,
                nextEpochPerformanceFeePercent: fee.nextPercent,
            };
            retn.push(tranche);
        }
        return filterArray(retn, id_in);
    }

    async getBadAndDoubtfulDebts(
        id_in?: string[],
    ): Promise<BadAndDoubtfulDebts[]> {
        const [badAndDoubtfulDebtsItemsDirectus, badAndDoubtfulDebtsDirectus] =
            await Promise.all([
                this._directus.request(readItems('BadAndDoubtfulDebtsItems')),
                this._directus.request(readItems('BadAndDoubtfulDebts')),
            ]);

        const itemsMapper: Partial<Record<string, BadAndDoubtfulDebtsItems>> =
            badAndDoubtfulDebtsItemsDirectus.reduce(
                (acc, cur) => ({ ...acc, [cur.id]: cur }),
                {},
            );

        const test = badAndDoubtfulDebtsDirectus.map((debts) => {
            const items = debts.items
                .map((debtItem) => {
                    const { item, ...metric } = debtItem;

                    const itemMetric = itemsMapper[item.key];

                    if (!itemMetric) return null;

                    return {
                        ...metric,
                        item: itemMetric,
                    };
                })
                .filter((item) => item !== null);

            return {
                ...debts,
                items,
            };
        });

        return filterArray(test, id_in);
    }

    async getPoolCreditMetrics(id_in?: string[]): Promise<PoolCreditMetrics[]> {
        const [keyCreditMetricsDirectus, poolCreditMetricsDirectus] =
            await Promise.all([
                this._directus.request(readItems('KeyCreditMetrics')),
                this._directus.request(readItems('PoolCreditMetrics')),
            ]);

        const keyCreditMetricsMapper: Partial<
            Record<string, KeyCreditMetricsDirectus>
        > = keyCreditMetricsDirectus.reduce(
            (acc, cur) => ({ ...acc, [cur.name]: cur }),
            {},
        );

        const poolCreditMetrics = poolCreditMetricsDirectus.map((pool) => {
            const metrics = pool.keyCreditMetrics
                .map((data) => {
                    const { keyCreditMetric, ...metric } = data;

                    const keyMetric =
                        keyCreditMetricsMapper[keyCreditMetric.key];

                    if (!keyMetric) return null;

                    return {
                        ...metric,
                        keyCreditMetric: keyMetric,
                    };
                })
                .filter((metric) => metric !== null);

            return {
                ...pool,
                keyCreditMetrics: metrics,
            };
        });

        return filterArray(poolCreditMetrics, id_in);
    }

    async getFinancialReportingDocuments(
        id_in?: string[],
    ): Promise<FinancialReportingDocuments[]> {
        const [
            financialReportingDocumentsDirectus,
            financialReportingDocumentsItemsDirectus,
        ] = await Promise.all([
            this._directus.request(readItems('FinancialReportingDocuments')),
            this._directus.request(
                readItems('FinancialReportingDocumentsItems'),
            ),
        ]);

        const documentItemsMapper: Partial<
            Record<number, FinancialReportingDocumentsItemsDirectus>
        > = financialReportingDocumentsItemsDirectus.reduce(
            (acc, cur) => ({ ...acc, [cur.id]: cur }),
            {},
        );

        const mapDocumentFilePath = financialReportingDocumentsDirectus
            .map((report) => {
                if (!report.documents) return null;

                const documents = report.documents
                    .map((documentId) => {
                        const document = documentItemsMapper[documentId];

                        if (!document) return null;

                        return {
                            ...document,
                            document: this.getUrlFromFile(document.document),
                        };
                    })
                    .filter((document) => document !== null);

                return {
                    ...report,
                    documents,
                };
            })
            .filter((report) => report !== null);

        return filterArray(mapDocumentFilePath, id_in);
    }

    async getRepayments(id_in?: string[]): Promise<PoolRepayment[]> {
        const [poolRepaymentDirectus, poolRepaymentItemsDirectus] =
            await Promise.all([
                this._directus.request(
                    readItems('PoolRepayments', {
                        filter: {
                            poolIdFK: {
                                _nin: this._kasuConfig.UNUSED_LENDING_POOL_IDS,
                            },
                        },
                    }),
                ),
                this._directus.request(readItems('PoolRepaymentItems')),
            ]);

        const repaymentItemsMapper: Partial<
            Record<string, PoolRepaymentItemsDirectus>
        > = poolRepaymentItemsDirectus.reduce(
            (acc, cur) => ({ ...acc, [cur.name]: cur }),
            {},
        );

        const lendingPoolsWithdrawalsAndDepositsSubgraph: LendingPoolWithdrawalAndDepositSubgraph =
            await this._graph.request(
                getLendingPoolWithdrawalAndDepositsQuery,
                { unusedPools: this._kasuConfig.UNUSED_LENDING_POOL_IDS },
            );
        const retn: PoolRepayment[] = [];
        for (const data of poolRepaymentDirectus) {
            // Find subgraph pool that maps to this Directus pool
            // On non-Base chains, subgraph pool IDs are different from Directus poolIdFK
            // Use getMetadataPoolId to map subgraph pool ID -> Directus/Base pool ID
            const lendingPoolSubgraph =
                lendingPoolsWithdrawalsAndDepositsSubgraph.lendingPools.find(
                    (pool) =>
                        this.getMetadataPoolId(pool.id) ===
                        data.poolIdFK.toLowerCase(),
                );

            if (lendingPoolSubgraph === undefined) {
                continue;
            }

            const currentDepositRequests = parseFloat(
                lendingPoolSubgraph.pendingPool.totalPendingDepositsAmount,
            );

            let sumTotalPendingWithdrawalShares = 0.0;

            lendingPoolSubgraph.pendingPool.totalPendingWithdrawalShares.forEach(
                (shares) => {
                    sumTotalPendingWithdrawalShares += parseFloat(shares);
                },
            );

            const cumulativeLendingAndWithdrawals =
                data.CumulativeLendingAndWithdrawals.map((fund) => {
                    let calculatedValue = 0;

                    if (fund.key === 'netLendingWithdrawals') {
                        calculatedValue =
                            parseFloat(
                                lendingPoolSubgraph.totalDepositsAccepted,
                            ) -
                            parseFloat(
                                lendingPoolSubgraph.totalWithdrawalsAccepted,
                            );
                    }

                    if (fund.key === 'cumulativeLending') {
                        calculatedValue = parseFloat(
                            lendingPoolSubgraph.totalDepositsAccepted,
                        );
                    }

                    if (fund.key === 'cumulativeLendingWithdrawals') {
                        calculatedValue = parseFloat(
                            lendingPoolSubgraph.totalWithdrawalsAccepted,
                        );
                    }

                    const repaymentItem =
                        repaymentItemsMapper[fund.repaymentItem.key];

                    if (!repaymentItem) return null;

                    return {
                        value: fund.value ?? calculatedValue,
                        ...repaymentItem,
                    };
                }).filter((item) => item !== null);

            const lendingAndWithdrawalRequests =
                data.LendingAndWithdrawalRequests.map((fund) => {
                    let calculatedValue = 0;

                    if (fund.key === 'netLendingWithdrawalRequests') {
                        calculatedValue =
                            currentDepositRequests -
                            sumTotalPendingWithdrawalShares;
                    }

                    if (fund.key === 'currentLendingRequests') {
                        calculatedValue = currentDepositRequests;
                    }

                    if (fund.key === 'currentLendingWithdrawalRequests') {
                        calculatedValue = sumTotalPendingWithdrawalShares;
                    }

                    const repaymentItem =
                        repaymentItemsMapper[fund.repaymentItem.key];

                    if (!repaymentItem) return null;

                    return {
                        value: fund.value ?? calculatedValue,
                        ...repaymentItem,
                    };
                }).filter((item) => item !== null);

            const poolRepayment: PoolRepayment = {
                id: data.id,
                poolIdFK: data.poolIdFK.toLowerCase(),
                currentTotalEndBorrowers: data.currentTotalEndBorrowers,
                repaymentsFileUrl: this.getUrlFromFile(data.repaymentsFile),
                upcomingLendingFundsFlow: data.UpcomingLendingFundsFlow.map(
                    (fund) => {
                        const repaymentItem =
                            repaymentItemsMapper[fund.repaymentItem.key];

                        if (!repaymentItem) return null;

                        return {
                            value: fund.value,
                            ...repaymentItem,
                        };
                    },
                ).filter((item) => item !== null),
                cumulativeLendingFundsFlow: data.CumulativeLendingFundsFlow.map(
                    (fund) => {
                        const repaymentItem =
                            repaymentItemsMapper[fund.repaymentItem.key];

                        if (!repaymentItem) return null;

                        return {
                            value: fund.value,
                            ...repaymentItem,
                        };
                    },
                ).filter((item) => item !== null),
                cumulativeLendingAndWithdrawals,
                lendingAndWithdrawalRequests,
            };

            retn.push(poolRepayment);
        }
        return filterArray(retn, id_in);
    }

    async getLendingTotals(
        poolOverviews: PoolOverview[],
    ): Promise<LendingTotals> {
        const riskManagements: RiskManagement[] =
            await this.getRiskManagement();
        const retn: LendingTotals = {
            totalValueLocked: 0,
            loansUnderManagement: 0,
            totalLoanFundsOriginated: 0,
            totalLossRate: 0,
            totalYieldEarned: 0,
        };
        for (const poolOverview of poolOverviews) {
            retn.totalValueLocked += parseFloat(
                poolOverview.totalValueLocked.total,
            );
            retn.loansUnderManagement += parseFloat(
                poolOverview.loansUnderManagement,
            );
            retn.totalLoanFundsOriginated += parseFloat(
                poolOverview.loanFundsOriginated,
            );
            retn.totalYieldEarned += parseFloat(poolOverview.yieldEarned);
        }
        for (const poolOverview of poolOverviews) {
            // Map to metadata pool ID for Directus lookup (XDC pools → Base pools)
            const metadataPoolId = this.getMetadataPoolId(poolOverview.id);
            const riskManagement = riskManagements.find(
                (rm) =>
                    rm.poolIdFK.toLowerCase() === metadataPoolId.toLowerCase(),
            );
            if (!riskManagement) {
                console.warn(
                    "Couldn't find risk management for id: ",
                    poolOverview.id,
                    metadataPoolId !== poolOverview.id
                        ? `(mapped to ${metadataPoolId})`
                        : '',
                );
                continue;
            }
            const weight =
                retn.totalLoanFundsOriginated === 0
                    ? 0
                    : parseFloat(poolOverview.loanFundsOriginated) /
                      retn.totalLoanFundsOriginated;
            retn.totalLossRate +=
                riskManagement.riskPerformance.poolLossRate * weight;
        }
        return retn;
    }

    calculateCompounding(
        amount: number,
        epochInterestRate: number,
        daysInvested: number,
        interestFee: number,
    ): number[] {
        const COMPOUNDING_PERIOD = 7;
        const earnedAmount: number[] = [];

        const epochInterestRateAfterFee = epochInterestRate * (1 - interestFee);

        for (let i = 0; i < daysInvested + 1; i++) {
            const investmentEpochs = i / COMPOUNDING_PERIOD;

            const interestEarned =
                amount *
                (Math.pow(1 + epochInterestRateAfterFee, investmentEpochs) - 1);

            earnedAmount.push(interestEarned);
        }

        return earnedAmount;
    }

    calculateBonusInterestEarnings(
        earnedAmounts: number[],
        amount: number,
        bonusEpochInterest: number,
    ): number[] {
        const COMPOUNDING_PERIOD = 7;
        const dailyInterest = bonusEpochInterest / COMPOUNDING_PERIOD;

        const bonusInterestEarned: number[] = [0];

        for (let i = 1; i < earnedAmounts.length; i++) {
            const bonusInterest = (amount + earnedAmounts[i]) * dailyInterest;
            bonusInterestEarned.push(
                bonusInterestEarned[i - 1] + bonusInterest,
            );
        }

        return bonusInterestEarned;
    }
}

