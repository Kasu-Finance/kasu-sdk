import { BigNumber, ContractTransaction } from 'ethers';

import { UserLending } from '../services/UserLending/user-lending';

import { READ_ONLY_MESSAGE } from './read-only';
import { DepositParams, KycParams, WithdrawParams } from './types';

/**
 * High-level facade for deposit and withdrawal operations.
 *
 * Integrators use this to submit on-chain transactions without
 * worrying about internal encoding details.
 */
export class DepositsFacade {
    constructor(
        private _userLending: UserLending,
        private _chainId: string,
        /**
         * True when the SDK holds a Provider rather than a Signer. Optional and
         * defaulting to false so constructing this facade directly keeps
         * working; `Kasu` always passes it.
         */
        private _isReadOnly = false,
    ) {}

    /**
     * Refuse a write BEFORE touching the contract.
     *
     * ethers would throw its own "sending a transaction requires a signer" a
     * few frames deeper, after the params have been encoded — a message that
     * says nothing about how to get a signer onto THIS object. Failing here
     * names the fix.
     */
    private assertWritable(): void {
        if (this._isReadOnly) {
            throw new Error(READ_ONLY_MESSAGE);
        }
    }

    /**
     * Submit a deposit request.
     *
     * The integrator must first obtain a KYC signature via the Nexera flow
     * using the params from `buildKycParams()`.
     *
     * ```ts
     * const kycParams = kasu.deposits.buildKycParams('0xUser...');
     * // ... obtain kycSignature from your backend via Nexera ...
     * const tx = await kasu.deposits.deposit({
     *   poolId: '0x...',
     *   trancheId: '0x...',
     *   amount: parseUnits('1000', 6), // 6 decimals for USDC/AUDD; use token's actual decimals
     *   kycSignature: { blockExpiration, signature },
     * });
     * ```
     */
    async deposit(params: DepositParams): Promise<ContractTransaction> {
        this.assertWritable();
        return await this._userLending.requestDepositWithKyc(
            params.poolId,
            params.trancheId,
            params.amount,
            params.swapData ?? '0x',
            params.fixedTermConfigId ?? 0,
            params.depositData ?? '0x',
            params.kycSignature,
            params.ethValue ?? '0',
        );
    }

    /**
     * Submit a withdrawal request for a specific stable asset amount.
     */
    async withdraw(params: WithdrawParams): Promise<ContractTransaction> {
        this.assertWritable();
        return await this._userLending.requestWithdrawalInAsset(
            params.poolId,
            params.trancheId,
            params.amount,
        );
    }

    /**
     * Withdraw the entire balance from a tranche.
     */
    async withdrawMax(
        poolId: string,
        trancheId: string,
        userAddress: string,
    ): Promise<ContractTransaction> {
        this.assertWritable();
        return await this._userLending.requestWithdrawalMax(
            poolId,
            trancheId,
            userAddress,
        );
    }

    /**
     * The payouts held for `user` in `poolId`, in the stable token's base
     * units (`LendingPoolManager.userClaimableAssets`). A clearing that could
     * not transfer a withdrawal payout or a deposit refund to the lender holds
     * it here; `claimAssets` pays it out. Read on-chain.
     */
    async getUserClaimableAssets(
        poolId: string,
        userAddress: string,
    ): Promise<BigNumber> {
        return await this._userLending.getUserClaimableAssets(
            poolId,
            userAddress,
        );
    }

    /**
     * Claim every payout held for the connected wallet in `poolId`. The
     * funds go to the connected wallet: there is no recipient parameter, by
     * design. Reverts with `NoAssetsToClaim` when nothing is held.
     */
    async claimAssets(poolId: string): Promise<ContractTransaction> {
        this.assertWritable();
        return await this._userLending.claimAssets(poolId);
    }

    /**
     * Build KYC signature parameters for the Nexera verification flow.
     *
     * The integrator is responsible for sending these to their backend,
     * which obtains the signature from Nexera's signing service.
     */
    buildKycParams(userAddress: `0x${string}`): KycParams {
        return this._userLending.buildKycSignatureParams(
            userAddress,
            this._chainId,
        );
    }

    /**
     * Check whether the pool's clearing is pending
     * (`ClearingCoordinator.isLendingPoolClearingPending`): the previous
     * epoch's clearing has not ended, or it is clearing time and this
     * epoch's clearing has not ended.
     *
     * Deposits and withdrawals are NOT paused while it is: a request made
     * then is accepted and waits for a later clearing — inside the clearing
     * window it is tagged for the next epoch's; while a late clearing is
     * pending outside the window, for the current epoch's. What the
     * contracts refuse while it is pending is cancelling a request
     * (`CannotCancelRequestIfClearingIsPending`, the pool manager's
     * `forceCancelWithdrawalRequest` included), and the pool manager's
     * operations: accepting a withdrawal between clearings
     * (`CannotProcessRequestIfClearingIsPending`), repayments, loss reports,
     * forced immediate withdrawals, stopping the pool, pool settings such as
     * the desired draw amount, and ending or manually locking a fixed-term
     * deposit (`ClearingIsPending`).
     */
    async isClearingPending(poolId: string): Promise<boolean> {
        return await this._userLending.isClearingPending(poolId);
    }

    /**
     * Get the current epoch number.
     */
    async getCurrentEpoch(): Promise<string> {
        return await this._userLending.getCurrentEpoch();
    }
}
