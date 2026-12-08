/**
 * INTERNAL — not exported from the package root.
 *
 * The services expose the fee checks' per-call chain read (`ChainNow`) to
 * the facades only through this symbol, never on a public signature: a
 * `ChainNow` held by a caller must not be replayable into a later read,
 * where it would vouch for an epoch the chain has since left. Each facade
 * read takes a FRESH chain read and passes it straight on.
 */
export const FEE_CHAIN: unique symbol = Symbol('kasu-sdk.fee-chain');
