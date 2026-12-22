# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

`@kasufinance/kasu-sdk` is the shared TypeScript SDK for Kasu frontends. It provides:

- Contract wrappers (ethers.js v5) for all Kasu smart contracts
- Subgraph queries for pool data, user positions, and locking info
- Directus CMS integration for pool descriptions and KPIs
- Portfolio calculations (APY, yield, rewards)
- A pure domain layer of shared rate/tranche/pool rules
- Support for both Full (Base) and Lite (XDC) deployments

**Version:** see `package.json`. `prepublishOnly` runs `build` + `rollup-build`,
and the runtime entry is the rollup bundle — not the `tsc` output. When
verifying that a release actually shipped a change, unpack the published tarball
and read `dist/bundle.cjs.js`; a bumped version number proves nothing on its
own, because a stale bundle can be published with a fresh version.

This is a PUBLIC repository and a public npm package. Nothing internal belongs
in it: no infrastructure details, no vendor commercial terms, no operational
addresses, no people's names.

## Build Commands

```bash
npm ci               # Install dependencies from the lockfile
npm run build-tc     # Regenerate typechain factories from ABIs
npm run build        # Lint + TypeScript compile
npm run rollup-build # Build distribution bundles
npm run test:unit    # The offline suites — the fast loop, and what CI runs
npm test             # Same, with the live specs skipped unless LIVE_TESTS=1
npm run test:live    # Opt-in: the specs that reach real subgraphs and RPCs
npm run lint         # Fix lint issues
```

**Pre-push hook.** `.githooks/pre-push` runs CI's quality-checks locally
before every push, stopping at the first failing step and naming it:
1. the lockfile check (`npm ci --dry-run --ignore-scripts`, which fails when
   `package.json` and `package-lock.json` disagree)
2. `build-tc`
3. `build`
4. `test:unit`
5. `rollup-build`

It checks the working tree, not the pushed commits, and a push that only
deletes refs checks nothing. `SKIP_PREPUSH=1 git push` skips it with a loud
warning; CI is still the gate.

The `prepare` script (`node .githooks/install.cjs`) installs the hook by
setting `core.hooksPath`. It only does so when the package folder is the top
level of its own git checkout. In every other case it exits 0 without touching
any repository:
- no git binary
- no `.git`
- a copy vendored inside someone else's repository

`prepare` also runs on `npm pack` / `npm publish` and on git installs, so it
must never fail. `.githooks/` is outside `files`, so it never ships in the
tarball.

`dependencies` holds only what the package needs at runtime — `@directus/sdk`,
`axios`, `ethers`, `graphql-request`. Everything else is a devDependency; a
build/lint/test tool must never land in `dependencies`, because every consumer
then installs it transitively.

## Architecture

### Directory Structure

```
src/
├── contracts/           # Typechain-generated contract bindings
│   ├── factories/       # Contract factory classes
│   └── *.ts             # Contract type definitions
├── domain/              # Pure shared rules — numbers and codes, never copy
│   ├── rates.ts         # EPOCHS_IN_YEAR, epoch↔APY, netEffectiveApy
│   ├── performance-fee.ts # Per-pool / per-tranche fee for an epoch, pending change
│   ├── tranches.ts      # Capacity, seniority, pool status, APY bounds
│   ├── deposit-bounds.ts# Min/max deposit, cent snapping
│   ├── pools.ts         # Visible-pool selection, best tranche, rate ceiling
│   ├── partners.ts      # Credit originator / institutional lender
│   ├── tranche-display-name.ts  # The one display-only rename
│   ├── strategy-summary.ts # pickShortDescription: the CMS short blurb as plain text
│   ├── strategy-details.ts # Details-screen CMS fields: start dates, End Borrowers, risk groups, USD totals
│   ├── requests.ts      # Lending-request view model as codes
│   ├── settlement.ts    # Clearing window, cycle dates
│   ├── loan-contract.ts # Backend-verified protocol strings + depositData
│   ├── wallet-errors.ts # User-rejection / gas-revert predicates
│   ├── revert-errors.ts # Revert data → the custom error the contract named
│   ├── au-minimum.ts    # AU cumulative-lending minimum (numeric half)
│   ├── fixed-term.ts    # Allowlist-aware fixed-term configs, lock arithmetic
│   ├── yields.ts        # Net weekly/daily/accrued interest, annual projection
│   ├── yield-history.ts # Settled per-epoch NET yield: the one formula, aggregation
│   ├── pool-tvl.ts      # poolTvl: the one TVL definition; the TVL history entry; combineTvlHistories
│   ├── batch-proof.ts   # Deposit-batch pinning + receipt proofs (money path)
│   ├── sponsored-calls.ts # Single-call LPM encoders + relay kinds/selectors
│   ├── explorer-urls.ts # Validated block-explorer tx / address links
│   └── loyalty.ts       # The contract's loyalty-level rule in integers; what each level takes
├── flows/               # Headless money-path state machines — ports in, codes out
│   ├── deposit-flow.ts  # The KYC-gated deposit pipeline
│   ├── withdraw-flow.ts # The withdrawal pipeline
│   ├── batch-submission.ts # submitBatch / submitSponsoredCall: poll, prove, outcome taxonomy
│   ├── batch-errors.ts  # BatchRevertedError, BatchSubmissionError, BatchPendingError
│   ├── flow.ts          # Flow<S, I>: the run lifecycle both share
│   └── observable.ts    # FlowStore: subscribe, patch, abandon a run
├── facade/              # High-level integrator API (Kasu, chain configs, I/O)
├── services/
│   ├── DataService/     # Pool data, subgraph queries, Directus
│   ├── Locking/         # KSU locking, loyalty levels, rewards
│   ├── Portfolio/       # User portfolio, balances, yields
│   ├── Swapper/         # Token swap helpers
│   └── UserLending/     # Deposit/withdraw, transaction history
├── utils/
│   └── deployment-mode.ts  # Lite/Full mode detection utility
├── index.ts             # Main exports (KasuSdk class)
└── sdk-config.ts        # Configuration types and SdkConfig class
```

### Key Files

| File                                       | Purpose                                             |
| ------------------------------------------ | --------------------------------------------------- |
| `src/sdk-config.ts`                        | `SdkConfig` class and `ContractAddresses` interface |
| `src/index.ts`                             | `KasuSdk` main class, exports all services          |
| `src/services/Locking/locking.ts`          | KSU locking service with Lite mode guards           |
| `src/services/Portfolio/portfolio.ts`      | Portfolio aggregation service                       |
| `src/services/DataService/data-service.ts` | Subgraph + Directus data fetching                   |
| `src/services/UserLending/user-lending.ts` | User deposit/withdraw operations                    |
| `src/utils/deployment-mode.ts`             | `isLiteDeployment()` utility                        |
| `src/flows/deposit-flow.ts`                | `DepositFlow` — the deposit pipeline, headless      |
| `src/flows/withdraw-flow.ts`               | `WithdrawFlow` — the withdrawal pipeline            |
| `src/flows/flow.ts`                        | `Flow<S, I>` — the run lifecycle both flows share   |

---

## Multi-Chain Support

### Supported Networks

| Chain key  | Network            | Chain ID | Type | Stable asset | Status                                     | Subgraph               |
| ---------- | ------------------ | -------- | ---- | ------------ | ------------------------------------------ | ---------------------- |
| `base`     | Base Mainnet       | 8453     | Full | USDC         | Production                                 | `kasu-base/prod`       |
| `base-eurc` | Base Mainnet (EURC) | 8453    | Lite | EURC         | Deployed, no pools yet (separate stack, same chain id) | `kasu-base-eurc/prod` |
| `xdc`      | XDC Mainnet (AUDD) | 50       | Lite | AUDD         | Production                                 | `kasu-xdc/prod`        |
| `xdc-usdc` | XDC Mainnet (USDC) | 50       | Lite | USDC         | Production (separate stack, same chain id) | `kasu-xdc-usdc/prod`   |
| `plume`    | Plume Mainnet      | 98866    | Lite | pUSD         | Retired — drained; frozen history only     | legacy Goldsky project |

The live subgraph URLs are STABLE Goldsky tags (`…/subgraphs/<name>/prod/gn`),
never a version: the tag is moved to a new subgraph version once it has
synced, so a subgraph upgrade needs no SDK release. Which version is behind
each tag is recorded in the kasu-subgraph repository. Because the tag can
serve an older schema than the newest one, nothing an existing flow needs may
come from an entity a newer version added (held payouts are read on-chain for
this reason). Plume (retired) keeps its legacy-project URL.

One deployment lends in exactly ONE stable token. A different stable token is a
separate full deployment (the XDC AUDD / XDC USDC pattern), never a second vault
on an existing one.

### Full vs Lite Deployments

**Full Deployment** (Base mainnet):

- KSU token, locking, loyalty rewards enabled
- `KSUToken` and `KasuNFTs` contract addresses required
- `KSUToken` is the KASU token (`0xCa506b64…ca50`), the one `KSULocking.ksuToken()`
  and `KSULockBonus.ksuToken()` return since the 2026-11 contract upgrade. The
  earlier KSU proxy is used by no contract and appears nowhere in this SDK.
- `isLiteDeployment: false`

**Lite Deployment** (XDC):

- No KSU token or locking features
- KYC/KYB deposits still work
- `KSUToken` and `KasuNFTs` are `undefined`
- `isLiteDeployment: true`
- Locking methods return empty/zero values
- Transaction methods throw descriptive errors

### Feature Matrix

| Feature             | Full (Base)    | Lite (XDC)     |
| ------------------- | -------------- | -------------- |
| KSU Token           | Yes            | No             |
| KSU Locking         | Yes            | No             |
| Loyalty Levels      | Yes            | No             |
| APY Bonus           | Yes            | No             |
| NFT Boosts          | Yes            | No             |
| KYC/KYB Deposits    | Yes            | Yes            |
| Lending Pools       | Yes            | Yes            |
| Fixed Term Deposits | Yes            | Yes            |
| Pool Descriptions   | Yes (Directus) | Yes (Directus) |

---

## SDK Configuration

### ContractAddresses Interface

```typescript
export interface ContractAddresses {
    /** Only on Full deployments (Base) */
    KSUToken?: string;
    /** Only on Full deployments */
    KasuNFTs?: string;

    // Always required
    IKSULocking: string;
    IKSULockBonus: string;
    UserManager: string;
    LendingPoolManager: string;
    KasuAllowList: string;
    SystemVariables: string;
    UserLoyaltyRewards: string;
    KsuPrice: string;
    ClearingCoordinator: string;
    ExternalTVL: string;
}
```

### SdkConfigOptions Interface

```typescript
export interface SdkConfigOptions {
    subgraphUrl: string;
    contracts: ContractAddresses;
    directusUrl?: string;
    UNUSED_LENDING_POOL_IDS: string[];
    isLiteDeployment?: boolean; // default: false
    poolMetadataMapping?: Record<string, string>;
    stableAssetDecimals?: number; // default: 6
    historyRpcUrls?: string[]; // past-state RPCs for getPoolTvlHistory, in fallback order; default []
    chainId?: number; // pins the history providers; Kasu.create sets it
}
```

### `directusUrl` is genuinely optional

Pools, tranches, positions and request history come from the subgraph and the
chain; only CMS content needs Directus. Omitting `directusUrl` (or passing
`''`) therefore builds a working SDK: `getPoolOverview` returns on-chain data
with empty descriptions and images, and `getUserRequests` falls back to the raw
subgraph pool names. A call that exists ONLY to read CMS content —
`getPlatformOverview`, `getRiskManagement`, `getRepayments`, … — rejects with
the exported `NO_DIRECTUS_URL_MESSAGE`. Both services build the client through
`createDirectusClient` (`src/services/DataService/directus-client.ts`); never
call `createDirectus` directly, because `createDirectus('')` throws
`Invalid URL` from inside the constructor.

### Empty-exclusion-list normalisation

`SdkConfig` rewrites an EMPTY `UNUSED_LENDING_POOL_IDS` to `['']`. The subgraph
reads `id_not_in: []` as "match nothing", not "exclude nothing" — an empty list
returns ZERO pools (verified live on Base 2026-09-04: `[]` → 0 pools, `['']` →
9). Every consumer used to carry its own sentinel workaround. A sentinel the
caller supplies is left untouched.

Use `fetchUnusedPoolIds()` to read the list from Directus instead of hard-coding
it — a pool then goes live without a frontend release:

```typescript
const kasu = Kasu.create({
    chain: 'base',
    configOverrides: { UNUSED_LENDING_POOL_IDS: await fetchUnusedPoolIds() },
});
```

### ChainConfigEntry

`CHAIN_CONFIGS` (`src/facade/chain-configs.ts`) carries, per chain: `chainId`,
`name`, `isLiteDeployment`, `contracts`, `subgraphUrl`, `directusUrl`,
`unusedPoolIds`, `poolMetadataMapping`, plus

- `stableAsset` — `{ address, symbol, name, decimals, currencyCode }`. The one
  token the deployment lends in. `Kasu.create` feeds `decimals` into
  `SdkConfig.stableAssetDecimals`.
- `rpcUrls` — public read-only endpoints, STARTING preference only; apps
  override with their own and their own failover. Never `rpc.xdc.org` or
  `erpc.xdc.org`: they answer OPTIONS without `access-control-allow-origin`, so
  browser calls hang on preflight.
- `blockExplorerUrl` — the explorer origin, `https://`, no trailing slash.
  Never concatenate paths onto it: `explorerTxUrl` / `explorerAddressUrl`
  (`domain/explorer-urls.ts`) validate the hash or address first and throw on
  anything else.
- `historyRpcUrls` — RPCs that SERVE PAST STATE, tried in order, used only
  by `getPoolTvlHistory` for `ExternalTVL.externalTVLOfPool` at old blocks
  (Base `mainnet.base.org`, `base.drpc.org`, `1rpc.io/base`; XDC
  `rpc.primenumbers.xyz`, `rpc.ankr.com/xdc` — each verified at an old
  block). Never `rpcUrls[0]` by assumption: `base-rpc.publicnode.com`
  refuses old state, and ethers v5 reports that refusal as a "call
  exception". They are public and rate-limited; partners pass their own
  `Kasu.create({ historyProvider })`, which wins and `connect` keeps.
  `DataService` builds the providers — the one place — with a 10 s per-call
  timeout, pinned to `SdkConfig.chainId`.
- `retired` — true for a wound-down deployment. It has no default RPC, so a
  read-only `Kasu.create` on it throws.

### Read-only create and `connect`

`signerOrProvider` is optional. Without one, `Kasu.create` builds a
`StaticJsonRpcProvider` on `rpcUrls[0]` pinned to the config's chain id, and the
instance is read-only:

```typescript
const kasu = Kasu.create({ chain: 'base' }); // read-only
const signed = kasu.connect(signer); // NEW instance, same config, writable
```

`connect` mirrors ethers' `contract.connect`: it does not mutate the receiver.
`kasu.isReadOnly` and `kasu.provider` report what the instance holds. Write
methods on a read-only instance throw
`Kasu: this instance is read-only; call kasu.connect(signer) first` BEFORE
touching the contract.

---

## Domain Layer

`src/domain/` holds the rules every Kasu frontend must agree on. Before 2.5.0
they were duplicated across the applications, and the copies drifted.

**Two rules govern what may live there.**

1. **Numbers and codes only — never copy.** No locale, no `Intl`, no string a
   user reads. `netEffectiveApy` returns `0.196`, not `'19.60% p.a.'`;
   `derivePoolStatus` returns the code `'Full'`, not a sentence. Formatting
   belongs to each application, where the design system and the visitor's
   language are.

   Exactly three kinds of string are exempt. `getTrancheDisplayName` (below) is
   here precisely so it CANNOT drift. `loan-contract.ts` builds **protocol
   strings** — see below. And `partners.ts` holds each partner's `region`,
   because the word a lender signs in the loan-agreement message must be the
   word every surface shows — a protocol string in all but name.

   `pickShortDescription` (`strategy-summary.ts`) returns a string but
   authors none. It selects and cleans editorial the CMS already holds
   (`liteDescription`, else the first paragraph of `description`; the
   `"Not Available"` placeholder and blanks count as missing; markdown markers
   stripped, one line), and an absent blurb is `undefined` — never a sentence
   of its own. The facade exposes it as `Strategy.summary`. It was lifted from
   kasu-ui, and its spec pins kasu-ui's output for every live CMS shape.

   `strategy-details.ts` is the same kind: the Details-screen parsers
   (`splitBusinessTypes`, `parseFacility`, `splitNumberedClauses`,
   `groupRiskManagementItems`, `securityStructureOf`) split and trim CMS text
   and author none; an unauthored field is `undefined`. `readCmsStartDate`
   takes `now` from its caller, so the module stays clock-free.
2. **Pure.** No network, no clock, no environment. Anything with I/O goes in
   `src/facade/` — `fetchUnusedPoolIds` is the example.

| Module                    | What it owns                                                                      |
| ------------------------- | --------------------------------------------------------------------------------- |
| `rates.ts`                | `EPOCHS_IN_YEAR`, `epochRateToApy`, `apyToEpochRate`, `netEffectiveApy`           |
| `performance-fee.ts`      | `resolvePerformanceFee` (tranche override → pool override → global checkpoint → base; largest `startEpoch <= E`; a cleared override falls through; a set 0 is 0%; unknown base → `NaN`), `tranchePerformanceFee` (current + next), `pendingPerformanceFeeChange` (only when the two differ), `feePercentOf` (held now) / `offerFeePercentOf` (offered — next epoch; the tranche's own fee wins, a legacy scalar only when the field is absent), `isScheduleCurrentFor` (no grace), `isNextEpochFeeFresh` (+ `PERFORMANCE_FEE_NEXT_EPOCH_MAX_AGE_SECONDS`, `PERFORMANCE_FEE_MAX_CLOCK_SKEW_SECONDS`), `isCurrentEpochByClock` (+ `EPOCH_DURATION_SECONDS`, `PERFORMANCE_FEE_EPOCH_END_MARGIN_SECONDS`); `checkPerformanceFeeSchedule(…, nowSeconds, chainEpoch?)` — `nowSeconds` is chain time or a trusted server clock, `checkPerformanceFeeSchedule` / `performanceFeeScheduleForEpoch` (the epoch tag), `unknownPerformanceFeeSchedule(reason)` |
| `tranches.ts`             | Capacity gate, seniority ranking, default pick, pool status, gross/net APY bounds |
| `deposit-bounds.ts`       | Min/max deposit, the Min/Max shortcut values, cent snapping                       |
| `pools.ts`                | Visible-pool selection and sort, best tranche, max net rate ceiling               |
| `partners.ts`             | Credit originator and institutional lender, inferred from the pool name           |
| `tranche-display-name.ts` | The Senior → "Upper Mezzanine" rename                                             |
| `strategy-summary.ts`     | `pickShortDescription` — the CMS short blurb as one line of plain text (`Strategy.summary`) |
| `strategy-details.ts`     | Details-screen CMS fields as kasu-ui reads them: `readCmsStartDate`, `splitBusinessTypes`, `parseFacility`, `groupRiskManagementItems` (+ `RISK_GROUP_ORDER`), `securityStructureOf`, `strategyTotalsUsd` (sum over loaded legs + `isPartial` / `missingDeployments`; `null` when a leg lacks a rate) |
| `requests.ts`             | Lending-request view model as codes: status, kind, amounts, bundle, cycle         |
| `settlement.ts`           | Clearing-window phase and boundary, cycle close/outcome dates                     |
| `loan-contract.ts`        | `depositData` bytes, the signed-message builders, the contract payload types      |
| `wallet-errors.ts`        | `isUserRejected`, `isUnpredictableGas`, `classifyWalletFailure`                   |
| `revert-errors.ts`        | `extractRevertData`, `decodeRevert` — revert bytes → the ABI's error name          |
| `au-minimum.ts`           | AU cumulative-lending minimum — thresholds, minor-unit maths, exemption test      |
| `fixed-term.ts`           | Fixed-term configs a wallet may select (allowlist-aware), lock days / months     |
| `yields.ts`               | Weekly / daily interest NET of the fee, annual projection; `epochAccrual` builds each pool's term (`accruesFrom` = min(last clearing start, `epochEndTimestamp` of that epoch), `epochEnd`); `accruedInterestSince` spreads one epoch linearly from `accruesFrom` to `epochEnd + W` (the next clearing's deadline, so it never stands still before a clearing), then runs on at a weekly per week, capped per pool at `MAX_ACCRUAL_EPOCHS` (4) × weekly (owner ruling 2026-11-07: a pool can stop being cleared without being flagged stopped). Never negative; at a constant balance it never steps down at a clearing (an on-time clearing steps up ≤ 2/7 of a weekly; late catch-ups continuous; at the cap a catch-up steps up ≤ one weekly per epoch cleared); a deposit accepted on time starts at 0. `accruedInterest` deprecated |
| `yield-history.ts`        | `epochTrancheYield` (the per-epoch formula), `aggregateYieldHistory` — net only   |
| `pool-tvl.ts`             | `poolTvl` — THE TVL definition (on-chain + off-chain), `PoolTvlHistoryEntry`, `combineTvlHistories` |
| `batch-proof.ts`          | Pin a deposit batch to its run; prove a deposit (or one executed operation) in a handleOps receipt |
| `sponsored-calls.ts`      | Encode the single calls a sponsored relay carries (LPM requests, stable `transfer`), with their `kind` |
| `explorer-urls.ts`        | `explorerTxUrl` / `explorerAddressUrl` — explorer links from a validated hash or address only |
| `loyalty.ts`              | `UserManager._userLoyaltyLevel` restated in `bigint` (`loyaltyLevelOf`, `loyaltyRatioBps`, `rKsuValue` — both floor divisions of `_rKSUInUSDC` as one by 1e30), and its inverse rounded UP (`requiredLockedValue` = ceil(T × lent / 10 000), `requiredRksuFor` = ceil(V × 1e30 / price); 0 for T = 0, 1 wei with nothing lent, `null` at a price outside `KSU_PRICE_MIN`..`KSU_PRICE_MAX` (level 0 on chain, `isUsableKsuPrice`); `ksuToLockFor` = ceil(rKSU × 10 000 / multiplier), because `_lock` floors what it mints); `buildLoyaltyStatus` → the `kasu.loyalty.getStatus` shape. Exact decimal strings, never floats |

`yield-history.ts` holds the ONE per-epoch yield formula, and
`services/Portfolio/yield-history.ts` the ONE per-position selection,
`positionEpochYield`. Both `Portfolio.getPortfolioLendingData` (its
last-epoch figures) and `Portfolio.getYieldHistory` (every settled epoch)
run it. It prices with the shares IN FORCE WHEN CLEARING E APPLIED E's
INTEREST. A clearing applies interest first (`ClearingCoordinator.doClearing`),
then accepts requests, and the subgraph tags everything a clearing writes
`E + 1`.
- **Lender:** a snapshot counts when it is tagged `≤ E` OR was written
  before clearing E's `startTimestamp` (`sharesAtInterest`). The second test
  exists for a withdrawal the pool manager accepts BETWEEN clearings
  (`forceAcceptWithdrawalRequest`), which the subgraph tags `E + 1`.
- **Tranche:** the FIRST snapshot tagged E (written when clearing E − 1
  ended) less every share exit tagged E before clearing E began
  (`WithdrawalAccepted` and `ImmediateWithdrawalExecuted`,
  `trancheSharesAtInterest`). The subgraph writes no snapshot for a
  between-clearings acceptance, and this needs no ordering within a block.
- **Locks:** paired by tag at E and E − 1. Their tags are right.
- **No clearing start:** the tag alone pairs.

`getPortfolioLendingData` reads the base snapshot tagged before
`currentEpoch − 6` (`RECENT_PAIRING_EPOCHS`) plus every later one. Its
candidates are therefore complete for a newest interest in the last six
epochs. Pools clear independently (some only when the originator repays),
so an older one is still that pool's last cycle: it is priced at its own
epoch from a history read of just that position (`staleLastEpochYields`), and
equals the newest history bar. A lender with no ledger shares left in the
tranche gets 0 there. A list read with
`first: $first` that comes back full is refused (`refuseTruncated`). A spec
pins the newest history entry to the last-epoch figure through a subgraph
emulator, with real Base shapes: the between-clearings withdrawal, an
immediate withdrawal, a zeroed lock and a moved position.

The subgraph's per-lender shares are a LEDGER (accepted deposits − accepted
withdrawals ± top-ups). It does not follow shares moved between wallets any
other way.
- `epochTrancheYield` books nothing on a share count `≤ 0`, and no top-up
  outside `MAX_TOP_UP_SHARE_FRACTION` of a lock's shares (a share movement
  is never yield).
- `getPortfolioLendingData` reads the chain AT THE SUBGRAPH'S `_meta` BLOCK
  (`readChainAt`; `latest` and no comparison if the node cannot serve it),
  so indexing lag is never a mismatch.
- Where ledger and chain disagree, `reconcilePool` takes tranche balances
  from the chain and sets `ledgerMismatch`. `ledger-exceeds-chain` withholds
  the last-cycle figures, and `getYieldHistory` drops that pool.

The subgraph's `epochInterestAmount` (`InterestApplied`) is ALREADY net of the
performance fee, as is a fixed-term top-up, so the history's `netYield` is
the computed figure; never take the fee off it again. There is deliberately
no gross (the fee charged per tranche and cleared epoch exists in the
2026-11 subgraph versions, `LendingPoolTrancheEpochPerformanceFee`, but the
history does not read it). A lock whose first snapshot is
tagged after its start epoch reads its `initialTrancheShares` for the missing
snapshot, in both paths. Missing-schema errors become `[]` only on Lite.

`pool-tvl.ts` holds the ONE TVL definition: `poolTvl(onChain, offChain)`, the
subgraph's `lendingPool.balance` plus `ExternalTVL.externalTVLOfPool`, both in
display units of the deployment's stable token. `getPoolOverview`
(`totalValueLocked.total`) and `getPoolTvlHistory` (every point) call it.
The history (`services/DataService/tvl-history.ts`) reads the balance with
subgraph time-travel (`block: { number: endBlockNumber }`, one alias per
DISTINCT block, a hundred per request) and the off-chain amount at the same
block through the history RPCs (`createOffChainTvlReader`: raw
`eth_call` / `eth_getCode` with the block as `blockTag`, each RPC in order,
three attempts with back-off), at most eight reads in flight. Before the
`ExternalTVL` contract existed the off-chain part is 0, decided by `getCode`
(a binary search over the clearing blocks) — never by catching a revert —
and believed only if the same RPC shows the POOL's code at those blocks;
otherwise `PastStateUnavailableError` (a pruned node). Every other failed
read throws. Reads of blocks 64+ below the subgraph head are cached per
`DataService` (`PastBlockCache`, keyed by contract or subgraph, pool and
block). `timeoutMs` (default 30 s) and `signal` run the whole call under
`runCancellable`: on either, it rejects with `PoolTvlHistoryTimeoutError` /
`PoolTvlHistoryAbortedError`, aborts the subgraph requests and starts no new
read. A `count`-only window reads the newest N clearings (descending), not
the whole history. The series ends with a `current` point — subgraph latest
balance plus `externalTVLOfPool` at `latest` — which equals
`totalValueLocked.total` when both calls' reads succeed (`getPoolOverview`
still falls back to an off-chain 0 on a failed read). Points are ordered by
block: XDC AUDD's first clearing is numbered 1, a week before epoch 88.
Missing-schema errors become `[]` only on Lite (`isEmptyHistoryError`, now in
`services/shared.ts`).

A strategy's history across deployments is two pure halves. `strategyDeployments`
(`facade/strategy-deployments.ts`, beside the `CHAIN_CONFIGS` it reads) names
the pools from `poolMetadataMapping`: Base is canonical and never has a
mapping, an unmapped id is a strategy of one on its own chain, and an id the
mapping places on ANOTHER deployment throws `wrong-chain` rather than reading
one chain with another's address. `combineTvlHistories` (`pool-tvl.ts`) is a
step merge by timestamp — each leg's latest point at or before every clearing
time on any leg, times the caller's `usdRate` — ending in one `current` point
at the latest leg's current time. A leg's `opening` is one more step — from
its own timestamp to the first entry, 0 before it, never carried back — and
without one the leg is 0 before its first entry; nothing is ever clipped, and
the opening is never drawn. The opening comes from
`getPoolTvlHistoryWindow`: the newest finished clearing before the window
(`pickOpeningClearing`, newest by BLOCK, STRICTLY before the first in-window
block — XDC AUDD's epoch-1 clearing finished just before epoch 88, and a
catch-up block that closed several epochs at once
holds the first entry's value, not the prior one), read at its own block
through the same batch and cache as every point. A `count` window fetches
`count + 1` clearings to find it; a `fromEpoch` window makes one extra
one-row request (`fetchClearingBefore`). Only when every left-out clearing
sits in that catch-up block does one more one-row request by block follow
(`fetchClearingBeforeBlock`, `endBlockNumber_lt`).
`getPoolTvlHistory` is the same read without the opening, at its old cost.
`combineTvlHistories` drops `epochId` (the chains clear at different times),
takes no FX of its own, and validates every leg, entry and opening first with
index loops (sparse holes, empty legs, a bad opening and bad rates all throw
`TvlHistoryInputError`), so it never
returns `NaN` and never passes one chain's figure off as the total.
`strategyDeployments` takes `chain` as a REQUIRED argument.

`partners.ts` also owns each partner's `region` and `getStrategyRegion` — the
word a lender SIGNS in the loan-agreement message. It must equal what every app
shows for the strategy (`'Global'` for PayFi, `'Australia'` for Apxium), so
never state a region from a constant.

`batch-proof.ts` and `flows/batch-submission.ts` are money-path code. The proof
reports `deposited` only when the receipt shows THIS lender's `DepositRequested`
for the expected tranche AND amount inside their own user operation, and
`submitBatch` never reports an ambiguous result as `failed`: after the post,
only a revert is definitive, everything else is `BatchPendingError`, which
`DepositFlow` surfaces as `reason: 'pending'` without consulting the revert
decoder.

`sponsored-calls.ts` encodes `requestWithdrawal`, `cancelDepositRequest`,
`cancelWithdrawalRequest` and `requestFixedTermDepositWithdrawal` as `{ kind,
call: { to, data } }`, where `kind` is the relay's name for the shape
(`withdrawal`, `cancel_deposit`, `cancel_withdrawal`, `withdraw_at_expiry`).
kasu-backend's relay decodes each call against ONE function's ABI and refuses
anything that does not re-encode byte for byte, so `sponsored-calls.test.ts`
restates that validator with the relay's own signatures and pinned selectors
— change either side and it goes red. `SPONSORED_CALL_SELECTORS` is derived
from the generated ABI, never typed in. `transfer` (P2P Send, 2.10.3) is the
one kind NOT to the manager: `encodeStableTransfer` targets the chain's stable
asset and checks only the shape (non-zero recipient, amount > 0). Its
recipient POLICY — not the sender, not the token or the LPM, no contract code,
a verified sender, daily caps — lives in the relay and is not restated here.
`kasu.calls` (facade) is the read-then-encode half: it converts an asset
amount or `'max'` to shares through the same `UserLending` helpers the direct
withdrawal path uses, and targets the chain config's `LendingPoolManager`.

### Held payouts are read on-chain

Since the 2026-11 contract upgrade a clearing that cannot transfer a payout to
a lender (a withdrawal payout, or a rejected deposit's refund) books it as paid
and HOLDS it in the pool for the lender, instead of stopping the clearing.
`UserLending.getUserClaimableAssets(pool, user)` /
`kasu.deposits.getUserClaimableAssets` read
`LendingPoolManager.userClaimableAssets` (both pools' balances), and
`claimAssets(pool)` sends `LendingPoolManager.claimAssets(pool)`: one argument,
funds to the CALLER. There is no recipient parameter and there must never be
one — only the Kasu multisig can pay held assets elsewhere
(`redirectHeldAssets`). The read is on-chain on purpose: the subgraph's
`LendingPoolUserHeldAssets` exists only from the 2026-11 subgraph versions,
and the SDK's subgraph URL is a tag that may still serve an older version.

### Loyalty levels are read, never assumed

`SystemVariables.loyaltyThresholds()` and
`UserLoyaltyRewards.loyaltyEpochRewardRates(level)` are admin-settable (up to
`MAX_ADDITIONAL_LOYALTY_LEVELS` = 10 thresholds), so no threshold or bonus is
a constant here. `kasu.loyalty.getStatus` (`facade/loyalty.ts`) reads them,
the price (`ksuEpochTokenPriceFresh`, the one the contract's own level read
uses), rKSU now (`balanceOf`) and the rKSU the level counts
(`rKSUBalanceAt(user, T)`, T = `nextEpochStartTimestamp` −
`clearingPeriodLength` − 1, the contract's REFIX-5 rule since the 2026-11
upgrade), KASU locked, the lent total (current epoch, and next epoch for
`requirementLentUsd`, the basis of every requirement) and `userLoyaltyLevel` in ONE
Multicall3 `aggregate3` (canonical address, `allowFailure: false`, rates for
levels 0..10) — one block, and no `getBlockNumber`-then-`blockTag` race on a
load-balanced public RPC. T needs the schedule first, so a small multicall
reads `nextEpochStartTimestamp` and `clearingPeriodLength` before it; the main
call reads them again and is redone once if they moved (an epoch boundary),
then throws. The level and ratio use the counted rKSU; `additionalKsu` starts
from the rKSU held now, because a new lock adds to it. It recomputes the level and
throws `LoyaltyLevelMismatchError` when it disagrees with the contract.
`Locking.getLoyaltySchedule()` reads the same two lists for the older
float path (`getUserLocks`, `Portfolio.calculateWeeklyKsuBonusRewards`).
The level counts rKSU (LOCKED KASU × the lock period's multiplier), never a
wallet balance; `additionalKsu` is at full weight (the 720-day lock) and an
exact MINIMUM — apps add headroom. `buildLoyaltyStatus` refuses a stable that
is not 6 decimals (`_rKSUInUSDC` hard-codes 1e12). Lite
returns `{ supported: false, reason: 'lite-deployment' }`.

`requests.ts` publishes the reallocation destination as a RAW tranche name
(`reallocationTargetTrancheName`), like `trancheName` — rename both at the view
boundary, never before.

### Protocol strings are the exception to "never copy"

`loan-contract.ts` returns strings a user never chooses to read: the message a
lender's wallet signs, and the two legacy templates kasu-backend still accepts.
The backend reconstructs each one **byte-for-byte** and verifies the signature
against it. A reworded line, a different separator or another date format does
not read differently — it stops every signature verifying, in production, for
every app at once. `encodeDepositData` is the same rule in bytes: its output
goes on chain, and kasu-ui (viem) and kasu-mobile (ethers) must produce
identical blobs, which the SDK test pins against viem-generated fixtures.

So these live in `domain/` for the same reason `getTrancheDisplayName` does —
not because they are copy, but because nothing may be allowed to drift. Any
change to one is a coordinated change with kasu-backend, landing in both repos
at once. They are never translated and never tidied.

`buildLegacyContractRequestMessage` (and `format: 'legacy'` on the deposit
flow) is DEPRECATED: only the retired kasu-fe-next app (retired 2026-11-05) and
kasu-mobile builds from before 2026-09-06 signed it. It stays, unchanged, until
the next major version removes it — coordinated with kasu-backend dropping its
legacy `/contract/generate` fallback. `/contract/resolve` never used it:
resolve has its own message, which the backend rebuilds and verifies.

### The `feePercent` units rule

Every fee in the SDK is a **percentage in 0..100** — `10` means ten percent.
It is NOT a `0.10` fraction. Feed it to `netEffectiveApy` as-is. Treating it
as a fraction computes `r · (1 − 10)` and yields a nonsense negative rate that
still renders as a plausible-looking percentage, which is why every such
parameter is named `feePercent` and why values outside 0..100 return `NaN`.

Rate helpers FAIL CLOSED: `netEffectiveApy` returns `NaN`, and
`netTrancheApyBounds` / `maxNetRateCeiling` return `null`, rather than a wrong
number. A caller that has not loaded the fee must render its "no rate" state —
never substitute `0`, which overstates what a lender earns with nothing on
screen saying so.

### The fee is per tranche (2.20.0)

Since the 2026-11 contract upgrade the fee can differ per pool and per
tranche, and each change starts at an epoch (`current + 1` when set). The
subgraph (kasu-base v1.0.15, kasu-xdc v1.0.2, kasu-xdc-usdc v1.0.2) indexes
the checkpoints; its README section "Performance fees per tranche" is the
contract this follows.

- **Held now → `performanceFeePercent`; offered → `nextEpochPerformanceFeePercent`.**
  Interest on a balance already lent (weekly interest, weekly protocol fees,
  portfolio) uses the current epoch's fee. A forward figure (`netTrancheApyBounds`,
  `maxNetRateCeiling`, `pickHighestYieldTranche`, the one-year locking
  projection) uses the next epoch's: a deposit made now earns from there,
  and every change starts there. A late clearing charges the fee
  of the epoch it clears, so a weekly projection can be one epoch's fee off
  right after a change.
- `DataService.getPerformanceFeeSchedule()` (`services/DataService/performance-fees.ts`)
  reads `_meta.block` (→ `asOfBlock` / `asOfTimestamp`),
  `systemVariables.basePerformanceFee(Known)` and every checkpoint at TOP
  LEVEL by `scope` (never through the derived lists, which miss checkpoints
  whose address was not indexed when written), paging by id until a short
  page. It REJECTS on a failed read — no fallback to the old global
  `performanceFee`.
- **Reads that carry the fee only as a field never fail on it.**
  `getCurrentPerformanceFeeSchedule(currentEpoch)` reads the schedule and
  `SystemVariables.epochStartTimestamp(currentEpoch)` (memoised per epoch per
  instance; a failure is retried next call) together, then
  `checkPerformanceFeeSchedule`:
  - **current-epoch fees** are final once the subgraph has indexed up to the
    epoch start — `asOfTimestamp ≥ start(E)`, NO grace (a change in a block
    before start(E) is exactly the set that applies to E). Else unknown
    (`stale`).
  - **next-epoch fees** are never final: "as of `asOfTimestamp`", `NaN` when
    the schedule was more than `PERFORMANCE_FEE_NEXT_EPOCH_MAX_AGE_SECONDS`
    (3600) old at read time by chain time (or more than 30 s in the future
    of it). Judged ONCE, at read time: a
    result an app holds or caches must be re-read within that window and on
    every epoch change — the SDK cannot age a value already handed out.
  - `tranchePerformanceFee` gives fees only from a schedule tagged for that
    epoch (a raw one → both `NaN`, `unchecked`) and a next-epoch fee only
    when `nextEpochFeeFresh === true`. `resolvePerformanceFee` is the raw
    lookup with no checks; `DataService.resolveTranchePerformanceFeeRaw` uses it
    (any epoch, history included) — for the fee in force now use
    `kasu.strategies.getTranchePerformanceFee`.
  - **the chain decides, at read time** — no clock of our own.
    `readChainNow` (internal, `DataService[FEE_CHAIN]`) reads `SystemVariables.currentEpochNumber()`
    and `getBlock('latest').timestamp` in parallel (XDC has no Multicall3),
    each with a 10 s timeout (`withTimeout`), and never rejects (`NaN`
    parts). Then: the caller's epoch ≠ the chain's → `not-current-epoch`
    (kasu-ui passes `'0'` to `getUserRequests`: data returned, fees `NaN`);
    chain unread → `clock-unavailable`; belt `start − 300 ≤ now < start +
    604 800 − 30` (`isCurrentEpochByClock`, the end fails closed);
    `asOfTimestamp > now + 30` (the RPC lags the subgraph) →
    `clock-unavailable`; next-epoch fee `−30 ≤ now − asOf ≤ 3600`. The
    earlier anchored clock (`ChainClock`) was removed: `performance.now()`
    pauses while a device sleeps, a refresh that never settles kept an
    anchor for ever, and a hanging first read hung every fee read.
    Freshness trusts the RPC's latest block: a stalled RPC together with a
    stalled subgraph cannot be detected. Facades that need the current
    epoch take it from the same read (`facade/chain-epoch.ts`,
    `currentEpochAndChain`) and pass it on through the INTERNAL symbol
    `FEE_CHAIN` (`services/fee-chain-internal.ts`, not exported from the
    root) — one round trip per read. A `ChainNow` is never accepted on a
    public signature, so a held one cannot be replayed into a later read.
  - The whole subgraph schedule read is bounded by 20 s
    (`PERFORMANCE_FEE_SUBGRAPH_TIMEOUT_MS`): checked reads give `unreadable`,
    raw reads reject. `prepublishOnly` deletes `dist` first — `tsc --build`
    never removes the output of a deleted source, and a stale
    `dist/services/chain-clock.js` once reached a pack.
  - `asOfTimestamp` is `_meta.block.timestamp`, or `provider.getBlock(
    _meta.block.number).timestamp` when the subgraph reports `null` (seen on
    syncing Goldsky versions); every page is pinned to `_meta.block.number`.
  - any failed read → unknown (`unreadable`), one warning.
  The result is tagged `checkedForEpoch`; `getPoolOverview`,
  `getPortfolioSummary` and `calculateWeeklyProtocolFees` treat a schedule
  whose tag is missing or another epoch as unknown (`unchecked`), so a raw
  `getPerformanceFeeSchedule()` result passed in never yields unchecked
  fees. `getPositions` reads it ONCE, in parallel with the pools, and passes
  the pending read down. `getPerformanceFeeSchedule` and
  `DataService.resolveTranchePerformanceFeeRaw` reject; the facade's
  `getTranchePerformanceFee` (`getCheckedPerformanceFeeSchedule`) rejects
  when unreadable and returns `unknownReason` with any `NaN`.
- `domain/performance-fee.ts` resolves a fee: tranche override → pool override
  → global → base, each the entry with the largest `startEpoch <= E`; a cleared
  override (`isFeeSet = false`) falls through; a set 0 is a real 0%; an
  unknown base that is needed is `NaN`. A change is pending only when the fee
  for `current + 1` differs from the fee for `current`.
- Every tranche the SDK hands out carries `performanceFeePercent` and
  `nextEpochPerformanceFeePercent`: `TrancheData` (`getPoolOverview`, and so
  `PortfolioTranche` and `StrategyTranche`), `PoolTranche`, `UserRequest`
  (+ `performanceFeePercent` on each event). A fixed-term config or lock uses
  its PARENT tranche's fee.
- **Fail closed across JSON.** A `NaN` fee is `null` after JSON (apps cache
  pool overviews). `feePercentOf` / `offerFeePercentOf` / `weeklyInterest`
  take the deprecated scalar ONLY when the field is ABSENT (`undefined`); a
  `null`, non-finite or out-of-range fee is unknown.
- `Portfolio.calculateWeeklyProtocolFees` charges each tranche's interest at
  that tranche's CURRENT fee; `Locking.calculateUserLockProjectedProtocolFeeRewards`
  (a forward year for a new lock) at its NEXT-epoch fee.
- `DataService.getPerformanceFee()` / `StrategiesFacade.getPerformanceFeePercent()`
  are DEPRECATED: the subgraph's `SystemVariables.performanceFee` is the latest
  global fee SET — it can be pending and it ignores overrides.

### The tranche rename is display-only

`getTrancheDisplayName` maps the on-chain `Senior` tranche to **"Upper
Mezzanine"** on Apxium strategies, because the true senior position is held by
an institutional lender. Call it at the view-model boundary ONLY. Ranking,
matching and sorting — `trancheRiskRank`, `compareTrancheSeniority`,
`pickDefaultTrancheId` — read the RAW subgraph name and must keep doing so; a
display name that reached them would silently reorder the risk waterfall.

## Flows

`src/flows/` is the domain layer one level up: a rule that unfolds over TIME.
`DepositFlow` and `WithdrawFlow` own the order of a deposit and a withdrawal,
the guards around them, and the codes that describe where a run got to. They
own no UI, no framework, no network and no words.

Before 2.7.0 each application drove its own copy of the deposit pipeline —
kasu-ui's `use-deposit-submit.ts` (786 lines) and kasu-mobile's
`use-deposit.ts` (a port of it) — and the copies had started to differ. It is
the money path, so one of them being subtly wrong was not a hypothetical cost.

**Three rules govern this layer.**

1. **No I/O of its own.** Every side effect is an injected port. The flow never
   learns a URL, a key or a wallet.
2. **No copy.** Every observable state is a code. `{ step: 'approve', reason:
   'cancelled' }`, never "USDC approval was cancelled in your wallet". Each app
   keeps its own `DEPOSIT_STEP_ERRORS` table and maps the codes to its words,
   in its design system and its language.
3. **No framework.** A `subscribe` callback and a plain `state` getter. React,
   Svelte, or a script in Node — the flow does not know.

### The deposit pipeline

| Phase                | Step       | What is happening                                   |
| -------------------- | ---------- | --------------------------------------------------- |
| `idle`               | —          | Nothing started, or `reset()` was called            |
| `generating-sign`    | `generate` | Lender signs the auth message                       |
| `generating-fetch`   | `generate` | `POST /contract/generate`                           |
| `awaiting-accept`    | `confirm`  | Agreement on screen; the run is PARKED              |
| `accepting-sign`     | `confirm`  | Lender signs the agreement                          |
| `approve`            | `approve`  | Exact-amount ERC-20 approve, and its receipt        |
| `awaiting-authorise` | `request`  | Batch path only; the run is PARKED                  |
| `request-sign`       | `request`  | KYC signature, then the deposit call (or the batch) |
| `request-confirm`    | `request`  | Waiting for the receipt                             |
| `success`            | `request`  | Terminal                                            |
| `declined`           | `confirm`  | Terminal — the lender backed out                    |
| `error`              | (failing)  | Terminal — read `state.failure`                     |

The order is reproduced from the web pipeline, and each position is
load-bearing:

- **The allowance pre-check runs FIRST**, before anything is signed, because it
  decides `approvalRequired` and therefore `stepTotal`. A badge that said "3 of
  4" and then silently became "3 of 3" would be describing a pipeline the
  lender is not in. It reads LIVE, never a cache: an exact-amount approval is
  fully consumed by the deposit it paid for, so a stale allowance is exactly
  the value that wrongly skips the approve and reverts the deposit. A FAILED
  read assumes an approve is needed — the cost is a redundant approval, the
  alternative is a reverted deposit.
- **The approve is for the EXACT amount, never `MaxUint256`** (house rule). An
  unlimited allowance outlives the deposit it was granted for, and a later
  exploit of the spender would drain a wallet that stopped lending months ago.
  A spec asserts the approved amount equals the deposit amount and is not
  `MaxUint256`.
- **The 5-minute TTL guard is checked AFTER the accept**, because that is where
  the idling happens — the lender has just spent as long as they wanted
  reading. An expired agreement fails with `contract-expired` instead of being
  broadcast as a transaction that cannot succeed.

### The atomic batch path (2.8.0)

A consumer that can submit several calls as one atomic transaction supplies the
optional `depositBatch(calls: BatchCall[])` port (`BatchCall = { to, data }`).
The APP knows how to send a batch; the SDK owns the order, the encoding and the
codes. The path is chosen at the allowance pre-check:

- **batch iff `approvalRequired && ports.depositBatch && stableAsset`** — a
  short (or unreadable) allowance, the port, and a known token. Otherwise the
  run is byte-for-byte the two-transaction pipeline: `approve` then `deposit`,
  or `deposit` alone when the allowance covers it.
- `stableAsset` is `DepositFlowOptions.stableAsset`, which
  `kasu.flows.deposit()` fills from the chain config's `stableAsset.address`.
  Without one the flow does NOT batch — it never guesses a token.

The SDK encodes both calls itself, from the same `input.amount`:

0. `stableAsset.approve(spender, amount)` — EXACT, never `MaxUint256`;
1. `spender.requestDepositWithKyc(pool, tranche, amount, '0x',
   fixedTermConfigId, depositData, { blockExpiration, signature })` — exactly
   what the default `deposit` port sends, value 0.

On this path neither the `approve` nor the `deposit` port is called.

Order after the accept and the TTL check: PARK on `awaiting-authorise` until
`authoriseTransfer()` (or `declineTransfer()` → `error`, `{ step: 'request',
reason: 'cancelled' }`) → re-check the TTL → `request-sign` (KYC signature,
then `depositBatch`) → `request-confirm` (`wait()`) → `success`.

- **Why the park.** The batch path has no wallet prompt per call, so the flow
  parks for an explicit authorisation before any money moves. Call
  `authoriseTransfer()` only from the lender's own action. The park has
  `awaiting-accept`'s mechanics: `reset()` unparks it at once, the run token
  drops the abandoned run's late results, and authorise/decline are no-ops
  when nothing is parked (a double tap cannot submit twice).
- **The TTL is checked again after it**, because the lender can idle there too.
- **The KYC signature is fetched only AFTER the authorisation.** It carries a
  block expiration of its own; an authorisation left open must not spend it.
- **Badge.** `state.batched` is set at the allowance pre-check, so it is right
  from the first state. A batched run never enters `approve`, and
  `approvalRequired` is `false` on it — the approval rides inside the request
  step — so `stepTotal` is 3 and every existing badge consumer counts it right
  without reading `batched`.
- **Failures.** A port that KNOWS the batch reverts throws the exported
  `BatchRevertedError(revertError)` → `{ step: 'request', reason: 'reverted',
  revertError, error }` (`''` when it reverts for a reason nobody named).
  A `BatchSubmissionError` (or `BatchPendingError`) is read at its word, BEFORE
  the revert decoder: `pending` → `{ reason: 'pending' }`, `already-submitted`
  → `{ reason: 'already-submitted' }`, `failed` → `{ reason: 'failed' }`.
  Anything else goes through the request step's existing classification — a
  wallet rejection is `cancelled`, a decodable revert is `reverted`, everything
  else `failed` — so a non-wallet throw is never a cancellation.
- **Submitting through a relay.** `submitBatch` (`flows/batch-submission.ts`)
  is the body of a `depositBatch` port for a submitter that is asked for its
  status later: it owns the polling policy, the receipt proof
  (`proveDepositInReceipt`) and the outcome taxonomy, and it never reports an
  ambiguous result as `failed`. Pin the batch with `validateDepositBatchCalls`
  before the lender signs it, and pass the strategy's `pendingPool` in the
  proof expectation so only THAT contract's `DepositRequested` counts.

### Failure codes

```ts
type DepositFailure =
    | { step: DepositStep; reason: 'cancelled' }
    | { step: DepositStep; reason: 'failed'; error: unknown }
    | { step: 'request'; reason: 'insufficient-balance'; error: unknown }
    | {
          step: 'request';
          reason: 'reverted';
          revertError: string;
          error: unknown;
      }
    | { step: 'request'; reason: 'contract-expired' }
    | {
          step: 'request';
          reason: 'pending' | 'already-submitted'; // batch path only — NOT failures
          error: unknown;
      };
```

`cancelled` is `isUserRejected` — the lender changed their mind, and telling
them something broke would be a lie. Everything else is `failed` and carries
the original error for a crash reporter.

`pending` and `already-submitted` (2.9.0) are produced only on the batch path,
from a `BatchSubmissionError` whose outcome is not `failed`. Neither is a
failure: `pending` means the batch was, or may have been, accepted and nothing
proves whether it deposited — rendering it as a failure invites a second
deposit — and `already-submitted` means an earlier submission was proven, so
this one was refused. A consumer whose copy table falls through to its generic
"failed" sentence must add both codes before it supplies a `depositBatch`
port that throws these errors.

A revert on the request step is read for WHAT reverted, not just THAT it would.
Until 2.7.1 every `UNPREDICTABLE_GAS_LIMIT` was `insufficient-balance`, and
`requestDepositWithKyc` reverts for a whole family of declared reasons that are
not a shortfall — `LendingPoolIsStopped`, `ClearingIsPending`, `InvalidTranche`,
`UserNotKycd`, `UserBlocked`, `UserNotInAllowList` (`ILendingPoolManagerAbi`)
and `BlockExpired` (`IKasuAllowListAbi`). The consequence was a fully funded
lender being told to top up while their pool was simply mid-clearing.
(`ClearingIsPending` is DECLARED in that ABI, but no contract on the deposit
path checks it today: a deposit during clearing is accepted and waits for a
later clearing — see `isClearingPending`. The decoder keeps it for safety.)

`domain/revert-errors.ts` decodes the revert data off the error — providers
nest it differently (`error.data`, `error.error.data`,
`error.data.originalError.data`, or only inside a `SERVER_ERROR`'s JSON body),
so a bounded walk over a fixed key set finds it — and matches the 4-byte
selector against a table built from the GENERATED typechain ABIs, which is what
stops the table drifting from the contracts. A protocol error becomes
`reverted` and names itself in `revertError`; the ERC-20 family
(`SafeERC20FailedOperation`, `AddressInsufficientBalance`, OZ v5's
`ERC20Insufficient*`, and a `require` string about a balance or an allowance)
and anything undecodable stay `insufficient-balance`, which is the case that
reason was named for.

`revertError` is typed `string`, not a union of the current names: a contract
upgrade can add an error, and a consumer should render `reverted` with generic
copy and special-case only the names it has words for.

`WithdrawFlow`'s DIRECT path has no `insufficient-balance` — its request step
is a plain `classifyWalletFailure` — so there is no wrong diagnosis there to
correct. Its SPONSORED path (2.10.0, `submitCall` supplied) adds `reverted`,
`pending` and `already-submitted` to `WithdrawFailure`, produced only there,
read with the batch taxonomy: `BatchRevertedError` → `reverted`,
`BatchSubmissionError` → its own outcome, a wallet rejection thrown by
`submitCall` itself → `cancelled` (the lender declined to sign; nothing was
posted — the raw `depositBatch` reading), and ANY other throw from
`submitCall` or `wait()` → `pending` (it may have left; `failed` would invite
a second request). A throw while ENCODING is `failed` — nothing was sent — a
run abandoned during the encode never reaches `submitCall`, and one abandoned
while `submitCall` is in flight never calls `wait()`.

### Both signatures are validated in the flow

`encodeDepositData` does NOT reject a malformed signature: `defaultAbiCoder`
encodes any even-length hex as `bytes`, `0x` included. A wallet that returns
something other than 65 bytes therefore used to put a `depositData` blob on
chain that the agreements service can never verify. kasu-ui's review of its own
port caught it and patched it there; kasu-mobile had the same hole unpatched,
which is exactly why the guard belongs in the shared flow. It is
`isHexString(sig, 65)` at BOTH personal signs, where each is taken:

- the auth signature, in `_run` → `{ step: 'generate', reason: 'failed' }`
  (`INVALID_AUTH_SIGNATURE_MESSAGE`), before the generate request is posted;
- the acceptance signature, in `acceptContract()` → the park settles
  `{ kind: 'failed' }` and lands as `{ step: 'confirm', reason: 'failed' }`
  (`INVALID_ACCEPTANCE_SIGNATURE_MESSAGE`), before the approve.

Not `failed` at the step it would eventually have broken, and never
`cancelled`: the lender did not do this. The `encodeDepositData` call is also
inside the guarded path, so a response the SDK did not produce cannot make
`start()` reject — its contract says it does not — and becomes
`{ step: 'request', reason: 'failed' }` instead.

A backend failure is NEVER reported as a cancellation — not on `generate`, and
not on the KYC ports of the request step or the withdraw pre-check. The
lender's wallet was not involved in an HTTP call, so a backend that happens to
echo "user rejected" or word a refusal "declined" must not be shown to them as
something they did, and the error must survive for the crash reporter, which a
`cancelled` discards. `classifyWalletFailure` is for WALLET throws only.

`isUserRejected` reads the text for a SUBJECT, not for a keyword, for the same
reason: "declined" and "request rejected" are also what a rate limiter, a risk
engine and a KYC decision say, and ethers hands those over in the very envelope
a wallet error arrives in (`SERVER_ERROR` around `-32603`, the upstream body on
a nested `error.message`). A rejection is a wallet CODE — `4001`,
`ACTION_REJECTED` — or a sentence naming who did it: "user rejected", "declined
by the user", "cancelled by the wallet".

### Ports

| Port               | Default                        | Who owns it                      |
| ------------------ | ------------------------------ | -------------------------------- |
| `signMessage`      | none                           | The app's wallet                 |
| `generateContract` | none                           | The app's proxy or the service   |
| `getKycSignature`  | none                           | The app's own backend            |
| `buildKycParams`   | `kasu.deposits.buildKycParams` | SDK                              |
| `readAllowance`    | ERC-20 `allowance`             | SDK                              |
| `approve`          | ERC-20 `approve`               | SDK                              |
| `deposit`          | `kasu.deposits.deposit`        | SDK                              |
| `depositBatch`     | none — optional                | The app's atomic-batch submitter |
| `now`              | `Date.now`                     | SDK (injected for tests)         |

The three with no default all reach the application's own backend or wallet.
They will never gain one: this is a public package, and a URL or a key does not
belong in it. `depositBatch` has no default for the same reason, and is
optional: leaving it out is the two-transaction pipeline.

Each default is applied PER KEY with `??`, never by spreading the overrides
over them. `{ ...defaults, ...ports }` lets an explicitly `undefined` value
delete the default it was meant to keep, and
`approve: sponsoredGasOn ? sponsoredApprove : undefined` is exactly how a
consumer writes a conditional override — kasu-ui writes precisely that. The
symptom was `ports.approve is not a function`, and, more quietly,
`readAllowance: undefined` forcing an approval on every run.

`stableAsset` (`DepositFlowOptions`) is filled the same way, from the chain
config's `stableAsset.address`, and with the same per-key `??`.

`spender` is NOT an input the consumer supplies. `kasu.flows.deposit()`
defaults it to this chain's `LendingPoolManager` — the only contract the
default deposit port calls — and `DepositFlowInput.spender` overrides it only
for a consumer that replaced the `deposit` port. A wrong spender leaves an
approval granted to the wrong contract and then reverts, diagnosed as
`insufficient-balance`.

`WithdrawPorts.submitCall` (no default) turns the sponsored path on: the flow
encodes the one `requestWithdrawal` call through `encodeWithdrawal` (defaulted
by `kasu.flows.withdraw()` to `kasu.calls.requestWithdrawal`) and hands it to
the port; `withdraw` / `withdrawMax` are not called. `state.sponsored` is fixed
at construction. `submitSponsoredCall` is the port body: `submitBatch`'s post,
polling and outcome table, with `proveUserOperationInReceipt` (the sender's
operation succeeded) as the proof.

`WithdrawPorts` mirrors the pair: `buildKycParams` (SDK default) plus
`getKycSignature` (no default). Supplying `getKycSignature` is what turns the
withdraw KYC pre-check on — it is the check kasu-mobile hand-wrote, and it is
now the same two ports on both money paths. `withdraw` and `withdrawMax`
default to `kasu.deposits`.

### Driving one

```ts
const flow = kasu.connect(signer).flows.deposit({
    signMessage: (message) => signer.signMessage(message),
    generateContract: (req) => postToMyProxy(req),
    getKycSignature: (params) => postToMyBackend(params),
});

const stop = flow.subscribe((state) => render(state)); // every transition
await flow.start({
    poolId,
    trancheId,
    amount, // BASE units, BigNumber
    fixedTermConfigId: '0',
    userAddress,
    depositAmount: 1000, // display units, for the backend's integrity check
    contractMessage: {
        format: 'loan-agreement',
        strategyName,
        region,
        optionName,
        amountLabel, // built from the SAME value as depositAmount
    },
});
// …the run parks on `awaiting-accept`; the UI shows `flow.state.contract`
await flow.acceptContract(); // or flow.declineContract()
// Batch path only (`depositBatch` supplied, allowance short): the run parks
// again on `awaiting-authorise` until the lender confirms the transfer.
flow.authoriseTransfer(); // or flow.declineTransfer()
```

`reset()` is safe mid-flight AND immediate: it abandons the run, drops its
remaining transitions, unparks a waiting handshake, and releases the re-entry
guard in the SAME tick, so `flow.reset(); flow.start(next)` is accepted even
while the abandoned run is still parked on a wallet prompt that never answers.
The abandoned run's late results are dropped by its run token, so it can never
drive a view the consumer has left back to `success`. `start()` is otherwise
guarded against re-entry — a double tap cannot fire two deposits.

The guard and the accept flag both belong to a RUN, not to the flow. They live
in `Flow<S, I>` (`flows/flow.ts`) with `state`, `isRunning`, `subscribe` and
`reset`, which both pipelines share rather than each keeping its own copy —
`WithdrawFlow` carried a line-for-line duplicate of all of it until 2.7.0, and
one guard living in two places is one guard that can be wrong in one of them.

`WithdrawFlow` is the same shape and much smaller: an optional KYC pre-check
(`buildKycParams` + `getKycSignature`, the deposit flow's own pair), then
`withdraw` or `withdrawMax`, with the same `cancelled` / `failed` split.
`'max'` is a CODE the consumer passes, not a balance it read: it routes to the
all-shares call, which resolves the balance on chain.

## Contract Addresses by Chain

Every address, subgraph URL, stable asset and RPC default lives in
`CHAIN_CONFIGS` (`src/facade/chain-configs.ts`) — that file is the single
source of truth, and this guide deliberately does not copy it. Read it there:

```typescript
import { CHAIN_CONFIGS } from '@kasufinance/kasu-sdk';

CHAIN_CONFIGS.base.contracts;
CHAIN_CONFIGS['xdc-usdc'].subgraphUrl;
CHAIN_CONFIGS.xdc.stableAsset;
```

The Plume subgraph is indexed on a LEGACY Goldsky project, not the one the live
chains use — the same path under the current project returns 404, and the
legacy URL carries a `/gn` suffix the current ones do not.
`CHAIN_CONFIGS.plume.subgraphUrl` points at the legacy project (fixed in 2.6.0;
before that it 404'd). It is history-only, so nothing reads it in normal
operation.

---

## Lite Mode Implementation

### Guard Pattern

When modifying services, check for Lite mode before accessing KSU-related functionality:

```typescript
// In service constructor
this._isLiteDeployment = config.isLiteDeployment;

// In methods that return data (silent fallback)
async getUserLockedAmount(address: string): Promise<string> {
    if (this._isLiteDeployment) {
        return '0';  // Return safe default
    }
    // ... normal implementation
}

// For transaction methods (throw error)
async lockTokens(amount: BigNumber): Promise<TransactionResponse> {
    if (this._isLiteDeployment) {
        throw new Error('Locking is not available on Lite deployments');
    }
    // ... normal implementation
}
```

### Lite Mode Behavior by Service

**Locking Service** (47+ guard clauses):
| Method | Lite Behavior |
|--------|---------------|
| `lockKSUTokens()` | Throws error |
| `unlockKSU()` | Throws error |
| `getUserLocks()` | Returns `[]` |
| `getUserTotalLockedAmount()` | Returns `'0'` |
| `getLoyaltySchedule()` | Returns `{ thresholdsBps: [], apyBonuses: [0], epochRewardRates: [0] }` |
| `getLoyaltyLevelAndApyBonusFromRatio(ratio, schedule)` | Returns `{ loyaltyLevel: 0, apyBonus: 0 }` |
| `getClaimableRewards()` | Returns `BigNumber.from(0)` |
| `getAvailableKsuBonus()` | Returns `'0'` |
| `getKasuEpochTokenPrice()` | Returns `{ price: 0, decimals: 18 }` |

**Portfolio Service** (6+ guard clauses):
| Method | Lite Behavior |
|--------|---------------|
| `getUserNfts()` | Returns `[]` |
| `getPortfolioRewards()` | Returns zeros for KSU-related fields |

**UserLending Service** (0 guard clauses):

- All lending operations work identically on all chains
- KYC/KYB deposit flows supported

**DataService** (0 guard clauses):

- Pool data queries are chain-agnostic
- Works on any subgraph

**Swapper Service** (0 guard clauses):

- Swap operations identical across chains

---

## Contract ABIs

ABIs are stored in `abis/*.json`. When contract interfaces change:

1. Copy new ABI JSON files to `abis/`
2. Run `npm run build-tc` to regenerate typechain bindings
3. Update service code if method signatures changed

Since 2.19.0 each file is the upgraded kasu-contracts artifact (`out/<Name>.sol/<Name>.json`)
of the contract it is named after: the IMPLEMENTATION for `IClearingCoordinator`
(`ClearingCoordinator`), `IKasuAllowList`, `IKasuController`, `ILendingPool`,
`ILendingPoolManager`, `IPendingPool`, `IFixedTermDeposit`, `KSULockBonus`,
`KasuPoolExternalTVL` and `Swapper`; the interface for the rest, plus
`ksuToken`, `legacyKsuToken`, `legacyRKSUSupply`, `isLegacyLock`,
`activeFeeShares`, `userFeeShares` and `canDistributeFees` from `KSULocking` in
`IKSULocking`. `IPendingPool` and `IFixedTermDeposit` exist for the revert
decoder (`domain/revert-errors.ts`), which reads the errors of every contract a
lender's call reaches.

### ABI Files

```
Core Lending:
├── ILendingPoolManager.abi.json
├── ILendingPool.abi.json
├── ILendingPoolTranche.abi.json
├── ILendingPoolFactory.abi.json

KSU Locking/Rewards:
├── IKSULocking.abi.json
├── KSULockBonus.abi.json
├── IUserLoyaltyRewards.abi.json
├── IKsuPrice.abi.json

User Management:
├── IUserManager.abi.json
├── IKasuAllowList.abi.json

Lender call path (revert decoding):
├── IPendingPool.abi.json
├── IFixedTermDeposit.abi.json

System:
├── ISystemVariables.abi.json
├── IClearingCoordinator.abi.json

Full Deployments Only:
├── IKasuNFTs.abi.json

Other:
├── IERC20Metadata.abi.json
├── Swapper.abi.json
├── KasuPoolExternalTVL.abi.json
└── IKasuController.abi.json
```

---

## Testing

```bash
npm run test:unit           # Every offline suite — this is what CI runs
npx jest src/domain         # Domain layer — pure, no network, fast
npx jest src/facade         # Chain config, read-only create, connect, facades
npm run test:live           # Opt-in, networked: LIVE_TESTS=1 jest src/tests
npm test                    # Everything; the live specs skip without LIVE_TESTS
npm test -- --watch         # Watch mode
npm test -- --coverage      # Coverage report
```

Tests use Jest and live beside the code they cover. The one exception is
`src/tests/`, which holds the specs that reach real subgraphs and RPCs: they are
OPT-IN, skipped unless `LIVE_TESTS=1`, so a network problem can never fail a
pull request that did not touch the network. A new spec goes beside its code,
not in `src/tests/`, unless it genuinely needs a live network.

Nothing in this repository may carry a private key, not even a throwaway — it is
a public repository. A spec that needs a signer generates one:
`ethers.Wallet.createRandom().connect(provider)`.

Nor may a fixture be a REAL address. A wallet that exists — a deployment
wallet, a lender, anything on an operational list — is not a test fixture, and
`src` ships in the tarball. Use an obviously synthetic one
(`0xAbCdEf0000000000000000000000000000000001`, `0x1111…`), mixed-case where the
spec is about casing.

Property tests use `fast-check` (a devDependency).

---

## Publishing

Version is in `package.json`. The SDK is published to npm as
`@kasufinance/kasu-sdk`. Publishing is manual, by a member of the npm
organisation; CI verifies a pushed `vX.Y.Z` tag matches `package.json` but does
not publish.

```bash
# Before publishing:
npm run build-tc     # Regenerate typechain
npm run build        # Type-check + lint
npm run rollup-build # Build bundles
npm run test:unit    # Offline test suites

# Publish:
npm version patch|minor|major
npm publish
```

`files` in `package.json` limits the tarball to `dist`, `src`, `abis`, the
README and the LICENSE, MINUS every test file (`!src/**/*.test.ts`,
`!src/tests`, and their `dist` counterparts). `src` MUST stay published: a
consumer deep-imports `@kasufinance/kasu-sdk/src/contracts` — which is exactly
why the specs must not ride along. They are dead weight in every consumer's
`node_modules`, and their fixtures are the kind of thing that ends up
published by accident. Check with `npm pack --dry-run` after any change to
`files`.

---

## Related Repositories

| Repository       | Relationship                              |
| ---------------- | ----------------------------------------- |
| `kasu-ui`        | Primary consumer (production lender app)  |
| `kasu-fe-next`   | Former consumer — retired 2026-11-05      |
| `kasu-app-admin` | Consumer — reinstalls after every publish |
| `kasu-mobile`    | Consumer — reinstalls after every publish |
| `kasu-contracts` | Source of ABIs and contract logic         |
| `kasu-subgraph`  | Source of subgraph schema and queries     |

---

## Adding a New Chain

1. **Determine deployment type**: Full (has KSU token) or Lite (no KSU token)

2. **Deploy contracts** via kasu-contracts:

    - For Lite: Deploy all contracts except KSU, KasuNFTs
    - Record addresses in `.openzeppelin/<chain>-addresses.json`

3. **Deploy subgraph** via kasu-subgraph:

    - Create chain config in `src/config/<chain>.json`
    - Deploy to Goldsky
    - Note subgraph URL

4. **No SDK changes needed** if contracts match existing ABIs:

    - SDK already supports `isLiteDeployment` flag
    - Just configure frontend with new chain config

5. **SDK config**: add an entry to `CHAIN_CONFIGS`
   (`src/facade/chain-configs.ts`) with the contracts, subgraph URL,
   `stableAsset` and `rpcUrls`, then extend the `SupportedChain` union.

6. **Consumers**: add the chain to each application's own chain list and chain
   switcher. Nothing else is needed — they read addresses from `CHAIN_CONFIGS`.

7. **If new ABIs are needed**:
    - Copy ABIs to `abis/`
    - Run `npm run build-tc`
    - Update services if signatures changed
    - Publish a new SDK version

---
