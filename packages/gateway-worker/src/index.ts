// A Cloudflare Worker serving one registrar gateway per chain, each in its own Durable Object
// (docs/durable-objects.md):
//   GET /                the chains served
//   /<chain>/...         that chain's gateway: CCIP-Read, /status, /health, JSON-RPC at /rpc
import { DurableObject } from "cloudflare:workers";
import { createGatewayHandler, RegistrarGateway, SqlNodeStore } from "@primary-name-gateway/registrar-gateway";

const POLL_MS = 30_000;

// INDEXERS: each chain's indexer URLs, in priority order
function indexers(env: Env): Record<string, string[]> {
	const map: Record<string, string> = JSON.parse(env.INDEXERS ?? "{}");
	return Object.fromEntries(
		Object.entries(map).map(([chain, urls]) => [
			chain,
			urls
				.split(",")
				.map((u) => u.trim())
				.filter(Boolean),
		]),
	);
}

// One chain's gateway: rows in the object's SQLite, synced from its indexer on an alarm. The object's
// name is the chain.
export class Gateway extends DurableObject<Env> {
	private readonly gateway?: RegistrarGateway;
	private readonly handler?: (request: Request) => Promise<Response>;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		const chain = ctx.id.name;
		const indexerURLs = chain ? indexers(env)[chain] : undefined;
		if (!indexerURLs?.length) return; // a chain no longer in INDEXERS: 404, and no more syncs
		const store = new SqlNodeStore({
			exec: (query, ...params) => ctx.storage.sql.exec(query, ...params).toArray(),
			transaction: (fn) => ctx.storage.transactionSync(fn),
		});
		this.gateway = new RegistrarGateway(store, {
			indexerURLs,
			keepCommits: 2,
			serveDelaySec: 0,
			snapshotPageLimit: 10_000, // ~1.8 MB pages on Base, well inside a Worker's 128 MB
			maxSnapshotPages: 100, // per alarm: Base's first snapshot takes about 6
		});
		this.handler = createGatewayHandler(this.gateway); // the deployment comes from the indexer
		// syncing starts with the first request after a deploy, and keeps going on its own
		ctx.blockConcurrencyWhile(async () => {
			if ((await ctx.storage.getAlarm()) === null) await ctx.storage.setAlarm(Date.now());
		});
	}

	fetch(request: Request): Promise<Response> | Response {
		return this.handler ? this.handler(request) : new Response("unknown chain", { status: 404 });
	}

	async alarm() {
		if (!this.gateway) return; // not rescheduled
		try {
			await this.gateway.sync();
		} catch (err) {
			// retried at the next poll, not by the alarm's own retries; /health reports it
			console.error(`${this.ctx.id.name}: sync failed:`, err instanceof Error ? err.message : err);
		} finally {
			// at once while a snapshot loads, soon while there's nothing to serve, otherwise every POLL_MS
			const poll = Number(this.env.POLL_MS ?? POLL_MS);
			await this.ctx.storage.setAlarm(Date.now() + this.gateway.nextSyncMs(poll));
		}
	}
}

export default {
	fetch(request, env) {
		const url = new URL(request.url);
		const [, chain = "", ...rest] = url.pathname.split("/");
		const chains = indexers(env);
		if (!chain) return Response.json({ chains: Object.keys(chains) });
		if (!chains[chain]) return new Response(`unknown chain: ${chain}`, { status: 404 });
		url.pathname = `/${rest.join("/")}`; // the gateway's own paths
		return env.GATEWAY.get(env.GATEWAY.idFromName(chain)).fetch(new Request(url, request));
	},
} satisfies ExportedHandler<Env>;
