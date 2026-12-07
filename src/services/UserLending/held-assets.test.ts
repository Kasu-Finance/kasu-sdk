/**
 * Held payouts (2026-11 contract upgrade): the on-chain read and the claim.
 *
 * A fake provider answers `eth_call` from the GENERATED manager interface, and
 * a random wallet's `sendTransaction` is captured, so each spec checks the
 * exact call the SDK makes — selector, target and arguments.
 */
import { BigNumber, ethers, providers } from 'ethers';

import { ILendingPoolManagerAbi__factory } from '../../contracts';
import { CHAIN_CONFIGS } from '../../facade/chain-configs';
import { DepositsFacade } from '../../facade/deposits';
import { READ_ONLY_MESSAGE } from '../../facade/read-only';
import { SdkConfig } from '../../sdk-config';

import { UserLending } from './user-lending';

const MANAGER = ILendingPoolManagerAbi__factory.createInterface();
const POOL = '0x000000000000000000000000000000000000a001';
const USER = '0xabcdef0000000000000000000000000000000001';
const base = CHAIN_CONFIGS.base;

function sdkConfig(): SdkConfig {
    return new SdkConfig({
        subgraphUrl: base.subgraphUrl,
        contracts: base.contracts,
        directusUrl: '',
        UNUSED_LENDING_POOL_IDS: [],
        isLiteDeployment: false,
    });
}

function fakeProvider(
    held: BigNumber,
    seen: { to: string; data: string }[],
): providers.StaticJsonRpcProvider {
    const provider = new providers.StaticJsonRpcProvider(
        'http://example.invalid',
        8453,
    );
    provider.call = async (tx): Promise<string> => {
        const resolved = await ethers.utils.resolveProperties(tx);
        seen.push({
            to: resolved.to ?? '',
            data: ethers.utils.hexlify(resolved.data ?? '0x'),
        });
        return MANAGER.encodeFunctionResult('userClaimableAssets', [held]);
    };
    return provider;
}

describe('UserLending.getUserClaimableAssets', () => {
    it('reads LendingPoolManager.userClaimableAssets(pool, user)', async () => {
        const seen: { to: string; data: string }[] = [];
        const lending = new UserLending(
            sdkConfig(),
            fakeProvider(BigNumber.from(1_234_567), seen),
        );

        const held = await lending.getUserClaimableAssets(POOL, USER);

        expect(held.toString()).toBe('1234567');
        expect(seen).toHaveLength(1);
        expect(seen[0].to.toLowerCase()).toBe(
            base.contracts.LendingPoolManager.toLowerCase(),
        );
        const [pool, user] = MANAGER.decodeFunctionData(
            'userClaimableAssets',
            seen[0].data,
        );
        expect(pool).toBe(ethers.utils.getAddress(POOL));
        expect(user).toBe(ethers.utils.getAddress(USER));
    });
});

describe('UserLending.claimAssets', () => {
    it('sends claimAssets(pool) — one argument, no recipient — to the manager', async () => {
        const provider = fakeProvider(BigNumber.from(0), []);
        const wallet = ethers.Wallet.createRandom().connect(provider);
        const sent: ethers.providers.TransactionRequest[] = [];
        jest.spyOn(wallet, 'sendTransaction').mockImplementation(async (tx) => {
            sent.push(await ethers.utils.resolveProperties(tx));
            return {
                hash: `0x${'ab'.repeat(32)}`,
                wait: jest.fn(),
            } as unknown as providers.TransactionResponse;
        });
        const lending = new UserLending(sdkConfig(), wallet);

        await lending.claimAssets(POOL);

        expect(sent).toHaveLength(1);
        expect(String(sent[0].to).toLowerCase()).toBe(
            base.contracts.LendingPoolManager.toLowerCase(),
        );
        const data = String(sent[0].data);
        expect(data.slice(0, 10)).toBe(MANAGER.getSighash('claimAssets'));
        // The contract's only lender entry point: claimAssets(address).
        expect(MANAGER.getSighash('claimAssets')).toBe(
            ethers.utils.id('claimAssets(address)').slice(0, 10),
        );
        expect([...MANAGER.decodeFunctionData('claimAssets', data)]).toEqual([
            ethers.utils.getAddress(POOL),
        ]);
    });
});

describe('DepositsFacade — held payouts', () => {
    it('refuses a claim on a read-only instance before touching the contract', async () => {
        const lending = {
            claimAssets: jest.fn(),
        } as unknown as UserLending;
        const facade = new DepositsFacade(lending, '8453', true);
        await expect(facade.claimAssets(POOL)).rejects.toThrow(
            READ_ONLY_MESSAGE,
        );
        expect(
            (lending as unknown as { claimAssets: jest.Mock }).claimAssets,
        ).not.toHaveBeenCalled();
    });

    it('passes the read and the claim through', async () => {
        const lending = {
            getUserClaimableAssets: jest
                .fn()
                .mockResolvedValue(BigNumber.from(5)),
            claimAssets: jest.fn().mockResolvedValue({ hash: '0x01' }),
        };
        const facade = new DepositsFacade(
            lending as unknown as UserLending,
            '8453',
        );
        await expect(
            facade.getUserClaimableAssets(POOL, USER),
        ).resolves.toEqual(BigNumber.from(5));
        expect(lending.getUserClaimableAssets).toHaveBeenCalledWith(POOL, USER);
        await facade.claimAssets(POOL);
        expect(lending.claimAssets).toHaveBeenCalledWith(POOL);
    });
});
