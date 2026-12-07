# Running the gateway in a Durable Object

The gateway library is written so it can run inside a Cloudflare Durable Object. That gives a CCIP-Read endpoint with no server to operate. The indexer stays a normal process. [`packages/gateway-worker`](../packages/gateway-worker) is that Worker: [Setup](#setup) runs it locally and deploys it. This page also explains what a Durable Object is, how the gateway maps onto one, and the limits that matter. It has run locally under `wrangler dev` for all five supported chains (2026-12-07); it hasn't been deployed to Cloudflare yet.

Cloudflare facts below are from its docs as of 2026-11 (linked inline). Check the [limits](https://developers.cloudflare.com/durable-objects/platform/limits/) and [pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) pages for current numbers.

## What a Durable Object is

A Durable Object is a Worker with its own storage ([what are Durable Objects](https://developers.cloudflare.com/durable-objects/concepts/what-are-durable-objects/)):

- **One instance per name.** Each object has a globally unique name or id, and at most one instance is active at a time. A Worker gets a stub with `env.BINDING.getByName(name)`, and every request for that name reaches the same object, wherever it was sent from.
- **Single-threaded.** An object handles its requests one at a time, with cooperative multitasking at `await` points. Input and output gates keep storage consistent across those points.
- **Placed near its first request,** and moved between machines by Cloudflare. A [location hint](https://developers.cloudflare.com/durable-objects/reference/data-location/) can choose the region.
- **Private SQLite storage** ([SQLite storage API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)):
  - `ctx.storage.sql.exec(query, ...bindings)` runs SQL and returns a cursor (`toArray()`, `one()`, `raw()`, `rowsRead`, `rowsWritten`). It runs synchronously, with no `await`.
  - `ctx.storage.transactionSync(fn)` runs `fn` as a transaction, rolled back if it throws.
  - Up to 10 GB per object.
- **Alarms** ([alarms](https://developers.cloudflare.com/durable-objects/api/alarms/)):
  - Each object can have one alarm. `ctx.storage.setAlarm(time)` schedules it, and the runtime calls the object's `alarm()` method at least once.
  - If `alarm()` throws, it's retried with exponential backoff (from 2 seconds, up to 6 times) and then given up.
- **Memory doesn't last** ([lifecycle](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/)):
  - An idle object hibernates after about 10 seconds, or is evicted after 70–140 seconds. Its in-memory state is lost and the constructor runs again on the next request.
  - Anything that has to survive belongs in storage.

## How the gateway fits

One object per served chain, for example named `base`, holds that chain's gateway:

| gateway part | in the Durable Object |
|---|---|
| `NodeStore` (versioned trie rows) | `SqlNodeStore` over `ctx.storage.sql` |
| `sync()` (poll the indexer, apply patches) | the `alarm()` handler, rescheduled every poll interval |
| CCIP-Read requests (`proveName`), JSON-RPC at `/rpc` ([gateway-rpc.md](gateway-rpc.md)), `/status` and `/health` ([health.md](health.md)) | the object's `fetch()`, served by `createGatewayHandler(gateway)` (no deployment to pass: `sync()` takes it from the indexer's `/status`; CCIP-Read through [`@adraffy/ezccip`](https://github.com/adraffy/ezccip.js)'s `createFetchHandler`) |
| gateway state (the deployment, held commits, the store's head, a snapshot in progress) | the `gateway_meta` table in the same SQLite database |
| the indexer | a normal server; the object reaches it over HTTP (`indexerURLs`: a primary and backups) |

The design already makes the gateway a good fit:

- **`NodeStore` is synchronous** (an invariant in [AGENTS.md](../AGENTS.md)), like the Durable Object SQL API. `SqlNodeStore` only needs an `SqlAdapter`:

  ```ts
  const sql: SqlAdapter = {
  	exec: (query, ...params) => ctx.storage.sql.exec(query, ...params).toArray(),
  	transaction: (fn) => ctx.storage.transactionSync(fn),
  };
  ```

  `put` runs in one transaction, so each patch or snapshot page is applied whole or not at all.
- **No in-memory state.** The gateway keeps everything in its store, including the deployment, held commits, the head, and a snapshot cursor (only `/status`'s `lastSync` and counters are per instance). Eviction and hibernation cost nothing: a new instance reads the same SQLite database and carries on with patches.
- **Snapshots are paged and resumable.** Every gateway loads a snapshot page by page from `/snapshot`, saving the cursor after each page. `snapshotPageLimit` sets the page size and `maxSnapshotPages` how many pages one `sync()` loads, so each alarm stays within its budget and the next one resumes. If the indexer has dropped the commit meanwhile (it keeps its newest valid commits only), the gateway starts a newer commit's snapshot instead.
- **Requests are cheap.** A proof reads 5 rows per slot (4 trunk nodes and the limb on its key path), and the gateway hashes nothing but slot keys and one root per loaded commit. That fits the single-threaded model easily.
- **Steady-state syncs are cheap.** Apart from the first snapshot, a sync is two small requests (`/status` and `/commits`) and, when a commit arrives, a patch of tens to hundreds of rows. `SqlNodeStore.prune` is incremental: `put` records the paths it writes in `trie_dirty`, and a prune only looks at those. Only the first prune after a snapshot is a full pass. Even with one row per node (Base's 5M), a prune took under a millisecond after a patch and nothing when there's nothing new, where a full pass on every sync took about 1.6 s.
- **`src/index.ts` is runtime-agnostic:** no bun or node imports. Bun-only code lives in `src/main.ts` and `src/sqlite.ts`.

## Setup

[`packages/gateway-worker`](../packages/gateway-worker) is one Worker with one Durable Object per chain ([src/index.ts](../packages/gateway-worker/src/index.ts), [wrangler.jsonc](../packages/gateway-worker/wrangler.jsonc)):

| path | |
|---|---|
| `GET /` | the chains served: `{"chains": ["base", "scroll", ...]}` |
| `/<chain>/` | that chain's gateway: CCIP-Read (the URL to give `L2ReverseResolver`), `/<chain>/status`, `/<chain>/health` ([health.md](health.md)), JSON-RPC at `/<chain>/rpc` |

The chains and their indexers come from one setting, `INDEXERS`: a JSON object from chain name to its indexer URLs, comma-separated in priority order (the rest are backups):

```json
{"base": "https://indexer.example/base", "scroll": "https://indexer.example/scroll,https://backup.example/scroll"}
```

Each chain's object is named after it. It syncs on an alarm, re-armed at once while a snapshot is loading and every `POLL_MS` (default 30 s) after that. **An object starts on its first request**: after a deploy, or after adding a chain, request `/<chain>/status` once (a health monitor polling `/<chain>/health` does this anyway). Removing a chain from `INDEXERS` stops its syncs; its storage stays.

[Wrangler](https://developers.cloudflare.com/workers/wrangler/) (Cloudflare's CLI, a dev dependency of the package) runs it locally and deploys it. `wrangler.jsonc` declares the `Gateway` class as a SQLite-backed Durable Object bound as `GATEWAY`, `nodejs_compat`, a 5-minute CPU limit, and no Wrangler telemetry.

### Run it locally

No Cloudflare account needed: `wrangler dev` runs the Worker, its Durable Objects, their SQLite storage and alarms on your machine.

1. Start the indexers of the chains you want, on their default ports: `bun run indexer:scroll` (optimism 8100, linea 8101, base 8102, arbitrum 8104, scroll 8107). The others' objects just fail to sync.
2. `bun run gateway:worker`: the Worker on `http://localhost:8787`, with `INDEXERS` pointing at those ports (the `dev` script in the package's `package.json`). Storage persists in `packages/gateway-worker/.wrangler/state`; delete that folder to start over.
3. `curl localhost:8787/scroll/status`: starts the object; a moment later it serves (Base: its first snapshot, about 40 s).
4. `curl localhost:8787/scroll/health`, and prove a name through it on an L1 fork:

   ```sh
   bun run prove <address> scroll --gateway http://localhost:8787/scroll/
   ```

### Deploy

1. **A Cloudflare account on Workers Paid.** The first snapshot of a chain takes seconds of CPU (Base: about 10 s, over several alarms), which needs the 5-minute `cpu_ms` limit in `wrangler.jsonc`; the Free plan's per-request CPU time is far below that ([limits](https://developers.cloudflare.com/workers/platform/limits/)).
2. **Indexers reachable from Cloudflare over HTTPS.** The indexer has no authentication, so put it behind a reverse proxy (or a tunnel) that only passes the `GET` paths a gateway reads: `/status`, `/commits`, `/snapshot`, `/patch`. `INDEXERS` is a secret, so its URLs can carry a token for the proxy to check.
3. Sign in and deploy, from `packages/gateway-worker`:

   ```sh
   bunx wrangler login
   ```

   ```sh
   bun run deploy
   ```

   The Worker gets `https://primary-name-gateway.<your-subdomain>.workers.dev` (a custom domain can be added in the dashboard or with `routes` in `wrangler.jsonc`).
4. Set the chains and their indexers (paste the JSON when asked); this redeploys the Worker with it:

   ```sh
   bunx wrangler secret put INDEXERS
   ```

5. Start each chain and wait for it to be healthy: `curl https://<worker>/base/status`, then `/base/health` until it answers 200.
6. Give `L2ReverseResolver` (or the deployment script) `https://<worker>/<chain>/` as its gateway URL.
7. Monitor `/<chain>/health` with an uptime monitor ([health.md](health.md)). Logs: `bunx wrangler tail`, or the dashboard (`observability` is on).

To change the poll interval, add `"vars": { "POLL_MS": "60000" }` to `wrangler.jsonc`. Page sizes are in `src/index.ts` (`snapshotPageLimit`, `maxSnapshotPages`).

### Checked locally (2026-12-07)

Under `wrangler dev` (4.166.0), with the five indexers running locally: every chain's object synced and served, `/health` answered 200 for each, and `bun run prove` resolved a name through `/<chain>/` on an L1 fork for each chain. Base's first snapshot (69,905 rows) loaded over several alarms in about 40 s, and resumed from its stored cursor after the Worker reloaded partway through.

## Limits and costs

| limit (Cloudflare docs) | what it means here |
|---|---|
| 30 s CPU per invocation by default, configurable up to 5 minutes (`limits.cpu_ms`); alarm handlers have 15 minutes of wall time | A steady-state sync takes milliseconds. A first snapshot does not. Measured on Base (2026-12-01, commit 26746, 69,905 chunk rows) with a bun gateway on SQLite: 102 pages of ~9 MB JSON (the indexer's default page), 10.3 s of gateway CPU and 57 s of wall time, mostly waiting on the indexer; with `snapshotPageLimit: 10_000`, 506 pages of ~1.8 MB, 10.8 s CPU, 64 s wall. Waiting doesn't count as CPU, so the CPU fits one alarm; `maxSnapshotPages: 100` makes it about 6 alarms of ~2 s CPU each, re-armed at once. Durable Object storage writes weren't measured. |
| 10 GB storage per object | Base's chunks took 570 MB in SQLite (2026-12-01), and the gateway holds one copy plus the chunks that changed since its oldest held commit. |
| 128 MB memory per isolate | A page is parsed whole: the indexer's default Base page is ~9 MB of JSON, so a smaller `snapshotPageLimit` (10,000 nodes: ~1.8 MB) leaves room. |
| rows written: Free 100,000/day; Paid 50 million/month included, then $1.00/million | Every trie row put or pruned is a row written, and after the first prune each patch row is also recorded once in `trie_dirty`. Rows are chunks (see [optimism.md](chains/optimism.md#chunks)): a Base snapshot is about 70,000 rows, which fits a day of the Free plan. After that, a patch is a few hundred rows per commit. Linea's and Optimism's registrars are tiny. |
| rows read: Paid 25 billion/month included | A proof reads 5 rows per slot (4 trunk nodes and 1 limb). |
| about 1,000 requests per second per object (soft) | One object serves one chain's requests one at a time. To serve more, run more objects (each a full copy that syncs on its own), for example one per region. |
| SQL: 100 bound parameters, 100 KB per statement, 8 MB per row | `SqlNodeStore` binds at most 3 parameters per statement. Its largest rows are Base limbs, at most about 11 KB. |

## What stays outside

The indexer doesn't fit a Durable Object, and doesn't need to:

- It replays millions of events.
- It keeps its own SQLite trie (`bun:sqlite`).
- It needs archive RPC.
- For the batch inbox, it computes KZG proofs, at about 0.25 seconds each.

It runs as a normal process. Gateways only read `/status` (the deployment), `/commits`, `/snapshot` and `/patch` from it, and they check every commit they load against its storage root.

## Open

- **Requests during the first snapshot.** Until a commit is held, CCIP-Read answers 503 ("no commit yet"). Serving starts once the first snapshot completes, about a minute on Base.
- **When a restart isn't fast.** Restarts and evictions resume from the store with patches. A full snapshot happens again only if the gateway falls further behind than the indexer's retained commits (24 valid commits, about 8 hours on Base), the indexer is rebuilt or serves another deployment, or the store's format changes.
- **One object per chain.** Read scaling means more objects, each syncing its own copy from the indexer.
