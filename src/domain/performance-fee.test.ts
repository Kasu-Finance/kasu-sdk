import { PoolOverview, TrancheData } from '../services/DataService/types';

import {
    feePercentOf,
    isScheduleCurrentFor,
    offerFeePercentOf,
    pendingPerformanceFeeChange,
    PERFORMANCE_FEE_SCHEDULE_GRACE_SECONDS,
    PerformanceFeeSchedule,
    resolvePerformanceFee,
    tranchePerformanceFee,
    unknownPerformanceFeeSchedule,
} from './performance-fee';
import { maxNetRateCeiling, pickHighestYieldTranche } from './pools';
import { netEffectiveApy } from './rates';
import { netTrancheApyBounds } from './tranches';
import { weeklyInterest } from './yields';

// Synthetic addresses. The pool holds Junior / Mezzanine / Senior.
const POOL = '0x000000000000000000000000000000000000a001';
const OTHER_POOL = '0x000000000000000000000000000000000000b001';
const JUNIOR = '0x000000000000000000000000000000000000a011';
const MEZZ = '0x000000000000000000000000000000000000a012';
const SENIOR = '0x000000000000000000000000000000000000a013';

const CURRENT = 120;

function schedule(
    over: Partial<PerformanceFeeSchedule> = {},
): PerformanceFeeSchedule {
    return {
        baseFeePercent: 10,
        baseFeeKnown: true,
        global: [],
        pool: [],
        tranche: [],
        ...over,
    };
}

const set = (
    address: string,
    startEpoch: number,
    feePercent: number,
): PerformanceFeeSchedule['tranche'][number] => ({
    address,
    startEpoch,
    feePercent,
    isFeeSet: true,
});

const cleared = (
    address: string,
    startEpoch: number,
): PerformanceFeeSchedule['tranche'][number] => ({
    address,
    startEpoch,
    feePercent: 0,
    isFeeSet: false,
});

const fee = (s: PerformanceFeeSchedule, tranche: string, epoch = CURRENT): number =>
    resolvePerformanceFee(s, POOL, tranche, epoch);

describe('resolvePerformanceFee — the README resolution rule', () => {
    it('no checkpoint at all → the base fee', () => {
        expect(fee(schedule(), JUNIOR)).toBe(10);
    });

    it('global only → the global checkpoint with the largest startEpoch <= E', () => {
        const s = schedule({
            global: [
                { startEpoch: 100, feePercent: 12 },
                { startEpoch: 110, feePercent: 11 },
            ],
        });
        expect(fee(s, JUNIOR)).toBe(11);
        expect(fee(s, JUNIOR, 105)).toBe(12);
        // Before the first global checkpoint: the base.
        expect(fee(s, JUNIOR, 99)).toBe(10);
    });

    it('a pool override applies to every tranche of that pool only', () => {
        const s = schedule({
            global: [{ startEpoch: 100, feePercent: 11 }],
            pool: [set(POOL, 110, 17)],
        });
        expect(fee(s, JUNIOR)).toBe(17);
        expect(fee(s, SENIOR)).toBe(17);
        expect(resolvePerformanceFee(s, OTHER_POOL, JUNIOR, CURRENT)).toBe(11);
    });

    it('a tranche override wins over the pool override', () => {
        const s = schedule({
            pool: [set(POOL, 110, 17)],
            tranche: [set(JUNIOR, 110, 20), set(SENIOR, 110, 15)],
        });
        expect(fee(s, JUNIOR)).toBe(20);
        expect(fee(s, MEZZ)).toBe(17);
        expect(fee(s, SENIOR)).toBe(15);
    });

    it('a cleared tranche override falls through to the pool', () => {
        const s = schedule({
            pool: [set(POOL, 100, 17)],
            tranche: [set(JUNIOR, 100, 20), cleared(JUNIOR, 115)],
        });
        expect(fee(s, JUNIOR, 110)).toBe(20);
        expect(fee(s, JUNIOR)).toBe(17);
    });

    it('a cleared pool override falls through to the global fee', () => {
        const s = schedule({
            global: [{ startEpoch: 90, feePercent: 12 }],
            pool: [set(POOL, 100, 17), cleared(POOL, 115)],
        });
        expect(fee(s, JUNIOR, 110)).toBe(17);
        expect(fee(s, JUNIOR)).toBe(12);
    });

    it('a cleared override with no global checkpoint falls to the base', () => {
        const s = schedule({ tranche: [cleared(JUNIOR, 100)] });
        expect(fee(s, JUNIOR)).toBe(10);
    });

    it('a SET override of 0 is a real 0%, not a fall-through', () => {
        const s = schedule({
            pool: [set(POOL, 100, 17)],
            tranche: [set(JUNIOR, 100, 0)],
        });
        expect(fee(s, JUNIOR)).toBe(0);
        const global0 = schedule({ global: [{ startEpoch: 100, feePercent: 0 }] });
        expect(fee(global0, JUNIOR)).toBe(0);
    });

    it('a future checkpoint does not apply yet', () => {
        const s = schedule({
            global: [{ startEpoch: CURRENT + 1, feePercent: 12 }],
            pool: [set(POOL, CURRENT + 1, 17)],
            tranche: [set(JUNIOR, CURRENT + 1, 20)],
        });
        expect(fee(s, JUNIOR)).toBe(10);
        expect(fee(s, JUNIOR, CURRENT + 1)).toBe(20);
        expect(fee(s, MEZZ, CURRENT + 1)).toBe(17);
    });

    it('unknown base fee, needed → NaN (fail closed, never a guessed 10)', () => {
        const s = schedule({ baseFeeKnown: false, baseFeePercent: 0 });
        expect(fee(s, JUNIOR)).toBeNaN();
    });

    it('unknown base fee, NOT needed → the resolved fee', () => {
        const s = schedule({
            baseFeeKnown: false,
            baseFeePercent: 0,
            global: [{ startEpoch: 100, feePercent: 11 }],
            tranche: [set(SENIOR, 100, 15)],
        });
        expect(fee(s, SENIOR)).toBe(15);
        expect(fee(s, JUNIOR)).toBe(11);
        // Before the first global checkpoint the base is needed again.
        expect(fee(s, JUNIOR, 99)).toBeNaN();
    });

    it('addresses compare case-insensitively', () => {
        const s = schedule({
            pool: [set(POOL.toUpperCase().replace('0X', '0x'), 100, 17)],
            tranche: [set(JUNIOR, 100, 20)],
        });
        expect(
            resolvePerformanceFee(s, POOL, JUNIOR.toUpperCase(), CURRENT),
        ).toBe(20);
        expect(resolvePerformanceFee(s, POOL, MEZZ, CURRENT)).toBe(17);
    });

    it('order of the checkpoint lists does not matter', () => {
        const s = schedule({
            tranche: [set(JUNIOR, 115, 20), set(JUNIOR, 100, 18), set(JUNIOR, 110, 19)],
        });
        expect(fee(s, JUNIOR)).toBe(20);
        expect(fee(s, JUNIOR, 112)).toBe(19);
    });

    it('fails closed on a fee outside 0..100, a bad epoch, or an ambiguous schedule', () => {
        expect(fee(schedule({ tranche: [set(JUNIOR, 100, 150)] }), JUNIOR)).toBeNaN();
        expect(fee(schedule({ tranche: [set(JUNIOR, 100, NaN)] }), JUNIOR)).toBeNaN();
        expect(fee(schedule({ baseFeePercent: -1 }), JUNIOR)).toBeNaN();
        expect(fee(schedule(), JUNIOR, NaN)).toBeNaN();
        expect(fee(schedule(), JUNIOR, 1.5)).toBeNaN();
        expect(fee(schedule(), JUNIOR, -1)).toBeNaN();
        expect(
            fee(
                schedule({ tranche: [set(JUNIOR, 100, 20), set(JUNIOR, 100, 18)] }),
                JUNIOR,
            ),
        ).toBeNaN();
    });
});

describe('tranchePerformanceFee / pendingPerformanceFeeChange', () => {
    it('nothing pending → current equals next, no change', () => {
        const s = schedule({ tranche: [set(JUNIOR, 100, 20)] });
        expect(tranchePerformanceFee(s, POOL, JUNIOR, CURRENT)).toEqual({
            epoch: CURRENT,
            currentPercent: 20,
            nextPercent: 20,
        });
        expect(pendingPerformanceFeeChange(s, POOL, JUNIOR, CURRENT)).toBeNull();
    });

    it('a change scheduled for the next epoch is pending', () => {
        const s = schedule({
            tranche: [set(JUNIOR, CURRENT + 1, 20)],
            pool: [set(POOL, CURRENT + 1, 17)],
        });
        expect(pendingPerformanceFeeChange(s, POOL, JUNIOR, CURRENT)).toEqual({
            current: 10,
            next: 20,
        });
        expect(pendingPerformanceFeeChange(s, POOL, MEZZ, CURRENT)).toEqual({
            current: 10,
            next: 17,
        });
    });

    it('a future checkpoint restating the fee in force is NOT a pending change', () => {
        const s = schedule({
            tranche: [set(JUNIOR, 100, 20), set(JUNIOR, CURRENT + 1, 20)],
            pool: [set(POOL, CURRENT + 1, 10)],
        });
        expect(pendingPerformanceFeeChange(s, POOL, JUNIOR, CURRENT)).toBeNull();
        // The pool restates the base fee 10: Mezzanine has nothing pending.
        expect(pendingPerformanceFeeChange(s, POOL, MEZZ, CURRENT)).toBeNull();
    });

    it('clearing an override at the next epoch is a pending change when the fee differs', () => {
        const s = schedule({
            tranche: [set(JUNIOR, 100, 20), cleared(JUNIOR, CURRENT + 1)],
        });
        expect(pendingPerformanceFeeChange(s, POOL, JUNIOR, CURRENT)).toEqual({
            current: 20,
            next: 10,
        });
    });

    it('an unknown fee is not announced as a change', () => {
        const s = schedule({
            baseFeeKnown: false,
            tranche: [set(JUNIOR, CURRENT + 1, 20)],
        });
        expect(pendingPerformanceFeeChange(s, POOL, JUNIOR, CURRENT)).toBeNull();
        expect(tranchePerformanceFee(s, POOL, JUNIOR, CURRENT).currentPercent).toBeNaN();
    });
});

describe('resolvePerformanceFee — more orderings', () => {
    it('an OLDER tranche override still wins over a NEWER pool override', () => {
        const s = schedule({
            tranche: [set(JUNIOR, 100, 20)],
            pool: [set(POOL, 120, 17)],
        });
        expect(fee(s, JUNIOR, 125)).toBe(20);
        expect(fee(s, MEZZ, 125)).toBe(17);
    });

    it('set → clear → set on one key', () => {
        const s = schedule({
            pool: [set(POOL, 90, 12)],
            tranche: [set(JUNIOR, 100, 20), cleared(JUNIOR, 110), set(JUNIOR, 120, 18)],
        });
        expect(fee(s, JUNIOR, 99)).toBe(12);
        expect(fee(s, JUNIOR, 105)).toBe(20);
        expect(fee(s, JUNIOR, 115)).toBe(12);
        expect(fee(s, JUNIOR, 120)).toBe(18);
    });

    it('the unknown schedule resolves everything to NaN', () => {
        expect(fee(unknownPerformanceFeeSchedule(), JUNIOR)).toBeNaN();
    });
});

describe('isScheduleCurrentFor — the subgraph has indexed up to the epoch start (less the grace)', () => {
    const START = 1_800_000_000;
    const at = (asOfTimestamp?: number): PerformanceFeeSchedule =>
        schedule(asOfTimestamp === undefined ? {} : { asOfTimestamp });
    const edge = START - PERFORMANCE_FEE_SCHEDULE_GRACE_SECONDS;

    it('exactly at the grace edge → current', () => {
        expect(isScheduleCurrentFor(at(edge), START)).toBe(true);
    });
    it('1 s inside the grace → current', () => {
        expect(isScheduleCurrentFor(at(edge + 1), START)).toBe(true);
    });
    it('1 s outside the grace → NOT current', () => {
        expect(isScheduleCurrentFor(at(edge - 1), START)).toBe(false);
    });
    it('past the epoch start → current', () => {
        expect(isScheduleCurrentFor(at(START + 86_400), START)).toBe(true);
    });
    it('no asOfTimestamp, or an unusable epoch start → NOT current', () => {
        expect(isScheduleCurrentFor(at(), START)).toBe(false);
        expect(isScheduleCurrentFor(at(NaN), START)).toBe(false);
        expect(isScheduleCurrentFor(at(START), NaN)).toBe(false);
        expect(isScheduleCurrentFor(at(START), 0)).toBe(false);
    });
    it('the grace is one hour', () => {
        expect(PERFORMANCE_FEE_SCHEDULE_GRACE_SECONDS).toBe(3600);
    });
});

describe('held now → performanceFeePercent; offered → nextEpochPerformanceFeePercent', () => {
    // Fee 10 now, 20 scheduled for the next epoch.
    const tranche = {
        id: JUNIOR,
        name: 'Junior',
        apy: '0.15',
        minApy: '0.15',
        maxApy: '0.15',
        poolCapacity: '5000',
        interestRate: '0.0027',
        performanceFeePercent: 10,
        nextEpochPerformanceFeePercent: 20,
    } as unknown as TrancheData;
    const pools = [
        { id: POOL, poolName: 'P', tranches: [tranche] } as unknown as PoolOverview,
    ];

    it('the offer helpers net with the NEXT epoch fee (20%)', () => {
        const net20 = netEffectiveApy(0.15, 20);
        expect(netTrancheApyBounds([tranche])).toEqual({ min: net20, max: net20 });
        expect(maxNetRateCeiling(pools)).toBe(net20);
        expect(pickHighestYieldTranche(pools)?.netApy).toBe(net20);
    });

    it('interest on a balance held now uses the CURRENT fee (10%)', () => {
        const weekly = weeklyInterest([
            {
                balance: 1000,
                epochRate: 0.0027,
                feePercent: feePercentOf(tranche),
            },
        ]);
        expect(weekly).toBeCloseTo(1000 * 0.0027 * 0.9, 12);
    });
});

describe('fail closed across JSON (a NaN fee is null after JSON)', () => {
    const unknownTranche = {
        id: JUNIOR,
        name: 'Junior',
        apy: '0.15',
        minApy: '0.15',
        maxApy: '0.15',
        poolCapacity: '5000',
        performanceFeePercent: NaN,
        nextEpochPerformanceFeePercent: NaN,
    };
    const roundTripped = JSON.parse(JSON.stringify(unknownTranche)) as TrancheData;

    it('the round trip turns NaN into null', () => {
        expect(roundTripped.performanceFeePercent).toBeNull();
        expect(roundTripped.nextEpochPerformanceFeePercent).toBeNull();
    });

    it('null is unknown — never replaced by the legacy scalar', () => {
        expect(feePercentOf(roundTripped, 10)).toBeNaN();
        expect(offerFeePercentOf(roundTripped, 10)).toBeNaN();
        expect(netTrancheApyBounds([roundTripped], 10)).toBeNull();
        const pools = [
            { id: POOL, poolName: 'P', tranches: [roundTripped] } as unknown as PoolOverview,
        ];
        expect(maxNetRateCeiling(pools, 10)).toBeNull();
        expect(pickHighestYieldTranche(pools)).toBeNull();
        const slice = JSON.parse(
            JSON.stringify({ balance: 1000, epochRate: 0.003, feePercent: NaN }),
        ) as { balance: number; epochRate: number; feePercent: number | null };
        expect(slice.feePercent).toBeNull();
        expect(weeklyInterest([slice], 10)).toBeNull();
    });

    it('only an ABSENT fee takes the scalar', () => {
        expect(feePercentOf({}, 10)).toBe(10);
        expect(offerFeePercentOf({}, 10)).toBe(10);
        expect(weeklyInterest([{ balance: 1000, epochRate: 0.003 }], 10)).toBeCloseTo(
            1000 * 0.003 * 0.9,
            12,
        );
    });
});

describe('feePercentOf', () => {
    it("the tranche's own fee wins; the fallback serves a fee-less tranche; else NaN", () => {
        expect(feePercentOf({ performanceFeePercent: 15 }, 10)).toBe(15);
        expect(feePercentOf({ performanceFeePercent: 0 }, 10)).toBe(0);
        expect(feePercentOf({}, 10)).toBe(10);
        expect(feePercentOf({})).toBeNaN();
        expect(feePercentOf(undefined, null)).toBeNaN();
        // Present but unusable: unknown, never the fallback.
        expect(feePercentOf({ performanceFeePercent: null }, 10)).toBeNaN();
        expect(feePercentOf({ performanceFeePercent: 120 }, 10)).toBeNaN();
        expect(offerFeePercentOf({ nextEpochPerformanceFeePercent: 15 }, 10)).toBe(15);
        expect(offerFeePercentOf({ nextEpochPerformanceFeePercent: NaN }, 10)).toBeNaN();
    });
});
