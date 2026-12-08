import { unknownPerformanceFeeSchedule } from '../domain/performance-fee';
import { DataService } from '../services/DataService/data-service';
import { Portfolio } from '../services/Portfolio/portfolio';
import { UserLending } from '../services/UserLending/user-lending';

import { PortfolioFacade } from './user-portfolio';

describe('PortfolioFacade.getPositions — one fee schedule read', () => {
    it('reads the schedule once and passes it to the pool overview and the summary', async () => {
        const schedule = unknownPerformanceFeeSchedule();
        const getCurrentPerformanceFeeSchedule = jest.fn(() =>
            Promise.resolve(schedule),
        );
        const getPerformanceFeeSchedule = jest.fn();
        const getPoolOverview = jest.fn(() => Promise.resolve([]));
        const getPortfolioLendingData = jest.fn(() => Promise.resolve([]));
        const getPortfolioSummary = jest.fn(() => Promise.resolve({}));

        const facade = new PortfolioFacade(
            {
                getCurrentPerformanceFeeSchedule,
                getPerformanceFeeSchedule,
                getPoolOverview,
            } as unknown as DataService,
            {
                getCurrentEpoch: () => Promise.resolve('120'),
            } as unknown as UserLending,
            {
                getPortfolioLendingData,
                getPortfolioSummary,
            } as unknown as Portfolio,
        );

        await facade.getPositions('0x0000000000000000000000000000000000000001');

        expect(getCurrentPerformanceFeeSchedule).toHaveBeenCalledTimes(1);
        expect(getCurrentPerformanceFeeSchedule).toHaveBeenCalledWith('120');
        expect(getPerformanceFeeSchedule).not.toHaveBeenCalled();
        expect(getPoolOverview).toHaveBeenCalledWith('120', undefined, schedule);
        expect(getPortfolioSummary).toHaveBeenCalledWith(
            '0x0000000000000000000000000000000000000001',
            [],
            '120',
            schedule,
        );
    });
});
