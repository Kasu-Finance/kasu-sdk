import { DataService } from '../services/DataService/data-service';
import { ChainNow } from '../services/DataService/performance-fees';
import { UserLending } from '../services/UserLending/user-lending';

/**
 * The current epoch for a facade read, and the chain facts the fee checks
 * need — from ONE chain round trip (`DataService.readChainNow`), which the
 * caller passes on so the fee check does not ask the chain again.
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
    const chain = await dataService.readChainNow();
    const epochId = Number.isSafeInteger(chain.epoch)
        ? String(chain.epoch)
        : await userLending.getCurrentEpoch();
    return { epochId, chain };
}
