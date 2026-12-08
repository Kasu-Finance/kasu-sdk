import { gql } from 'graphql-request';

import {
    checkPerformanceFeeSchedule,
    GlobalPerformanceFeeCheckpoint,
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

/**
 * Every following page of one scope, after the last id read, PINNED to the
 * first page's block (`_meta.block.number`), so the pages describe one state.
 */
export const performanceFeeCheckpointsPageQuery = gql`
    query getPerformanceFeeCheckpointsPage(
        $first: Int!
        $scope: PerformanceFeeScope!
        $after: String!
        $block: Int!
    ) {
        performanceFeeCheckpoints(
            first: $first
            block: { number: $block }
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
    block: number | undefined,
): Promise<CheckpointRow[]> {
    const all = [...rows];
    let page = rows;
    while (page.length >= PERFORMANCE_FEE_PAGE_SIZE) {
        if (block === undefined) {
            throw new Error(
                'performance fee schedule: more than one page and no _meta block to pin the pages to',
            );
        }
        const after = page[page.length - 1].id;
        const result = await request<{
            performanceFeeCheckpoints: CheckpointRow[];
        }>(performanceFeeCheckpointsPageQuery, {
            first: PERFORMANCE_FEE_PAGE_SIZE,
            scope,
            after,
            block,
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

/** What the schedule read needs besides the subgraph. */
export interface PerformanceFeeReadOptions {
    /**
     * Unix SECONDS of a block, from the chain (`provider.getBlock`): used
     * only when the subgraph reports `_meta.block.timestamp` as `null`.
     * Without it, such a schedule has no `asOfTimestamp`.
     */
    blockTimestamp?: (blockNumber: number) => Promise<number>;
}

/**
 * The deployment's whole fee schedule, UNCHECKED (no epoch tag): resolve
 * from it directly, or check it with `checkPerformanceFeeSchedule`. Rejects
 * when a request fails — there is no fallback to the old global
 * `performanceFee`, which can be a fee not charged yet and ignores
 * overrides — and when the subgraph's `_meta` timestamp is `null` and the
 * block's time cannot be read from the chain.
 */
export async function fetchPerformanceFeeSchedule(
    request: PerformanceFeeGraphRequest,
    options: PerformanceFeeReadOptions = {},
): Promise<PerformanceFeeSchedule> {
    const first = await request<FirstPageResult>(performanceFeeScheduleQuery, {
        first: PERFORMANCE_FEE_PAGE_SIZE,
    });
    const asOfBlock = safeInteger(first._meta?.block?.number);
    let asOfTimestamp = safeInteger(first._meta?.block?.timestamp);
    const [globalRows, poolRows, trancheRows, chainTimestamp] =
        await Promise.all([
            readRest(request, 'Global', first.global, asOfBlock),
            readRest(request, 'Pool', first.pool, asOfBlock),
            readRest(request, 'Tranche', first.tranche, asOfBlock),
            asOfTimestamp === undefined &&
            asOfBlock !== undefined &&
            options.blockTimestamp
                ? options.blockTimestamp(asOfBlock)
                : Promise.resolve(undefined),
        ]);
    if (asOfTimestamp === undefined) asOfTimestamp = safeInteger(chainTimestamp);
    const base = first.systemVariables;
    const schedule: PerformanceFeeSchedule = {
        baseFeePercent: base ? feeOf(base.basePerformanceFee) : NaN,
        baseFeeKnown: base?.basePerformanceFeeKnown === true,
        global: globalRows.map(global),
        pool: poolRows.map(scoped),
        tranche: trancheRows.map(scoped),
    };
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
 * The schedule CHECKED for `currentEpoch` (`checkPerformanceFeeSchedule`):
 * tagged `checkedForEpoch`, the next-epoch fees marked stale when older than
 * `PERFORMANCE_FEE_NEXT_EPOCH_MAX_AGE_SECONDS`, unknown (`not-current-epoch`)
 * when `currentEpoch` is not the current epoch by the clock, and unknown
 * (`stale`) when the subgraph has not indexed up to the epoch start. Rejects
 * when a read fails.
 */
export async function fetchCheckedPerformanceFeeSchedule(
    request: PerformanceFeeGraphRequest,
    currentEpoch: number,
    reads: PerformanceFeeReadOptions & {
        /** `SystemVariables.epochStartTimestamp(currentEpoch)`, unix seconds. */
        epochStartTimestamp: () => Promise<number>;
        /**
         * The clock, unix SECONDS — the services pass a chain-anchored one
         * (`ChainClock`). Never rejects.
         */
        nowSeconds: () => number | Promise<number>;
    },
): Promise<PerformanceFeeSchedule> {
    const [schedule, epochStart, nowSeconds] = await Promise.all([
        fetchPerformanceFeeSchedule(request, reads),
        reads.epochStartTimestamp(),
        reads.nowSeconds(),
    ]);
    const checked = checkPerformanceFeeSchedule(
        schedule,
        currentEpoch,
        epochStart,
        nowSeconds,
    );
    if (checked.unknownReason === 'stale') {
        console.warn(
            'performance fee schedule is behind the current epoch; fees are unknown',
            { asOfTimestamp: schedule.asOfTimestamp, epochStart },
        );
    }
    // 'not-current-epoch' is the caller passing a past, future or sentinel
    // epoch: no warning — the fees are simply not given for it.
    return checked;
}

/**
 * `fetchCheckedPerformanceFeeSchedule` for a read that carries the fee only
 * as a field: NEVER rejects. A failed read gives the unknown schedule
 * (`unreadable`, tagged with the epoch) — every fee `NaN`, never the old
 * global fee — with one warning, and the rest of the read goes on.
 */
export async function fetchCurrentPerformanceFeeSchedule(
    request: PerformanceFeeGraphRequest,
    currentEpoch: number,
    reads: Parameters<typeof fetchCheckedPerformanceFeeSchedule>[2],
): Promise<PerformanceFeeSchedule> {
    try {
        return await fetchCheckedPerformanceFeeSchedule(
            request,
            currentEpoch,
            reads,
        );
    } catch (error) {
        console.warn(
            'performance fee schedule could not be read; fees are unknown',
            error,
        );
        return unknownPerformanceFeeSchedule('unreadable', currentEpoch);
    }
}
