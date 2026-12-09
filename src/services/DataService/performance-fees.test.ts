import { BigNumber, providers } from 'ethers';

import { PERFORMANCE_FEE_NEXT_EPOCH_MAX_AGE_SECONDS } from '../../domain/performance-fee';
import { CHAIN_CONFIGS } from '../../facade/chain-configs';
import { StrategiesFacade } from '../../facade/strategies';
import { SdkConfig } from '../../sdk-config';
import { UserLending } from '../UserLending/user-lending';

import { DataService } from './data-service';
import {
    ChainNow,
    fetchCurrentPerformanceFeeSchedule,
    fetchPerformanceFeeSchedule,
    PERFORMANCE_FEE_PAGE_SIZE,
    performanceFeeCheckpointsPageQuery,
    PerformanceFeeGraphRequest,
    performanceFeeScheduleQuery,
} from './performance-fees';

// Synthetic addresses: one pool with Junior / Mezzanine / Senior.
const POOL = '0x000000000000000000000000000000000000a001';
const JUNIOR = '0x000000000000000000000000000000000000a011';
const MEZZ = '0x000000000000000000000000000000000000a012';
const SENIOR = '0x000000000000000000000000000000000000a013';

const WEEK = 604_800;
/** Epoch 120 starts here (synthetic); epoch n starts (n − 120) weeks later. */
const START_120 = 1_800_000_000;
const epochStart = (epoch: number): number => START_120 + (epoch - 120) * WEEK;
/** "True now" by default: three days into epoch 120, the current epoch. */
const DEFAULT_NOW = epochStart(120) + 3 * 86_400;
/** Default `_meta`: the subgraph one minute behind. */
const META_DEFAULT = { number: 5000, timestamp: DEFAULT_NOW - 60 };
/** The chain's latest block time ("true now"); tests move it. */
let chainNow = DEFAULT_NOW;
/** The epoch the chain is in at `chainNow`. */
const chainEpoch = (): number => 120 + Math.floor((chainNow - epochStart(120)) / WEEK);
beforeEach(() => {
    chainNow = DEFAULT_NOW;
});

interface Row {
    id: string;
    address: string | null;
    fee: string;
    isFeeSet: boolean;
    startEpoch: string;
}

const row = (
    scope: 'GLOBAL' | 'POOL' | 'TRANCHE',
    address: string | null,
    startEpoch: number,
    fee: string,
    isFeeSet = true,
): Row => ({
    id: address
        ? `${scope}-${address}-${startEpoch}`
        : `${scope}-${startEpoch}`,
    address,
    fee,
    isFeeSet,
    startEpoch: String(startEpoch),
});

function firstPage(over: {
    global?: Row[];
    pool?: Row[];
    tranche?: Row[];
    systemVariables?: unknown;
    meta?: unknown;
}): unknown {
    return {
        _meta: 'meta' in over ? over.meta : { block: META_DEFAULT },
        systemVariables:
            'systemVariables' in over
                ? over.systemVariables
                : { basePerformanceFee: '10', basePerformanceFeeKnown: true },
        global: over.global ?? [],
        pool: over.pool ?? [],
        tranche: over.tranche ?? [],
    };
}

type Request = jest.Mock<
    Promise<unknown>,
    [string, Record<string, unknown>]
>;

const graphOf = (
    answer: (document: string, variables: Record<string, unknown>) => unknown,
): Request =>
    jest.fn((document: string, variables: Record<string, unknown>) =>
        Promise.resolve().then(() => answer(document, variables)),
    );

const asRequest = (request: Request | jest.Mock): PerformanceFeeGraphRequest =>
    request as unknown as PerformanceFeeGraphRequest;

const fetchWith = (
    request: Request | jest.Mock,
): ReturnType<typeof fetchPerformanceFeeSchedule> =>
    fetchPerformanceFeeSchedule(asRequest(request));

const quiet = (): void => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
};

describe('fetchPerformanceFeeSchedule', () => {
    it('reads the base fee, _meta and every scope; lowercases addresses; parses percents', async () => {
        const request = graphOf(() =>
            firstPage({
                global: [row('GLOBAL', null, 130, '12.5')],
                pool: [row('POOL', POOL.toUpperCase().replace('0X', '0x'), 121, '17')],
                tranche: [
                    row('TRANCHE', JUNIOR, 121, '20'),
                    row('TRANCHE', SENIOR, 121, '0', false),
                ],
            }),
        );
        const schedule = await fetchWith(request);
        expect(schedule).toEqual({
            baseFeePercent: 10,
            baseFeeKnown: true,
            global: [{ startEpoch: 130, feePercent: 12.5 }],
            pool: [
                { address: POOL, startEpoch: 121, feePercent: 17, isFeeSet: true },
            ],
            tranche: [
                { address: JUNIOR, startEpoch: 121, feePercent: 20, isFeeSet: true },
                { address: SENIOR, startEpoch: 121, feePercent: 0, isFeeSet: false },
            ],
            asOfBlock: META_DEFAULT.number,
            asOfTimestamp: META_DEFAULT.timestamp,
        });
        expect(request).toHaveBeenCalledTimes(1);
        expect(request.mock.calls[0][0]).toBe(performanceFeeScheduleQuery);
        expect(request.mock.calls[0][1]).toEqual({ first: PERFORMANCE_FEE_PAGE_SIZE });
    });

    it('a missing _meta leaves asOfBlock / asOfTimestamp undefined', async () => {
        const schedule = await fetchWith(graphOf(() => firstPage({ meta: null })));
        expect(schedule.asOfBlock).toBeUndefined();
        expect(schedule.asOfTimestamp).toBeUndefined();
    });

    it('pages full Pool AND Tranche lists by id until a short page — never truncates', async () => {
        const many = (scope: 'POOL' | 'TRANCHE', n: number): Row[] =>
            Array.from({ length: n }, (_, i) =>
                row(scope, `0x${(i + 1).toString(16).padStart(40, '0')}`, 121, '15'),
            ).sort((a, b) => (a.id < b.id ? -1 : 1));
        const pools = many('POOL', PERFORMANCE_FEE_PAGE_SIZE * 2 + 1);
        const tranches = many('TRANCHE', PERFORMANCE_FEE_PAGE_SIZE + 3);
        const request = graphOf((document, variables) => {
            if (document === performanceFeeScheduleQuery) {
                return firstPage({
                    pool: pools.slice(0, PERFORMANCE_FEE_PAGE_SIZE),
                    tranche: tranches.slice(0, PERFORMANCE_FEE_PAGE_SIZE),
                });
            }
            if (document === performanceFeeCheckpointsPageQuery) {
                const list = variables.scope === 'Pool' ? pools : tranches;
                const after = String(variables.after);
                return {
                    performanceFeeCheckpoints: list
                        .filter((r) => r.id > after)
                        .slice(0, Number(variables.first)),
                };
            }
            throw new Error('unexpected query');
        });
        const schedule = await fetchWith(request);
        expect(schedule.pool).toHaveLength(PERFORMANCE_FEE_PAGE_SIZE * 2 + 1);
        expect(schedule.tranche).toHaveLength(PERFORMANCE_FEE_PAGE_SIZE + 3);
        // First page, two more Pool pages, one more Tranche page.
        expect(request).toHaveBeenCalledTimes(4);
        const pages = request.mock.calls
            .filter(([document]) => document === performanceFeeCheckpointsPageQuery)
            .map(([, variables]) => [variables.scope, variables.after, variables.block]);
        expect(pages).toEqual(
            expect.arrayContaining([
                // Every page pinned to the first page's block.
                ['Pool', pools[PERFORMANCE_FEE_PAGE_SIZE - 1].id, META_DEFAULT.number],
                ['Pool', pools[PERFORMANCE_FEE_PAGE_SIZE * 2 - 1].id, META_DEFAULT.number],
                ['Tranche', tranches[PERFORMANCE_FEE_PAGE_SIZE - 1].id, META_DEFAULT.number],
            ]),
        );
    });

    it('an unknown base fee is carried as unknown, never as 0', async () => {
        const schedule = await fetchWith(
            graphOf(() =>
                firstPage({
                    systemVariables: {
                        basePerformanceFee: '0',
                        basePerformanceFeeKnown: false,
                    },
                }),
            ),
        );
        expect(schedule.baseFeeKnown).toBe(false);
        const missing = await fetchWith(
            graphOf(() => firstPage({ systemVariables: null })),
        );
        expect(missing.baseFeeKnown).toBe(false);
        expect(missing.baseFeePercent).toBeNaN();
    });

    it('rejects when the read fails — no fallback to the global field', async () => {
        const request = jest.fn(() =>
            Promise.reject(new Error('Type `Query` has no field `performanceFeeCheckpoints`')),
        );
        await expect(fetchWith(request)).rejects.toThrow(
            'performanceFeeCheckpoints',
        );
    });
});

describe('fetchCurrentPerformanceFeeSchedule — never rejects; unknown when unreadable or stale', () => {
    beforeEach(quiet);
    afterEach(() => jest.restoreAllMocks());

    const at = (timestamp: number | null): Request =>
        graphOf(() =>
            firstPage({
                meta: { block: { number: 77, timestamp } },
                tranche: [row('TRANCHE', JUNIOR, 100, '20')],
            }),
        );
    const start = epochStart(120);
    const read = (
        request: Request | jest.Mock,
        options: {
            epochStart?: () => Promise<number>;
            now?: number;
            chainEpoch?: number;
            blockTimestamp?: (n: number) => Promise<number>;
        } = {},
    ): ReturnType<typeof fetchCurrentPerformanceFeeSchedule> =>
        fetchCurrentPerformanceFeeSchedule(asRequest(request), 120, {
            epochStartTimestamp:
                options.epochStart ?? ((): Promise<number> => Promise.resolve(start)),
            chainNow: (): Promise<ChainNow> =>
                Promise.resolve({
                    epoch: options.chainEpoch ?? 120,
                    nowSeconds: options.now ?? start + 60,
                }),
            blockTimestamp: options.blockTimestamp,
        });

    it('the chain in epoch 121 while the caller asks for 120 → not-current-epoch', async () => {
        const schedule = await read(at(start), { chainEpoch: 121 });
        expect(schedule.unknownReason).toBe('not-current-epoch');
    });

    it("the chain's epoch or time unread (NaN) → clock-unavailable", async () => {
        expect((await read(at(start), { chainEpoch: NaN })).unknownReason).toBe(
            'clock-unavailable',
        );
        expect((await read(at(start), { now: NaN })).unknownReason).toBe(
            'clock-unavailable',
        );
    });

    it('the subgraph 31 s ahead of chain now → clock-unavailable; 30 s → known', async () => {
        const now = start + 600;
        expect((await read(at(now + 31), { now })).unknownReason).toBe(
            'clock-unavailable',
        );
        const ok = await read(at(now + 30), { now });
        expect(ok.unknownReason).toBeUndefined();
        expect(ok.nextEpochFeeFresh).toBe(true);
    });

    it('the next-epoch fee: 3600 s old by chain time → fresh; 3601 s → not', async () => {
        const asOf = start + 10;
        const at3600 = await read(at(asOf), { now: asOf + PERFORMANCE_FEE_NEXT_EPOCH_MAX_AGE_SECONDS });
        expect(at3600.nextEpochFeeFresh).toBe(true);
        const at3601 = await read(at(asOf), {
            now: asOf + PERFORMANCE_FEE_NEXT_EPOCH_MAX_AGE_SECONDS + 1,
        });
        expect(at3601.nextEpochFeeFresh).toBe(false);
        expect(at3601.unknownReason).toBeUndefined();
    });

    it('indexed exactly up to the epoch start → the schedule, tagged for the epoch', async () => {
        const schedule = await read(at(start));
        expect(schedule.unknownReason).toBeUndefined();
        expect(schedule.checkedForEpoch).toBe(120);
        expect(schedule.nextEpochFeeFresh).toBe(true);
        expect(schedule.tranche).toHaveLength(1);
    });

    it('1 s before the epoch start → unknown (stale), tagged for the epoch', async () => {
        const schedule = await read(at(start - 1));
        expect(schedule.unknownReason).toBe('stale');
        expect(schedule.checkedForEpoch).toBe(120);
        expect(schedule.tranche).toEqual([]);
    });

    it('older than the next-epoch limit → next-epoch fees marked stale, current kept', async () => {
        const schedule = await read(at(start), {
            now: start + PERFORMANCE_FEE_NEXT_EPOCH_MAX_AGE_SECONDS + 1,
        });
        expect(schedule.unknownReason).toBeUndefined();
        expect(schedule.nextEpochFeeFresh).toBe(false);
    });

    it('a failed schedule read or epoch-start read → unknown (unreadable)', async () => {
        const failed = await read(jest.fn(() => Promise.reject(new Error('down'))));
        expect(failed.unknownReason).toBe('unreadable');
        expect(failed.checkedForEpoch).toBe(120);
        const noStart = await read(at(start + 10), {
            epochStart: () => Promise.reject(new Error('rpc down')),
        });
        expect(noStart.unknownReason).toBe('unreadable');
    });

    it('_meta timestamp null → the block time from the chain', async () => {
        const blockTimestamp = jest.fn(() => Promise.resolve(start + 5));
        const schedule = await read(at(null), { blockTimestamp });
        expect(blockTimestamp).toHaveBeenCalledWith(77);
        expect(schedule.asOfTimestamp).toBe(start + 5);
        expect(schedule.unknownReason).toBeUndefined();
    });

    it('_meta timestamp null and the chain read fails → unknown (unreadable)', async () => {
        const schedule = await read(at(null), {
            blockTimestamp: () => Promise.reject(new Error('rpc down')),
        });
        expect(schedule.unknownReason).toBe('unreadable');
    });

    it('_meta timestamp null and no chain reader, or no _meta at all → unknown (stale)', async () => {
        expect((await read(at(null))).unknownReason).toBe('stale');
        const noMeta = await read(graphOf(() => firstPage({ meta: null })));
        expect(noMeta.unknownReason).toBe('stale');
    });
});

// ---------------------------------------------------------------------------
// getPoolOverview / getPoolTranches: every tranche carries its own fee.
// ---------------------------------------------------------------------------

const TRANCHES = [JUNIOR, MEZZ, SENIOR];

function lendingPool(): unknown {
    return {
        id: POOL,
        totalUserInterestAmount: '0',
        totalLossAmount: '0',
        name: 'Synthetic Pool',
        balance: '3000',
        firstLostCapital: '0',
        isStopped: false,
        pendingPool: {
            id: POOL,
            totalPendingDepositAmounts: ['0', '0', '0'],
            totalPendingDepositsAmount: '0',
            totalPendingWithdrawalShares: ['0', '0', '0'],
        },
        tranches: TRANCHES.map((id, i) => ({
            balance: '1000',
            id,
            totalInterestAmount: '0',
            orderId: String(i),
            lendingPool: { id: POOL },
        })),
        configuration: {
            desiredDrawAmount: '30000',
            tranchesConfig: TRANCHES.map((id) => ({
                id,
                desiredRatio: '33',
                interestRate: '0.0027',
                minDepositAmount: '1',
                maxDepositAmount: '100000',
                lendingPoolTrancheInterestRateUpdates: [],
                lendingPoolTrancheFixedTermConfigs: [],
            })),
            lendingPoolWithdrawalConfig: { requestEpochsInAdvance: '1' },
        },
    };
}

/** The same first page, with `_meta` one minute behind `chainNow`. */
function atChainNow(page: unknown): unknown {
    return {
        ...(page as Record<string, unknown>),
        _meta: { block: { number: META_DEFAULT.number, timestamp: chainNow - 60 } },
    };
}

/** Epoch 120 is current; a 20 / 17 / 15 schedule starts at 121. */
const SCHEDULE_PENDING = firstPage({
    pool: [row('POOL', POOL, 121, '17')],
    tranche: [row('TRANCHE', JUNIOR, 121, '20'), row('TRANCHE', SENIOR, 121, '15')],
});

const epochStartReads = jest.fn((epoch: number): Promise<BigNumber> =>
    Promise.resolve(BigNumber.from(epochStart(Number(epoch)))),
);
/** `SystemVariables.currentEpochNumber()`: the chain's epoch at `chainNow`. */
const chainEpochReads = jest.fn(
    (): Promise<BigNumber> => Promise.resolve(BigNumber.from(chainEpoch())),
);
const blockReads = jest.fn((block: number | string) =>
    Promise.resolve(
        block === 'latest'
            ? { number: 9999, timestamp: chainNow }
            : { number: block, timestamp: META_DEFAULT.timestamp },
    ),
);

function service(answer: (document: string) => unknown): {
    data: DataService;
    request: Request;
} {
    const data = new DataService(
        new SdkConfig({
            subgraphUrl: 'https://example.invalid/subgraph',
            contracts: CHAIN_CONFIGS.base.contracts,
            UNUSED_LENDING_POOL_IDS: [''],
        }),
        new providers.StaticJsonRpcProvider('https://example.invalid/rpc', 8453),
    );
    const request = graphOf((document) => answer(document));
    const internals = data as unknown as {
        _graph: unknown;
        _systemVariablesAbi: unknown;
        _provider: unknown;
        _chainReadTimeoutMs: unknown;
        _subgraphTimeoutMs: unknown;
        getOffChainTvl: unknown;
    };
    internals._graph = { request };
    internals._systemVariablesAbi = {
        epochStartTimestamp: epochStartReads,
        currentEpochNumber: chainEpochReads,
    };
    internals._provider = { getBlock: blockReads };
    // Short, so the hanging-RPC test finishes quickly.
    internals._chainReadTimeoutMs = 50;
    internals._subgraphTimeoutMs = 50;
    internals.getOffChainTvl = (): Promise<Map<string, string>> =>
        Promise.resolve(new Map());
    return { data, request };
}

const overviewAnswer =
    (schedule: unknown) =>
    (document: string): unknown => {
        if (document === performanceFeeScheduleQuery) {
            if (schedule instanceof Error) throw schedule;
            return schedule;
        }
        if (document.includes('getAllPoolOverview')) {
            return { lendingPools: [lendingPool()] };
        }
        throw new Error('unexpected query');
    };

const feesOf = (
    tranches: { performanceFeePercent: number; nextEpochPerformanceFeePercent: number }[],
): number[][] =>
    tranches.map((t) => [t.performanceFeePercent, t.nextEpochPerformanceFeePercent]);

describe('DataService — tranche performance fees', () => {
    beforeEach(quiet);
    afterEach(() => jest.restoreAllMocks());

    it('getPoolOverview: each tranche carries its fee now and next epoch, from ONE schedule read', async () => {
        const { data, request } = service(overviewAnswer(SCHEDULE_PENDING));
        const [pool] = await data.getPoolOverview('120');
        expect(
            pool.tranches.map((t) => [
                t.name,
                t.performanceFeePercent,
                t.nextEpochPerformanceFeePercent,
            ]),
        ).toEqual([
            ['Junior', 10, 20],
            ['Mezzanine', 10, 17],
            ['Senior', 10, 15],
        ]);
        const scheduleReads = request.mock.calls.filter(
            ([document]) => document === performanceFeeScheduleQuery,
        );
        expect(scheduleReads).toHaveLength(1);
    });

    it('getPoolOverview: in the epoch the change starts, current and next agree', async () => {
        chainNow = epochStart(121) + 3 * 86_400;
        const { data } = service(overviewAnswer(atChainNow(SCHEDULE_PENDING)));
        const [pool] = await data.getPoolOverview('121');
        expect(feesOf(pool.tranches)).toEqual([
            [20, 20],
            [17, 17],
            [15, 15],
        ]);
        // Existing fields untouched: still the gross rate.
        expect(pool.tranches[0].apy).toBe(pool.tranches[2].apy);
    });

    it('getPoolOverview: a non-integer fee passes through end to end', async () => {
        const { data } = service(
            overviewAnswer(firstPage({ tranche: [row('TRANCHE', MEZZ, 100, '16.9')] })),
        );
        const [pool] = await data.getPoolOverview('120');
        expect(pool.tranches[1].performanceFeePercent).toBe(16.9);
        expect(pool.tranches[1].nextEpochPerformanceFeePercent).toBe(16.9);
    });

    it('getPoolOverview: a FAILED schedule read leaves the pools and makes every fee NaN', async () => {
        const { data } = service(overviewAnswer(new Error('no field performanceFeeCheckpoints')));
        const [pool] = await data.getPoolOverview('120');
        expect(pool.tranches).toHaveLength(3);
        for (const t of pool.tranches) {
            expect(t.performanceFeePercent).toBeNaN();
            expect(t.nextEpochPerformanceFeePercent).toBeNaN();
        }
    });

    it('getPoolOverview: a STALE subgraph (1 s behind the epoch start) makes every fee NaN', async () => {
        const stale = firstPage({
            meta: {
                block: {
                    number: 1,
                    timestamp: epochStart(120) - 1,
                },
            },
        });
        const { data } = service(overviewAnswer(stale));
        const [pool] = await data.getPoolOverview('120');
        for (const t of pool.tranches) expect(t.performanceFeePercent).toBeNaN();
    });

    it('getPoolOverview uses a schedule passed in and reads none of its own', async () => {
        const { data, request } = service(overviewAnswer(SCHEDULE_PENDING));
        const schedule = await data.getCurrentPerformanceFeeSchedule('120');
        request.mockClear();
        const [pool] = await data.getPoolOverview('120', undefined, schedule);
        expect(feesOf(pool.tranches)[0]).toEqual([10, 20]);
        expect(
            request.mock.calls.filter(([d]) => d === performanceFeeScheduleQuery),
        ).toHaveLength(0);
    });

    it('getPoolOverview: a schedule checked for epoch E, passed for E + 1 → every fee NaN', async () => {
        const { data } = service(overviewAnswer(SCHEDULE_PENDING));
        const forE = await data.getCurrentPerformanceFeeSchedule('120');
        const [pool] = await data.getPoolOverview('121', undefined, forE);
        for (const t of pool.tranches) {
            expect(t.performanceFeePercent).toBeNaN();
            expect(t.nextEpochPerformanceFeePercent).toBeNaN();
        }
    });

    it('getPoolOverview: a raw (untagged) getPerformanceFeeSchedule() result → every fee NaN', async () => {
        const { data } = service(overviewAnswer(SCHEDULE_PENDING));
        const raw = await data.getPerformanceFeeSchedule();
        const [pool] = await data.getPoolOverview('120', undefined, raw);
        for (const t of pool.tranches) expect(t.performanceFeePercent).toBeNaN();
    });

    it('getPoolOverview: an old schedule keeps the current fee and makes the next one NaN', async () => {
        // An hour and a second after the subgraph's block, by chain time.
        chainNow = META_DEFAULT.timestamp + PERFORMANCE_FEE_NEXT_EPOCH_MAX_AGE_SECONDS + 1;
        const { data } = service(overviewAnswer(SCHEDULE_PENDING));
        const [pool] = await data.getPoolOverview('120');
        expect(pool.tranches[0].performanceFeePercent).toBe(10);
        expect(pool.tranches[0].nextEpochPerformanceFeePercent).toBeNaN();
    });

    it('getPoolOverview: _meta timestamp null → the block time from the provider; its failure → NaN', async () => {
        const nullTimestamp = firstPage({
            meta: { block: { number: 4242, timestamp: null } },
            tranche: [row('TRANCHE', JUNIOR, 100, '20')],
        });
        const { data } = service(overviewAnswer(nullTimestamp));
        blockReads.mockClear();
        const [pool] = await data.getPoolOverview('120');
        expect(blockReads).toHaveBeenCalledWith(4242);
        expect(pool.tranches[0].performanceFeePercent).toBe(20);

        blockReads.mockImplementationOnce(() => Promise.reject(new Error('rpc down')));
        const [again] = await data.getPoolOverview('120');
        expect(again.tranches[0].performanceFeePercent).toBeNaN();
    });

    it('the epoch start is read once per epoch per instance, and a failed read is retried', async () => {
        const { data } = service(overviewAnswer(SCHEDULE_PENDING));
        epochStartReads.mockClear();
        epochStartReads.mockImplementationOnce(() => Promise.reject(new Error('rpc down')));
        const [first] = await data.getPoolOverview('120');
        expect(first.tranches[0].performanceFeePercent).toBeNaN();
        await data.getPoolOverview('120');
        await data.getPoolOverview('120');
        await data.getPoolTranches('120').catch(() => undefined);
        // One failed read, then ONE successful read kept for the epoch.
        expect(epochStartReads).toHaveBeenCalledTimes(2);
    });

    it('getPerformanceFeeSchedule and resolveTranchePerformanceFeeRaw still REJECT on a failed read', async () => {
        const { data } = service(overviewAnswer(new Error('down')));
        await expect(data.getPerformanceFeeSchedule()).rejects.toThrow('down');
        await expect(data.resolveTranchePerformanceFeeRaw(POOL, MEZZ, 120)).rejects.toThrow('down');
    });

    it('resolveTranchePerformanceFeeRaw: a raw lookup of one tranche for any epoch', async () => {
        const { data } = service(overviewAnswer(SCHEDULE_PENDING));
        await expect(data.resolveTranchePerformanceFeeRaw(POOL, MEZZ, '120')).resolves.toBe(10);
        await expect(data.resolveTranchePerformanceFeeRaw(POOL, MEZZ, 121)).resolves.toBe(17);
        await expect(
            data.resolveTranchePerformanceFeeRaw(POOL, JUNIOR.toUpperCase(), 121),
        ).resolves.toBe(20);
    });

    const tranchesAnswer =
        (schedule: unknown) =>
        (document: string): unknown => {
            if (document === performanceFeeScheduleQuery) {
                if (schedule instanceof Error) throw schedule;
                return schedule;
            }
            if (document.includes('getAllTrancheConfigurations')) {
                return {
                    lendingPoolTrancheConfigurations: TRANCHES.map((id) => ({
                        id,
                        interestRate: '0.0027',
                        minDepositAmount: '1',
                        maxDepositAmount: '100000',
                        lendingPoolTrancheInterestRateUpdates: [],
                    })),
                };
            }
            if (document.includes('getAllTranches')) {
                return {
                    lendingPoolTranches: TRANCHES.map((id, i) => ({
                        id,
                        orderId: String(i),
                        balance: '1000',
                        totalInterestAmount: '0',
                        lendingPool: { id: POOL },
                    })),
                };
            }
            throw new Error('unexpected query');
        };

    it('getPoolTranches: each tranche carries its own fee', async () => {
        const { data } = service(tranchesAnswer(SCHEDULE_PENDING));
        expect(feesOf(await data.getPoolTranches('120'))).toEqual([
            [10, 20],
            [10, 17],
            [10, 15],
        ]);
    });

    it('getPoolTranches: a failed schedule read keeps the tranches, fees NaN', async () => {
        const { data } = service(tranchesAnswer(new Error('down')));
        const tranches = await data.getPoolTranches('120');
        expect(tranches).toHaveLength(3);
        for (const t of tranches) expect(t.performanceFeePercent).toBeNaN();
    });
});

describe('kasu.strategies.getTranchePerformanceFee — current vs next across a boundary', () => {
    beforeEach(quiet);
    afterEach(() => jest.restoreAllMocks());

    const facade = (
        schedule: unknown,
        currentEpoch: string,
    ): StrategiesFacade => {
        const { data } = service(overviewAnswer(schedule));
        const lending = {
            getCurrentEpoch: (): Promise<string> => Promise.resolve(currentEpoch),
        } as unknown as UserLending;
        return new StrategiesFacade(data, lending);
    };

    it('before the change: 10 now, 20 next; once it starts: 20 and 20', async () => {
        await expect(
            facade(SCHEDULE_PENDING, '120').getTranchePerformanceFee(POOL, JUNIOR),
        ).resolves.toEqual({ epoch: 120, currentPercent: 10, nextPercent: 20 });
        chainNow = epochStart(121) + 3 * 86_400;
        await expect(
            facade(atChainNow(SCHEDULE_PENDING), '121').getTranchePerformanceFee(POOL, JUNIOR),
        ).resolves.toEqual({ epoch: 121, currentPercent: 20, nextPercent: 20 });
    });

    it('a stale subgraph → both NaN; a failed read → rejects', async () => {
        const stale = firstPage({
            meta: { block: { number: 1, timestamp: epochStart(119) } },
            tranche: [row('TRANCHE', JUNIOR, 121, '20')],
        });
        const fee = await facade(stale, '120').getTranchePerformanceFee(POOL, JUNIOR);
        expect(fee.currentPercent).toBeNaN();
        expect(fee.nextPercent).toBeNaN();
        expect(fee.unknownReason).toBe('stale');
        await expect(
            facade(new Error('down'), '120').getTranchePerformanceFee(POOL, JUNIOR),
        ).rejects.toThrow('down');
    });
});

describe('the chain decides — no clock of our own (DataService)', () => {
    beforeEach(quiet);
    afterEach(() => jest.restoreAllMocks());

    const latestReads = (): number =>
        blockReads.mock.calls.filter(([block]) => block === 'latest').length;

    it('caller epoch E while the chain says E + 1 → not-current-epoch, whatever the device clock says', async () => {
        // The chain is 2 h into epoch 121; the device clock is frozen in 120.
        chainNow = epochStart(121) + 7200;
        jest.spyOn(Date, 'now').mockReturnValue((epochStart(120) + 3600) * 1000);
        const { data } = service(overviewAnswer(atChainNow(SCHEDULE_PENDING)));
        const [pool] = await data.getPoolOverview('120');
        for (const t of pool.tranches) expect(t.performanceFeePercent).toBeNaN();
        expect((await data.getCurrentPerformanceFeeSchedule('120')).unknownReason).toBe(
            'not-current-epoch',
        );
    });

    it.each([
        ['frozen', 0],
        ['6 h behind', -6 * 3600_000],
        ['6 h ahead', 6 * 3600_000],
    ])('a device clock %s changes nothing', async (_label, shiftMs) => {
        jest.spyOn(Date, 'now').mockReturnValue(DEFAULT_NOW * 1000 + shiftMs);
        const { data } = service(overviewAnswer(SCHEDULE_PENDING));
        const [pool] = await data.getPoolOverview('120');
        expect(feesOf(pool.tranches)).toEqual([
            [10, 20],
            [10, 17],
            [10, 15],
        ]);
    });

    it('the chain read rejects → data returned, every fee NaN, clock-unavailable', async () => {
        const { data } = service(overviewAnswer(SCHEDULE_PENDING));
        chainEpochReads.mockImplementationOnce(() => Promise.reject(new Error('rpc down')));
        const [pool] = await data.getPoolOverview('120');
        expect(pool.tranches).toHaveLength(3);
        for (const t of pool.tranches) expect(t.performanceFeePercent).toBeNaN();
        blockReads.mockImplementationOnce(() => Promise.reject(new Error('rpc down')));
        expect((await data.getCurrentPerformanceFeeSchedule('120')).unknownReason).toBe(
            'clock-unavailable',
        );
    });

    it('the chain read hangs past the timeout → data returned, fees NaN, no hang', async () => {
        const { data } = service(overviewAnswer(SCHEDULE_PENDING));
        blockReads.mockImplementationOnce(
            () => new Promise<never>(() => undefined),
        );
        const [pool] = await data.getPoolOverview('120');
        expect(pool.tranches).toHaveLength(3);
        for (const t of pool.tranches) expect(t.performanceFeePercent).toBeNaN();
    });

    it('ONE chain round trip per read: one currentEpochNumber, one latest block', async () => {
        const { data } = service(overviewAnswer(SCHEDULE_PENDING));
        chainEpochReads.mockClear();
        blockReads.mockClear();
        await data.getPoolOverview('120');
        expect(chainEpochReads).toHaveBeenCalledTimes(1);
        expect(latestReads()).toBe(1);
    });

    it('the facade reads ask the chain once — the epoch and the fee check share it', async () => {
        const { data } = service(overviewAnswer(SCHEDULE_PENDING));
        const getCurrentEpoch = jest.fn();
        const facade = new StrategiesFacade(data, {
            getCurrentEpoch,
        } as unknown as UserLending);
        chainEpochReads.mockClear();
        blockReads.mockClear();
        const strategies = await facade.getAll();
        expect(strategies[0].tranches[0].performanceFeePercent).toBe(10);
        expect(chainEpochReads).toHaveBeenCalledTimes(1);
        expect(latestReads()).toBe(1);
        expect(getCurrentEpoch).not.toHaveBeenCalled();

        chainEpochReads.mockClear();
        blockReads.mockClear();
        await facade.getTranchePerformanceFee(POOL, JUNIOR);
        expect(chainEpochReads).toHaveBeenCalledTimes(1);
        expect(latestReads()).toBe(1);
        expect(getCurrentEpoch).not.toHaveBeenCalled();
    });
});

describe('fees only for the current epoch (DataService)', () => {
    beforeEach(quiet);
    afterEach(() => jest.restoreAllMocks());

    it('epoch 0 passed today → data returned, every fee NaN (not-current-epoch)', async () => {
        const { data } = service(overviewAnswer(SCHEDULE_PENDING));
        const [pool] = await data.getPoolOverview('0');
        expect(pool.tranches).toHaveLength(3);
        for (const t of pool.tranches) {
            expect(t.performanceFeePercent).toBeNaN();
            expect(t.nextEpochPerformanceFeePercent).toBeNaN();
        }
        expect((await data.getCurrentPerformanceFeeSchedule('0')).unknownReason).toBe(
            'not-current-epoch',
        );
    });

    it('a future epoch → every fee NaN; the current epoch → known', async () => {
        const { data } = service(overviewAnswer(SCHEDULE_PENDING));
        const [future] = await data.getPoolOverview('125');
        expect(future.tranches[0].performanceFeePercent).toBeNaN();
        const [current] = await data.getPoolOverview('120');
        expect(current.tranches[0].performanceFeePercent).toBe(10);
    });
});

describe('a subgraph that never answers the schedule read (20 s in production, 50 ms here)', () => {
    beforeEach(quiet);
    afterEach(() => jest.restoreAllMocks());

    /** The schedule request never settles; every other query answers. */
    const hangingSchedule = (document: string): unknown => {
        if (document === performanceFeeScheduleQuery) {
            return new Promise<never>(() => undefined);
        }
        return overviewAnswer(SCHEDULE_PENDING)(document);
    };

    it('getPoolOverview returns its data with every fee NaN (unreadable)', async () => {
        const { data } = service(hangingSchedule);
        const [pool] = await data.getPoolOverview('120');
        expect(pool.tranches).toHaveLength(3);
        for (const t of pool.tranches) {
            expect(t.performanceFeePercent).toBeNaN();
            expect(t.nextEpochPerformanceFeePercent).toBeNaN();
        }
        expect((await data.getCurrentPerformanceFeeSchedule('120')).unknownReason).toBe(
            'unreadable',
        );
    });

    it('the raw schedule read rejects instead of hanging', async () => {
        const { data } = service(hangingSchedule);
        await expect(data.getPerformanceFeeSchedule()).rejects.toThrow('no answer within');
    });

    it('kasu.strategies.getTranchePerformanceFee does not hang (it rejects)', async () => {
        const { data } = service(hangingSchedule);
        const facade = new StrategiesFacade(data, {
            getCurrentEpoch: jest.fn(),
        } as unknown as UserLending);
        await expect(facade.getTranchePerformanceFee(POOL, JUNIOR)).rejects.toThrow(
            'no answer within',
        );
    });
});
