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
}

/** A tranche's fee in the current epoch and the next one. */
export interface TranchePerformanceFee {
    /** The epoch `currentPercent` is charged in. */
    epoch: number;
    /** Fee charged on this epoch's interest, percent (`NaN` = unknown). */
    currentPercent: number;
    /**
     * Fee charged on the NEXT epoch's interest, percent (`NaN` = unknown).
     * Equals `currentPercent` when no change is pending.
     */
    nextPercent: number;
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
 * A tranche's fee in `currentEpoch` and in `currentEpoch + 1`.
 */
export function tranchePerformanceFee(
    schedule: PerformanceFeeSchedule,
    poolId: string,
    trancheId: string,
    currentEpoch: number,
): TranchePerformanceFee {
    return {
        epoch: currentEpoch,
        currentPercent: resolvePerformanceFee(
            schedule,
            poolId,
            trancheId,
            currentEpoch,
        ),
        nextPercent: resolvePerformanceFee(
            schedule,
            poolId,
            trancheId,
            currentEpoch + 1,
        ),
    };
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
 * `null` too when either fee is unknown (`NaN`): an unknown fee is not a
 * change to announce. Read `tranchePerformanceFee` to tell the two apart.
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
 * The fee to net a tranche's rate with: the tranche's own
 * `performanceFeePercent` (every tranche the SDK hands out carries it), else
 * `fallbackFeePercent` — the legacy single fee a caller still passes for a
 * hand-built tranche that has none — else `NaN`. The tranche's own fee
 * always wins: a scalar can no longer override it.
 */
export function feePercentOf(
    tranche: { performanceFeePercent?: number } | null | undefined,
    fallbackFeePercent?: number | null,
): number {
    const own = tranche?.performanceFeePercent;
    if (typeof own === 'number') return own;
    return typeof fallbackFeePercent === 'number' ? fallbackFeePercent : NaN;
}
