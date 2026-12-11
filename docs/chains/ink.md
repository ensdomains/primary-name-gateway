# Ink

Ink (Kraken's OP Stack chain) settles with the same dispute games as Optimism: permissionless super root games of type 9, from the same implementation, under its own `AnchorStateRegistry`. It uses the OP path ([optimism.md](optimism.md)) end to end, with nothing Ink-specific in the code: `OPCommitSource` (super roots, picked out by chain id), Merkle-Patricia rows served as [chunks](optimism.md#chunks), and `OPFaultVerifier` deployed for Ink. Checked on mainnet 2026-12-10.

| chain | Ink |
|---|---|
| chain id / coin type | 57073 / `0x8000def1` |
| registrar | **not deployed yet**: the config assumes ENS's `0x0000000000D8e504002cC26E3Ec46D81971C1664` with the **plain** layout of its other deployments, scanned from L2 block 63,400,000 (no code there then). Check both once it's deployed |
| L1 contracts | `AnchorStateRegistry` `0xEe018bAf058227872540AC60eFbd38b023d9dAe2` (v4.0.0), `DisputeGameFactory` `0x10d7B35078d3baabB96Dd45a9143B94be65b12CD`, `OptimismPortal` `0x5d66C1782664115999C47c9fA5cd031f495D3e4F` ([Superchain registry](https://github.com/ethereum-optimism/superchain-registry/blob/main/superchain/configs/mainnet/ink.toml)) |
| commit | a **super root** game of type **9**, one every 12 hours; each super root names only Ink (73 bytes) |
| commit id | game index |
| valid when | `isGameClaimValid(game)`, about 7 days after creation (3.5-day clock, 3.5-day airgap); or with `minAgeSec`, unchallenged and that old |
| verifier | [`OPFaultVerifier`](../../packages/contracts/src/op/OPFaultVerifier.sol)`(AnchorStateRegistry, 57073, maxL2SequenceLag, minAgeSec)`; `maxL2SequenceLag` is in seconds for super roots (`scripts/verifiers.ts`: a day) |
| delay | `minAgeSec` `0`: ~7–7.5 days (finalized); `T`: T + up to ~12 h |
| blocks | one a second since genesis (timestamp 1,733,498,411), checked from block 0 to 63,400,000 |

## Games

The type 9 implementation (`0x19AF533Cc2A2A55786DCB8672aA5717e64213208`) is the one Optimism's factory uses, with the same 3.5-day `maxClockDuration` and no proposer or challenger list: anyone can propose and challenge. Games come every 12 hours, with an occasional extra one in between.

On 2026-12-09 one of those extras, game 2688, claimed an output root that isn't Ink's at its block. Someone challenged it within hours (2 claims), and the indexer marked it invalid on its own (`output root mismatch at L2 block 63348002 (invalid proposal)`): it rebuilds every game's output root from the L2. A verifier with `minAgeSec` refuses challenged games too.

## RPC

| provider | `eth_getProof` | `eth_getLogs` |
|---|---|---|
| `https://rpc-gel.inkonchain.com` (public) | archive (700,000 blocks, 8 days, back) | up to 1,000 blocks |
| Alchemy (`ink-mainnet`) | archive | 10 blocks on the free plan |
| drpc (`ink`) | our key: "Chain not allowed for this key" | |
| Infura | doesn't serve Ink | |

The public RPC does everything the indexer needs, at 1,000 blocks per `eth_getLogs` (`logStep`), so `INK` keeps it as the last fallback for every purpose.

## Checked live (2026-12-10)

`bun run indexer:ink` caught up from block 63,400,000 in 18 seconds, read the 17 games in its first 8 days of lookback (2674 to 2690), decoded each super root for chain 57073, took the registrar's account proof at each game's block from the public RPC, and marked 2 valid (2674 and 2675, past the 7 days), 14 pending and game 2688 invalid. The storage root is the empty trie's: there's no registrar yet. `gateway:ink` served game 2675, and `bun run prove <address> http://localhost:8209` on an L1 fork verified the game, the super root, the output root and Ink's state root, then stopped at `AccountNotFound(registrar)`, as it does on any chain without the registrar: a name resolves once ENS deploys it.

Scripts: `bun run indexer:ink` / `gateway:ink` (ports 8109 / 8209).

Ink's batches go to Ethereum blobs (`BatchInbox` `0x005969bf0EcbF6eDB6C47E5e94693b1C3651Be97`), so a [batch inbox](../op-batch-inbox.md) deployment, valid within about an hour instead of 7 days, is possible too; not built.
