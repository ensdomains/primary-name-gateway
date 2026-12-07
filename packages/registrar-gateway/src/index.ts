// runtime-agnostic: no bun / node imports (usable from a Cloudflare Durable Object)
import { CCIPReadError, createFetchHandler, EZCCIP } from "@adraffy/ezccip";
import {
	ago,
	type Commit,
	type Health,
	health,
	healthResponse,
	MAX_COMMIT_AGE_SEC,
	nowSec,
	staleCommit,
} from "@primary-name-gateway/shared";
import type { RegistrarGateway } from "./gateway.js";
import { createRPCHandler } from "./rpc.js";

export {
	type GatewayConfig,
	type GatewayInfo,
	type GatewayStats,
	RegistrarGateway,
	type SyncResult,
} from "./gateway.js";
export { createRPCHandler } from "./rpc.js";
export { MemoryNodeStore, type NodeStore, type SqlAdapter, SqlNodeStore } from "./store.js";

// CCIP-Read endpoint for L2ReverseResolver: proveName(address) returns (bytes), unsigned ("raw")
// served by createGatewayHandler() below (CCIP-Read on every path but /status, /health and /rpc)
export function createEZCCIP(gateway: RegistrarGateway): EZCCIP {
	const ezccip = new EZCCIP({ protocol: "raw" });
	ezccip.addFunctionHandler("function proveName(address addr) returns (bytes)", async ([addr], _ctx, history) => {
		// expected while the first snapshot (or a new one) loads: a 503 with this message, logged on one line
		if (!gateway.commits.length) throw new CCIPReadError("no commit yet: the gateway is syncing", { status: 503 });
		const { proof, commit } = gateway.proveName(addr);
		history.show = [addr, `${commit.kind}=${commit.id}`, `l2=${commit.l2Block}`];
		return [proof];
	});
	return ezccip;
}

// GET /status: the deployment (from the indexer; absent until it has answered), the commit served to
// CCIP-Read and the held ones, the last sync, and the counters since `startedAt` (unix seconds)
export function gatewayStatus(gateway: RegistrarGateway, startedAt?: number) {
	const brief = ({ id, l2Block, validAt }: Commit) => ({ id, l2Block, validAt });
	const commits = gateway.commits;
	return {
		...gateway.info,
		indexerURLs: gateway.config.indexerURLs, // priority order; lastSync says which one it used
		served: commits.length ? brief(gateway.pick()) : undefined,
		held: commits.map(brief),
		lastSync: gateway.lastSync,
		startedAt,
		stats: gateway.stats,
		keepCommits: gateway.config.keepCommits,
		serveDelaySec: gateway.config.serveDelaySec ?? 0,
	};
}

export type HealthOptions = {
	maxCommitAgeSec?: number; // the served commit became valid longer ago than this (default MAX_COMMIT_AGE_SEC)
	maxSyncAgeSec?: number; // no successful sync for this long: the indexer is unreachable (default 600)
};

// GET /health: problems are no commit to serve, a served commit overdue for a newer one, and no
// successful sync for a while (it still serves, but what it serves gets old)
export function gatewayHealth(
	gateway: RegistrarGateway,
	startedAt: number,
	options: HealthOptions = {},
	now = nowSec(),
): Health {
	const problems: string[] = [];
	const { maxSyncAgeSec = 600 } = options;
	const synced = gateway.lastOkSync ?? startedAt;
	if (now - synced > maxSyncAgeSec) {
		const error = gateway.lastSync?.error;
		problems.push(
			`${gateway.lastOkSync ? `no successful sync in ${ago(now - synced)}` : `no successful sync in the ${ago(now - startedAt)} since starting`}${error ? `: ${error}` : ""}`,
		);
	}
	const kind = gateway.info?.kind;
	if (!gateway.commits.length) {
		problems.push("no commit to serve yet");
	} else if (kind) {
		const served = gateway.pick();
		const stale = staleCommit(served.validAt, startedAt, options.maxCommitAgeSec ?? MAX_COMMIT_AGE_SEC[kind], now);
		if (stale) problems.push(`serving commit ${served.id}: ${stale}`);
	}
	return health(problems);
}

// The gateway's HTTP side: GET /status, GET /health, JSON-RPC for the registrar's storage at /rpc
// (rpc.ts), and CCIP-Read for L2ReverseResolver everywhere else. For Bun.serve, workers and Durable Objects.
export function createGatewayHandler(
	gateway: RegistrarGateway,
	options: { log?: boolean; health?: HealthOptions } = {},
): (request: Request) => Promise<Response> {
	const ccip = createFetchHandler(createEZCCIP(gateway), { log: options.log });
	const json = createRPCHandler(gateway);
	const startedAt = Math.floor(Date.now() / 1000);
	return async (request) => {
		const { pathname } = new URL(request.url);
		if (pathname === "/health") return healthResponse(gatewayHealth(gateway, startedAt, options.health));
		if (pathname === "/status") {
			return Response.json(gatewayStatus(gateway, startedAt), {
				headers: { "access-control-allow-origin": "*" },
			});
		}
		return pathname === "/rpc" ? json(request) : ccip(request);
	};
}
