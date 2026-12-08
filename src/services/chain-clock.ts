/**
 * A clock anchored to the chain, for the performance-fee freshness checks.
 *
 * A browser's or a phone's clock can be minutes or hours off. Judged by it,
 * every offered rate would read as unknown for that user, for as long as the
 * clock stays off. So the services keep, per instance, the offset
 * `chainTime − localTime`, taken from the provider's latest block, and judge
 * freshness by `local clock + offset`:
 *
 * - read lazily, on the first freshness decision;
 * - refreshed at most every `CHAIN_CLOCK_REFRESH_MS` (one
 *   `getBlock('latest')` per 10 minutes per instance), the pending read
 *   shared by concurrent callers;
 * - a failed read is not kept: that call uses the local clock alone, and the
 *   next call tries again. The skew and age bounds still apply to it.
 */

/** How often the chain offset is re-read, milliseconds. */
export const CHAIN_CLOCK_REFRESH_MS = 600_000;

export class ChainClock {
    private _offset: { promise: Promise<number>; takenAtMs: number } | null =
        null;

    /**
     * @param latestBlockTimestamp - unix SECONDS of the chain's latest block.
     * @param localNowMs - the local clock, milliseconds (`Date.now`, or a
     *   test's).
     */
    constructor(
        private readonly _latestBlockTimestamp: () => Promise<number>,
        private readonly _localNowMs: () => number,
    ) {}

    /** Unix SECONDS by the chain-anchored clock (or the local one on a failed read). */
    async nowSeconds(): Promise<number> {
        const localMs = this._localNowMs();
        if (
            !this._offset ||
            !(localMs - this._offset.takenAtMs < CHAIN_CLOCK_REFRESH_MS) ||
            localMs < this._offset.takenAtMs
        ) {
            const promise = this._latestBlockTimestamp().then((seconds) => {
                if (!Number.isFinite(seconds) || seconds <= 0) {
                    throw new Error('unusable latest block timestamp');
                }
                return seconds * 1000 - this._localNowMs();
            });
            const entry = { promise, takenAtMs: localMs };
            this._offset = entry;
            promise.catch(() => {
                if (this._offset === entry) this._offset = null;
            });
        }
        try {
            const offsetMs = await this._offset.promise;
            return Math.floor((this._localNowMs() + offsetMs) / 1000);
        } catch {
            return Math.floor(this._localNowMs() / 1000);
        }
    }
}
