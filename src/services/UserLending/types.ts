import { BigNumber } from 'ethers';

import { UserRequestStatus } from './subgraph-types';

export interface UserInvestment {
    id: string;
    totalAmountInvested: number;
    weightedAverageAPY: number;
    totalYieldEarned: number;
    userTrancheData: UserTrancheData[];
}

export interface UserTrancheData {
    id: string;
    totalAmountInvested: number;
    trancheAPY: number;
    yieldEarned: number;
}

export interface UserTransactions {
    id: string;
    request: string;
    tranche: string;
    requested: number;
    accepted: number;
    rejected: number;
    timestamp: number;
    status: string;
}

export interface UserRequest {
    id: string;
    userId: string;
    lendingPool: {
        id: string;
        name: string;
        tranches: { orderId: string }[];
    };
    requestType: 'Deposit' | 'Withdrawal';
    trancheId: string;
    trancheName: string;
    /**
     * The amount still OUTSTANDING on the request, in assets (the
     * deployment's stable token, display units) — not the amount first asked
     * for: the subgraph takes accepted and rejected amounts off it, and a
     * cancellation zeroes it. A deposit's figure is the asset amount as the
     * subgraph holds it (top-ups included); a withdrawal's is its remaining
     * tranche shares at the tranche's current share price.
     */
    requestedAmount: string;
    /** Assets accepted so far — deposited, or paid out for a withdrawal. */
    acceptedAmount: string;
    /** Assets rejected and returned — deposits only; 0 for a withdrawal. */
    rejectedAmount: string;
    timestamp: EpochTimeStamp;
    status: UserRequestStatus;
    canCancel: boolean;
    events: UserRequestEvent[];
    nftId: string;
    /** The request tranche's GROSS base APY (0..1 fraction). */
    apy: string;
    /**
     * HELD NOW: the performance fee of the request's tranche (`trancheId`)
     * in the epoch the call was made for, percent 0..100. `NaN` (`null` after
     * JSON) = unknown, e.g. when the fee schedule could not be read.
     */
    performanceFeePercent: number;
    /**
     * OFFERED: that tranche's fee for the next epoch, same units — net `apy`
     * and `fixedTermConfig.apy` with it for a request still pending (money
     * not yet lent earns from the next epoch). As of the fee schedule's
     * `asOfTimestamp`. `NaN` when the schedule was more than an hour old at
     * read time. A result you hold or cache must be re-read within that
     * window and on every epoch change: the SDK cannot age a value you
     * already hold.
     */
    nextEpochPerformanceFeePercent: number;
    fixedTermConfig:
        | {
              configId: string;
              apy: string;
              epochLockDuration: string;
              epochInterestRate: string;
          }
        | undefined;
}

export interface UserRequestEvent {
    id: string;
    requestType:
        | 'Initiated'
        | 'Increased'
        | 'Cancelled'
        | 'Accepted'
        | 'Rejected'
        | 'Reallocated'
        | 'Forced';
    assetAmount: string;
    totalRequested: string;
    totalAccepted: string;
    totalRejected: string;
    index: number;
    timestamp: EpochTimeStamp;
    transactionHash: string;
    trancheName: string;
    trancheId: string;
    /** The event tranche's GROSS base APY (0..1 fraction). */
    apy: string;
    /**
     * The CURRENT epoch's performance fee of the event's tranche
     * (`trancheId`) — the epoch the call was made for — percent 0..100. NOT
     * the fee charged in the event's own epoch (`epochId`): for that, read
     * the subgraph's `LendingPoolTrancheEpochPerformanceFee`, or
     * `resolveTranchePerformanceFeeRaw`. `NaN` = unknown.
     */
    performanceFeePercent: number;
    epochId: string;
}
export interface UserTrancheBalance {
    userId: string;
    address: string;
    yieldEarned: number;
    balance: string;
    availableToWithdraw: BigNumber;
    trancheId: string;
}

export type PortfolioUserTrancheBalance = Map<
    string,
    {
        trancheId: string;
        yieldEarned: number;
        userBalance: string;
    }[]
>;

export interface UserPoolBalance {
    poolId: string;
    yieldEarned: number;
    balance: BigNumber;
}

export enum UserRequestType {
    DEPOSIT = 'DepositRequest',
    WITHDRAW = 'WithdrawRequest',
}

export enum UserRequestEventType {
    DEPOSIT_INITIATED = 'DepositInitiated',
    ACCEPTED = 'DepositAccepted',
    REJECTED = 'DepositRejected',
    CANCELLED = 'DepositCancelled',
    WITHDRAWAL_INITIATED = 'WithdrawalInitiated',
}

export interface UserApyBonus {
    balance: BigNumber;
    lifetime: number;
}
