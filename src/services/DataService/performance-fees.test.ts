import { providers } from 'ethers';

import { CHAIN_CONFIGS } from '../../facade/chain-configs';
import { SdkConfig } from '../../sdk-config';

import { DataService } from './data-service';
import {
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
}): unknown {
    return {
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
        Promise.resolve(answer(document, variables)),
    );

const fetchWith = (
    request: Request | jest.Mock,
): ReturnType<typeof fetchPerformanceFeeSchedule> =>
    fetchPerformanceFeeSchedule(
        request as unknown as PerformanceFeeGraphRequest,
    );

describe('fetchPerformanceFeeSchedule', () => {
    it('reads the base fee and every scope, lowercases addresses, parses percents', async () => {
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
        });
        expect(request).toHaveBeenCalledTimes(1);
        expect(request.mock.calls[0][0]).toBe(performanceFeeScheduleQuery);
        expect(request.mock.calls[0][1]).toEqual({ first: PERFORMANCE_FEE_PAGE_SIZE });
    });

    it('pages a full list by id until a short page — never truncates', async () => {
        const many = Array.from({ length: PERFORMANCE_FEE_PAGE_SIZE + 3 }, (_, i) =>
            row(
                'TRANCHE',
                `0x${(i + 1).toString(16).padStart(40, '0')}`,
                121,
                '15',
            ),
        ).sort((a, b) => (a.id < b.id ? -1 : 1));
        const request = graphOf((document, variables) => {
            if (document === performanceFeeScheduleQuery) {
                return firstPage({
                    tranche: many.slice(0, PERFORMANCE_FEE_PAGE_SIZE),
                });
            }
            if (document === performanceFeeCheckpointsPageQuery) {
                expect(variables.scope).toBe('Tranche');
                const after = String(variables.after);
                return {
                    performanceFeeCheckpoints: many
                        .filter((r) => r.id > after)
                        .slice(0, Number(variables.first)),
                };
            }
            throw new Error('unexpected query');
        });
        const schedule = await fetchWith(request);
        expect(schedule.tranche).toHaveLength(PERFORMANCE_FEE_PAGE_SIZE + 3);
        expect(request).toHaveBeenCalledTimes(2);
        expect(request.mock.calls[1][1].after).toBe(
            many[PERFORMANCE_FEE_PAGE_SIZE - 1].id,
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

/** Epoch 120 is current; the owner's 20 / 17 / 15 starts at 121. */
const SCHEDULE_PENDING = firstPage({
    pool: [row('POOL', POOL, 121, '17')],
    tranche: [row('TRANCHE', JUNIOR, 121, '20'), row('TRANCHE', SENIOR, 121, '15')],
});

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
        getOffChainTvl: unknown;
    };
    internals._graph = { request };
    internals.getOffChainTvl = (): Promise<Map<string, string>> =>
        Promise.resolve(new Map());
    return { data, request };
}

describe('DataService — tranche performance fees', () => {
    beforeEach(() =>
        jest.spyOn(console, 'warn').mockImplementation(() => undefined),
    );
    afterEach(() => jest.restoreAllMocks());

    const overviewAnswer =
        (schedule: unknown) =>
        (document: string): unknown => {
            if (document === performanceFeeScheduleQuery) return schedule;
            if (document.includes('getAllPoolOverview')) {
                return { lendingPools: [lendingPool()] };
            }
            throw new Error('unexpected query');
        };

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
        const { data } = service(overviewAnswer(SCHEDULE_PENDING));
        const [pool] = await data.getPoolOverview('121');
        expect(
            pool.tranches.map((t) => [
                t.performanceFeePercent,
                t.nextEpochPerformanceFeePercent,
            ]),
        ).toEqual([
            [20, 20],
            [17, 17],
            [15, 15],
        ]);
        // Existing fields untouched: still the gross rate.
        expect(pool.tranches[0].apy).toBe(pool.tranches[2].apy);
    });

    it('getPoolOverview rejects when the schedule cannot be read', async () => {
        const { data } = service((document) => {
            if (document === performanceFeeScheduleQuery) {
                throw new Error('no field performanceFeeCheckpoints');
            }
            return { lendingPools: [lendingPool()] };
        });
        await expect(data.getPoolOverview('120')).rejects.toThrow(
            'performanceFeeCheckpoints',
        );
    });

    it('getTranchePerformanceFee resolves one tranche for an epoch', async () => {
        const { data } = service(overviewAnswer(SCHEDULE_PENDING));
        await expect(data.getTranchePerformanceFee(POOL, MEZZ, '120')).resolves.toBe(10);
        await expect(data.getTranchePerformanceFee(POOL, MEZZ, 121)).resolves.toBe(17);
        await expect(
            data.getTranchePerformanceFee(POOL, JUNIOR.toUpperCase(), 121),
        ).resolves.toBe(20);
    });

    it('getPoolTranches: each tranche carries its own fee', async () => {
        const { data } = service((document) => {
            if (document === performanceFeeScheduleQuery) return SCHEDULE_PENDING;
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
        });
        const tranches = await data.getPoolTranches('120');
        expect(
            tranches.map((t) => [
                t.performanceFeePercent,
                t.nextEpochPerformanceFeePercent,
            ]),
        ).toEqual([
            [10, 20],
            [10, 17],
            [10, 15],
        ]);
    });
});
