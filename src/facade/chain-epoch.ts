import { DataService } from '../services/DataService/data-service';
import { ChainNow } from '../services/DataService/performance-fees';
import { FEE_CHAIN } from '../services/fee-chain-internal';
import { UserLending } from '../services/UserLending/user-lending';

/**
 * The current epoch for a facade read, and the chain facts the fee checks
 * need — from ONE fresh chain round trip (`DataService[FEE_CHAIN]
 * .readChainNow`), which the caller passes straight on (through the internal
 * `FEE_CHAIN` methods) so the fee check does not ask the chain again.
 *
 * Only when the chain's epoch could not be read does it fall back to
 * `UserLending.getCurrentEpoch()`, which rejects as the facades always did
 * when the epoch is unreadable. The fees of that read are then unknown
 * (`clock-unavailable`): `chain.epoch` stays `NaN`.
 */
export async function currentEpochAndChain(
    dataService: DataService,
    userLending: UserLending,
): Promise<{ epochId: string; chain: ChainNow }> {
    const chain = await dataService[FEE_CHAIN].readChainNow();
    const epochId = Number.isSafeInteger(chain.epoch)
        ? String(chain.epoch)
        : await userLending.getCurrentEpoch();
    return { epochId, chain };
}
