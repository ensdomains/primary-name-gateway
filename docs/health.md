# Health

The indexer and the gateway each answer `GET /health` for uptime monitors: **200** when nothing is wrong, **503** when something is, with the reasons. `/status` stays 200 whatever the health (gateways and `bun run prove` read it), so a monitor that only looks at status codes polls `/health`.

```json
{
  "ok": false,
  "problems": ["no new valid commit in 7 h (limit 4 h)", "game 21752 failing for 41 min: HTTP request failed. Status: 503"],
  "warnings": ["1 game skipped in the last 24 h (newest: 21752: no L2 block at timestamp 1795816872)"]
}
```

Problems make it 503; warnings are worth a look but don't.

## Indexer

| | when |
|---|---|
| problem | no new valid commit for longer than the chain's limit (below), counted from the newest commit's `validAt` or the indexer's start, whichever is later: a restart gets the limit to find one |
| problem | the last 3 ticks failed (L1 down, events not syncing): the newest error |
| problem | a commit failing for over 30 minutes, transient failures included (a provider outage): its newest error |
| warning | a commit failing for less, with the attempts it has used |
| warning | commits skipped in the last 24 hours, and the newest one's reason. Some skips are expected (an OP game someone created for a timestamp with no L2 block) |

Limits (`MAX_COMMIT_AGE_SEC` in [health.ts](../packages/shared/src/health.ts), a few times each chain's pace; `INDEXER_HEALTH_MAX_COMMIT_AGE_SEC` overrides):

| kind | commits every | limit |
|---|---|---|
| `op` (Optimism, Base, Celo) | 20 min – 1 h | 4 h |
| `arbitrum` (Arbitrum One, Robinhood Chain) | 30 min – 1 h | 4 h |
| `inbox` | 10 min | 2 h |
| `scroll` | 1.3 – 2 h | 6 h |
| `linea` | a few hours | 12 h |

It doesn't call any RPC: it reads the database and what the tick loop recorded.

## Gateway

| | when |
|---|---|
| problem | no commit to serve (the first snapshot is still loading, or the indexer had none) |
| problem | the served commit became valid longer ago than the chain's limit (as above, from the start at the latest; `GATEWAY_HEALTH_MAX_COMMIT_AGE_SEC` overrides) |
| problem | no successful sync for 10 minutes (`GATEWAY_HEALTH_MAX_SYNC_AGE_SEC`): the indexers are unreachable or failing; it still serves, but what it serves gets old. The last sync's error is shown |

In a Durable Object, `createGatewayHandler(gateway, { health: { maxCommitAgeSec, maxSyncAgeSec } })` serves it like `/status`; the last successful sync is in memory, so after the object is evicted it counts from the new start.
