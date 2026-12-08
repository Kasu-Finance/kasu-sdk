/**
 * A clock anchored to the chain, for the performance-fee checks.
 *
 * A browser's or a phone's clock can be minutes or hours off. Judged by it,
 * every offered rate would read as unknown for that user — or, worse, a
 * stale epoch id would pass as current. So the services take the time from
 * the provider's LATEST BLOCK and advance it with a MONOTONIC clock:
 *
 * ```
 * now = latestBlockTime + (monotonic() − monotonic at that read)
 * ```
 *
 * - The anchor is read on first need and refreshed at most every
 *   `CHAIN_CLOCK_REFRESH_MS` (one `getBlock('latest')` per 10 minutes per
 *   instance); concurrent callers share the pending read.
 * - A refresh never discards the last good anchor: it keeps being served,
 *   and is swapped only when the new read resolves. A failed refresh is
 *   retried no sooner than `CHAIN_CLOCK_RETRY_FLOOR_MS` later, so a failing
 *   RPC is not hammered.
 * - With NO good anchor yet, the time is UNKNOWN (`NaN`) — never the
 *   device clock, which can be hours off — and each call tries to read
 *   again.
 * - The monotonic source is `performance.now()` when the runtime has it,
 *   else the wall clock; an NTP correction or a phone waking therefore does
 *   not shift the time between refreshes. A source that goes backwards is
 *   never allowed to move the time back; it triggers a refresh.
 *
 * Freshness therefore trusts the RPC's latest block time rather than the
 * device: an RPC that has stalled together with a stalled subgraph cannot be
 * detected.
 */

/** How often the chain anchor is re-read, milliseconds. */
export const CHAIN_CLOCK_REFRESH_MS = 600_000;

/** The least time between two reads after a failed refresh, milliseconds. */
export const CHAIN_CLOCK_RETRY_FLOOR_MS = 30_000;

/** `performance.now()` when the runtime has it, else `fallbackMs`. */
export function defaultMonotonicMs(fallbackMs: () => number): () => number {
    const perf = (globalThis as { performance?: { now?: () => number } })
        .performance;
    if (perf && typeof perf.now === 'function') {
        return () => (perf.now as () => number).call(perf);
    }
    return fallbackMs;
}

export class ChainClock {
    /** The last good read: the chain's time, and the monotonic time then. */
    private _anchor: { chainMs: number; monoMs: number } | null = null;
    private _pending: Promise<void> | null = null;
    private _lastFailureMonoMs: number | null = null;

    /**
     * @param _latestBlockTimestamp - unix SECONDS of the chain's latest block.
     * @param _monotonicMs - a clock that only moves forward, milliseconds
     *   (`defaultMonotonicMs`, or a test's).
     */
    constructor(
        private readonly _latestBlockTimestamp: () => Promise<number>,
        private readonly _monotonicMs: () => number,
    ) {}

    /**
     * Unix SECONDS by the chain-anchored clock; `NaN` while no read of the
     * chain's time has ever succeeded.
     */
    async nowSeconds(): Promise<number> {
        const mono = this._monotonicMs();
        if (this._refreshDue(mono) && !this._pending) this._startRead();
        if (!this._anchor && this._pending) await this._pending;
        const anchor = this._anchor;
        if (!anchor) return NaN;
        const elapsed = Math.max(0, this._monotonicMs() - anchor.monoMs);
        return Math.floor((anchor.chainMs + elapsed) / 1000);
    }

    private _refreshDue(mono: number): boolean {
        if (!Number.isFinite(mono)) return !this._anchor;
        if (!this._anchor) return true;
        const sinceFailure =
            this._lastFailureMonoMs === null
                ? Infinity
                : mono - this._lastFailureMonoMs;
        if (sinceFailure >= 0 && sinceFailure < CHAIN_CLOCK_RETRY_FLOOR_MS) {
            return false;
        }
        const sinceAnchor = mono - this._anchor.monoMs;
        // Backwards: the source cannot be trusted for elapsed time; re-anchor.
        return sinceAnchor < 0 || sinceAnchor >= CHAIN_CLOCK_REFRESH_MS;
    }

    private _startRead(): void {
        // A reader that throws synchronously is a failed read like any other.
        let read: Promise<number>;
        try {
            read = Promise.resolve(this._latestBlockTimestamp());
        } catch (error) {
            read = Promise.reject(
                error instanceof Error ? error : new Error(String(error)),
            );
        }
        const pending = read
            .then((seconds) => {
                if (
                    typeof seconds !== 'number' ||
                    !Number.isFinite(seconds) ||
                    seconds <= 0
                ) {
                    throw new Error('unusable latest block timestamp');
                }
                this._anchor = {
                    chainMs: seconds * 1000,
                    monoMs: this._monotonicMs(),
                };
                this._lastFailureMonoMs = null;
            })
            .catch(() => {
                this._lastFailureMonoMs = this._monotonicMs();
            })
            .finally(() => {
                if (this._pending === pending) this._pending = null;
            });
        this._pending = pending;
    }
}
