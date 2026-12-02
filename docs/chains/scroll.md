# Scroll

Scroll is a zk rollup: a batch's state root is final on L1 once its validity proof is checked, and finalized batches can't be reverted. Since its Euclid upgrade (2025) the state is a Merkle-Patricia trie, so the indexer and gateway work as for the OP Stack chains (Merkle-Patricia rows as [chunks](optimism.md#chunks), `eth_getProof`). The verifier is the simplest of all: L1 holds the state root itself. Checked on mainnet 2026-12-02.

| chain | Scroll |
|---|---|
| chain id / coin type | 534352 / `0x80082750` |
| registrar | `0x0000000000D8e504002cC26E3Ec46D81971C1664`, created at L2 block 16,604,272, **plain** layout (names at slot 0, see [registrar.md](../registrar.md)) |
| L1 contract | `ScrollChain` `0xa13BAF47339d63B743e7Da8741db5456DAc1E556`: `lastFinalizedBatchIndex()`, `finalizedStateRoots(batch)` |
| commit | the newest finalized batch; commit id = batch index |
| valid when | finalized on L1 (seen on finalized L1); invalid once more than `INDEXER_SCROLL_MAX_BATCH_LAG` (90) batches behind |
| verifier | [`ScrollVerifier`](../../packages/contracts/src/scroll/ScrollVerifier.sol)`(ScrollChain, maxBatchLag)`; the commit proof is the batch index |
| `verifyName` gas | ~0.54M |
| delay | about 1–3 hours behind the tip |

## Commits

`ScrollChain` finalizes bundles of batches with one validity proof (`finalizeBundlePostEuclidV2`) and keeps `finalizedStateRoots` only for each bundle's last batch, emitting `FinalizeBatch(batchIndex, batchHash, stateRoot, withdrawRoot)`. On 2026-12-02 each bundle was one batch, finalized every 381–617 L1 blocks (1.3–2 hours), each batch 2,500–3,700 L2 blocks. `revertBatch` refuses finalized batches (`ErrorRevertFinalizedBatch`). In enforced batch mode (the sequencer silent too long), anyone can commit and finalize with a proof: still validity proofs.

[`ScrollCommitSource`](../../packages/registrar-indexer/src/scroll.ts), each tick:

1. Reads `lastFinalizedBatchIndex()` and its `finalizedStateRoots` on finalized L1.
2. Finds the L2 block whose `stateRoot` it is. L1 doesn't name the block, so it walks back from the L2's `finalized` head, which is that block when the L2 node has seen the same finalization. Headers are fetched 10 at a time (Scroll's public RPC refuses batches much larger: HTTP 413), at most `maxWalkBlocks` (20,000). Not found means the L2 node hasn't seen the finalization yet: it waits.
3. Takes the registrar's account proof there, replays events and checks the storage root, as for every commit.

Only the newest finalized batch is committed; batches finalized while the indexer was down aren't back-filled (the gateway serves the newest).

## Verification (on L1)

`ScrollVerifier.verifyStateRoot(batch)`: the batch is at most `lastFinalizedBatchIndex()` and at most `maxBatchLag` behind it (`StaleBatch`), and `finalizedStateRoots(batch)` is nonzero (`InvalidBatch`: unfinalized, or inside a bundle). Then the account and storage proofs against that root (`EthTrie`). Batches finalized before Euclid have zkTrie roots, which no Merkle-Patricia proof can open, and are far beyond `maxBatchLag` anyway.

`maxBatchLag` is in batches: `scripts/verifiers.ts` uses 100 (a week or so at today's pace). The indexer drops commits sooner (`INDEXER_SCROLL_MAX_BATCH_LAG`, 90), so a gateway never serves one the verifier refuses.

**Trust:** validity proofs and L1. `ScrollChain` is upgradable by Scroll's owner (a security council), as the other rollups' contracts are by theirs.

## RPC

The public RPC does what the indexer needs; checked 2026-12-02:

| provider | `eth_getProof` | `eth_getLogs` |
|---|---|---|
| `https://rpc.scroll.io` (public) | archive (1M blocks back) | the registrar's whole history (25M blocks, 67 events) in one request; batches of at most ~10 requests |
| Alchemy (`scroll-mainnet`) | archive | fails over any range ("JSON is not a valid request object") |
| Infura (`scroll-mainnet`) | only near the head | up to 10,000 blocks |
| drpc | | our key: "Chain not allowed for this key" (clients fail over past it) |

So `SCROLL` lists `rpc.scroll.io` as its wide-logs endpoint (first for logs and headers) and its public RPC; proofs go to Alchemy first.

## Checked live (2026-12-02)

`bun run indexer:scroll` caught up 67 name changes over 19.5M L2 blocks in 2 seconds and committed batch 521,396 (L2 block 36,172,705). `bun run prove 0x68c2…1104 scroll` resolved `vsdafsffgfg.eth` through `ScrollVerifier` on an L1 fork (538,771 gas), matching `nameForAddr`, and `test:mainnet` verified all 56 names.

## Tests

- [ScrollVerifier.t.sol](../../packages/contracts/test/ScrollVerifier.t.sol) on a real batch ([scroll-fixture.ts](../../scripts/scroll-fixture.ts)): the registrar's storage root, a real name and an unset address through `L2ReverseResolver`, and refusals (unfinalized, inside a bundle, stale, another account).
- [offline-scroll.test.ts](../../test/offline-scroll.test.ts): a mock `ScrollChain` and a fake L2 through the real indexer, gateway and verifier: a finalized batch served, the L2's finalized head behind (waits) or ahead (walks back), a bundle skipping indices, stale batches dropped and refused.
