# RPC providers

The indexer depends on three kinds of RPC call. Each provider limits them differently, so each kind is routed to the provider that does it best. This page lists what we've hit, what the code does about it, and every environment override.

The limits below are what we observed with our own keys on 2026-11-22 (drpc paid key, Alchemy free plan, Infura key), along with the exact error each provider returns. Plans differ, so check your provider's docs for yours.

## What the indexer asks for

| purpose | calls | used for |
|---|---|---|
| `logs` | `eth_getLogs` over wide block ranges, and the L2's finalized head | replaying the registrar's events from its creation block ([registrar.md](registrar.md)) |
| `proof` | `eth_getProof` (OP Stack, Arbitrum), `linea_getProof` (Linea) at a commit's L2 block, and L2 headers | the registrar's account proof (and on OP Stack the message passer's), captured when a commit is seen. On Optimism / Base the first start looks back 6–8 days, which needs **archive** state. |
| `default` | L1: contract reads, `getLogs` for Linea finalizations and Arbitrum assertions, and for the batch inbox L1 blocks with their transactions (re-encoded to prove one, so any provider works; `eth_getRawTransactionByHash`, which Infura lacks, only as a fallback) | |

The batch inbox indexer also reads blobs from L1's beacon API ([op-batch-inbox.md](op-batch-inbox.md)): `BEACON_URL_<id>` if set, otherwise the L1's public beacon (`beaconURL()` in [chains.ts](../packages/shared/src/chains.ts)).

`createClient(chain, purpose)` ([chains.ts](../packages/shared/src/chains.ts)) builds a client over the purpose's providers ([below](#choosing-providers)). A request that fails transiently on every provider is tried again, up to 6 times in all with backoff (0.5, 1, 2, 4, 8 s), with a 60s timeout (`logs`: 30s). The exception is `eth_getLogs` on a `logs` client, which isn't retried: an oversized range fails the same way every time, slowly, and the caller should shrink it instead. A rate limit is different: HTTP 429, "Too Many Requests", or a throttled reply viem can't read (`isRateLimited` in [errors.ts](../packages/shared/src/errors.ts)) retries the same range after 2, 4, 8, 16 and 32 s, then fails the tick. viem's own retries are off: they'd re-run the list on refusals that can't succeed (HTTP 403, 413). Every retry in the services goes through one helper, `retry` in errors.ts.

## Choosing providers

For a chain with id `<id>` and a purpose, `rpcURLs(chain, purpose)` lists every provider that's set, in this order (`rpcURL` is the first):

1. `PROOF_RPC_URL_<id>`: `proof` calls only; a comma-separated list
2. `RPC_URL_<id>`: every purpose; a comma-separated list
3. for `logs`, the chain's wide public endpoint if it has one (Arbitrum: `https://arb1.arbitrum.io/rpc`, 10,000,000 blocks per `eth_getLogs`)
4. a provider key, in this order per purpose:

   | purpose | order |
   |---|---|
   | `default` | drpc, Infura, Alchemy |
   | `logs` | drpc, Infura, Alchemy |
   | `proof` | Alchemy, drpc, Infura |

5. the chain's public RPC, except Base's (`mainnet.base.org` rate limits `eth_getLogs`, so Base needs a key) and Robinhood Chain's (proofs only ~100 blocks back)

A URL appears once, at its first place. The indexer logs each purpose's list at startup.

**Failover.** With more than one provider, `createClient` uses viem's `fallback` transport, in this order (no re-ranking: the providers aren't interchangeable). A request moves to the next provider only on a transient failure (`isTransient` in [errors.ts](../packages/shared/src/errors.ts)): no connection, a timeout, HTTP 5xx / 408 / 429, a rate limit, the provider's internal error; or when the provider can't serve it at all (`isRefusedByProvider`): HTTP 401 / 403, a missing method, drpc's "Chain not allowed for this key", a proof limit of its own (Alchemy's proof window, Infura's 10,000 blocks). Any other error is the caller's. A provider's own refusal, such as a log range too wide or `missing trie node`, has to reach the reader, which shrinks the range or counts the attempt, rather than land on a provider with other limits. When the last provider fails transiently, the whole list is tried again (above); a refusal isn't retried. Each failover is logged as a warning, at most once a minute per provider: `optimism proof: https://opt-mainnet.g.alchemy.com/v2/*** failed (…), trying https://lb.drpc.live/optimism/***`.

A provider that can't do what the first one does still fails: if Alchemy is down, an old proof that drpc can't serve fails too, and the commit is retried ([below](#problems-weve-hit): transient failures don't use up its attempts).

`public` skips all of this: the chain's public RPC only (Base's included), so no key is spent and none can leak. Nothing in the indexer or gateway asks for it; it's for scripts and tools such as `bun run prove --public`.

Chain ids: Ethereum `1`, Optimism `10`, Base `8453`, Linea `59144`, Arbitrum One `42161`, Celo `42220`, Scroll `534352`, Robinhood Chain `4663`, Ink `57073`. Logs show URLs through `redactURL()`, which hides the key for all three providers; an `RPC_URL_<id>` with a key somewhere else (another path, a query string) is logged as is.

## Providers

| | drpc (`DRPC_KEY`) | Alchemy (`ALCHEMY_KEY`) | Infura (`INFURA_KEY`) |
|---|---|---|---|
| URL | `https://lb.drpc.live/<slug>/<key>` | `https://<slug>.g.alchemy.com/v2/<key>` | `https://<slug>.infura.io/v3/<key>` |
| `getLogs` range | wide on paid plans (we use up to 500,000 blocks); **100 blocks** on the free plan | **10 blocks** on the free plan | **10,000 blocks** |
| `getLogs` results | at most **20,000** per request; responses over about 15,000 registrar logs fail too ("HTTP response body exceeded the size limit", after 5–30 s) | — | — |
| archive `eth_getProof` | only ~100k blocks back on OP ("Can't route") | yes | only within **10,000 blocks** of the head |
| `linea_getProof` | yes | yes | yes |
| docs | [rate limiting](https://drpc.org/docs/howitworks/ratelimiting), [archive nodes](https://drpc.org/docs/howitworks/archive-nodes), [`eth_getLogs`](https://drpc.org/docs/base-api/eventlogs/eth_getLogs), [plans](https://drpc.org/docs/pricing/plans) | [`eth_getLogs`](https://www.alchemy.com/docs/reference/eth-getlogs), [compute units](https://www.alchemy.com/docs/reference/compute-unit-costs), [pricing](https://www.alchemy.com/pricing) | [docs](https://docs.infura.io/), [pricing](https://www.infura.io/pricing) |

So with all three keys: **drpc** serves logs and general calls, **Alchemy** serves proofs (it's the only one with archive state), and **Infura** is the fallback for logs and general calls, and for proofs near the head.

Public RPCs:

| chain | public RPC | notes |
|---|---|---|
| Ethereum | `https://ethereum-rpc.publicnode.com` | answers 403 to archive requests |
| Optimism | `https://mainnet.optimism.io` | |
| Base | `https://mainnet.base.org` | only for `public`: it rate limits `eth_getLogs`, so it's never a fallback |
| Linea | `https://rpc.linea.build` | serves `linea_getProof` |
| Arbitrum One | `https://arb1.arbitrum.io/rpc` | `eth_getLogs` over up to 10,000,000 blocks: preferred for logs |
| Celo | `https://forno.celo.org` | archive proofs, `eth_getLogs` up to 5,000 blocks ([celo.md](chains/celo.md#rpc)) |
| Scroll | `https://rpc.scroll.io` | archive proofs, `eth_getLogs` over the registrar's whole history: preferred for logs; batches of ~10 requests at most ([scroll.md](chains/scroll.md#rpc)) |
| Ink | `https://rpc-gel.inkonchain.com` | archive proofs, `eth_getLogs` up to 1,000 blocks ([ink.md](chains/ink.md#rpc)) |
| Robinhood Chain | `https://rpc.mainnet.chain.robinhood.com` | `eth_getLogs` over up to 10,000,000 blocks: preferred for logs; `eth_getProof` only ~100 blocks back, so never a fallback ([robinhood.md](chains/robinhood.md#rpc)) |

## Problems we've hit

| symptom (error text) | provider | cause | what the code does |
|---|---|---|---|
| `HTTP response body exceeded the size limit.` / `query exceeds max results 20000, retry with the range A-B` (viem may show this as `Invalid parameters were provided to the RPC method.`) | drpc | too many events in the range. Base's registrar has stretches of ~100 events per block (the migration's `batchSetName`) | the log reader sizes each range for about 5,000 logs from the last one's density (at most doubling), and cuts it by 8 on a refusal, down to a single block |
| `range N exceeds limit of 10000` | Infura | a fixed range limit | the reader parses "limit of N" (or "only N are allowed") and never asks for more than N blocks again |
| `Under the Free tier plan, you can make eth_getLogs requests with up to a 10 block range` | Alchemy | free plan | Alchemy is last in line for logs; avoid it for logs unless the plan allows wider ranges |
| `Can't route your request to suitable provider` | drpc | proof too far back (> ~100k blocks) | proofs go to Alchemy first |
| `Chain not allowed for this key` | drpc | the key's chain allowlist (Celo 2026-11-25, Scroll 2026-12-02, Linea 2026-12-07) | clients fail over to the next provider (as on HTTP 401 / 403 or a missing method: `isRefusedByProvider`); enable the chain for the key to use drpc |
| `eth_getProof is limited to a 10,000 range` | Infura | no archive state | proofs go to Alchemy first |
| `BLOCK_MISSING_IN_CHAIN - block is missing` | any (`linea_getProof`) | Shomei only keeps the last ~10–20 finalizations (about a day), and only at finalized blocks | the indexer fetches the proof when it sees the finalization, retries, then skips it ([linea.md](chains/linea.md)) |
| `App is inactive. Please create a new app or contact support` | Alchemy | the key's app is disabled in the dashboard | none: use another key |
| 403 on archive calls | publicnode | public endpoint, no archive | set a key |
| `Missing or invalid parameters.` … `Details: Internal error` (-32000), or HTTP 503 `Unable to complete request at this time.` | Alchemy (Optimism `eth_getProof`, 2026-12-07, at every depth) | the provider's node failing | transient: clients fail over (drpc served the same proofs 8 days back) and the commit's attempts aren't used up. Before, -32000 counted as the request's fault, and every game would have been skipped |
| `distance to target block exceeds maximum proof window` (-32602) / `eth_getProof is limited to a 10,000 range` (-32614) | Alchemy (Base, near the head) / Infura | a proof limit of the provider's own | clients fail over to the next provider (`isRefusedByProvider`) |
| a batch answered with `[{"code":-32005,"message":"Too Many Requests"}]` (no `id`, no `error` member) | Infura (Linea, 2026-12-09) | rate limiting a batched request | viem gave that reply to the request as a result of `undefined`, so `eth_getLogs` "succeeded" with nothing; `createClient` now treats a reply without a result or an error as transient and fails over |
| `Block at number "finalized" could not be found.` | Infura, public RPCs | a null reply for a block that exists | `retryNotFound` asks 4 times in all (0.5, 1, 2 s apart) before failing the tick |
| empty `eth_getLogs` reply | Infura (L1) | a backend that answers with nothing | Arbitrum's assertion reads are retried 4 times; the L2 log reader retries rate limits on the same range |

Two rules keep provider trouble from losing data:

- **A failed event sync is not the commit's fault.** It throws `SyncError`, which is retried on the next tick without using up the commit's attempts (`INDEXER_MAX_ATTEMPTS`).
- **Neither is an RPC outage.** A transient failure (no connection, a timeout, an HTTP 5xx, 408 or 429, a rate limit, a beacon node's 5xx) is retried every tick without using up an attempt, for up to `INDEXER_TRANSIENT_RETRY_SEC` (6 h) while the commit keeps failing. After that it counts, so an error mistaken for transient can't hold the source back for good. Before, about 2.5 minutes of failing proofs (5 ticks) skipped a commit permanently (`isTransient`, `Attempts` in `indexer.ts`).
- **Proofs are captured once, when the commit is seen.** If the proof provider can't serve that block (not archive, or Shomei has forgotten it), the commit can't be indexed later. Point `PROOF_RPC_URL_<id>` at an archive endpoint for Optimism / Base lookbacks, and keep the Linea indexer running.

## Environment

RPC:

| variable | |
|---|---|
| `DRPC_KEY`, `ALCHEMY_KEY`, `INFURA_KEY` | provider keys (any subset) |
| `RPC_URL_<id>` | explicit URLs for a chain, every purpose (comma-separated: tried first, in order) |
| `PROOF_RPC_URL_<id>` | explicit URLs for a chain's proofs (comma-separated: tried before `RPC_URL_<id>`) |
| `BEACON_URL_<id>` | beacon API for an L1 (default for Ethereum: `https://ethereum-beacon-api.publicnode.com`); the batch inbox reads blobs from it |

Indexer (`bun run indexer:<chain>`, or `bun run indexer` with `INDEXER_CHAIN`):

| variable | default | |
|---|---|---|
| `INDEXER_CHAIN` | required | `optimism`, `base`, `linea`, `arbitrum`, `celo`, `scroll`, `robinhood`, `ink`, or `base-inbox` / `optimism-inbox` ([op-batch-inbox.md](op-batch-inbox.md)) |
| `INDEXER_PORT` | `8100` | the `:optimism` / `:linea` / `:base` / `:base-inbox` / `:arbitrum` / `:celo` / `:scroll` / `:robinhood` / `:ink` scripts use 8100 / 8101 / 8102 / 8103 / 8104 / 8105 / 8107 / 8108 / 8109 |
| `INDEXER_DB` | `data/<L2>.sqlite` | One per L2: an L2's sources share it (`base` / `base-inbox` share `data/base.sqlite`, `optimism` / `optimism-inbox` `data/optimism.sqlite`: events and trie), one at a time (a second indexer on the same database refuses to start). Each source's commits stay; switching back resumes where it left off, rebuilding the newest valid commits' tries. |
| `INDEXER_POLL_MS` | `30000` | |
| `INDEXER_CATCHUP_BLOCKS` | `10000` | All but Linea: each tick first syncs events to this many blocks below the L2's finalized head, so a new or stopped indexer replays them at once. Commits for older blocks are rebuilt from the newest trie. |
| `INDEXER_MAX_ATTEMPTS` | `5` | failures before a commit is skipped (sync failures don't count, nor transient ones for a while) |
| `INDEXER_TRANSIENT_RETRY_SEC` | `21600` | how long transient failures (network, timeout, 5xx, rate limit) are retried before they count as attempts |
| `INDEXER_LOOKBACK_SEC` | game finality + 1 day | Optimism / Base: how far back the first start looks |
| `INDEXER_MIN_FINAL_AGE_SEC` | game finality − 1 day | Optimism / Base: start checking validity at this age (with `INDEXER_MIN_AGE_SEC`, at that age instead) |
| `INDEXER_MIN_AGE_SEC` | `0` | Optimism / Base: accept unchallenged games this old; must equal the verifier's `minAgeSec` ([optimism.md](chains/optimism.md#early-acceptance-minagesec)). Changing it re-checks the valid games. |
| `INDEXER_LOOKBACK_L1_BLOCKS` | `3600` | Linea: L1 blocks to scan on first start and after downtime. Arbitrum: the same, default the confirm period and a day (about 53,000) |
| `INDEXER_MIN_AGE_L1_BLOCKS` | `0` | Arbitrum: accept unchallenged assertions this many L1 blocks old; must equal the verifier's `minAgeL1Blocks` ([arbitrum.md](chains/arbitrum.md)). Changing it re-checks the valid assertions. |
| `INDEXER_INBOX_INTERVAL_SEC` | `600` | inbox: at most one commit per this much L1 time |
| `INDEXER_INBOX_SCAN_BLOCKS` | `64` | inbox: L1 blocks to look back for a channel start whose parent is final |
| `INDEXER_INBOX_FIRST_SCAN_BLOCKS` | `300` | inbox: the same with no commits yet (about an hour) |
| `INDEXER_INBOX_MAX_L1_BLOCK_LAG` | `7200` | inbox: commits older than this many L1 blocks become invalid (below the verifier's `maxL1BlockLag`) |
| `KZG_TRUSTED_SETUP` | `data/kzg/trusted_setup.txt` | inbox: downloaded there if missing |
| `INDEXER_FLUSH_CHANGES` | `50000` | All but Linea: changes applied in memory before the trie rows are written ([optimism.md](chains/optimism.md#trie-rows)) |
| `INDEXER_CACHE_MB` | `64` | SQLite page cache |
| `INDEXER_HEALTH_MAX_COMMIT_AGE_SEC` | per kind | `/health`: no new valid commit for this long is a problem (default 4 h for OP Stack and Arbitrum, 2 h inbox, 6 h Scroll, 12 h Linea: [health.md](health.md)) |
| `NO_COLOR` / `FORCE_COLOR` | | log colors (indexer, gateway and `bun run prove`): on a terminal by default |

Gateway (`bun run gateway:<chain>`, or `bun run gateway`). It uses no RPC: everything comes from its indexer, the deployment included (its `/status`: the name, commit kind, chain ids, registrar and layout).

| variable | default | |
|---|---|---|
| `INDEXER_URL` | `http://localhost:8100` | comma-separated, in priority order: each sync uses the first indexer that answers `/status` (10 s), so the rest are backups for when it's down. A backup must serve the store's deployment with the same early acceptance; it may be a little behind (commits it doesn't know are kept). The `:<chain>` scripts point at that chain's indexer port |
| `GATEWAY_PORT` | `8200` | the `:optimism` / `:linea` / `:base` / `:base-inbox` / `:arbitrum` / `:celo` / `:scroll` / `:robinhood` / `:ink` scripts use 8200 / 8201 / 8202 / 8203 / 8204 / 8205 / 8207 / 8208 / 8209 |
| `GATEWAY_DB` | `data/gateway-<port>.sqlite` | a cache, safe to delete: it survives restarts so a restart patches instead of loading a snapshot (Base's is about 100 pages). It records the deployment its rows are from and starts over when the indexer serves another one. Named by port, so gateways side by side never share one; `:memory:` works too (Base's rows are about half a GB) |
| `GATEWAY_KEEP_COMMITS` | `2` | valid commits held: the newest, and fallbacks while `GATEWAY_SERVE_DELAY_SEC` runs |
| `GATEWAY_HEALTH_MAX_COMMIT_AGE_SEC` | per kind | `/health`: serving a commit that became valid longer ago than this is a problem (as the indexer's) |
| `GATEWAY_HEALTH_MAX_SYNC_AGE_SEC` | `600` | `/health`: no successful sync for this long is a problem |
| `GATEWAY_SERVE_DELAY_SEC` | `0` | serve a commit only once it has been valid this long. The indexer judges validity on finalized L1 and validity only grows, so clients reading at latest are already past it; a few seconds only help clients reading at finalized |
| `GATEWAY_POLL_MS` | `30000` | how often it syncs. While syncs fail (the indexer is down or not up yet) or there's nothing to serve, it retries sooner: 1, 2, 4… seconds, up to this |

`bun run prove <address> <gateway URL>` ([README.md](../README.md#test)) takes the chain from the gateway's `/status`.

The verifier's early acceptance comes from the gateway's `/status` (`minAgeSec` / `minAgeL1Blocks`, from its indexer), or `--min-age`.

It forks L1 from its `default` URL and reads the L2 with `default` and `proof` clients. With `--public` it forks L1's public RPC and doesn't read the L2, so no keys are needed.

Fork test (`bun run test:fork`, [op-batch-inbox.md](op-batch-inbox.md)): needs an archive L1 RPC (`ALCHEMY_KEY`, or `PROOF_RPC_URL_1` / `RPC_URL_1`).

Mainnet test (`bun run test:mainnet`; the verifier's `minAgeSec` or `minAgeL1Blocks` comes from the indexer's `/status`):

| variable | default | |
|---|---|---|
| `INDEXER_URL` | `http://localhost:8100` | the running indexer to test against |
| `MAINNET_SAMPLE` | `500` | verify every name up to this many, otherwise a sample (all long names plus random ones) |
