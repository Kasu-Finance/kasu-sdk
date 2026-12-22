import { ChainConfigEntry, SupportedChain } from './types';

/**
 * Browser-viable XDC RPCs only. `rpc.xdc.org` / `erpc.xdc.org` answer OPTIONS
 * without `access-control-allow-origin`, so a browser call hangs on preflight
 * — they must never appear here. The four below ship CORS `*` and are DISTINCT
 * operators, so one vendor incident cannot exhaust the list. Order is a
 * STARTING preference only; consumers are expected to fold the list into their
 * own failover. Shared by both XDC deployments (same chain, same endpoints).
 */
const XDC_RPC_URLS: string[] = [
    'https://rpc.ankr.com/xdc',
    'https://rpc.xdcrpc.com',
    'https://rpc.xinfin.network',
    'https://rpc.primenumbers.xyz/',
];

/**
 * XDC RPCs that serve PAST state, for `getPoolTvlHistory` (each verified
 * with `externalTVLOfPool` at old blocks, CORS `*`), in fallback order. Not
 * `rpc.xdcrpc.com`, which refuses older blocks, and never `rpc.xdc.org` /
 * `erpc.xdc.org`. Public and rate-limited.
 */
const XDC_HISTORY_RPC_URLS: string[] = [
    'https://rpc.primenumbers.xyz/',
    'https://rpc.ankr.com/xdc',
];

/**
 * Base RPCs that serve PAST state, in fallback order (each verified with
 * `externalTVLOfPool` at old blocks; all answer CORS). Not
 * `base-rpc.publicnode.com`, the default read RPC, which refuses old state.
 * Public and rate-limited.
 */
const BASE_HISTORY_RPC_URLS: string[] = [
    'https://mainnet.base.org',
    'https://base.drpc.org',
    'https://1rpc.io/base',
];

/**
 * Built-in chain configurations for Kasu-supported networks.
 *
 * Usage:
 * ```ts
 * import { CHAIN_CONFIGS } from '@kasufinance/kasu-sdk';
 * const base = CHAIN_CONFIGS.base;
 * ```
 */
export const CHAIN_CONFIGS: Record<SupportedChain, ChainConfigEntry> = {
    base: {
        chainId: 8453,
        name: 'Base Mainnet',
        isLiteDeployment: false,
        contracts: {
            // The KASU token: `KSULocking.ksuToken()` and `KSULockBonus.ksuToken()`
            // since the 2026-11 upgrade. The earlier KSU proxy is used by no
            // contract any more — locking, the lock bonus and loyalty
            // rewards all hold and pay KASU.
            KSUToken: '0xCa506b64bD6bba01BA5f166B6d8DB99b8415ca50', // gitleaks:allow (a public address, not a key)
            IKSULocking: '0xB145C061684C701c2C018A3f322aa14F5A553CE1',
            IKSULockBonus: '0xEEDE30AcF16caFf49c1a48F75185C67Be2e20B40',
            LendingPoolManager: '0xE1Be322323a412579b4A09fB08ff4bfcA12096B5',
            UserManager: '0x5Dc8D315a80fd99AbEF0f327B9a52a3FBC3C93f3',
            KasuAllowList: '0x807A7e119EBf0282420b5Ca0e0056c0525cBf8BB',
            SystemVariables: '0x193Bb02A24F5562b58fEB86550e6f09Bb6c41f69',
            KsuPrice: '0x221a54CbbD5f490Bd8e77CF36acBA4B1304E5c1b',
            UserLoyaltyRewards: '0xB4784f69Bb1F1076F50907cB0a815908a719D635',
            ClearingCoordinator: '0x2cF12A6d91fa4bEB5a4C17589a03e78F88f57DE2',
            KasuNFTs: '0x4946fF5f1a6550524C425479022D50446AA2968E',
            ExternalTVL: '0x662379FEBb3e4F91400B5f7d4f7F7ce4699F3c9F',
        },
        // A STABLE Goldsky tag, not a version: the tag is moved to each new
        // subgraph version once it has synced, so a subgraph upgrade needs no
        // SDK release. The version behind it is recorded in kasu-subgraph.
        subgraphUrl:
            'https://api.goldsky.com/api/public/project_cmgzlpxm300765np2a19421om/subgraphs/kasu-base/prod/gn',
        directusUrl: 'https://kasu-finance.directus.app/',
        unusedPoolIds: [],
        poolMetadataMapping: undefined,
        stableAsset: {
            address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
            symbol: 'USDC',
            name: 'USD Coin',
            decimals: 6,
            currencyCode: 'USD',
        },
        rpcUrls: [
            'https://base-rpc.publicnode.com',
            'https://mainnet.base.org',
        ],
        historyRpcUrls: BASE_HISTORY_RPC_URLS,
        blockExplorerUrl: 'https://basescan.org',
    },

    // A second deployment on Base, lending EURC: same chain id as `base`, its
    // own contracts, subgraph and pools. Never key anything on the chain id.
    'base-eurc': {
        chainId: 8453,
        name: 'Base Mainnet (EURC)',
        isLiteDeployment: true,
        contracts: {
            // No KSUToken on Lite deployments
            IKSULocking: '0xCc83fFD9bF7E0151495a05a7dB31075194333373',
            // This stack has no lock bonus contract; only a Full deployment
            // reads this address.
            IKSULockBonus: '',
            LendingPoolManager: '0xC82da05925F9a860224aa1B86feA3798DE4eC33c',
            UserManager: '0x097442eB446759d54eDb5d01a4cdd5988A233c8B',
            KasuAllowList: '0xf1002BC2e64d8A4914b7c4cB279C330aC996c46B',
            SystemVariables: '0xf9351619a6127eA0Ee5F04B8065B770c001571ED',
            KsuPrice: '0xDd5c0B636175Ad8d3131B023CB0BBDC9035B60fd',
            UserLoyaltyRewards: '0xA692A9470fda24ff3C9FD36656854E9258Bf8842',
            ClearingCoordinator: '0xcB66bD3b892975021189c5400a2676682407fCE2',
            // No KasuNFTs on Lite deployments
            ExternalTVL: '0xeC234CC14786579cfF5BD6F25AA225cb0dc44D3b',
        },
        subgraphUrl:
            'https://api.goldsky.com/api/public/project_cmgzlpxm300765np2a19421om/subgraphs/kasu-base-eurc/prod/gn',
        directusUrl: 'https://kasu-finance.directus.app/',
        unusedPoolIds: [],
        // EURC pool -> Base USDC pool, filled in once the pools exist.
        poolMetadataMapping: undefined,
        stableAsset: {
            address: '0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42',
            symbol: 'EURC',
            name: 'EURC',
            decimals: 6,
            currencyCode: 'EUR',
        },
        rpcUrls: [
            'https://base-rpc.publicnode.com',
            'https://mainnet.base.org',
        ],
        historyRpcUrls: BASE_HISTORY_RPC_URLS,
        blockExplorerUrl: 'https://basescan.org',
    },

    xdc: {
        chainId: 50,
        name: 'XDC Mainnet',
        isLiteDeployment: true,
        contracts: {
            // No KSUToken on Lite deployments
            IKSULocking: '0x7fF469f8c5fba92A9051B8D28794CBb891760e81',
            IKSULockBonus: '0x7cc1434EfA50301Fdd56B7c5c6fF7e30Dc20C55c',
            LendingPoolManager: '0xa46143db92aBe5bB1f61d13d8C1cCd50fc40Ca10',
            UserManager: '0x9b57dF89e59235f0481A5Fae942302c8831e1B81',
            KasuAllowList: '0x32c1Ff5FbBe6D28503ddc46E5001C0D13d6E9B2A',
            SystemVariables: '0x34d17c9DD1f31Fb34757DE923EC083601d0eDFFe',
            KsuPrice: '0x666b589933965bF8B378eD973f0404b6cae0eb52',
            UserLoyaltyRewards: '0xb95834C5610A178be9065Dd1EF78258D29879CDb',
            ClearingCoordinator: '0xAF0a66953Eba1c5353eB7425b398B213Bb2c6121',
            // No KasuNFTs on Lite deployments
            ExternalTVL: '0xCCB4156964377CF36441f3775A2A800dbeCB8094',
        },
        // A STABLE Goldsky tag, not a version: the tag is moved to each new
        // subgraph version once it has synced, so a subgraph upgrade needs no
        // SDK release. The version behind it is recorded in kasu-subgraph.
        subgraphUrl:
            'https://api.goldsky.com/api/public/project_cmgzlpxm300765np2a19421om/subgraphs/kasu-xdc/prod/gn',
        directusUrl: 'https://kasu-finance.directus.app/',
        unusedPoolIds: [],
        poolMetadataMapping: {
            '0x20f42fb45f91657acf9528b99a5a16d0229c7800':
                '0xc987350716fe4a7d674c3591c391d29eba26b8ce',
            '0x3b7cb493aa22f731db2ab424d918e7375e00f6a9':
                '0x03f93c8caa9a82e000d35673ba34a4c0e6e117a2',
            '0xeda50c91a8c4ca8a83652b8542c0b3bd00a71fad':
                '0xc347a9e4aec8c8d11a149d2907deb2bf23b81c6f',
        },
        stableAsset: {
            address: '0x9fe4e6321eeb7c4bc537570f015e4734b15002b8',
            symbol: 'AUDD',
            name: 'Novatti Australian Dollar',
            decimals: 6,
            currencyCode: 'AUD',
        },
        rpcUrls: XDC_RPC_URLS,
        historyRpcUrls: XDC_HISTORY_RPC_URLS,
        blockExplorerUrl: 'https://xdcscan.com',
    },

    'xdc-usdc': {
        chainId: 50,
        name: 'XDC Mainnet (USDC)',
        isLiteDeployment: true,
        contracts: {
            // No KSUToken on Lite deployments
            IKSULocking: '0x47e7C147955FAC86c4AeAe5a8691C1A702A9C4FA',
            IKSULockBonus: '0xe99c77d800E1065f2f1Ab23A6D70cBc7D1102943',
            LendingPoolManager: '0x5ba223175F61221fbc795F71a41f52Bff825C68b',
            UserManager: '0xFd407a09049C4d60a81C708E5587B8C7b6Cf6BdD',
            KasuAllowList: '0xaf911547FD38686a88fc26B2A722F870426bCD6D',
            SystemVariables: '0xb73Ebe67c8597d55A5F4FCc2C1638eDd5512BfBb',
            KsuPrice: '0xA622DE9d439C05266C63EfeA3B7853792aD61f45',
            UserLoyaltyRewards: '0x8e2033DcF9C6D3B9D3B24C651a03c0Af65A113b8',
            ClearingCoordinator: '0x84022117eAD4C22D8A01bC7Fc9743dd101C6a882',
            // No KasuNFTs on Lite deployments
            ExternalTVL: '0xb2367F0B074Ec1788b28283A8af953aaA498d779',
        },
        // A STABLE Goldsky tag, not a version: the tag is moved to each new
        // subgraph version once it has synced, so a subgraph upgrade needs no
        // SDK release. The version behind it is recorded in kasu-subgraph.
        subgraphUrl:
            'https://api.goldsky.com/api/public/project_cmgzlpxm300765np2a19421om/subgraphs/kasu-xdc-usdc/prod/gn',
        directusUrl: 'https://kasu-finance.directus.app/',
        unusedPoolIds: [],
        poolMetadataMapping: undefined,
        stableAsset: {
            address: '0xfa2958cb79b0491cc627c1557f441ef849ca8eb1',
            symbol: 'USDC',
            name: 'USD Coin',
            decimals: 6,
            currencyCode: 'USD',
        },
        rpcUrls: XDC_RPC_URLS,
        historyRpcUrls: XDC_HISTORY_RPC_URLS,
        blockExplorerUrl: 'https://xdcscan.com',
    },

    plume: {
        chainId: 98866,
        name: 'Plume Mainnet',
        isLiteDeployment: true,
        contracts: {
            // Placeholder — update when Plume contracts are deployed
            IKSULocking: '',
            IKSULockBonus: '',
            LendingPoolManager: '',
            UserManager: '',
            KasuAllowList: '',
            SystemVariables: '',
            KsuPrice: '',
            UserLoyaltyRewards: '',
            ClearingCoordinator: '',
            ExternalTVL: '',
        },
        // The frozen Plume history is indexed on the LEGACY Goldsky project,
        // not the one the live chains use: the same path under the current
        // project 404s. Verified 2026-09-05 — this URL answers
        // `{ lendingPools { id name } }` with the three Plume pools; the
        // current-project spelling returns HTTP 404. Note the `/gn` suffix,
        // which the current project's URLs do not carry.
        subgraphUrl:
            'https://api.goldsky.com/api/public/project_cm9t3064xeuyn01tgctdo3c17/subgraphs/kasu-plume/prod/gn',
        directusUrl: 'https://kasu-finance.directus.app/',
        unusedPoolIds: [],
        poolMetadataMapping: undefined,
        stableAsset: {
            address: '0xdddD73F5Df1F0DC31373357beAC77545dC5A6f3F',
            symbol: 'pUSD',
            name: 'Plume USD',
            decimals: 6,
            currencyCode: 'USD',
        },
        // Retired — drained and wound down. No default RPC, so a read-only
        // `Kasu.create({ chain: 'plume' })` throws rather than quietly
        // pointing at an endpoint nobody maintains. Pass your own
        // `signerOrProvider` to read the frozen history.
        rpcUrls: [],
        // The explorer still serves the frozen history.
        blockExplorerUrl: 'https://explorer.plume.org',
        retired: true,
    },
};
