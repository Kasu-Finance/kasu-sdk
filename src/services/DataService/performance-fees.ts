import { gql } from 'graphql-request';

import {
    GlobalPerformanceFeeCheckpoint,
    isScheduleCurrentFor,
    PerformanceFeeSchedule,
    ScopedPerformanceFeeCheckpoint,
    unknownPerformanceFeeSchedule,
} from '../../domain/performance-fee';

/**
 * Reads the performance-fee schedule from the subgraph (kasu-base v1.0.15,
 * kasu-xdc v1.0.2, kasu-xdc-usdc v1.0.2 and later — the 2026-11 schema).
 *
 * Checkpoints are loaded at TOP LEVEL by `scope`, never through
 * `lendingPool.performanceFeeCheckpoints` / `lendingPoolTranche.…`: the
 * contract keys an override by address alone, and a checkpoint whose address
 * was not an indexed pool or tranche when it was written is stored without a
 * link — yet the contract still applies it. Every checkpoint of a scope is
 * read, linked or not, so no address list is needed.
 *
 * Each list is read in pages of `PERFORMANCE_FEE_PAGE_SIZE`, ordered by id,
 * until a page comes back short: nothing is ever silently cut.
 */

/** The subgraph's page limit. */
export const PERFORMANCE_FEE_PAGE_SIZE = 1000;

/** The request function this module needs: `GraphQLClient.request`. */
export type PerformanceFeeGraphRequest = <T>(
    document: string,
    variables: Record<string, unknown>,
) => Promise<T>;

type Scope = 'Global' | 'Pool' | 'Tranche';

interface CheckpointRow {
    id: string;
    address: string | null;
    fee: string;
    isFeeSet: boolean;
    startEpoch: string;
}

interface SystemVariablesRow {
    basePerformanceFee: string;
    basePerformanceFeeKnown: boolean;
}

const CHECKPOINT_FIELDS = 'id address fee isFeeSet startEpoch';

/** The first request: the base fee and the first page of every scope. */
export const performanceFeeScheduleQuery = gql`
    query getPerformanceFeeSchedule($first: Int!) {
        _meta {
            block {
                number
                timestamp
            }
        }
        systemVariables(id: "SYSTEM_VARIABLES") {
            basePerformanceFee
            basePerformanceFeeKnown
        }
        global: performanceFeeCheckpoints(
            first: $first
            where: { scope: Global }
            orderBy: id
            orderDirection: asc
        ) {
            ${CHECKPOINT_FIELDS}
        }
        pool: performanceFeeCheckpoints(
            first: $first
            where: { scope: Pool }
            orderBy: id
            orderDirection: asc
        ) {
            ${CHECKPOINT_FIELDS}
        }
        tranche: performanceFeeCheckpoints(
            first: $first
            where: { scope: Tranche }
            orderBy: id
            orderDirection: asc
        ) {
            ${CHECKPOINT_FIELDS}
        }
    }
`;

/** Every following page of one scope, after the last id read. */
export const performanceFeeCheckpointsPageQuery = gql`
    query getPerformanceFeeCheckpointsPage(
        $first: Int!
        $scope: PerformanceFeeScope!
        $after: String!
    ) {
        performanceFeeCheckpoints(
            first: $first
            where: { scope: $scope, id_gt: $after }
            orderBy: id
            orderDirection: asc
        ) {
            ${CHECKPOINT_FIELDS}
        }
    }
`;

interface FirstPageResult {
    _meta?: {
        block?: {
            number?: number | string | null;
            timestamp?: number | string | null;
        } | null;
    } | null;
    systemVariables: SystemVariablesRow | null;
    global: CheckpointRow[];
    pool: CheckpointRow[];
    tranche: CheckpointRow[];
}

/** Rows after `rows`, while the last page read came back full. */
async function readRest(
    request: PerformanceFeeGraphRequest,
    scope: Scope,
    rows: CheckpointRow[],
): Promise<CheckpointRow[]> {
    const all = [...rows];
    let page = rows;
    while (page.length >= PERFORMANCE_FEE_PAGE_SIZE) {
        const after = page[page.length - 1].id;
        const result = await request<{
            performanceFeeCheckpoints: CheckpointRow[];
        }>(performanceFeeCheckpointsPageQuery, {
            first: PERFORMANCE_FEE_PAGE_SIZE,
            scope,
            after,
        });
        page = result.performanceFeeCheckpoints;
        all.push(...page);
    }
    return all;
}

function epochOf(row: CheckpointRow): number {
    const epoch = Number(row.startEpoch);
    if (!Number.isSafeInteger(epoch) || epoch < 0) {
        throw new Error(
            `performance fee checkpoint ${row.id}: unreadable startEpoch ${row.startEpoch}`,
        );
    }
    return epoch;
}

/** A fee the subgraph wrote as a decimal string; unreadable → `NaN`. */
function feeOf(raw: string): number {
    if (typeof raw !== 'string' || raw.trim() === '') return NaN;
    return Number(raw);
}

function scoped(row: CheckpointRow): ScopedPerformanceFeeCheckpoint {
    if (!row.address) {
        throw new Error(
            `performance fee checkpoint ${row.id}: an override without an address`,
        );
    }
    return {
        address: row.address.toLowerCase(),
        startEpoch: epochOf(row),
        feePercent: feeOf(row.fee),
        isFeeSet: row.isFeeSet,
    };
}

function global(row: CheckpointRow): GlobalPerformanceFeeCheckpoint {
    return { startEpoch: epochOf(row), feePercent: feeOf(row.fee) };
}

/**
 * The deployment's whole fee schedule. Rejects when a request fails —
 * there is no fallback to the old global `performanceFee` field, which can
 * be a fee not charged yet and ignores overrides.
 */
export async function fetchPerformanceFeeSchedule(
    request: PerformanceFeeGraphRequest,
): Promise<PerformanceFeeSchedule> {
    const first = await request<FirstPageResult>(performanceFeeScheduleQuery, {
        first: PERFORMANCE_FEE_PAGE_SIZE,
    });
    const [globalRows, poolRows, trancheRows] = await Promise.all([
        readRest(request, 'Global', first.global),
        readRest(request, 'Pool', first.pool),
        readRest(request, 'Tranche', first.tranche),
    ]);
    const base = first.systemVariables;
    const schedule: PerformanceFeeSchedule = {
        baseFeePercent: base ? feeOf(base.basePerformanceFee) : NaN,
        baseFeeKnown: base?.basePerformanceFeeKnown === true,
        global: globalRows.map(global),
        pool: poolRows.map(scoped),
        tranche: trancheRows.map(scoped),
    };
    const asOfBlock = safeInteger(first._meta?.block?.number);
    const asOfTimestamp = safeInteger(first._meta?.block?.timestamp);
    if (asOfBlock !== undefined) schedule.asOfBlock = asOfBlock;
    if (asOfTimestamp !== undefined) schedule.asOfTimestamp = asOfTimestamp;
    return schedule;
}

function safeInteger(raw: unknown): number | undefined {
    if (raw === null || raw === undefined || raw === '') return undefined;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * The schedule to resolve the CURRENT epoch's fees with, for a read that
 * carries the fee only as a field. NEVER rejects: when the schedule or the
 * epoch start cannot be read, or the subgraph has not indexed up to the
 * start of the current epoch (`isScheduleCurrentFor`), it is the unknown
 * schedule — every fee `NaN`, never the old global fee — and the rest of
 * the read goes on.
 *
 * @param epochStartTimestamp reads `SystemVariables.epochStartTimestamp`
 *   of the current epoch (unix seconds); it runs alongside the schedule.
 */
export async function fetchCurrentPerformanceFeeSchedule(
    request: PerformanceFeeGraphRequest,
    epochStartTimestamp: () => Promise<number>,
): Promise<PerformanceFeeSchedule> {
    try {
        const [schedule, epochStart] = await Promise.all([
            fetchPerformanceFeeSchedule(request),
            epochStartTimestamp(),
        ]);
        if (isScheduleCurrentFor(schedule, epochStart)) return schedule;
        console.warn(
            'performance fee schedule is behind the current epoch; fees are unknown',
            { asOfTimestamp: schedule.asOfTimestamp, epochStart },
        );
    } catch (error) {
        console.warn(
            'performance fee schedule could not be read; fees are unknown',
            error,
        );
    }
    return unknownPerformanceFeeSchedule();
}
