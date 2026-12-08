import {
    CHAIN_CLOCK_REFRESH_MS,
    CHAIN_CLOCK_RETRY_FLOOR_MS,
    ChainClock,
    defaultMonotonicMs,
} from './chain-clock';

const CHAIN_NOW = 1_800_000_000; // unix seconds

function setup(read: () => Promise<number>): {
    clock: ChainClock;
    latest: jest.Mock<Promise<number>, []>;
    tick: (ms: number) => void;
} {
    let mono = 5_000; // an arbitrary monotonic origin
    const latest = jest.fn(read);
    const clock = new ChainClock(latest, () => mono);
    return {
        clock,
        latest,
        tick: (ms: number): void => {
            mono += ms;
        },
    };
}

describe('ChainClock', () => {
    it('anchors to the latest block and advances with the monotonic clock', async () => {
        const { clock, tick } = setup(() => Promise.resolve(CHAIN_NOW));
        expect(await clock.nowSeconds()).toBe(CHAIN_NOW);
        tick(90_000);
        expect(await clock.nowSeconds()).toBe(CHAIN_NOW + 90);
    });

    it('concurrent callers share ONE pending read', async () => {
        let resolve: (seconds: number) => void = () => undefined;
        const { clock, latest } = setup(
            () => new Promise<number>((r) => (resolve = r)),
        );
        const results = Promise.all([
            clock.nowSeconds(),
            clock.nowSeconds(),
            clock.nowSeconds(),
        ]);
        resolve(CHAIN_NOW);
        expect(await results).toEqual([CHAIN_NOW, CHAIN_NOW, CHAIN_NOW]);
        expect(latest).toHaveBeenCalledTimes(1);
    });

    it('with no good read the time is NaN, and a rejection is not cached', async () => {
        const reads = [
            (): Promise<number> => Promise.reject(new Error('rpc down')),
            (): Promise<number> => Promise.resolve(CHAIN_NOW),
        ];
        let n = 0;
        const { clock, latest } = setup(() => reads[n++]());
        expect(await clock.nowSeconds()).toBeNaN();
        expect(await clock.nowSeconds()).toBe(CHAIN_NOW);
        expect(latest).toHaveBeenCalledTimes(2);
    });

    it.each([
        // As the services read it: `(await getBlock('latest')).timestamp`.
        ['a null block (no timestamp)', async (): Promise<number> => {
            const block = await Promise.resolve(
                null as unknown as { timestamp: number },
            );
            return block.timestamp;
        }],
        ['a reader that throws synchronously', (): Promise<number> => {
            throw new Error('no provider');
        }],
        ['a zero timestamp', (): Promise<number> => Promise.resolve(0)],
        ['a NaN timestamp', (): Promise<number> => Promise.resolve(NaN)],
        ['an Infinity timestamp', (): Promise<number> => Promise.resolve(Infinity)],
    ])('%s is not an anchor → NaN', async (_label, read) => {
        const { clock } = setup(read);
        expect(await clock.nowSeconds()).toBeNaN();
    });

    it('refreshes after 10 minutes, not before; the old anchor is served until the new one resolves', async () => {
        let chain = CHAIN_NOW;
        const { clock, latest, tick } = setup(() => Promise.resolve(chain));
        await clock.nowSeconds();
        tick(CHAIN_CLOCK_REFRESH_MS - 1);
        await clock.nowSeconds();
        expect(latest).toHaveBeenCalledTimes(1);
        tick(1);
        chain = CHAIN_NOW + 700; // the chain moved further than the monotonic clock
        // This call starts the refresh and is answered from the OLD anchor.
        expect(await clock.nowSeconds()).toBe(CHAIN_NOW + CHAIN_CLOCK_REFRESH_MS / 1000);
        expect(latest).toHaveBeenCalledTimes(2);
        // Once it resolved, the new anchor is used.
        expect(await clock.nowSeconds()).toBe(CHAIN_NOW + 700);
    });

    it('a failed refresh keeps the good anchor and is not retried inside the floor', async () => {
        let fail = false;
        const { clock, latest, tick } = setup(() =>
            fail ? Promise.reject(new Error('rpc down')) : Promise.resolve(CHAIN_NOW),
        );
        await clock.nowSeconds();
        tick(CHAIN_CLOCK_REFRESH_MS);
        fail = true;
        expect(await clock.nowSeconds()).toBe(CHAIN_NOW + CHAIN_CLOCK_REFRESH_MS / 1000);
        await Promise.resolve();
        await Promise.resolve();
        expect(latest).toHaveBeenCalledTimes(2);
        tick(CHAIN_CLOCK_RETRY_FLOOR_MS - 1);
        // Still the first anchor, advanced by the monotonic clock.
        expect(await clock.nowSeconds()).toBe(
            Math.floor(
                (CHAIN_NOW * 1000 +
                    CHAIN_CLOCK_REFRESH_MS +
                    CHAIN_CLOCK_RETRY_FLOOR_MS -
                    1) /
                    1000,
            ),
        );
        expect(latest).toHaveBeenCalledTimes(2);
        tick(1);
        fail = false;
        await clock.nowSeconds();
        expect(latest).toHaveBeenCalledTimes(3);
    });

    it('a source that goes BACKWARDS never moves the time back, and re-anchors', async () => {
        let mono = 1_000_000;
        let chain = CHAIN_NOW;
        const latest = jest.fn(() => Promise.resolve(chain));
        const clock = new ChainClock(latest, () => mono);
        await clock.nowSeconds();
        mono -= 3_600_000; // e.g. a wall-clock fallback stepped back an hour
        chain = CHAIN_NOW + 5;
        const during = await clock.nowSeconds();
        expect(during).toBeGreaterThanOrEqual(CHAIN_NOW);
        expect(latest).toHaveBeenCalledTimes(2);
        expect(await clock.nowSeconds()).toBe(CHAIN_NOW + 5);
    });

    it('defaultMonotonicMs prefers performance.now and falls back to the given clock', () => {
        const fallback = jest.fn(() => 42);
        const mono = defaultMonotonicMs(fallback);
        const value = mono();
        if (typeof globalThis.performance.now === 'function') {
            expect(fallback).not.toHaveBeenCalled();
            expect(Number.isFinite(value)).toBe(true);
        } else {
            expect(value).toBe(42);
        }
        const original = globalThis.performance;
        try {
            Object.defineProperty(globalThis, 'performance', {
                value: undefined,
                configurable: true,
                writable: true,
            });
            expect(defaultMonotonicMs(fallback)()).toBe(42);
        } finally {
            Object.defineProperty(globalThis, 'performance', {
                value: original,
                configurable: true,
                writable: true,
            });
        }
    });
});
