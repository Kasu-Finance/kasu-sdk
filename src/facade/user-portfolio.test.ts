import { unknownPerformanceFeeSchedule } from '../domain/performance-fee';
import { DataService } from '../services/DataService/data-service';
import { FEE_CHAIN } from '../services/fee-chain-internal';
import { Portfolio } from '../services/Portfolio/portfolio';
import { UserLending } from '../services/UserLending/user-lending';

import { PortfolioFacade } from './user-portfolio';

describe('PortfolioFacade.getPositions — one fee schedule read', () => {
    it('reads the schedule once, in parallel with the pools, and passes it to both', async () => {
        const schedule = unknownPerformanceFeeSchedule();
        const getCurrentPerformanceFeeSchedule = jest.fn(() =>
            Promise.resolve(schedule),
        );
        const getPerformanceFeeSchedule = jest.fn();
        const getPoolOverview = jest.fn(() => Promise.resolve([]));
        const getPortfolioLendingData = jest.fn(() => Promise.resolve([]));
        const getPortfolioSummary = jest.fn(() => Promise.resolve({}));

        const readChainNow = jest.fn(() =>
            Promise.resolve({ epoch: 120, nowSeconds: 1 }),
        );
        const facade = new PortfolioFacade(
            {
                [FEE_CHAIN]: {
                    readChainNow,
                    currentSchedule: getCurrentPerformanceFeeSchedule,
                },
                getPerformanceFeeSchedule,
                getPoolOverview,
            } as unknown as DataService,
            {
                getCurrentEpoch: jest.fn(() => Promise.reject(new Error('not used'))),
            } as unknown as UserLending,
            {
                getPortfolioLendingData,
                getPortfolioSummary,
            } as unknown as Portfolio,
        );

        await facade.getPositions('0x0000000000000000000000000000000000000001');

        expect(getCurrentPerformanceFeeSchedule).toHaveBeenCalledTimes(1);
        // One chain read, shared by the epoch and the fee check.
        expect(readChainNow).toHaveBeenCalledTimes(1);
        expect(getCurrentPerformanceFeeSchedule).toHaveBeenCalledWith('120', {
            epoch: 120,
            nowSeconds: 1,
        });
        expect(getPerformanceFeeSchedule).not.toHaveBeenCalled();
        // The pending read itself is handed on: the schedule read runs in
        // parallel with the pool read, and the summary reuses it.
        const passedToOverview = (getPoolOverview.mock.calls[0] as unknown[])[2];
        const passedToSummary = (getPortfolioSummary.mock.calls[0] as unknown[])[3];
        expect(passedToOverview).toBe(passedToSummary);
        await expect(passedToOverview).resolves.toBe(schedule);
        expect(getPoolOverview.mock.calls[0]).toEqual(
            expect.arrayContaining(['120', undefined]),
        );
        expect((getPortfolioSummary.mock.calls[0] as unknown[]).slice(0, 3)).toEqual([
            '0x0000000000000000000000000000000000000001',
            [],
            '120',
        ]);
    });
});
