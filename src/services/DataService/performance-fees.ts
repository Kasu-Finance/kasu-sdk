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
    /**
     * How long the whole subgraph read (first request and follow-up pages)
     * may take, milliseconds; `PERFORMANCE_FEE_SUBGRAPH_TIMEOUT_MS` unless
     * given (tests).
     */
    subgraphTimeoutMs?: number;
}

/** How long the whole fee-schedule read may take, milliseconds. */
export const PERFORMANCE_FEE_SUBGRAPH_TIMEOUT_MS = 20_000;

/**
 * The deployment's whole fee schedule, UNCHECKED (no epoch tag): resolve
 * from it directly, or check it with `checkPerformanceFeeSchedule`. Rejects
 * when a request fails — there is no fallback to the old global
 * `performanceFee`, which can be a fee not charged yet and ignores
 * overrides — when the subgraph's `_meta` timestamp is `null` and the
 * block's time cannot be read from the chain, and when the whole read does
 * not finish within `PERFORMANCE_FEE_SUBGRAPH_TIMEOUT_MS`.
 */
export async function fetchPerformanceFeeSchedule(
    request: PerformanceFeeGraphRequest,
    options: PerformanceFeeReadOptions = {},
): Promise<PerformanceFeeSchedule> {
    return await withTimeout(
        readSchedule(request, options),
        options.subgraphTimeoutMs ?? PERFORMANCE_FEE_SUBGRAPH_TIMEOUT_MS,
        'performance fee schedule',
    );
}

async function readSchedule(
    request: PerformanceFeeGraphRequest,
    options: PerformanceFeeReadOptions,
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
 * What the chain says at read time: the epoch it is in
 * (`SystemVariables.currentEpochNumber()`) and its latest block's time.
 * `NaN` for a part that could not be read, or did not answer within the
 * timeout. The fee checks use these two facts and no clock of their own.
 */
export interface ChainNow {
    /** The chain's current epoch; `NaN` when unread. */
    epoch: number;
    /** Unix SECONDS of the latest block; `NaN` when unread. */
    nowSeconds: number;
}

/** How long a chain read for the fee checks may take, milliseconds. */
export const PERFORMANCE_FEE_CHAIN_READ_TIMEOUT_MS = 10_000;

/** `promise`, or a rejection once `ms` have passed — whichever is first. */
export function withTimeout<T>(
    promise: Promise<T>,
    ms: number,
    label: string,
): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
            () => { reject(new Error(`${label}: no answer within ${ms} ms`)); },
            ms,
        );
    });
    return Promise.race([promise, timeout]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
    });
}

function finiteOrNaN(value: unknown): number {
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) && n >= 0 ? n : NaN;
}

/**
 * Reads `ChainNow`: `currentEpochNumber()` and `getBlock('latest')`, in
 * parallel (one round trip; no Multicall3 on XDC, so two calls). NEVER
 * rejects and never hangs past `timeoutMs`: a part that fails is `NaN`.
 */
export async function readChainNow(
    reads: {
        currentEpochNumber: () => Promise<{ toNumber(): number } | number>;
        latestBlockTimestamp: () => Promise<number>;
    },
    timeoutMs: number = PERFORMANCE_FEE_CHAIN_READ_TIMEOUT_MS,
): Promise<ChainNow> {
    const settle = async (
        read: () => Promise<unknown>,
        label: string,
    ): Promise<number> => {
        try {
            const value = await withTimeout(
                Promise.resolve().then(read),
                timeoutMs,
                label,
            );
            if (value !== null && typeof value === 'object') {
                return finiteOrNaN(
                    (value as { toNumber(): number }).toNumber(),
                );
            }
            return finiteOrNaN(value);
        } catch {
            return NaN;
        }
    };
    const [epoch, nowSeconds] = await Promise.all([
        settle(reads.currentEpochNumber, 'currentEpochNumber'),
        settle(reads.latestBlockTimestamp, 'latest block'),
    ]);
    return {
        epoch: Number.isSafeInteger(epoch) ? epoch : NaN,
        nowSeconds,
    };
}

/** What the checked schedule read needs besides the subgraph. */
export interface CheckedPerformanceFeeReads extends PerformanceFeeReadOptions {
    /** `SystemVariables.epochStartTimestamp(currentEpoch)`, unix seconds. */
    epochStartTimestamp: () => Promise<number>;
    /** The chain's epoch and time (`readChainNow`); never rejects. */
    chainNow: () => Promise<ChainNow>;
}

/**
 * The schedule CHECKED for `currentEpoch` against the CHAIN, read at the
 * same time (`checkPerformanceFeeSchedule` with the chain's epoch and
 * latest block time): tagged `checkedForEpoch`; unknown
 * (`not-current-epoch`) when the chain is in another epoch; unknown
 * (`clock-unavailable`) when the chain's epoch or time could not be read;
 * unknown (`stale`) when the subgraph has not indexed up to the epoch start;
 * next-epoch fees stale when older than
 * `PERFORMANCE_FEE_NEXT_EPOCH_MAX_AGE_SECONDS` by chain time.
 *
 * REJECTS when the subgraph or the epoch start cannot be read; a failed
 * chain read (epoch or time) does NOT reject — it gives `clock-unavailable`.
 */
export async function fetchCheckedPerformanceFeeSchedule(
    request: PerformanceFeeGraphRequest,
    currentEpoch: number,
    reads: CheckedPerformanceFeeReads,
): Promise<PerformanceFeeSchedule> {
    const [schedule, epochStart, chain] = await Promise.all([
        fetchPerformanceFeeSchedule(request, reads),
        reads.epochStartTimestamp(),
        reads.chainNow(),
    ]);
    const checked = checkPerformanceFeeSchedule(
        schedule,
        currentEpoch,
        epochStart,
        chain.nowSeconds,
        chain.epoch,
    );
    if (checked.unknownReason === 'stale') {
        console.warn(
            'performance fee schedule is behind the current epoch; fees are unknown',
            { asOfTimestamp: schedule.asOfTimestamp, epochStart },
        );
    } else if (checked.unknownReason === 'clock-unavailable') {
        console.warn(
            "the chain's epoch or time could not be read, or the subgraph is ahead of it; fees are unknown",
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
    reads: CheckedPerformanceFeeReads,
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
