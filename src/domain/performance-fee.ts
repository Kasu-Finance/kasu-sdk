/**
 * The performance fee — Kasu's share of a tranche's GROSS interest — per
 * pool, per tranche and per epoch.
 *
 * Since the 2026-11 contract upgrade `SystemVariables` keeps one
 * append-only checkpoint list per key: the global fee, each pool's override
 * and each tranche's override. Every change starts from a given epoch (the
 * contract always schedules it for `currentEpoch + 1`), and
 * `SystemVariables.performanceFeeForEpoch(pool, tranche, epoch)` resolves
 * tranche override → pool override → global. This module restates that
 * resolution over the checkpoints the subgraph indexes, so every app nets a
 * tranche's rate with the fee THAT tranche is charged.
 *
 * WHICH FEE A FIGURE USES:
 * - held now → `performanceFeePercent`: interest on a balance already lent
 *   (this week's interest, protocol fees, a portfolio) is charged the fee of
 *   the CURRENT epoch (`feePercentOf`).
 * - offered → `nextEpochPerformanceFeePercent`: a forward rate for money not
 *   yet lent (an APY range, an "up to" ceiling, the best tranche) uses the
 *   NEXT epoch's fee (`offerFeePercentOf`), because a deposit made now earns
 *   from the next epoch, and every fee change starts at `current + 1`.
 *
 * Units: every fee is a PERCENTAGE IN 0..100 (`15` = 15%), the unit
 * `netEffectiveApy` and `weeklyInterest` take as `feePercent`. Epochs are the
 * contract's epoch numbers.
 *
 * FAILS CLOSED: a fee that cannot be resolved is `NaN`, never a guessed
 * `10`. A caller renders its "no rate" state for it, exactly as it does for
 * any `NaN` from `netEffectiveApy`.
 *
 * Pure: no network, no clock. The schedule is read by
 * `DataService.getPerformanceFeeSchedule()`; the current epoch is the
 * caller's (`UserLending.getCurrentEpoch()`).
 */

import { SECONDS_PER_WEEK } from './yields';

/**
 * A global fee change: from `startEpoch` on, the global fee is `feePercent`.
 * Global checkpoints are never "cleared" — only overrides are.
 */
export interface GlobalPerformanceFeeCheckpoint {
    /** First epoch whose interest is charged with this fee. */
    startEpoch: number;
    /** Percent, 0..100. */
    feePercent: number;
}

/**
 * A pool or tranche override change: from `startEpoch` on, the override of
 * `address` is `feePercent` — or, when `isFeeSet` is `false`, the override
 * is CLEARED and the fee falls through to the next level (tranche → pool →
 * global).
 */
export interface ScopedPerformanceFeeCheckpoint {
    /** The pool or tranche address the contract keyed the override by. */
    address: string;
    /** First epoch whose interest is charged with this entry. */
    startEpoch: number;
    /**
     * Percent, 0..100. Meaningful only when `isFeeSet`; `isFeeSet` with
     * `feePercent` 0 is a REAL 0% fee.
     */
    feePercent: number;
    /** `false` = the override is cleared from `startEpoch` on. */
    isFeeSet: boolean;
}

/**
 * Everything the resolution needs: the base fee and every checkpoint of the
 * deployment. Build it with `DataService.getPerformanceFeeSchedule()`.
 */
export interface PerformanceFeeSchedule {
    /**
     * The global fee in force before the first scheduled global change (the
     * contract's `_performanceFee`), percent. Used only when no global
     * checkpoint has started by the epoch asked for.
     */
    baseFeePercent: number;
    /**
     * `false` when the subgraph could not derive the base fee. The base is
     * then unusable, and any resolution that needs it is `NaN`.
     */
    baseFeeKnown: boolean;
    global: GlobalPerformanceFeeCheckpoint[];
    pool: ScopedPerformanceFeeCheckpoint[];
    tranche: ScopedPerformanceFeeCheckpoint[];
    /**
     * The subgraph's indexed block (`_meta.block.number`) when the schedule
     * was read; `undefined` when the subgraph did not report it. Every page
     * of the read is pinned to this block.
     */
    asOfBlock?: number;
    /**
     * Unix SECONDS of that block: `_meta.block.timestamp`, or — when the
     * subgraph reports `null` (a version still syncing) — the chain's own
     * timestamp of `asOfBlock`. `undefined` when neither is known. See
     * `isScheduleCurrentFor` and `isNextEpochFeeFresh`.
     */
    asOfTimestamp?: number;
    /**
     * Set by `checkPerformanceFeeSchedule` (`DataService.
     * getCurrentPerformanceFeeSchedule`): the epoch this schedule was checked
     * for. A read that resolves epoch E's fees from a schedule whose tag is
     * missing or is not E treats it as unknown (`performanceFeeScheduleForEpoch`).
     */
    checkedForEpoch?: number;
    /**
     * Set with `checkedForEpoch`: `false` when the schedule is older than
     * `PERFORMANCE_FEE_NEXT_EPOCH_MAX_AGE_SECONDS` — the NEXT epoch's fees
     * are then unknown (`NaN`); the current epoch's stay known.
     */
    nextEpochFeeFresh?: boolean;
    /** Set when EVERY fee from this schedule is unknown, and why. */
    unknownReason?: PerformanceFeeUnknownReason;
}

/**
 * Why a fee is unknown:
 * - `unreadable` — the schedule (or the epoch start, or the block time)
 *   could not be read;
 * - `stale` — the subgraph has not indexed up to the start of the current
 *   epoch, or (next-epoch fee only) the schedule is older than
 *   `PERFORMANCE_FEE_NEXT_EPOCH_MAX_AGE_SECONDS`;
 * - `unchecked` — a schedule passed in was not checked for this epoch;
 * - `not-current-epoch` — the epoch asked for is not the current one by the
 *   clock (a past, future or sentinel epoch such as `'0'`, or the last 30 s
 *   of an epoch);
 * - `clock-unavailable` — the chain's epoch or latest block time could not be
 *   read (or timed out), or the subgraph is more than 30 s ahead of that
 *   time; no device clock is ever used instead;
 * - `base-fee-unknown` — the resolution needed the base fee and the subgraph
 *   could not derive it;
 * - `invalid` — a fee outside 0..100, or an ambiguous schedule.
 */
export type PerformanceFeeUnknownReason =
    | 'unreadable'
    | 'stale'
    | 'unchecked'
    | 'not-current-epoch'
    | 'clock-unavailable'
    | 'base-fee-unknown'
    | 'invalid';

/**
 * How old (seconds) a schedule may be and still give the NEXT epoch's fee.
 * The next epoch's fee is never final — a change can be scheduled until the
 * epoch starts — so it is only "as of `asOfTimestamp`", and unknown once the
 * schedule is older than this.
 */
export const PERFORMANCE_FEE_NEXT_EPOCH_MAX_AGE_SECONDS = 3600;

/**
 * How early (seconds) before an epoch's start `now` may be and the epoch
 * still count as current (`isCurrentEpochByClock`) — a consistency belt; the
 * chain's own `currentEpochNumber()` decides which epoch is current.
 */
export const PERFORMANCE_FEE_MAX_CLOCK_SKEW_SECONDS = 300;

/**
 * Are the CURRENT epoch's fees final in `schedule`?
 *
 * A change made in a block with timestamp t starts at epoch(t) + 1, so the
 * changes that apply to epoch E are exactly those made before E started.
 * The schedule is current once the subgraph has indexed up to that start:
 *
 * ```
 * current ⇔ asOfTimestamp ≥ epochStartTimestamp
 * ```
 *
 * No grace: a subgraph even a second behind may miss a change made just
 * before the boundary, whose fee already applies. A schedule without
 * `asOfTimestamp`, or an unusable epoch start, is not current.
 *
 * @param epochStartTimestamp unix SECONDS at which the current epoch began
 *   (`SystemVariables.epochStartTimestamp(currentEpoch)`).
 */
export function isScheduleCurrentFor(
    schedule: PerformanceFeeSchedule,
    epochStartTimestamp: number,
): boolean {
    const asOf = schedule.asOfTimestamp;
    if (typeof asOf !== 'number' || !Number.isFinite(asOf)) return false;
    if (!Number.isFinite(epochStartTimestamp) || epochStartTimestamp <= 0) {
        return false;
    }
    return asOf >= epochStartTimestamp;
}

/**
 * Is the NEXT epoch's fee in `schedule` recent enough to show?
 *
 * ```
 * age   = nowSeconds − asOfTimestamp
 * fresh ⇔ −PERFORMANCE_FEE_EPOCH_END_MARGIN_SECONDS ≤ age ≤ PERFORMANCE_FEE_NEXT_EPOCH_MAX_AGE_SECONDS
 * ```
 *
 * The lower bound is the same rule `checkPerformanceFeeSchedule` applies to
 * the whole schedule: a subgraph more than 30 s AHEAD of `now` means `now`
 * is lagging, so nothing judged by it is trusted. Without `asOfTimestamp`,
 * or with a non-finite `now`, it is not fresh. `nowSeconds` must be the
 * chain's time (latest block) or a trusted server clock — never a device
 * clock. Judged ONCE, when the schedule is read
 * (`checkPerformanceFeeSchedule`): a result held or cached must be re-read
 * within the window and on every epoch change — the SDK cannot age a value
 * already handed out.
 *
 * @param nowSeconds the caller's clock, unix SECONDS.
 */
export function isNextEpochFeeFresh(
    schedule: PerformanceFeeSchedule,
    nowSeconds: number,
): boolean {
    const asOf = schedule.asOfTimestamp;
    if (typeof asOf !== 'number' || !Number.isFinite(asOf)) return false;
    if (!Number.isFinite(nowSeconds)) return false;
    const age = nowSeconds - asOf;
    return (
        age >= -PERFORMANCE_FEE_EPOCH_END_MARGIN_SECONDS &&
        age <= PERFORMANCE_FEE_NEXT_EPOCH_MAX_AGE_SECONDS
    );
}

/**
 * A schedule that resolves EVERY fee to `NaN`: what a read that only carries
 * the fee as a field uses when the schedule could not be read, is stale, or
 * was not checked for the epoch. Never the old global fee.
 */
export function unknownPerformanceFeeSchedule(
    reason: PerformanceFeeUnknownReason = 'unreadable',
    checkedForEpoch?: number,
): PerformanceFeeSchedule {
    const schedule: PerformanceFeeSchedule = {
        baseFeePercent: NaN,
        baseFeeKnown: false,
        global: [],
        pool: [],
        tranche: [],
        nextEpochFeeFresh: false,
        unknownReason: reason,
    };
    if (checkedForEpoch !== undefined) {
        schedule.checkedForEpoch = checkedForEpoch;
    }
    return schedule;
}

/**
 * The length of an epoch, seconds: `SystemVariables.epochDuration()` (one
 * week on every deployment; the same figure as `SECONDS_PER_WEEK`).
 */
export const EPOCH_DURATION_SECONDS = SECONDS_PER_WEEK;

/**
 * Seconds at the END of every epoch during which no epoch counts as current
 * (`isCurrentEpochByClock`): the latest block's time can trail real time by
 * a few seconds, so the end of an epoch fails closed — fees are unknown for
 * its last 30 s. Also the most a subgraph's block may be AHEAD of `now`
 * before `now` counts as lagging (`checkPerformanceFeeSchedule`,
 * `isNextEpochFeeFresh`).
 */
export const PERFORMANCE_FEE_EPOCH_END_MARGIN_SECONDS = 30;

/**
 * Is the epoch that starts at `epochStartTimestamp` the CURRENT one by the
 * clock?
 *
 * ```
 * start − PERFORMANCE_FEE_MAX_CLOCK_SKEW_SECONDS ≤ nowSeconds
 *   < start + EPOCH_DURATION_SECONDS − PERFORMANCE_FEE_EPOCH_END_MARGIN_SECONDS
 * ```
 *
 * The lower bound may be early: the epoch-start indexing rule
 * (`isScheduleCurrentFor`) already refuses a schedule the subgraph has not
 * indexed up to the start. The upper bound is never late: a caller still
 * holding the previous epoch after a boundary gets no fees, not the old
 * epoch's. A past, future or sentinel epoch (e.g. `'0'`) is not current, so
 * a read given one returns no fees rather than the fees of the wrong epoch.
 * A non-finite `now` is never current. `nowSeconds` must be the chain's
 * time or a trusted server clock.
 */
export function isCurrentEpochByClock(
    epochStartTimestamp: number,
    nowSeconds: number,
): boolean {
    if (!Number.isFinite(epochStartTimestamp) || epochStartTimestamp <= 0) {
        return false;
    }
    if (!Number.isFinite(nowSeconds)) return false;
    return (
        nowSeconds >=
            epochStartTimestamp - PERFORMANCE_FEE_MAX_CLOCK_SKEW_SECONDS &&
        nowSeconds <
            epochStartTimestamp +
                EPOCH_DURATION_SECONDS -
                PERFORMANCE_FEE_EPOCH_END_MARGIN_SECONDS
    );
}

/**
 * The schedule to resolve `currentEpoch`'s fees with, tagged with the epoch
 * and the freshness of its next-epoch fees. In order:
 * - `nowSeconds` not finite, or `chainEpoch` given but not finite (the
 *   chain could not be read) → unknown (`clock-unavailable`);
 * - `chainEpoch` given and ≠ `currentEpoch` (the chain is in another epoch)
 *   → unknown (`not-current-epoch`);
 * - `now` outside `[start − 300, start + EPOCH_DURATION_SECONDS − 30)`
 *   (`isCurrentEpochByClock`, a consistency belt) → `not-current-epoch`;
 * - the subgraph more than `PERFORMANCE_FEE_EPOCH_END_MARGIN_SECONDS` ahead
 *   of `now` (`asOfTimestamp > now + 30`: `now` is lagging) →
 *   `clock-unavailable`;
 * - the subgraph not indexed up to the epoch start (`isScheduleCurrentFor`)
 *   → `stale`;
 * - else `schedule` with `checkedForEpoch` and `nextEpochFeeFresh`
 *   (`isNextEpochFeeFresh`) set.
 *
 * Pure. `nowSeconds` must be the CHAIN's time (its latest block — what the
 * SDK's services pass, read together with `chainEpoch`) or a trusted server
 * clock; never a device clock. `chainEpoch` is optional so a caller with its
 * own trusted epoch and clock can omit it.
 *
 * @param chainEpoch the chain's `SystemVariables.currentEpochNumber()`, read
 *   at the same time as `nowSeconds` (`NaN` when unread).
 */
export function checkPerformanceFeeSchedule(
    schedule: PerformanceFeeSchedule,
    currentEpoch: number,
    epochStartTimestamp: number,
    nowSeconds: number,
    chainEpoch?: number,
): PerformanceFeeSchedule {
    if (
        !Number.isFinite(nowSeconds) ||
        (chainEpoch !== undefined && !Number.isFinite(chainEpoch))
    ) {
        return unknownPerformanceFeeSchedule('clock-unavailable', currentEpoch);
    }
    if (chainEpoch !== undefined && chainEpoch !== currentEpoch) {
        return unknownPerformanceFeeSchedule('not-current-epoch', currentEpoch);
    }
    if (!isCurrentEpochByClock(epochStartTimestamp, nowSeconds)) {
        return unknownPerformanceFeeSchedule('not-current-epoch', currentEpoch);
    }
    const asOf = schedule.asOfTimestamp;
    if (
        typeof asOf === 'number' &&
        Number.isFinite(asOf) &&
        asOf > nowSeconds + PERFORMANCE_FEE_EPOCH_END_MARGIN_SECONDS
    ) {
        return unknownPerformanceFeeSchedule('clock-unavailable', currentEpoch);
    }
    if (!isScheduleCurrentFor(schedule, epochStartTimestamp)) {
        return unknownPerformanceFeeSchedule('stale', currentEpoch);
    }
    return {
        ...schedule,
        checkedForEpoch: currentEpoch,
        nextEpochFeeFresh: isNextEpochFeeFresh(schedule, nowSeconds),
    };
}

/**
 * `schedule` when it was checked for `epoch` (`checkedForEpoch === epoch`),
 * else the unknown schedule (`unchecked`). A raw
 * `DataService.getPerformanceFeeSchedule()` result is never checked, so
 * passing one where a checked schedule is expected gives unknown fees,
 * never unchecked ones.
 */
export function performanceFeeScheduleForEpoch(
    schedule: PerformanceFeeSchedule | null | undefined,
    epoch: number,
): PerformanceFeeSchedule {
    if (schedule && schedule.checkedForEpoch === epoch) return schedule;
    return unknownPerformanceFeeSchedule('unchecked', epoch);
}

/** A tranche's fee in the current epoch and the next one. */
export interface TranchePerformanceFee {
    /** The epoch `currentPercent` is charged in. */
    epoch: number;
    /** Fee charged on this epoch's interest, percent (`NaN` = unknown). */
    currentPercent: number;
    /**
     * Fee charged on the NEXT epoch's interest, percent (`NaN` = unknown),
     * as of the schedule's `asOfTimestamp` — never final. Equals
     * `currentPercent` when no change is pending.
     */
    nextPercent: number;
    /** Set when either fee is `NaN`: why. */
    unknownReason?: PerformanceFeeUnknownReason;
}

/** A fee change that takes effect at the next epoch. */
export interface PendingPerformanceFeeChange {
    /** Fee charged now, percent. */
    current: number;
    /** Fee charged from the next epoch, percent. */
    next: number;
}

function isUsableFeePercent(fee: number): boolean {
    return Number.isFinite(fee) && fee >= 0 && fee <= 100;
}

function isUsableEpoch(epoch: number): boolean {
    return Number.isSafeInteger(epoch) && epoch >= 0;
}

/** A fee outside 0..100 (or not a number) is unknown, never clamped. */
function checked(fee: number): number {
    return isUsableFeePercent(fee) ? fee : NaN;
}

type Latest<T> = { found: false } | { found: true; entry: T } | 'conflict';

/**
 * The checkpoint with the largest `startEpoch <= epoch`. Two DIFFERENT
 * entries at that same `startEpoch` cannot come from one subgraph (it keeps
 * one per key and epoch); a hand-built schedule that has them is ambiguous,
 * and ambiguity resolves to unknown.
 */
function latestStarted<
    T extends { startEpoch: number; feePercent: number; isFeeSet?: boolean },
>(entries: readonly T[], epoch: number): Latest<T> {
    let best: T | undefined;
    for (const entry of entries) {
        if (!(entry.startEpoch <= epoch)) continue;
        if (!best || entry.startEpoch > best.startEpoch) {
            best = entry;
            continue;
        }
        if (
            entry.startEpoch === best.startEpoch &&
            (!Object.is(entry.feePercent, best.feePercent) ||
                entry.isFeeSet !== best.isFeeSet)
        ) {
            return 'conflict';
        }
    }
    return best ? { found: true, entry: best } : { found: false };
}

function sameAddress(a: string, b: string): boolean {
    return a.toLowerCase() === b.toLowerCase();
}

/**
 * The override level's answer: a fee, `undefined` to fall through (no entry
 * started yet, or the latest one is a cleared override), or `NaN`.
 */
function overrideFee(
    entries: readonly ScopedPerformanceFeeCheckpoint[],
    address: string,
    epoch: number,
): number | undefined {
    const latest = latestStarted(
        entries.filter((e) => sameAddress(e.address, address)),
        epoch,
    );
    if (latest === 'conflict') return NaN;
    if (!latest.found || !latest.entry.isFeeSet) return undefined;
    return checked(latest.entry.feePercent);
}

/**
 * The performance fee charged on `trancheId`'s interest in `epoch`, percent —
 * `SystemVariables.performanceFeeForEpoch(pool, tranche, epoch)`:
 *
 * 1. the tranche's override: its checkpoint with the largest
 *    `startEpoch <= epoch`, if that one is SET (a set 0 is a real 0%);
 *    none, or a cleared one, falls through to
 * 2. the pool's override, by the same rule, then to
 * 3. the global checkpoint with the largest `startEpoch <= epoch`, then to
 * 4. the base fee.
 *
 * Addresses compare case-insensitively. Pass `epoch = current` for the fee
 * charged now and `current + 1` for the next epoch's (see
 * `pendingPerformanceFeeChange`). An epoch before the upgrade resolves to the
 * fee in force at the upgrade, as the contract does — the fee booked for a
 * CLEARED epoch is the subgraph's `LendingPoolTrancheEpochPerformanceFee`.
 *
 * `NaN` — never a guess — when the base fee is needed but unknown, a fee is
 * outside 0..100, the epoch is not a non-negative integer, or the schedule is
 * ambiguous.
 *
 * The RAW building block: a pure lookup over whatever schedule it is given,
 * for any epoch (history included), with NO checks — not whether the
 * subgraph has indexed up to the epoch, nor how old the schedule is, nor its
 * epoch tag. For the fees of the current epoch and the next use
 * `tranchePerformanceFee` with a schedule from
 * `DataService.getCurrentPerformanceFeeSchedule`.
 */
export function resolvePerformanceFee(
    schedule: PerformanceFeeSchedule,
    poolId: string,
    trancheId: string,
    epoch: number,
): number {
    if (!isUsableEpoch(epoch)) return NaN;

    const trancheFee = overrideFee(schedule.tranche, trancheId, epoch);
    if (trancheFee !== undefined) return trancheFee;

    const poolFee = overrideFee(schedule.pool, poolId, epoch);
    if (poolFee !== undefined) return poolFee;

    const global = latestStarted(schedule.global, epoch);
    if (global === 'conflict') return NaN;
    if (global.found) return checked(global.entry.feePercent);

    return schedule.baseFeeKnown ? checked(schedule.baseFeePercent) : NaN;
}

/**
 * A tranche's fee in `currentEpoch` and in `currentEpoch + 1`, from a
 * schedule CHECKED for `currentEpoch` (`DataService.
 * getCurrentPerformanceFeeSchedule`, or `checkPerformanceFeeSchedule`).
 *
 * - A schedule not tagged `checkedForEpoch === currentEpoch` — a raw
 *   `getPerformanceFeeSchedule()` result, or one checked for another epoch —
 *   has passed neither the epoch-start check nor the freshness check: both
 *   fees are `NaN` (`unknownReason: 'unchecked'`).
 * - The next epoch's fee is known only when `nextEpochFeeFresh === true`;
 *   otherwise it is `NaN` (`'stale'`) and the current fee stays known.
 *
 * `unknownReason` says why a `NaN` is unknown. For a raw lookup with no
 * checks, use `resolvePerformanceFee`.
 */
export function tranchePerformanceFee(
    schedule: PerformanceFeeSchedule,
    poolId: string,
    trancheId: string,
    currentEpoch: number,
): TranchePerformanceFee {
    if (schedule.checkedForEpoch !== currentEpoch) {
        return {
            epoch: currentEpoch,
            currentPercent: NaN,
            nextPercent: NaN,
            unknownReason: schedule.unknownReason ?? 'unchecked',
        };
    }
    const currentPercent = resolvePerformanceFee(
        schedule,
        poolId,
        trancheId,
        currentEpoch,
    );
    const nextStale = schedule.nextEpochFeeFresh !== true;
    const nextPercent = nextStale
        ? NaN
        : resolvePerformanceFee(schedule, poolId, trancheId, currentEpoch + 1);
    const fee: TranchePerformanceFee = {
        epoch: currentEpoch,
        currentPercent,
        nextPercent,
    };
    if (Number.isNaN(currentPercent) || Number.isNaN(nextPercent)) {
        const lookupReason: PerformanceFeeUnknownReason = schedule.baseFeeKnown
            ? 'invalid'
            : 'base-fee-unknown';
        fee.unknownReason =
            schedule.unknownReason ??
            (Number.isNaN(currentPercent)
                ? lookupReason
                : nextStale
                  ? 'stale'
                  : lookupReason);
    }
    return fee;
}

/**
 * The fee change a tranche has pending for the next epoch, or `null` when
 * there is none.
 *
 * A change is pending only when the fee resolved for `currentEpoch + 1`
 * DIFFERS from the fee resolved for `currentEpoch`. A future checkpoint that
 * restates the fee in force is not a change (the contract keeps that entry,
 * but its pending views do not report it).
 *
 * `null` too when either fee is unknown (`NaN`) — including for a schedule
 * not checked for `currentEpoch` (see `tranchePerformanceFee`): an unknown
 * fee is not a change to announce. Read `tranchePerformanceFee` to tell the
 * two apart.
 */
export function pendingPerformanceFeeChange(
    schedule: PerformanceFeeSchedule,
    poolId: string,
    trancheId: string,
    currentEpoch: number,
): PendingPerformanceFeeChange | null {
    const { currentPercent, nextPercent } = tranchePerformanceFee(
        schedule,
        poolId,
        trancheId,
        currentEpoch,
    );
    if (Number.isNaN(currentPercent) || Number.isNaN(nextPercent)) return null;
    if (currentPercent === nextPercent) return null;
    return { current: currentPercent, next: nextPercent };
}

/**
 * A fee as an object carried it: usable (0..100), or `NaN`. `null` is what a
 * `NaN` becomes after JSON, so it is UNKNOWN, like any non-finite or
 * out-of-range value.
 */
function carried(value: unknown): number {
    return typeof value === 'number' ? checked(value) : NaN;
}

/**
 * The fee a value held NOW is charged: the tranche's own
 * `performanceFeePercent` (current epoch). Only when that property is
 * ABSENT (`undefined`, a hand-built tranche) does the legacy
 * `fallbackFeePercent` apply. A present `null` (a `NaN` after JSON), a
 * non-finite or an out-of-range value is unknown → `NaN`, never the
 * fallback.
 */
export function feePercentOf(
    tranche: { performanceFeePercent?: number | null } | null | undefined,
    fallbackFeePercent?: number | null,
): number {
    const own = tranche?.performanceFeePercent;
    if (own !== undefined) return carried(own);
    return carried(fallbackFeePercent);
}

/**
 * The fee an OFFER is netted with — a forward rate for money not yet lent:
 * the tranche's own `nextEpochPerformanceFeePercent`, because a deposit made
 * now earns from the next epoch and every fee change starts there. Same
 * absent / unknown rule as `feePercentOf`.
 */
export function offerFeePercentOf(
    tranche:
        | { nextEpochPerformanceFeePercent?: number | null }
        | null
        | undefined,
    fallbackFeePercent?: number | null,
): number {
    const own = tranche?.nextEpochPerformanceFeePercent;
    if (own !== undefined) return carried(own);
    return carried(fallbackFeePercent);
}
