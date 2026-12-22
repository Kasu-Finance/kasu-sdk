# Changelog

All notable changes to `@kasufinance/kasu-sdk`. Versions follow semantic
versioning; earlier releases are described in their commit messages.

## 2.22.0

### Added

- **`base-eurc`**: the EURC deployment on Base (Lite, currency `EUR`). It shares
  chain id 8453 with `base`, so a chain id no longer names one deployment:
  key caches and lookups on the chain key. It has no pools yet, and its
  `poolMetadataMapping` is filled in when they exist.
- `AU_MIN_CUMULATIVE_BY_STABLE` lists EURC (335,000). It was unlisted, which
  means unrestricted.

## 2.21.0

### Changed

- **`accruedInterestSince` no longer stands still before a clearing.** One
  epoch of interest is now spread from `accruesFrom` to `epochEnd + W`, the
  deadline of the next on-time clearing (7 to 9 days), where it used to accrue
  over seven days and then hold for up to 48 h. With `P = epochEnd + W −
  accruesFrom`, each term is `weekly × (min(max(now − accruesFrom, 0), P) / P
  + max(now − (epochEnd + W), 0) / W)`, capped at `MAX_ACCRUAL_EPOCHS ×
  weekly` as before.
  - Between an on-time clearing and that deadline the figure moves at `W / P`
    of the `dailyInterest` pace, at worst 7/9 of it.
  - An on-time clearing steps the total up by the part of the epoch not yet
    shown, at most 2/7 of one weekly figure. Clearings seven days or more
    apart used to cause no step; now they do.
  - A late clearing leaves the total continuous (at the cap it steps up by at
    most one weekly figure, as before). It never steps down.
  - After a late clearing, past the deadline and at the cap, nothing changes.
  - No signature or type changed. An app that upgrades between an on-time
    clearing and the deadline shows a slightly lower figure than before the
    upgrade (by at most 2/9 of one weekly figure), until the next clearing.

## 2.20.0

**Two source-level breaks, despite the minor version.**
1. `performanceFeePercent` and `nextEpochPerformanceFeePercent` are REQUIRED
   fields on the output types `TrancheData`, `PoolTranche` and `UserRequest`
   (and `performanceFeePercent` on `UserRequestEvent`): hand-built objects of
   those types — test fixtures — no longer compile until they add them.
2. `Portfolio.calculateWeeklyProtocolFees` needs two more inputs,
   `performanceFeeSchedule` (from `DataService.getCurrentPerformanceFeeSchedule`)
   and `epochId`.

Per-tranche performance fees. Since the kasu-contracts 2026-11 upgrade the
performance fee (Kasu's share of gross interest) can differ per pool and per
tranche, and each change starts at a given epoch (always `current + 1`). The
SDK read one global fee everywhere; it now resolves the fee of each tranche,
so net rates are right the moment fees are set.

**Requires the subgraph versions kasu-base v1.0.15, kasu-xdc v1.0.2 and
kasu-xdc-usdc v1.0.2 (or later) behind the `prod` tags.** On an older schema
every fee field is `NaN` (see "When the schedule is unreadable or stale").

### Which fee a figure uses

- **Held now → `performanceFeePercent`** (current epoch): interest on a
  balance already lent — `weeklyInterest` slices, the weekly protocol fees,
  portfolio figures.
- **Forward / offered → `nextEpochPerformanceFeePercent`**: a rate for money
  not yet lent or a projection forward — `netTrancheApyBounds`,
  `maxNetRateCeiling`, `pickHighestYieldTranche` (its ranking and `netApy`),
  and `Locking.calculateUserLockProjectedProtocolFeeRewards` (a one-year
  projection for a new lock) — because a deposit made now earns from the
  next epoch, where every change starts.
- The current-epoch fee is FINAL once the subgraph has indexed up to the
  epoch start. The next-epoch fee is never final: it is "as of
  `asOfTimestamp`", and `NaN` when the schedule was more than an hour old at
  read time by CHAIN time (`PERFORMANCE_FEE_NEXT_EPOCH_MAX_AGE_SECONDS`,
  3600 s; a subgraph more than 30 s ahead of chain time means that time is
  lagging, and nothing is trusted). A result you hold or cache must be re-read
  within that window and on every epoch change: the SDK cannot age a value
  you already hold.
- A late clearing charges the fee of the epoch it CLEARS, so right after a
  change a weekly projection can be one epoch's fee off.

### What consumers must change

- Net each rate with that tranche's own fee, by the rule above, instead of
  `getPerformanceFee()` / `kasu.strategies.getPerformanceFeePercent()`. A
  fixed-term option or lock uses its parent tranche's fee. `NaN` (`null` after
  JSON) means unknown: render "no rate".
- Show a pending change when `nextEpochPerformanceFeePercent` differs from
  `performanceFeePercent`.
- `netTrancheApyBounds(tranches)`, `maxNetRateCeiling(pools)`: drop the fee
  argument. Passing it still compiles, but it is used only for a tranche
  whose fee field is ABSENT; a present `null` / `NaN` stays unknown.
- `weeklyInterest`: set `feePercent` on each `InterestSlice`
  (`tranche.performanceFeePercent`) and call `weeklyInterest(slices)`.
- The two breaks above.

### Fees only for the chain's current epoch, judged by the chain's time

The fee checks keep no clock of their own. Each read that resolves fees asks
the CHAIN, at read time, for two facts and uses only those:
`SystemVariables.currentEpochNumber()` — the epoch the chain is in — and the
latest block's timestamp — "now". The two are read in parallel (one round
trip; XDC has no Multicall3, so two calls), alongside the subgraph schedule,
each bounded by a 10 s timeout so a hanging RPC takes the failure path. The
whole subgraph schedule read (first request and pages) is bounded by 20 s:
past it, a read that carries fees as fields returns its data with every fee
`NaN` (`unreadable`), and an explicit schedule read rejects. A chain read is
never accepted from the caller: each read takes its own, fresh, so a held
one cannot be replayed into a later read.

- **The epoch passed ≠ the chain's current epoch** → every fee `NaN`
  (`'not-current-epoch'`); the data is still returned. A past, future or
  sentinel epoch — e.g. `getUserRequests(address, '0')` — never gets the fees
  of the wrong epoch, and a caller still holding the previous epoch after a
  boundary gets none.
- **The chain's epoch or time unread, timed out or non-finite** → every fee
  `NaN` (`'clock-unavailable'`); the data is still returned. No device clock
  is used anywhere, so a device clock hours off (or a sleeping device) can
  neither hide a rate nor show a wrong one.
- **A consistency belt with chain now**:
  `start(E) − 300 s ≤ now < start(E) + EPOCH_DURATION_SECONDS − 30 s`
  (`isCurrentEpochByClock`); the last 30 s of an epoch fail closed.
- **The current-epoch fee** needs `asOfTimestamp ≥ start(E)` (unchanged).
- **The subgraph ahead of chain now** by more than 30 s
  (`asOfTimestamp > now + PERFORMANCE_FEE_EPOCH_END_MARGIN_SECONDS`) means
  the RPC's view of the chain is lagging → `'clock-unavailable'`.
- **The next-epoch fee** needs `−30 s ≤ now − asOfTimestamp ≤ 3600 s` by
  chain time (`isNextEpochFeeFresh`; one rule with the one above).
- `checkPerformanceFeeSchedule(schedule, epoch, epochStart, nowSeconds,
  chainEpoch?)` stays pure: `nowSeconds` must be chain time or a trusted
  server clock; `chainEpoch` is optional for a caller with its own trusted
  epoch and clock.
- Freshness trusts the RPC's latest block time: an RPC that has stalled
  together with a stalled subgraph cannot be detected.

**Request budget.** Per fee-carrying read: +1 subgraph request (the
schedule; more only past 1000 checkpoints per scope) and +1 RPC round trip
(`currentEpochNumber()` + `getBlock('latest')`, two parallel calls).
`epochStartTimestamp(E)` is read once per epoch per instance. The facade
reads that need the current epoch anyway (`kasu.strategies.getAll` /
`getVisible` / `getById` / `getPlatformStats` / `getTranchePerformanceFee`,
`kasu.portfolio.getPositions` / `getTransactionHistory` /
`getRequestStates`) take it from that same chain read and pass it on, so
they make no second epoch read (`getCurrentEpoch()` only as a fallback when
the chain's epoch could not be read).

### When the schedule is unreadable or stale

The CURRENT epoch's fees need the subgraph indexed up to the epoch start —
`asOfTimestamp ≥ SystemVariables.epochStartTimestamp(current)`, no grace
(`isScheduleCurrentFor`) — else every fee is unknown (`stale`). `asOfTimestamp`
is `_meta.block.timestamp`, or the chain's time of `_meta.block.number` when
the subgraph reports `null` (a version still syncing). The NEXT epoch's fees
are also `NaN` when the schedule was more than an hour old at read time
(judged once, when it is read).

| Read | Unreadable | Stale |
| --- | --- | --- |
| `getPoolOverview`, `getPoolTranches`, `kasu.strategies.getAll` / `getVisible` / `getById` / `getPlatformStats` | Data returned; every fee field `NaN` | Same |
| `UserLending.getUserRequests` (and `getTransactionHistory` / `getRequestStates`) | Data returned; request and event fees `NaN` | Same |
| `kasu.portfolio.getPositions` | Data returned; tranche fees `NaN`, `summary.weekly.protocolFeesEarned` `'NaN'` | Same |
| `Portfolio.getPortfolioSummary` | Data returned; `weekly.protocolFeesEarned` `'NaN'` | Same |
| `Locking.calculateUserLockProjectedProtocolFeeRewards` | `NaN` | `NaN` (also when only the next-epoch fee is too old) |
| `Portfolio.calculateWeeklyProtocolFees` (pure) | `NaN` for an unknown schedule, and for one not checked for its `epochId` | — |
| `kasu.strategies.getTranchePerformanceFee` | Rejects | Both fees `NaN`, `unknownReason: 'stale'` (only `nextPercent` when just the next-epoch fee is too old) |
| `DataService.getPerformanceFeeSchedule`, `DataService.resolveTranchePerformanceFeeRaw` | Reject (also past the 20 s subgraph timeout) | No staleness check — a raw lookup for any epoch, history included. For the fee in force now use `kasu.strategies.getTranchePerformanceFee` |

A schedule passed to `getPoolOverview` / `getPortfolioSummary` must come
from `getCurrentPerformanceFeeSchedule(epoch)` for THAT epoch: an untagged
one (a raw `getPerformanceFeeSchedule()` result) or one checked for another
epoch gives unknown fees (`unchecked`). Never the old global fee.

### Added

- **Domain `performance-fee.ts`**: `resolvePerformanceFee(schedule, poolId,
  trancheId, epoch)` (tranche override → pool override → global checkpoint →
  base fee, each the entry with the largest `startEpoch <= epoch`; a cleared
  override falls through; a set 0 is 0%; an unknown base that is needed is
  `NaN`; addresses compare case-insensitively; a raw lookup with no checks),
  `tranchePerformanceFee` (current and next epoch, with `unknownReason`; only
  from a schedule checked for that epoch — a raw one gives `NaN`,
  `unchecked`),
  `pendingPerformanceFeeChange` (`{ current, next }` only when they differ),
  `feePercentOf` (held-now fee), `offerFeePercentOf` (offered fee),
  `isScheduleCurrentFor`, `isNextEpochFeeFresh`,
  `PERFORMANCE_FEE_NEXT_EPOCH_MAX_AGE_SECONDS` (3600),
  `PERFORMANCE_FEE_MAX_CLOCK_SKEW_SECONDS` (300 — how early before an
  epoch's start `now` may be), `isCurrentEpochByClock`,
  `PERFORMANCE_FEE_EPOCH_END_MARGIN_SECONDS` (30),
  `EPOCH_DURATION_SECONDS` (604 800, `SystemVariables.epochDuration()`),
  `checkPerformanceFeeSchedule`, `performanceFeeScheduleForEpoch`,
  `unknownPerformanceFeeSchedule`; types `PerformanceFeeSchedule` (with
  `asOfBlock`, `asOfTimestamp`, `checkedForEpoch`, `nextEpochFeeFresh`,
  `unknownReason`), `PerformanceFeeUnknownReason` (`'unreadable' | 'stale' |
  'unchecked' | 'not-current-epoch' | 'clock-unavailable' |
  'base-fee-unknown' | 'invalid'`),
  `GlobalPerformanceFeeCheckpoint`, `ScopedPerformanceFeeCheckpoint`,
  `TranchePerformanceFee` (`{ epoch, currentPercent, nextPercent,
  unknownReason? }`), `PendingPerformanceFeeChange`.
- `DataService.getPerformanceFeeSchedule()` — the base fee, `_meta` and every
  checkpoint, read at top level by scope, paged until complete, every page
  pinned to the first page's block; `DataService.getCurrentPerformanceFeeSchedule(currentEpoch)`
  — checked and tagged, never rejects; `DataService.getCheckedPerformanceFeeSchedule(currentEpoch)`
  — the same, rejecting on a failed read; `DataService.getEpochStartTimestamp(epoch)`
  — read once per epoch per instance (failures retried);
  `DataService.resolveTranchePerformanceFeeRaw(poolId, trancheId, epoch)` — a
  RAW schedule lookup for any epoch, history included, with no epoch,
  staleness or chain check (for the fee in force use
  `kasu.strategies.getTranchePerformanceFee`).
- `kasu.strategies.getTranchePerformanceFee(poolId, trancheId)` →
  `{ epoch, currentPercent, nextPercent, unknownReason? }` and
  `kasu.strategies.getPerformanceFeeSchedule()`.
- `performanceFeePercent` and `nextEpochPerformanceFeePercent` on
  `TrancheData` (so on every `getPoolOverview` tranche and every portfolio
  position tranche), `PoolTranche`, `StrategyTranche` and `UserRequest`;
  `performanceFeePercent` on `UserRequestEvent`. One schedule read per call
  (`getPositions` reads it once, in parallel with the pools, for the
  positions and the summary).
- Optional third parameter `feeSchedule` on `DataService.getPoolOverview` and
  fourth on `Portfolio.getPortfolioSummary` (a schedule or its pending read
  from `getCurrentPerformanceFeeSchedule` for that epoch).
- `prepublishOnly` deletes `dist` before building, so output of a removed
  source file can never ship.
- `BestTranche.netApy`; optional `InterestSlice.feePercent`.

### Changed

- `netTrancheApyBounds`, `maxNetRateCeiling` and `pickHighestYieldTranche` net
  each tranche with its own OFFERED fee BEFORE comparing — with 20 / 17 / 15 %
  the gross and the net order can differ — and fail closed (`null`) when a
  tranche that counts has no usable fee. `pickHighestYieldTranche` now ranks
  by the net rate.
- `Portfolio.calculateWeeklyProtocolFees` charges each tranche's interest at
  its own CURRENT fee, and no longer reads `systemVariables.performanceFee`.
  `Locking.calculateUserLockProjectedProtocolFeeRewards` charges each
  tranche's projected interest at its own NEXT-epoch fee.
- `getPoolTranches` and the locking projection run their independent reads in
  parallel.

### Fixed

- `calculateUserLockProjectedProtocolFeeRewards` added the new lock's rKSU to
  the subgraph's total as a STRING (`"900" + 100` → `"900100"`); it now adds
  numbers.

### Deprecated

- `DataService.getPerformanceFee()` and
  `StrategiesFacade.getPerformanceFeePercent()`: the latest GLOBAL fee set,
  which can still be pending and ignores pool and tranche overrides.
- The single `feePercent` argument of `netTrancheApyBounds`,
  `maxNetRateCeiling` and `weeklyInterest`.

## 2.19.0

The kasu-contracts 2026-11 upgrade (live on Base, XDC AUDD and XDC USDC).

### Fixed

- **Base `KSUToken` is now the KASU token**
  `0xCa506b64bD6bba01BA5f166B6d8DB99b8415ca50` — what `KSULocking.ksuToken()`
  and `KSULockBonus.ksuToken()` return since the upgrade. The old KSU proxy
  (`0x5D9b…eADBA`) is used by no contract. Until now `Locking.getUserKsuBalance`
  and `getAvailableKsuBonus` read the old token, and an app approving or
  signing a permit for `contracts.KSUToken` before `lockKSUTokens` /
  `lockKSUWithPermit` targeted a token the locking contract no longer pulls.
  This fixes only apps that take addresses from `CHAIN_CONFIGS`; apps that
  pass their own address book (kasu-ui, kasu-app-admin) must change their
  own KSU token address to KASU as well.
- **`kasu.loyalty.getStatus` counts the rKSU the contract counts.** The
  upgraded `UserManager._userLoyaltyLevel` reads
  `KSULocking.rKSUBalanceAt(user, T)` — the rKSU held just before the current
  epoch's clearing window opens (T = `nextEpochStartTimestamp` −
  `clearingPeriodLength` − 1) — and gives level 0 at a KSU price outside
  [`KSU_PRICE_MIN`, `KSU_PRICE_MAX`]. The SDK read `balanceOf`, so a lender who
  locked inside the clearing window got `LoyaltyLevelMismatchError`. It now
  reads the same balance at the same block; a small multicall reads the epoch
  schedule first, and the main call is redone once if an epoch boundary falls
  between them.
  Inside the clearing window, show `levelRksu` beside `lockedValueUsd`: the
  "additional" figures are based on the rKSU held now (`rKsu`).
- **Domain `loyalty.ts`**: `loyaltyLevelOf` returns 0 and `requiredRksuFor`
  returns `null` at an unusable price, as the contract now does (before: a
  price of 0 still met thresholds of 0, and any rKSU with nothing lent was the
  top level at any price).

### Added

- **Held payouts.** `UserLending.getUserClaimableAssets(lendingPool, user)` and
  `kasu.deposits.getUserClaimableAssets(poolId, user)` read
  `LendingPoolManager.userClaimableAssets` (on-chain, never the subgraph);
  `UserLending.claimAssets(lendingPool)` and `kasu.deposits.claimAssets(poolId)`
  send `LendingPoolManager.claimAssets(lendingPool)` — funds go to the caller,
  and there is deliberately no recipient parameter. A clearing holds a payout
  it could not transfer (e.g. a blocked address) instead of stopping.
- `LoyaltyStatusSupported.levelRksu` (the rKSU the level counts) and the
  optional `LoyaltyChainState.levelRksu`; `KSU_PRICE_MIN`, `KSU_PRICE_MAX`,
  `isUsableKsuPrice`.
- ABIs `IPendingPool` (`PendingPool`) and `IFixedTermDeposit`
  (`FixedTermDeposit`), and their typechain bindings.
- The revert decoder (`decodeRevert`, the deposit flow's `revertError`) also
  reads the errors of the pending pool, the fixed-term contract, the lending
  pool, the user manager and the controller — every contract a lender's call
  reaches — so the upgrade's new errors (`NoAssetsToClaim`,
  `FixedTermDepositBelowMinimum`, `FixedTermDepositZeroShares`,
  `RepaymentAddressNotCaller`, `AssetTransferOutOfGas`, …) and
  `EnforcedPause` name themselves instead of reading as a balance shortfall.

### Changed

- **Every ABI regenerated from the upgraded kasu-contracts artifacts**, so new
  functions, events and errors are typed and decode (`rKSUBalanceAt`,
  `ksuToken`, `isLegacyLock`, `userClaimableAssets`, `claimAssets`,
  `performanceFeeFor`, `performanceFeeForEpoch`, `TrancheInterestAccrued`, …).
  No function the SDK calls changed signature. TYPE-LEVEL BREAK for direct
  users of the generated bindings: entries that no deployed contract has are
  gone — `IClearingCoordinator.doClearing` with six parameters (it takes seven
  on chain), `ISystemVariables.trancheNameInfo(uint256)` (two on chain),
  `ILendingPoolFactory.createPool` with the old config struct,
  `ILendingPool.getClearingConfig` / `getLendingPoolInfo` / the three-argument
  `DepositAccepted`, `IKasuController.requirePaused` /
  `checkIsAdminOrVaultAdmin` / `LendingPoolOwnershipGranted`,
  `IUserLoyaltyRewards.recoverERC20`, and the four-argument
  `emitUserLoyaltyReward` (five since the upgrade; UserManager-only). Each of
  these reverted on chain already. No Kasu application calls any of them.
  `IUserManager.userLendingPools` is now typed `view` (it is), not a
  transaction.

### Subgraph URLs are stable tags

- `CHAIN_CONFIGS.{base,xdc,'xdc-usdc'}.subgraphUrl` now point at the Goldsky
  `prod` tag of each subgraph (`…/subgraphs/kasu-base/prod/gn`,
  `…/kasu-xdc/prod/gn`, `…/kasu-xdc-usdc/prod/gn`) instead of a version
  (`v1.0.13`, `v1.0.0`, `v1.0.0`). The tag is moved to each new version once
  it has synced, so a subgraph upgrade needs no SDK release; the version
  behind each tag is recorded in kasu-subgraph. Every SDK query was validated
  against the generated API schema of both the versions serving today and the
  2026-11 versions (`kasu-base/v1.0.14`, `kasu-xdc/v1.0.1`,
  `kasu-xdc-usdc/v1.0.1`); the SDK reads none of their new entities. Plume
  keeps its legacy URL.

### Not changed (known)

- `getPerformanceFee` / `getPerformanceFeePercent` still read the subgraph's
  one global fee. The upgrade adds per-pool and per-tranche fees
  (`SystemVariables.performanceFeeForEpoch(pool, tranche, epoch)`); none is
  set, and the rollout rule is that none is set until the apps read them.
- `Locking.getUserLocks`, `getRKSUvsStableRatio` and
  `Portfolio.calculateWeeklyKsuBonusRewards` (the older float path) still
  price the current rKSU; use `kasu.loyalty.getStatus` for the level.

## 2.18.0

A loyalty status reader: the lender's level, every
level's threshold and bonus, and how much more KASU must be locked to reach
each level — all from chain, at one block. The SDK no longer hard-codes the
1 % / 5 % thresholds or the 0.1 % / 0.2 % bonuses anywhere.

### Added

- **`kasu.loyalty.getStatus(user): Promise<LoyaltyStatus>`** (`LoyaltyFacade`).
  - One Multicall3 `aggregate3` (`MULTICALL3_ADDRESS`, `allowFailure: false`)
    reads `SystemVariables.loyaltyThresholds` and `ksuEpochTokenPriceFresh`,
    `KSULocking.balanceOf` (rKSU) and `userTotalDeposits` (KASU locked),
    `UserManager.userTotalPendingAndActiveDepositedAmountForCurrentEpoch`,
    `userTotalPendingAndActiveDepositedAmount` (pending tagged up to the next
    epoch) and `userLoyaltyLevel`, and
    `UserLoyaltyRewards.loyaltyEpochRewardRates` for levels 0..10, plus the
    block number — every figure is from one block. A custom chain can set
    `ChainConfigEntry.multicall3Address`.
  - The level is recomputed with `UserManager._userLoyaltyLevel`'s rule and
    must equal `userLoyaltyLevel`; otherwise `LoyaltyLevelMismatchError`.
  - Lite deployments (XDC) return `{ supported: false, reason:
    'lite-deployment' }` without a network call. An invalid address throws.
  - Shape (`LoyaltyStatusSupported`): `blockNumber`, `epoch`, `level`,
    `levelCount`, `thresholdsBps`, `ratioBps` (`null` when nothing is lent),
    `lockedKsu`, `rKsu`, `lockedValueUsd`, `ksuPriceUsd`, `lentUsd { active,
    pending, total }`, `requirementLentUsd`, `bonusRatePerLevel[] { level,
    epochRate, annualPct }`,
    `levels[] { level, thresholdBps, reached, requiredLockedValueUsd,
    additionalLockedValueUsd, requiredRksu, additionalKsu }`. Amounts are
    exact decimal strings.
  - `levels[n].additionalKsu` is the KASU still to LOCK for level n at
    `requirementLentUsd` (the larger of today's lent total and the total
    including requests tagged for the next epoch, which the next clearing
    counts) and today's price, at full locking weight (the 720-day lock: 1
    rKSU per KASU), rounded up to the wei; `'0'` when the current rKSU covers
    it, `null` when the price is 0 and something is lent. `reached` is the
    contract's level now, so a reached level can still show more to lock.
    It is an exact MINIMUM: interest, new deposits and price moves raise it
    before the level is recorded, and buying costs fees — pre-fill with
    headroom and net off KASU already held unlocked. For a shorter lock use
    `ksuToLockFor`, never a float division. Buying KASU alone changes
    nothing.
- **Domain `loyalty.ts`** (pure, `bigint`): `loyaltyLevelOf`,
  `loyaltyRatioBps`, `rKsuValue`, `requiredLockedValue` (ceil(T × lent /
  10 000)), `requiredRksuFor` (ceil(V × 1e30 / price); 0 for a 0 threshold,
  1 wei with nothing lent, `null` at price 0), `ksuToLockFor(rKsu,
  multiplier)` (ceil(rKSU × 10 000 / multiplier) — the exact KASU a lock
  with another rKSU multiplier needs, since `_lock` floors what it mints;
  `null` for a multiplier of 0), `annualPctOfEpochRate`,
  `formatExactDecimal`, `buildLoyaltyStatus`, `MAX_ADDITIONAL_LOYALTY_LEVELS`,
  `LOYALTY_FULL_PERCENT`, `KSU_DECIMALS`, `KSU_PRICE_DECIMALS`,
  `LOYALTY_RATE_DECIMALS`, and the status types.
- **`Locking.getLoyaltySchedule(): Promise<LoyaltySchedule>`** — the on-chain
  thresholds and each level's KSU bonus (`{ thresholdsBps, apyBonuses,
  epochRewardRates }`), all read in one round. Lite: no thresholds, one
  level at 0. `getUserLocks` no longer reads it for a lender with no locks,
  and `Portfolio.calculateWeeklyKsuBonusRewards` takes the rate from it
  instead of reading it again.
- `ksuEpochTokenPriceFresh` in the `ISystemVariables` ABI.

### Changed

- **`Locking.getLoyaltyLevelAndApyBonusFromRatio(ratio, schedule)`** now takes
  the schedule (from `getLoyaltySchedule`). The 1 % / 5 % thresholds and the
  `[0, 0.001, 0.002]` bonuses it used to hard-code are gone; it counts the
  thresholds met in order, as the contract does, so a third threshold is a
  third level. A `NaN` ratio (nothing lent, nothing locked) counts as 0, as
  the contract's does, so it still meets a threshold of 0. Called with the
  ratio alone (plain JavaScript), it throws an error naming
  `getLoyaltySchedule` rather than a `TypeError`. TYPE-LEVEL BREAK for a direct caller of this one method (no
  Kasu application calls it); `getUserLocks` and
  `Portfolio.calculateWeeklyKsuBonusRewards` read the schedule themselves.
- `Locking.getRKSUvsStableRatio` prices with `ksuEpochTokenPriceFresh` — the
  price the contract's level uses (the epoch snapshot, or spot while it is
  stale) — instead of the raw snapshot.

### Fixed

- The `kasu.deposits.isClearingPending` doc no longer says deposits and
  withdrawals are paused during clearing. They are not: a request made then
  is accepted and waits for a later clearing — tagged for the next epoch
  inside the clearing window, for the current epoch while a late clearing is
  pending outside it. The contracts refuse cancelling a request
  and the pool manager's operations (accepting or force-cancelling a
  withdrawal, repayments, loss reports, forced immediate withdrawals,
  stopping, settings, fixed-term end and manual lock) while clearing is
  pending.

### Tests

- `domain/loyalty.test.ts`: a line-for-line transcription of
  `_userLoyaltyLevel` (both floor divisions kept) checks `loyaltyLevelOf`;
  a 2 000-run property test checks, for any ascending thresholds, rKSU,
  price (0 included) and lent amounts, that a level is reached exactly when
  rKSU ≥ `requiredRksuFor`, that the requirement reaches it and one wei less
  does not; edge cases (no deposit, zero price, no thresholds, a 0
  threshold, three thresholds, out-of-order or too many thresholds); the
  A second 2 000-run property builds the full status with requests tagged
  for the next epoch and checks that locking `additionalKsu` reaches each
  level on today's figures AND the next clearing's, and one wei less misses
  (mutation-checked: dropping the next-epoch basis or rounding the rKSU
  requirement down each fail 3 tests).
  Base rates annualise to ≈ their seeded 0.1 % / 0.2 % (0.0999999999999968… %, 0.1999999999999988…: the seeding truncated).
- `facade/loyalty.test.ts`: a fake provider decodes the `aggregate3` — one
  call, 19 inner calls, none allowed to fail, the right user — and answers
  from a chain state; the mismatch error; Lite without a network call.
- `services/Locking/loyalty-schedule.test.ts`: the schedule reads, and the
  level from a schedule (Base today and a third threshold).
- `src/tests/loyalty-status.test.ts` (live, opt-in): Base lenders from
  `UserManager.allUsers()` match the contract at the status block; XDC is
  not supported.

## 2.17.0

Lifetime interest no longer freezes when a clearing is late, and it never
steps down at a clearing. Each pool accrues one epoch from its last
clearing's start, or from its epoch's end when that clearing ran late. It
holds until the next epoch ends, then keeps accruing, capped at four
epochs of the pool's weekly figure (owner ruling 2026-11-07). Additive only:
nothing is renamed, removed or changed in behaviour.

### Added

- **`epochAccrual({ weeklyInterest, initialEpochStart, lastClearedEpoch,
  clearingStartedAt }): EpochAccrual | null`** — builds one pool's term:
  `epochEnd = epochEndTimestamp(initialEpochStart, lastClearedEpoch)` and
  `accruesFrom = min(clearingStartedAt, epochEnd)`.
  - On time (the clearing started before its epoch ended), `accruesFrom` is
    the clearing's start. Clearing applies the epoch's interest first and
    only then accepts requests, so a deposit accepted at that clearing
    starts at exactly 0.
  - Late, it is the epoch's end, so a catch-up keeps the time it did not
    credit.
  - `lastClearedEpoch` is the newest epoch whose clearing has STARTED (a
    `LendingPoolClearing` exists). `doClearing` mints the interest in its
    first transaction, while `nextLendingPoolClearingEpoch` only advances
    when the clearing ends.
  - `null` when `epochEndTimestamp` is `NaN`, when `clearingStartedAt` is
    not a finite positive number, or when `weeklyInterest` is not finite or
    is negative.
- **`accruedInterestSince(accruals: readonly EpochAccrual[], nowSeconds):
  number`** — per term, `weekly × (min(max(now − accruesFrom, 0), W) +
  max(now − (epochEnd + W), 0)) / W`, capped at `MAX_ACCRUAL_EPOCHS ×
  weekly`, with `W` = 604 800 s.
  - One epoch accrues from the anchor.
  - It then holds until `epochEnd + W`, the end of the next epoch: at most
    48 h after an on-time clearing, and no time at all after a late one.
  - It then resumes, up to `MAX_ACCRUAL_EPOCHS` (4) epochs of the pool's
    weekly figure, and stays there until the pool is cleared again.
  - It is never negative and never decreases over time.
  - A term contributes nothing when its `weeklyInterest` is not finite or
    is negative, when `accruesFrom` or `epochEnd` is not finite, when
    `accruesFrom > epochEnd`, or when an elapsed time overflows. A
    non-finite `nowSeconds` accrues 0.
- **`MAX_ACCRUAL_EPOCHS = 4`** — the most unpaid interest one pool shows,
  in epochs of its weekly figure (owner ruling 2026-11-07). A pool can stop
  being cleared without being flagged `isStopped`: on Base, one pool is more
  than six epochs behind and another more than a hundred. Uncapped, the
  figure would keep growing by interest that may never be credited. Four
  epochs covers any ordinary late clearing. Not configurable.
- **`EpochAccrual`** `{ weeklyInterest, accruesFrom, epochEnd }` — unix
  seconds; build it with `epochAccrual`.
- **`epochEndTimestamp(initialEpochStart, epoch): number`** —
  `initialEpochStart + (epoch + 1) × 604 800`; `NaN` for a non-integer,
  non-finite or negative epoch, an initial start that is not a positive
  integer, or a result past the safe-integer range.
- **`Locking.getInitialEpochStartTimestamp(): Promise<number>`** —
  `SystemVariables.epochStartTimestamp(0)` in unix seconds. Written once at
  initialisation, so it is safe to cache for the life of an app. Works on
  Full and Lite deployments.

### What a clearing does to `settled + accrued`

At a constant balance, the figure never steps down at a clearing. Below,
`t` is the new clearing's start and `E` the end of the epoch it clears.

- **On time after on time:** identical to the deprecated `accruedInterest`
  at every instant. With `gap` = `t` − the PREVIOUS clearing's start, both
  step up by `weekly × (W − gap) / W` when `gap < W` (at most 2/7 of one
  weekly), and not at all when `gap ≥ W`.
- **Late after on time, and late after late:** exactly continuous.
- **On time after late:** steps up by `weekly × (E − t) / W`, at most 2/7 of
  one weekly.

All of the above holds while a pool's term is below the cap, where the cap
changes nothing. At the cap, before a catch-up the pool shows `4 × weekly`;
after it, one more weekly is settled and the new term shows
`min(elapsed′, 4 × weekly)`. So `after = min(elapsed′ + weekly, 5 × weekly) ≥
before`: it steps up only, by at most one weekly per epoch cleared, until the
pool is back under the cap. A pool 6.34 epochs behind that catches up four
epochs in one block steps +1, +1, +0.34 and then +0 weeklies. The figure is
never above `settled + 4 × weekly` per pool.

A deposit or top-up accepted at an on-time clearing starts at 0, so it never
dips the total. Over a long gap the estimate reads slightly low: it uses
today's balance and rate, while the chain compounds weekly at each epoch's
own rate.

### Deprecated

- **`accruedInterest` and `PoolAccrual`.** Unchanged in behaviour; use
  `accruedInterestSince` with `epochAccrual`. They cap each pool at one
  epoch from its last clearing transaction, on the premise that a late
  clearing credits only one week. It does not:
  - `ClearingCoordinator` requires clearing "once per epoch for each lending
    pool", "in order". `doClearing` reverts unless the target epoch is the
    pool's `nextLendingPoolClearingEpoch`, and it calls
    `LendingPool.applyInterests(targetEpoch)` on every clearing, late or not.
    Every missed epoch is credited when the clearings catch up.
  - On Base, the Payment Finance pool cleared epochs 116 to 119 in the
    same block: four weeks credited at once.
  - Capped, the figure froze once every pool was more than a week past its
    last clearing.

## 2.16.0

Each cycle's interest is now paired with the shares it was actually applied
to, and `getPositions` checks the subgraph against the chain at the same
block. Nothing is renamed or removed; some figures change (below).

### Added

- `PortfolioLendingPool.ledgerMismatch?` `{ kind, ledgerBalance,
  chainBalance }`, `PortfolioLendingPool.chainPinned?: false` and
  `PortfolioTranche.investedAmountFloored?` (see Fixed).
- `UserLending.getUserPoolBalancesAt(user, poolIds, provider?, blockTag?)` and
  an optional `blockTag` on `UserLending.getUserTrancheActiveAssets`.

### Fixed

- **A withdrawal accepted between clearings.** The pool manager's
  `forceAcceptWithdrawalRequest` takes the shares out of the tranche BEFORE
  the next clearing applies its interest. The subgraph, though, tags the
  lender's update with the following epoch and writes no tranche snapshot.
  So `getYieldHistory` and `getPositions`' last-epoch figures paired that
  interest with the pre-withdrawal share counts. Every other holder of the
  tranche was credited too little that cycle, by the withdrawn fraction
  (24 % in one Base tranche). The withdrawer was credited interest on shares
  already gone.
  - A clearing applies interest first, then accepts requests. A lender
    update now counts for epoch E when it is tagged at or before E, or was
    written before clearing E began.
  - The tranche total is rebuilt from the one snapshot whose place is
    certain: the first one tagged E, written when clearing E − 1 ended.
    Every share exit tagged E before clearing E began is taken off it, both
    accepted and immediate withdrawals. This needs no ordering inside a
    block.
  - Both paths run the same `positionEpochYield`.
- **`getPositions` between an epoch boundary and the next clearing.** Its
  last-epoch figures paired the newest interest with the snapshots tagged up
  to the CURRENT epoch minus one. Those include what that interest's own
  clearing accepted afterwards, and the comparison dropped the lock top-up.
  The figures are now paired by the interest's epoch, as in the history,
  from the last six epochs' snapshots.
- **A pool whose last cycle is older than six epochs.** Pools clear
  independently, and some clear only when the originator repays. Such a
  pool's last-cycle figure was paired by the CURRENT epoch. It is now priced
  at that pool's own newest interest epoch, from a history read of just that
  position, and equals the history's newest bar. A lender who has left the
  tranche (no ledger shares now) shows 0 there.
- **A lock-share change no clearing's top-up can make is no longer yield.**
  A lock whose recorded shares were set to zero at a clearing (its shares
  stayed in the fixed-term contract) was booked as a negative "top-up" of
  every share, valued at today's price. A top-up is now credited only within
  `MAX_TOP_UP_SHARE_FRACTION` (5 %) of the lock's shares.
- **A negative ledger share count is no longer a negative yield.**
  `epochTrancheYield` books nothing on a share count at or below zero.
- **Ledger and chain are compared at the same block.**
  - The subgraph counts a lender's shares as a ledger of accepted deposits
    and withdrawals. It does not follow shares moved between wallets any
    other way.
  - `getPositions` now reads the chain (`LendingPool.userBalance`) at the
    block the subgraph answered at (`_meta`). Normal indexing lag after a
    clearing is therefore never mistaken for a fault. Only if the node says
    it cannot serve that block (pruned, or not reached yet) does it read
    `latest`. It then compares nothing and marks the pools
    `chainPinned: false`. Any other RPC failure (a rate limit, a timeout, a
    network error) is thrown.
  - Where the two disagree, or a ledger balance is negative, the tranche
    balances come from the chain at that block (`userActiveAssets`), and the
    pool carries `ledgerMismatch`.
  - `ledger-exceeds-chain` withholds the pool's last-cycle figures (0), and
    `getYieldHistory` leaves the pool out.
  - `investedAmount` is floored at 0, with `investedAmountFloored` set.
  - Only the listed pools the lender has a ledger in are read on chain.
- **No truncated reads.** The portfolio query filters clearings and share
  exits by the listed pools and tranches. It refuses any list that comes
  back at the page size instead of pricing from it.

### Changed figures

- `getYieldHistory` entries and `getPositions`' `totalYieldEarningsLastEpoch`
  / `yieldEarnings.lastEpoch` change for the cycle after a between-clearings
  withdrawal: higher for the tranche's other holders, lower (often no entry)
  for the withdrawer. They also change between an epoch boundary and its
  clearing.
- A pool whose last cycle is older than six epochs shows its own last
  cycle's interest, matching the newest history bar. A lender who has left
  that tranche shows 0.
- A wallet that received or sent shares outside a deposit or withdrawal:
  - `investedAmount` is what the chain holds.
  - The pool carries `ledgerMismatch`, and there are no negative entries.
  - A sending wallet's pool has no history and a withheld last cycle.
  - Lifetime figures stay ledger figures.

### Cost

- **`getPositions`:**
  - The portfolio subgraph query, then one chain call per pool the lender is
    in. Previously these ran side by side, with a second subgraph query and
    a chain call for every listed pool.
  - Per-tranche chain calls happen only for a pool that disagrees.
  - One extra history request happens only when a pool the lender still
    holds last cleared more than six epochs ago.
- **`getYieldHistory`:** the same subgraph requests (the page query also
  reads clearings and share exits), plus one chain call per pool, in
  parallel with the page fetch.
  - **It now needs a working RPC.** It makes one `LendingPool.userBalance`
    read per pool, and it THROWS if that read fails. Before, it read only
    `SystemVariables` from the chain.
  - Only a node that cannot serve the subgraph's block falls back to
    `latest`. Then no pool is left out.

## 2.15.0

The fields a strategy's Details screen shows, read the way kasu-ui's Details
tab reads them, so every app states the same thing. kasu-ui read them from
the CMS itself and parsed them in its own components; those parsers move
here. Additive only: nothing is renamed, removed or changed.

### Added

- **`Strategy.strategyHistory`** `{ since?, lenderInterestEarned? }` —
  `since` is the CMS `operatingSince` as `YYYY-MM-DD` (rendered as
  "Strategy Lending History"); `lenderInterestEarned` is the pool's
  `yieldEarned` as a number, in the deployment's own stable token, like
  `tvl.total`. Always set by `getAll` / `getVisible` / `getById`; optional in
  the type only so hand-built `Strategy` objects still compile.
- **`Strategy.endBorrowers`** `{ businessTypes?, facility? }` — Business
  Types (CMS `industryExposure`) as `{ primary, detail? }`, split on the first
  newline else the first parenthesised segment; Facility Type (CMS
  `loanStructure`) as `{ label, detail?, revolving }`, split on the first
  newline. `revolving` reads the label only and is false for a negated
  "Non-Revolving". Absent when neither is authored.
- **`Strategy.securityStructure`** — the CMS `security` tags, trimmed,
  blanks dropped: kasu-ui's fallback list when a pool has no risk-management
  items.
- **`kasu.strategies.getOriginatorHistory(poolId)`** →
  `OriginatorHistory | null` `{ since?, totalOriginated?, loansOutstanding?,
  lossRate? }` — the credit originator's ENTIRE lending history from the
  profile `getOriginator` finds (CMS `delegateLendingHistory`,
  `totalLoanFundsOriginated`, `loansUnderManagement`, `historicLossRate`).
  Money is editorial USD on every deployment; `lossRate` is a 0..1 fraction.
  `null` when no profile lists the pool or it authors none of the four.
- **`kasu.strategies.getRiskManagementGroups(poolId)`** →
  `StrategyRiskGroup[] | null` — the pool's risk-management items grouped,
  the groups in `RISK_GROUP_ORDER` (Security & Recourse, Structural Controls,
  Financial Covenants, Reporting Covenants, Key Eligibility Criteria, then any
  other in CMS order), each item `{ name, description?, clauses, tooltip? }`.
  An item's `description` (zero-width characters stripped, trimmed) is
  present exactly when its `clauses` are non-empty, so a `"—"` or
  zero-width-only description is absent. XDC pools resolve to their Base
  record through the metadata mapping. `null` when there is no record or no
  usable item; REJECTS on a CMS failure, which consumers should treat like
  `null` for display (fall back to `Strategy.securityStructure`).
- **Shared CMS reads.** The pool getters share their CMS reads per facade
  instance for 30 seconds: `getRiskPerformance` with
  `getRiskManagementGroups` (3 collections), `getOriginator` with
  `getOriginatorHistory` (2 collections and a subgraph query). Concurrent
  calls share one in-flight read; a failed read is dropped at once and never
  reused. The lifetime runs on its own clock (`Date.now`), not the date
  clock the start-date checks use. `getOriginator` returns its own copy of
  the profile on every call, so a caller mutating it changes nothing shared.
- **Domain (pure):** `readCmsStartDate` (ISO date only, a real calendar
  date, 2000 to `now`; optional unix seconds), `splitBusinessTypes`,
  `parseFacility`, `splitNumberedClauses` (an unauthored description is `[]`,
  never a dash), `groupRiskManagementItems`, `RISK_GROUP_ORDER`,
  `securityStructureOf`, and `strategyTotalsUsd(legs, expectedDeployments)`
  — Total Active Lending and Lender Interest Earned summed over the loaded
  legs in USD, each at its own rate. WITHHELD (`null`) when there are no
  legs or any loaded leg has no usable rate; otherwise `isPartial` and
  `missingDeployments` name the expected deployments the sum does not cover,
  so a deployment that failed to load never passes for the whole strategy.
  Throws `StrategyTotalsInputError` (`duplicate-leg`, `unexpected-leg`).

Every field follows one rule: an empty, blank or malformed CMS value is an
absent key (or `null` for a whole section), never a `0`, a dash or a
sentence of the SDK's own.

### Deprecated

- **`contractMessage: { format: 'legacy' }`** on the deposit flow
  (`LegacyContractRequest`) and **`buildLegacyContractRequestMessage`** are
  marked `@deprecated`. Only the retired kasu-fe-next app (retired
  2026-11-05) and kasu-mobile builds from before 2026-09-06 signed the legacy
  `/contract/generate` message; every current consumer signs the
  human-readable loan-agreement message (`format: 'loan-agreement'`). Both
  will be removed in the next major version. No behaviour change.

### Documentation

- The legacy builder's docblock no longer claims `/contract/resolve` has no
  other format: resolve has its own message, which the backend rebuilds and
  verifies, so it never depended on the legacy one.
- README support links point at the current docs:
  `kasu.finance/docs/developers` and `kasu.finance/docs/user`.

## 2.14.0

A strategy's TVL across its deployments. A strategy can run on more than
one deployment — Tax Pay lends on Base (USDC) and on XDC (AUDD) — and its
total lent is the sum of its pools. Until now each app worked out where else
a strategy lives, and how to add two chains' histories, for itself.

### Added

- **`strategyDeployments(poolId, chain)`** (facade, pure) →
  `StrategyDeployment[]` `{ chain, poolId }`: every deployment the strategy
  has a pool on, canonical (Base) first, from the chain configs'
  `poolMetadataMapping`. The same rules as kasu-ui's counterpart lookup.
  - `chain` is REQUIRED: the deployment `poolId` was read on, because an
    address alone does not say which chain it belongs to. Either side of a
    mapping gives the same set: Tax Pay's Base id on `'base'` and its XDC id
    on `'xdc'` both return both pools.
  - An id the mapping does not know is a strategy of one on its own chain
    (PayFi on Base; every XDC USDC pool).
  - Ids are compared case-insensitively and returned lowercase.
  - Throws `StrategyDeploymentInputError` (`code`: `pool-id`, `chain`,
    `wrong-chain`) for a malformed id, a missing or unknown chain, or an id
    the mapping places on another deployment — an XDC id passed as Base
    would otherwise read Base with an XDC address and quietly find nothing.
- **`kasu.strategies.getPoolTvlHistoryWindow(poolId, options)`** (and
  `DataService.getPoolTvlHistoryWindow`) → `PoolTvlHistoryResult`
  `{ entries, opening }`: the same options and errors as
  `getPoolTvlHistory` — which returns the same `entries`, at its old cost —
  plus `opening`, the pool's value just before the window.
  - `opening` is the newest finished clearing before the window (the same
    rule that leaves clearings out of `entries`; newest by block, so XDC
    AUDD's epoch-1 clearing, finished just before epoch 88, is found by
    when it happened) in a block STRICTLY before the window's first one —
    a catch-up block that closed several epochs at once holds the first
    entry's own value, not the one before it — read at its own `endBlockNumber` exactly like every
    other point — subgraph balance plus `externalTVLOfPool` — through the
    same batched time-travel read and past-block cache. `null` when the
    pool has no clearing before the window.
  - Extra cost over `getPoolTvlHistory`: for a `count` window one more
    clearing row in the same request (`count + 1`); for `fromEpoch` above 0
    one more one-row subgraph request, in parallel; only when every
    left-out clearing sits in the window's first (catch-up) block, one more
    one-row request by block after the clearings — the common case never
    makes it; either way one more block in the time-travel batch and one
    more `externalTVLOfPool` read.
  - `{ entries: [], opening: null }` wherever `getPoolTvlHistory` returns
    `[]`.
- **`combineTvlHistories(legs)`** (domain, pure) →
  `StrategyTvlHistoryEntry[]` `{ timestamp, tvlUsd, kind }`. Each leg
  (`TvlHistoryLeg`) is one deployment's `getPoolTvlHistoryWindow` result
  (`{ entries, opening }`) plus its `usdRate`.
  - A step merge by time: at every distinct clearing time on any leg, the
    sum over legs of each one's latest point at or before then, times its
    rate. A leg's `opening` — what it held just before the window — is one
    more step: it counts from its own timestamp until the leg's first
    entry, and the leg is 0 before it, never carried back. Without one the
    leg is 0 before its first entry (a genuine late start, like Tax Pay on
    XDC). Points that share a timestamp are one point, so
    timestamps are strictly ascending.
  - The series starts at the earliest first entry of any leg and drops
    nothing; the opening is a value, never a point. Without it, two windows
    cut at offset clearing times would count the later-starting leg 0 at
    the left edge and draw a false step up.
  - The series ends with one `current` point at the latest of the legs'
    `current` times, equal to the sum of their `current` values. Every leg
    ends in a `current` point, or none does.
  - No `epochId`: the chains clear at different blocks and times, so a
    merged point belongs to no single epoch. Plot by `timestamp`.
  - No exchange rate inside the SDK: the caller passes each leg's
    `usdRate` (`1` for USDC; pick by `stableAsset.currencyCode`).
  - Every leg and entry is validated first, holes in sparse arrays
    included. Bad input throws `TvlHistoryInputError` (`code`, plus the
    `leg` and `entry` position), so the result never holds `NaN` or
    `Infinity`. An opening must be a `'clearing'` point at or before the
    leg's first entry (`opening`). An empty leg is refused (`empty-leg`) rather than counted as
    0: a real pool always returns at least its `current` point, and a leg
    you do not have must not turn the total into one chain's figure.

## 2.13.1

Request amounts are now in the right unit, and the request view model reads
them for what they are. The subgraph holds a deposit request's
`amountRequested` in ASSETS and a withdrawal request's in tranche SHARES; only
the shares may be priced. Either way it is the amount still OUTSTANDING: each
accepted or rejected part is taken off it.

### Fixed

- **`UserLending.getUserRequests` — `requestedAmount` of a DEPOSIT request.**
  Deposit request amounts were overstated by the tranche share price: the
  asset amount was priced as if it were shares, so a pending 1,000 deposit in
  a tranche at 1.15 assets per share read 1,150. It is now the amount the
  lender asked for, top-ups included. Visible wherever a deposit is still
  outstanding (pending or partly processed); a settled deposit's figure is 0
  either way. The same correction reaches `RequestState.requestedAmount` and
  `RequestState.amount` for pending deposits (`deriveRequestState`,
  `kasu.portfolio.getTransactionHistory`). Withdrawal requests, accepted and
  rejected amounts and event amounts are unchanged — they were already in
  assets.
- **`UserLending.getCurrentEpochFtdAmount`.** Fixed-term deposit amounts for
  the current epoch were overstated by the tranche share price in the same
  way; they are now asset amounts. The query now reads deposit requests only,
  and the amounts for one tranche and fixed-term config are summed, so a
  cancelled request no longer overwrites its replacement with 0.
- **`UserLending.getCurrentFtdBalance`.** Locked fixed-term shares were
  priced at the pool's AVERAGE share price across its tranches; they are now
  priced at their own tranche's share price. The figure was understated for a
  tranche above the pool average and overstated for one below it. Its
  current-epoch sibling, `getCurrentEpochFtdAmount`, now leaves out a config
  whose total is 0 instead of returning the string `'0.0'`.
- **`deriveRequestState` — status of a partly paid withdrawal.**
  `requestedAmount` is what is still queued, not what was first asked for. A
  withdrawal with part paid and the rest still queued in an open cycle read
  `pending` whenever more had been paid than was left (1000 asked, 700 paid,
  300 queued); it now reads `partial`, whichever part is larger. A resolved
  withdrawal has nothing left queued, so it is always `complete`.
- **`deriveRequestState` — amount of a cancelled request with a top-up.** A
  cancelled request's `requestedAmount` was rebuilt from its first submission
  alone, so top-ups were missed (1000 plus a 500 top-up, cancelled, read
  1000). It now reads the amount on the cancellation itself — everything
  outstanding when it was cancelled — and falls back to the first submission
  only when that figure is missing.
- **Unknown request types fail closed.** `getUserRequests` no longer prices a
  request type it does not know as shares. Rows of an unknown request type
  are skipped rather than failing the whole list; each skip is logged with
  `console.error` (`UNKNOWN_REQUEST_TYPE_MESSAGE`), naming only the type and
  the request id.

## 2.13.0

A strategy's TVL over time — the data behind a TVL chart — from the same
definition as the figure above it, so the chart's last point equals the
header whenever both reads succeed.

### Added

- **`kasu.strategies.getPoolTvlHistory(poolId, { fromEpoch?, count?,
  timeoutMs?, signal? })`** (and `DataService.getPoolTvlHistory`) →
  `PoolTvlHistoryEntry[]` `{ epochId, timestamp, tvl, kind }`, ascending in
  time.
  - One `kind: 'clearing'` point per finished clearing, read at the block
    it finished in (`LendingPoolClearing.endBlockNumber`), then ONE
    `kind: 'current'` point carrying the current epoch: the subgraph's
    latest balance plus `externalTVLOfPool` at `latest` on the history
    provider. It equals today's `totalValueLocked.total`
    (`strategy.tvl.total`) when both calls' reads succeed;
    `getPoolOverview` still falls back to an off-chain 0 when its own read
    fails (unchanged), the history throws.
  - `tvl` = on-chain `lendingPool.balance` (subgraph time-travel,
    `block: { number }`) + off-chain `ExternalTVL.externalTVLOfPool` at the
    same block. Units: display units of the deployment's OWN stable token
    (USDC on Base and XDC USDC, AUDD on XDC AUDD) — convert before
    formatting as USD.
  - `timestamp` is unix SECONDS: the block time the clearing finished; the
    subgraph's latest block for the `current` point.
  - Ordered by block, then epoch: plot by `timestamp`. Epoch numbers can
    jump (a pool that stopped clearing; XDC AUDD's first clearing is
    numbered 1, a week before epoch 88), and clearings that ran in one block
    share a timestamp and a `tvl`. A pool that has not cleared for a while
    ends at its last clearing, then the `current` point.
  - Window by epoch: `count` = the newest `count` epochs up to the current
    one (only the newest `count` clearings are read); `fromEpoch` = from
    that epoch on. A window that stops before the current epoch has no
    `current` point. A malformed option (`RangeError` / `TypeError`) or pool
    id (`TypeError`) throws before any network read.
  - `timeoutMs` (default 30 000 ms) and `signal` bound the whole call:
    `PoolTvlHistoryTimeoutError` / `PoolTvlHistoryAbortedError`, the
    subgraph requests are aborted and no new read starts.
  - The off-chain part is 0 before the `ExternalTVL` contract existed,
    decided by `getCode`, never by catching a revert — and only if the same
    provider shows the pool's own code at those blocks; a pruned provider
    is `PastStateUnavailableError`. Any other failed past-state read throws
    after three attempts over every history RPC.
  - Final blocks (64+ below the subgraph head) are cached per SDK instance,
    keyed by contract or subgraph, pool and block: a second call reads only
    the new clearings and the latest figure.
  - `[]` for a pool the subgraph does not know, and on a LITE deployment
    whose subgraph lacks the entities. On a full deployment that schema
    error throws, like every network, indexing or past-state failure.
  - Cost (uncached): one subgraph request for the clearings (per
    thousand), one per hundred distinct clearing blocks (three for a pool
    with ~120 epochs), a `currentEpochNumber` read, and on the history RPCs
    one `externalTVLOfPool` per distinct block plus the latest and one to
    about log2(n) `getCode` reads, at most eight in flight.
- **History RPCs** — the off-chain TVL at old blocks needs RPCs that serve
  PAST state; a pruned node refuses it (and ethers v5 reports the refusal
  as a "call exception"). `ChainConfigEntry.historyRpcUrls` (Base
  `mainnet.base.org`, `base.drpc.org`, `1rpc.io/base`; both XDC
  deployments `rpc.primenumbers.xyz`, `rpc.ankr.com/xdc`), tried in order
  with a 10 s per-call timeout; `SdkConfigOptions.historyRpcUrls` and
  `chainId`; `KasuOptions.historyProvider` (wins; kept across `connect`)
  and the optional third `KasuSdk` argument `{ historyProvider }`. The
  public defaults are rate-limited: partners should pass their own archive
  provider. Without any, `getPoolTvlHistory` throws
  `NO_HISTORY_PROVIDER_MESSAGE` on a deployment that has an `ExternalTVL`
  contract.
- **`poolTvl(onChain, offChain)`** (domain) — the one TVL definition;
  `getPoolOverview` now computes `totalValueLocked.total` with it.
- Errors: `PoolTvlHistoryTimeoutError`, `PoolTvlHistoryAbortedError`,
  `PastStateUnavailableError`.

### Changed

- `isMissingEntityError` / `isEmptyHistoryError` moved to
  `services/shared.ts` so both histories share the Lite-vs-full rule; they
  are still exported from `services/Portfolio/yield-history.ts`.

### Planned

- The remaining single-formula portfolio work, previously planned for
  2.13, moves to 2.14.

## 2.12.0

A lender's settled interest per cycle — the data behind an earnings chart —
from one per-epoch formula that the portfolio's last-cycle figures now share,
so a strategy's newest bar and its last-cycle figure cannot disagree.

### Added

- **`kasu.portfolio.getYieldHistory(userAddress, { fromEpoch?, count? })`**
  (and `Portfolio.getYieldHistory`) → `YieldHistoryEntry[]`, one per pool,
  tranche and settled epoch in which the lender held shares:
  `{ epochId, epochEnd, poolId, trancheId, netYield }`.
  - `netYield` is what the close credited the lender, AFTER the performance
    fee: the subgraph's `InterestApplied` amount is already net, so it is
    used as is. Units: display units of the deployment's OWN stable token
    (USDC on Base and XDC USDC, AUDD on XDC AUDD) — convert before
    formatting as USD. There is no gross: the subgraph keeps only today's
    fee, so a historical gross would be a guess.
  - `epochEnd` is unix SECONDS (the next epoch's start).
  - Only settled epochs (`< currentEpoch`); with no options, all of them;
    `count` alone = the newest `count`. A malformed option throws
    `RangeError` before any network read.
  - `[]` for a new lender, and on a LITE deployment whose subgraph lacks the
    entities. On a full deployment that schema error throws, like every
    network or indexing failure.
  - Cost: one positions request, then one request per 1 000-row page of the
    longest series (normally two subgraph round trips), plus three parallel
    `SystemVariables` reads.
  - A pool's `totalYieldEarningsLastEpoch` equals its bar for the epoch of
    its most recently APPLIED interest — older than the last cycle for a pool
    that has not cleared since. A lender who held nothing at that epoch has
    no bar there and a figure of 0.
  - For a fixed-term lock holder the bars can sum to slightly MORE than
    lifetime interest (up to about 0.2 %): each top-up is valued at today's
    tranche share price. Show "earned to date" from the lifetime figure,
    never from the sum of the bars.
- **`aggregateYieldHistory(entries, { poolId?, trancheId? })`** (domain) →
  one `{ epochId, epochEnd, netYield }` per epoch, ascending: all
  strategies, or one.
- **`epochTrancheYield(input)`** (domain) — the one per-epoch formula
  (share-weighted interest, the fixed-term locks' split and top-ups).

### Fixed

- `PortfolioLendingPool.totalYieldEarningsLastEpoch` is now THAT pool's
  figure. It was a running total over every pool before it in the list, and
  it counted a fixed-term lock's share of the base interest twice.
- A lock's last-epoch top-up no longer includes a top-up applied at a
  clearing that has run but whose epoch has not rolled over yet: it reads the
  lock's shares as of the last settled epoch (new `lockSharesAtLastEpoch`
  selection in `lendingPortfolioQuery`), never its current shares.
- A lock made after a clearing (its first share snapshot tagged one epoch
  after its start) no longer books its whole principal as a top-up: a
  missing snapshot reads the lock's `initialTrancheShares`.
- `lendingPortfolioQuery` sizes every nested list with `$first` (1 000, the
  same constant as the history), instead of the subgraph's default of 100.
- Last-epoch money strings go through `precisionToString`, which now prints
  anything below a millionth of a token as `'0'` (no `1e-7`, no tiny negative
  remainder). A zero share denominator gives `0`, not `NaN`.

One edge stays as it was. When a pool has no interest recorded for the last
settled epoch (a late or stopped clearing), the last-epoch figures show the
newest interest the tranche has, weighted by the share snapshots as of the
last settled epoch; the history dates that interest to its own epoch. The
two are equal unless the lender's or the tranche's shares changed after it.

## 2.11.0

A strategy's short blurb as one shared rule, so every app shows the same
line instead of each re-deriving it from the CMS fields. Additive only: no
field is renamed, removed or changed.

This release carries `summary` alone. The portfolio additions planned for
2.11 (typed portfolio read, `derivePositions`, per-pool latest clearing,
`positionSlices`, `pendingPoolAddress`, `batchOnly`) move to the next minor.

### Added

- **`Strategy.summary?: string`** — the strategy's short blurb as ONE line of
  plain text: `liteDescription` when it is usable, else the first paragraph
  of `description`. Inline markdown markers (`**`, `__`, `*`, `_`, backticks)
  are stripped and every run of whitespace becomes one space. The
  `"Not Available"` placeholder (the whole trimmed value, any case), an empty
  or blank value and a missing one all count as absent. `undefined` when
  neither field yields a blurb; the SDK never substitutes a sentence of its
  own. `liteDescription` and `description` keep their raw CMS values. It is
  not sanitised: HTML tags and link syntax pass through unchanged, so render
  it as text, never as HTML or markdown.
- **`pickShortDescription(source)`** (domain) — the pure function behind it,
  for consumers holding a raw `PoolOverview`. It takes any
  `{ liteDescription?, description? }` (`ShortDescriptionSource`) and reads a
  non-string field as missing.

Lifted from kasu-ui's function of the same name and pinned to its output for
every live CMS row on base, xdc and xdc-usdc. It differs only on inputs no
live row has: the cleaned text is trimmed (a CRLF paragraph no longer ends
in a space), and a value that is nothing but markdown markers counts as
missing, so the result is never a blank string.

## 2.10.3

Sponsored P2P transfer: the stable asset's own `transfer` as a sponsored-call
kind, so a relay client sends it through `submitSponsoredCall` like the
withdraw and cancel calls. Plus the strategy's CMS subheading and short
description as typed `Strategy` fields.

### Added

- **`'transfer'` in `SPONSORED_CALL_KINDS`**, with its selector
  (`0xa9059cbb`) in `SPONSORED_CALL_SELECTORS`, derived from the generated
  `IERC20Metadata` ABI and never typed in. `submitSponsoredCall` accepts a
  transfer call and proves it with `proveUserOperationInReceipt`, like every
  other single call.
- **`encodeStableTransfer({ stableAsset, to, amount })`** → `{ kind:
  'transfer', call: { to: stableAsset, data } }`. Pure. It refuses a malformed
  stable asset or recipient (a mixed-case recipient whose EIP-55 checksum does
  not match included), the zero address as the recipient, and an amount
  that is zero, negative, fractional or above uint256
  (`SponsoredCallInputError`: `stable-asset`, `recipient`, `zero-recipient`,
  `amount`, `zero-amount`). The recipient POLICY is not restated here: the
  sender's own account, the stable asset, the `LendingPoolManager`, the
  precompile range, an address with contract code, an unverified sender and
  the daily caps are all the relay's refusals.

- **`checkSponsoredCallOutcome(transactionId, { sender }, ports)`** —
  `checkBatchOutcome` for one sponsored call: ONE status read, no polling,
  answering `executed` (mined, and the receipt proves the sender's operation
  succeeded), `not-executed` (definitively reverted) or `unknown` (anything
  else, a failed read included). For an app's guard against submitting the
  same call twice after a run that ended pending — only `not-executed` may let
  a new attempt proceed unprompted.

- **`Strategy.subheading?: string` and `Strategy.liteDescription?: string`**
  — the CMS subheading and short description, until now reachable only on
  `_raw`. Mapped from the same `PoolOverview` fields `_raw` carries; an
  absent, empty or blank value is `undefined`, never `''` (the service maps a
  missing `liteDescription` to `''`).

### Changed

- `SponsoredCallKind` gains `'transfer'`. A consumer with an exhaustive
  `switch` over it must add a case.

### Fixed

- `checkBatchOutcome` (and the new `checkSponsoredCallOutcome`) answer
  `unknown` for a `mined` status read with an EMPTY `txHash`, without reading
  a receipt — as `submitBatch`'s own polling already did. Before, the guard
  asked the port for the receipt of `''`, and a port that answered with any
  receipt could turn a non-answer into `deposited`.

## 2.10.2

A bug-fix release. No API change.

### Fixed

- **`validateDepositBatchCalls` refused every batch in a browser, as
  `approve-call`.** Its canonical-encoding check re-encoded each call from
  `parsed.functionFragment`. ethers v5's `TransactionDescription` deep-copies
  that fragment into a plain object; under the CommonJS build (Node, jest) the
  copy still carries `format()` because ES5 prototype methods are enumerable,
  but under the ES-module build a bundler resolves (`lib.esm`) it carries no
  methods, so re-encoding threw and the call was reported as not an `approve`.
  The check now decodes and re-encodes against the interface's own fragment
  for the expected function, and no longer goes through `parseTransaction`'s
  copied description at all. What it accepts and refuses is unchanged:
  exactly the exact-amount approve plus the matching `requestDepositWithKyc`,
  canonical bytes, no value. The suite now also runs the validator, and both receipt
  proofs, against the ES-module copy, and pins more non-canonical encodings
  the validator refuses: non-minimal offsets, dirty `bytes` padding, dirty
  high bits in an address word and trailing bytes on the deposit.

## 2.10.1

A bug-fix release. No API change.

### Fixed

- **A matured fixed-term lock was counted twice in the portfolio summary.**
  `getPortfolioLendingData` subtracts only the LOCKED loans from a tranche's
  balance, so a matured lock's principal stays inside `investedAmount`; the
  summary fold (`Portfolio.calculateYieldMetrics`, which
  `getPortfolioSummary` and `kasu.portfolio.getPositions().summary` run) then
  added every `fixedLoans[]` entry on top, matured ones included. A lender
  with a matured lock saw `current.totalLendingPoolInvestments`,
  `weekly.yieldEarnings` / `daily.yieldEarnings` and the
  `current.weightedAverageApy` weighting overstated by that lock's value. The
  summary now equals the sum, over positions, of the variable residual plus
  each LIVE lock, each counted once. A matured lock's lifetime yield is earned
  and still counts in `lifetime.yieldEarnings`. Live locks and positions
  without locks are unchanged.

## 2.10.0

Sponsored withdraw and cancel: the single `LendingPoolManager` calls a
gas-sponsoring relay carries, encoded by the SDK with the relay's own `kind`,
and a `WithdrawFlow` that can submit through one.

### Added

- **`kasu.calls`** (`CallsFacade`) — read, then encode, never send. Each
  method returns `{ kind, call: { to, data } }`, `to` being this chain's
  `LendingPoolManager`:
  `requestWithdrawal({ poolId, trancheId, amount: BigNumber | 'max',
  userAddress })` (`withdrawal`; shares from the tranche's `convertToShares`,
  or the lender's whole `balanceOf` for `'max'` — the same helpers
  `UserLending.requestWithdrawalInAsset` / `requestWithdrawalMax` now use),
  `cancelDepositRequest(poolId, dNftId)` (`cancel_deposit`),
  `cancelWithdrawalRequest(poolId, wNftId)` (`cancel_withdrawal`),
  `withdrawAtExpiry(poolId, fixedTermDepositId)` (`withdraw_at_expiry`). A
  zero-share withdrawal, a non-positive amount or a malformed address is
  refused with `SponsoredCallInputError` before anything is sent.
- **`domain/sponsored-calls`** — the pure encoders behind it
  (`encodeRequestWithdrawalCall`, `encodeCancelDepositCall`,
  `encodeCancelWithdrawalCall`, `encodeWithdrawAtExpiryCall`),
  `SPONSORED_CALL_KINDS`, `SPONSORED_CALL_SELECTORS` (derived from the ABI),
  types `SponsoredCall`, `SponsoredCallKind`.
- **`WithdrawPorts.submitCall?(call)`** and **`encodeWithdrawal?`** — supplying
  `submitCall` turns on the sponsored path: the flow encodes the withdrawal
  (`kasu.flows.withdraw()` defaults the encoder to `kasu.calls`) and submits it
  through the port; `withdraw` / `withdrawMax` are not called. Without it,
  nothing changes. **`WithdrawState.sponsored`**, fixed at construction.
  `NO_WITHDRAWAL_ENCODER_MESSAGE`, `NOT_A_WITHDRAWAL_CALL_MESSAGE`.
- **`submitSponsoredCall(input, ports, policy?)`** — `submitBatch` for one
  call: same polling policy and outcome table; `post` receives the call with
  its kind; `wait()` resolves only on a proven executed operation. A call
  whose kind, keys or selector do not match is refused
  (`BatchSubmissionError('call_mismatch', 'failed')`) before posting. Types
  `SponsoredCallSubmissionPorts`, `SponsoredCallSubmission`, `ExecutedCall`.
- **`proveUserOperationInReceipt(receipt, { sender, userOperationHash?,
  entryPoint? })`** → `executed | reverted | unproven` — the single-call
  sibling of `proveDepositInReceipt`, sharing its operation lookup. Types
  `UserOperationProof`, `UserOperationProofExpectation`.
- **`cancelDeadline(request, nextEpochStart, nowSeconds)`** in
  `domain/requests` — the next cycle close for a cancellable `pending` (or
  live `partial`) request, else `null`.
- `UserLending.getWithdrawalSharesForAssets(tranche, amount)` and
  `getWithdrawalSharesMax(tranche, user)`.
- **`ChainConfigEntry.blockExplorerUrl`** — the chain's explorer origin,
  `https://` with no trailing slash: `https://basescan.org` (Base),
  `https://xdcscan.com` (both XDC deployments), `https://explorer.plume.org`
  (retired Plume).
- **`domain/explorer-urls`** — `explorerTxUrl(config, txHash)` and
  `explorerAddressUrl(config, address)` build `<base>/tx/<hash>` and
  `<base>/address/<address>` only from an exact 32-byte hash
  (`/^0x[0-9a-fA-F]{64}$/`) or a valid 20-byte address (checksum enforced when
  mixed-case), over an `https://` base; anything else throws. Type
  `ExplorerConfig`. Apps should link through these instead of concatenating
  strings.

### Changed

- `WithdrawFailure` gains `{ step: 'request'; reason: 'reverted';
  revertError; error }` and `{ step: 'request'; reason: 'pending' |
  'already-submitted'; error }`, produced only on the sponsored path. A
  consumer that supplies `submitCall` should add the three codes to its copy
  table; `pending` and `already-submitted` are not failures. A wallet
  rejection thrown by `submitCall` itself is `cancelled` (nothing was posted);
  a run abandoned while `submitCall` is in flight never calls `wait()`.
- `WithdrawState` has a required `sponsored` field.
- `ChainConfigEntry` has a required `blockExplorerUrl` field. A custom entry
  built by hand (rather than spread from `CHAIN_CONFIGS`) must add it to
  type-check; at runtime nothing but the explorer helpers reads it, and they
  throw a clear error when it is missing. `configOverrides` is unaffected.
- `FlowsFacade` takes an optional sixth constructor argument (the
  `CallsFacade`); `Kasu` passes it.
- `proveDepositInReceipt` and `proveUserOperationInReceipt`: without a
  `userOperationHash`, a receipt holding TWO of the sender's operations is
  `unproven` with the new reason `ambiguous-operation` (→ pending), instead of
  the first operation's verdict. With a hash nothing changes. Pass the hash
  whenever the submitter reports one.

## 2.9.0

The lend happy path and the strategy page for every consumer: rules that each
app carried its own copy of, lifted into the domain layer, plus the
sponsored-batch submission that an atomic deposit needs.

### Added

- **`domain/fixed-term`** — `availableFixedTermConfigs(tranche, address)`
  returns the fixed-term configs a wallet may actually select: `Everyone`, or
  `AllowlistedOnly` with the wallet on the list (case-insensitive; a wallet
  whose `isAllowlisted` is `false` was removed and is excluded).
  `isFixedTermConfigId` (the `'0'` variable-rate sentinel), `lockDurationDays`
  (7 days an epoch; `NaN` for a lock that is not a positive number),
  `lockDurationMonths` (whole months, `null` below 30 days), and
  `DAYS_PER_EPOCH`, `DAYS_PER_MONTH`, `MIN_DAYS_FOR_MONTHS`.
- **`StrategyPartner.region`** and **`getStrategyRegion(pool)`** — the
  strategy's region from its credit originator: `'Australia'` for the Apxium
  family, `'Global'` for PayFi. This is the word signed in the loan-agreement
  message, so it must be the word on screen.
- **`domain/yields`** — `weeklyInterest`, `dailyInterest`, `accruedInterest`
  (per pool, anchored to each pool's own last clearing, capped at one epoch),
  `projectedAnnualEarnings`, `weightedAverageApy`, `SECONDS_PER_WEEK`. NET of
  the performance fee; fail closed on an unusable fee or an unknown rate.
- **`domain/batch-proof`** — `validateDepositBatchCalls(calls, expected)` pins
  an atomic deposit batch to its run (exactly `approve(spender, A)` then
  `requestDepositWithKyc(pool, tranche, A, '0x', …)`, canonical encoding, no
  native value, optional fixed-term pin) and throws
  `DepositBatchMismatchError` on any deviation.
  `proveDepositInReceipt(receipt, expected)` reads a bundler's `handleOps`
  receipt: `deposited` (with the `dNftId`) only for THIS lender's
  `DepositRequested` of the expected tranche AND amount inside their own user
  operation; `reverted` when the operation failed; otherwise `unproven`.
  `ENTRY_POINT_V07`.
- **`flows/batch-submission`** — `submitBatch(input, ports, policy?)`: post,
  poll (3 s ×1.5 to 10 s, for 10 minutes), read the receipt, prove the
  deposit. `checkBatchOutcome` for a one-read check of an earlier submission.
  `BatchSubmissionOutcome` (`failed | pending | already-submitted`),
  `BatchSubmissionError`, `BatchPendingError`, `batchOutcomeOf`,
  `isDefinitivelyNotSubmitted`, `DEFAULT_BATCH_POLLING_POLICY`. An ambiguous
  result is never `failed`.
- **`kasu.strategies.getRiskPerformance(poolId)`** →
  `{ poolLossRate, firstLossCapital }` (each `number | null`; an unauthored
  CMS value is `null`, never `0`) and
  **`kasu.strategies.getOriginator(poolId)`** → the originator's
  `PoolDelegateProfileAndHistory`. `getRiskPerformance` resolves a pool
  through the chain's `poolMetadataMapping`; `getOriginator` matches the ids
  `DataService.getPoolDelegateProfileAndHistory` lists, which that service
  filters through the CURRENT chain's subgraph, so on the XDC deployments
  (whose CMS records are keyed by Base ids) it resolves `null` until the
  service applies the mapping.

### Changed

- `DepositFailure` gains `{ step: 'request'; reason: 'pending' |
  'already-submitted'; error }`, produced only on the batch path from a
  `BatchSubmissionError` whose outcome is not `failed`. A submission error is
  now read at its word and never through the revert decoder, so a pending
  outcome whose `cause` carries revert bytes can no longer surface as
  `reverted` or `insufficient-balance`. Consumers with a copy table keyed on
  `reason` should add the two codes; neither is a failure.
- `BatchRevertedError` moved to `flows/batch-errors.ts`; it is the same class
  and is still exported from the package root and from `flows/deposit-flow`.
- The pool query now selects `isAllowlisted` on fixed-term allowlist entries,
  so `TrancheData.fixedTermConfig[].fixedTermDepositAllowlist[].isAllowlisted`
  carries the subgraph's value instead of `undefined`.
- `StrategyPartner` has a required `region` field.
