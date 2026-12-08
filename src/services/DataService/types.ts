import {
    BadAndDoubtfulDebtsItems,
    KeyCreditMetricsDirectus,
} from './directus-types';

export interface PoolOverview {
    poolName: string;
    subheading?: string;
    /**
     * Month/year the strategy began operating, editor-authored in Directus.
     * Absent until the CMS column is populated.
     */
    operatingSince?: string;
    id: string;
    enabled: boolean;
    isOversubscribed: boolean;
    apy: number;
    description: string;
    liteDescription: string;
    thumbnailImageUrl: string;
    bannerImageUrl: string;
    strategyDeckUrl: string;
    tranches: TrancheData[];
    totalValueLocked: {
        total: string;
        offchain: string;
    };
    loansUnderManagement: string;
    yieldEarned: string;
    poolCapacity: string;
    poolCapacityPercentage: string;
    activeLoans: string;
    assetClass: string;
    security: string[];
    industryExposure: string;
    poolApyStructure: 'Variable' | 'Fixed';
    apyExpiryDate: number | null;
    poolInvestmentTerm: string;
    loanStructure: string;
    loanFundsOriginated: string;
    requestEpochsInAdvance: string;
    isActive: boolean;
}

export interface PoolDelegateProfileAndHistory {
    id: string;
    delegateLendingHistory: number;
    assetClasses: string;
    otherKASUPools: {
        id: string;
        name: string;
        isActive: boolean;
        isOversubscribed: boolean;
    }[];
    totalLoanFundsOriginated: number;
    totalLoansOriginated: number;
    loansUnderManagement: number;
    historicLossRate: number;
    region?: string;
    onTimeRate?: number;
}

export interface PoolTranche {
    id: string;
    poolIdFK: string;
    apy: string;
    minimalDepositThreshold: string;
    maximalDepositThreshold: string;
    /**
     * HELD NOW: the performance fee charged on this tranche's interest in the
     * epoch the call was made for (the current epoch), as a PERCENTAGE IN
     * 0..100 (`15` = 15%) — the tranche override, else the pool override,
     * else the global fee (`resolvePerformanceFee`). Net interest on a
     * balance already lent with it. `NaN` (`null` after JSON) when it cannot
     * be resolved — the schedule unreadable, or the subgraph behind the
     * start of the epoch: render "no rate", never substitute a fee.
     */
    performanceFeePercent: number;
    /**
     * OFFERED: the fee for the NEXT epoch, same units — net a rate offered to
     * money not yet lent with it (a deposit made now earns from the next
     * epoch; every fee change starts there). Never final: it is as of the
     * schedule's `asOfTimestamp`. `NaN` when the schedule was more than an
     * hour old at read time. A result you hold or cache must be re-read
     * within that window and on every epoch change: the SDK cannot age a
     * value you already hold. Equals `performanceFeePercent` when no change
     * is pending. `NaN` when unknown.
     */
    nextEpochPerformanceFeePercent: number;
}

export interface RiskManagement {
    id: string;
    poolIdFK: string;
    items: RiskManagementItem[];
    riskPerformance: RiskPerformance;
}

export interface RiskManagementItem {
    description: string;
    name: string;
    group: string;
    tooltip: string;
}

export interface RiskPerformance {
    id: string;
    firstLossCapital: number;
    poolLossRate: number;
    independentRiskScore: number;
    communityRating: number;
}

export interface TrancheData {
    id: string;
    /**
     * Current amount lent through this tranche, in the pool's stable-asset
     * units, from the subgraph tranche entity.
     */
    balance: string;
    minApy: string;
    maxApy: string;
    apy: string;
    averageApy: string;
    maximumDeposit: string;
    minimumDeposit: string;
    poolCapacity: string;
    poolCapacityPercentage: string;
    name: string;
    interestRate: string;
    fixedTermConfig: {
        configId: string;
        apy: string;
        epochLockDuration: string;
        epochInterestRate: string;
        fixedTermDepositStatus: 'Everyone' | 'AllowlistedOnly';
        fixedTermDepositAllowlist: {
            isAllowlisted: boolean;
            userId: string;
        }[];
    }[];
    /**
     * HELD NOW: the performance fee charged on this tranche's interest in the
     * epoch the call was made for (the current epoch), as a PERCENTAGE IN
     * 0..100 (`15` = 15%) — the tranche override, else the pool override,
     * else the global fee (`resolvePerformanceFee`). Net interest on a
     * balance already lent with it. `NaN` (`null` after JSON) when it cannot
     * be resolved — the schedule unreadable, or the subgraph behind the
     * start of the epoch: render "no rate", never substitute a fee.
     */
    performanceFeePercent: number;
    /**
     * OFFERED: the fee for the NEXT epoch, same units — net a rate offered to
     * money not yet lent with it (a deposit made now earns from the next
     * epoch; every fee change starts there). Never final: it is as of the
     * schedule's `asOfTimestamp`. `NaN` when the schedule was more than an
     * hour old at read time. A result you hold or cache must be re-read
     * within that window and on every epoch change: the SDK cannot age a
     * value you already hold. Equals `performanceFeePercent` when no change
     * is pending. `NaN` when unknown.
     */
    nextEpochPerformanceFeePercent: number;
}

export interface FinancialReportingDocuments {
    id: string;
    poolIdFK: string;
    documents: {
        id: number;
        date_created: string;
        name: string;
        description: string;
        document: string;
        version: number;
        financialReportingDocumentsFK: string;
    }[];
}

export interface PoolCreditMetrics {
    id: string;
    poolIdFK: string;
    keyCreditMetrics: {
        keyCreditMetric: KeyCreditMetricsDirectus;
        mostRecentQuarter: number;
        previousFiscalYear: number;
        priorMonth: number;
    }[];
}

export interface BadAndDoubtfulDebts {
    id: string;
    poolIdFK: string;
    items: {
        totalLifetimeAmount: number | null;
        totalLifetimePercentage: number | null;
        monthlyAverageAmount: number | null;
        monthlyAveragePercentage: number | null;
        currentAmount: number | null;
        currentPercentage: number | null;
        item: BadAndDoubtfulDebtsItems;
    }[];
}

export interface PoolRepayment {
    id: string;
    poolIdFK: string;
    currentTotalEndBorrowers: number;
    repaymentsFileUrl: string;
    upcomingLendingFundsFlow: {
        tooltip: string;
        name: string;
        value: number;
    }[];
    cumulativeLendingFundsFlow: {
        tooltip: string;
        name: string;
        value: number;
    }[];
    cumulativeLendingAndWithdrawals: {
        tooltip: string;
        name: string;
        value: number;
    }[];
    lendingAndWithdrawalRequests: {
        tooltip: string;
        name: string;
        value: number;
    }[];
}

export interface LendingTotals {
    totalValueLocked: number;
    loansUnderManagement: number;
    totalLoanFundsOriginated: number;
    totalYieldEarned: number;
    totalLossRate: number;
}
