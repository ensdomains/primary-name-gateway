# Robinhood Chain

Robinhood Chain is an Arbitrum Orbit (Nitro) rollup settling directly to Ethereum, with the same BoLD rollup contracts as Arbitrum One. It uses the Arbitrum path ([arbitrum.md](arbitrum.md)) end to end: `ArbitrumCommitSource`, Merkle-Patricia rows served as [chunks](optimism.md#chunks), and `ArbitrumVerifier` deployed for its rollup. This page covers what differs. Checked on mainnet 2026-12-02.

| chain | Robinhood Chain |
|---|---|
| chain id / coin type | 4663 / `0x80001237` |
| registrar | **not deployed yet**: the config assumes ENS's `0x0000000000D8e504002cC26E3Ec46D81971C1664` with the **plain** layout of its other deployments, scanned from L2 block 128,400,000 (no code there then). Check both once it's deployed |
| L1 rollup | `RollupProxy` `0x23A19d23e89166adedbDcB432518AB01e4272D94` (BoLD; `chainId()` = 4663). `SequencerInbox` `0xBd0D173EEb87D57A09521c24388a12789F33ba96`, `Bridge` `0xDf8755334ce7A73cCF6b581C02eA649AE3E864b3`, `EdgeChallengeManager` `0x6f38FC91105Fc9a43931DcA33450ab3315E3D4Fa` |
| commit | an assertion, as on Arbitrum One; one every ~160 L1 blocks (32 minutes), naming an L2 block about 33 minutes old |
| valid when | confirmed: `confirmPeriodBlocks` = 45,818 L1 blocks (about 6.4 days) after creation; or with `minAgeL1Blocks`, unchallenged and that old |
| verifier | [`ArbitrumVerifier`](../../packages/contracts/src/arbitrum/ArbitrumVerifier.sol)`(0x23A1…2D94, minAgeL1Blocks, maxAgeL1Blocks)` |
| delay | `minAgeL1Blocks` `0`: ~6.5 days; `N`: N × 12 s + ~45 min–1.3 h (estimated, not measured) |

## Differences from Arbitrum One

- **Permissioned validators.** `validatorWhitelistDisabled()` is false and `getValidators()` lists two addresses (Offchain Labs and Alchemy, per [Robinhood's governance docs](https://docs.robinhood.com/chain/governance/)). Only they can post an assertion or challenge one, so even a confirmed assertion relies on them; with `minAgeL1Blocks`, on one of them challenging a bad assertion within that time. [L2BEAT](https://l2beat.com/scaling/projects/robinhood) doesn't rate it Stage 0. On Arbitrum One anyone can do both.
- **Twice as many assertions** (every ~32 minutes, against an hour), so an early proof's assertion chain is about twice as long for the same unconfirmed stretch: about 290 links back to the last confirmed assertion, against 150, each one `getAssertion` call.
- About **10 L2 blocks a second** (128M blocks since 2026-04-30).

The rest holds on real data (2026-12-02): `AssertionCreated` decodes with the existing ABI; each recent assertion's `afterState` block hash is an L2 block; none had a rival child; and `encodeBlockHeader` reproduces Robinhood's block hashes (blocks 1, 50,000,000 and 128,367,245).

## RPC

| provider | `eth_getProof` | `eth_getLogs` |
|---|---|---|
| `https://rpc.mainnet.chain.robinhood.com` (public) | only the last ~100 blocks (`historical state … is not available`) | up to 10,000,000 blocks per request; batches of 20 requests |
| Alchemy (`robinhood-mainnet`) | | our app: "ROBINHOOD_MAINNET is not enabled for this app" |
| Infura (`robinhood-mainnet`) | | our key: "project ID does not have access to this network" |
| drpc (`robinhood`) | | our key: "Chain not allowed for this key" |

The indexer takes the registrar's proof at each assertion's L2 block, by then ~20,000+ blocks behind the head, so it needs an **archive** provider: enable Robinhood for one of the keys, or set `PROOF_RPC_URL_4663`. `ROBINHOOD` lists the public RPC as its wide-logs endpoint (first for logs and headers) but not as a fallback for anything else (`publicFallback: false`), so a missing key fails at startup rather than on every commit.

## Not yet checked live

No registrar and no archive RPC, so nothing has run end to end on Robinhood Chain. Once both exist: `bun run indexer:robinhood` / `gateway:robinhood` (ports 8108 / 8208), `bun run prove <address> robinhood`, `test:mainnet`, and an assertion fixture like [arbitrum-fixture.ts](../../scripts/arbitrum-fixture.ts) if the verifier's behaviour here needs its own forge test. The offline Arbitrum tests ([offline-arbitrum.test.ts](../../test/offline-arbitrum.test.ts), [ArbitrumVerifier.t.sol](../../packages/contracts/test/ArbitrumVerifier.t.sol)) cover the code paths.
