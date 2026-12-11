// rpcURLs (shared/chains.ts): the providers each purpose gets from the environment, in failover order,
// and "public", which never uses a key; createClient fails over along them on transient errors only.

import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	ARBITRUM_MAINNET,
	BASE_MAINNET,
	type ChainInfo,
	createClient,
	OP_MAINNET,
	ROBINHOOD_MAINNET,
	rpcURL,
	rpcURLs,
} from "@primary-name-gateway/shared";

const VARS = ["DRPC_KEY", "ALCHEMY_KEY", "INFURA_KEY", "RPC_URL_10", "PROOF_RPC_URL_10", "RPC_URL_999"];
let saved: Record<string, string | undefined>;
beforeEach(() => {
	saved = Object.fromEntries(VARS.map((k) => [k, process.env[k]]));
	for (const k of VARS) delete process.env[k];
});
afterEach(() => {
	for (const k of VARS) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
});

const op = OP_MAINNET.l2;

test("keys by purpose, explicit URLs first, the public RPC last", () => {
	expect(rpcURL(op)).toBe(op.publicRPC!);
	process.env.INFURA_KEY = "i";
	process.env.ALCHEMY_KEY = "a";
	expect(rpcURL(op)).toContain("infura.io/v3/i");
	expect(rpcURL(op, "proof")).toContain("alchemy.com/v2/a");
	process.env.RPC_URL_10 = "http://explicit";
	process.env.PROOF_RPC_URL_10 = "http://archive";
	expect(rpcURL(op)).toBe("http://explicit");
	expect(rpcURL(op, "proof")).toBe("http://archive");
	expect(rpcURL(ARBITRUM_MAINNET.l2, "logs")).toBe(ARBITRUM_MAINNET.l2.wideLogsRPC!);
});

test("public: the chain's public RPC whatever is set", () => {
	process.env.DRPC_KEY = "d";
	process.env.RPC_URL_10 = "http://explicit";
	expect(rpcURL(op, "public")).toBe(op.publicRPC!);
	// Base's public RPC rate limits eth_getLogs: only "public" uses it, the others need a key
	expect(rpcURL(BASE_MAINNET.l2, "public")).toBe("https://mainnet.base.org");
	delete process.env.DRPC_KEY;
	expect(() => rpcURL(BASE_MAINNET.l2)).toThrow("no rpc for base");
});

test("Robinhood Chain: its public RPC serves logs, but proofs need a key", () => {
	const rh = ROBINHOOD_MAINNET.l2;
	expect(rpcURLs(rh, "logs")).toEqual([rh.wideLogsRPC!]);
	expect(() => rpcURL(rh, "proof")).toThrow("no rpc for robinhood");
	process.env.ALCHEMY_KEY = "a";
	expect(rpcURLs(rh, "proof")).toEqual(["https://robinhood-mainnet.g.alchemy.com/v2/a"]);
});

test("every provider in order: explicit lists, then keys by purpose, then the public RPC", () => {
	process.env.DRPC_KEY = "d";
	process.env.ALCHEMY_KEY = "a";
	process.env.INFURA_KEY = "i";
	process.env.RPC_URL_10 = "http://one, http://two";
	process.env.PROOF_RPC_URL_10 = "http://archive";
	const short = (urls: string[]) => urls.map((u) => u.replace(/^https?:\/\/([^/.]+).*/, "$1"));
	expect(short(rpcURLs(op))).toEqual(["one", "two", "lb", "optimism-mainnet", "opt-mainnet", "mainnet"]);
	expect(short(rpcURLs(op, "proof"))).toEqual([
		"archive",
		"one",
		"two",
		"opt-mainnet",
		"lb",
		"optimism-mainnet",
		"mainnet",
	]);
	expect(rpcURLs(op, "public")).toEqual([op.publicRPC!]);
	// Arbitrum's wide-logs endpoint comes before the keys for logs, and again last as its public RPC: once
	const arb = rpcURLs(ARBITRUM_MAINNET.l2, "logs");
	expect(arb[0]).toBe(ARBITRUM_MAINNET.l2.wideLogsRPC!);
	expect(new Set(arb).size).toBe(arb.length);
	// Base's public RPC is never a fallback
	expect(rpcURLs(BASE_MAINNET.l2)).not.toContain(BASE_MAINNET.l2.publicRPC!);
	expect(rpcURL(op)).toBe("http://one");
});

// a JSON-RPC server answering eth_blockNumber, or failing as told (`failFirst`: only its first calls)
type Failure = "503" | "403" | "rpc error" | "chain not allowed" | "internal error" | "proof window" | "malformed";
function server(fail?: Failure, failFirst = Infinity) {
	let calls = 0;
	const s = Bun.serve({
		port: 0,
		fetch: async (req) => {
			if (++calls > failFirst) fail = undefined;
			if (fail === "503") return new Response("down", { status: 503 });
			if (fail === "403") return new Response("forbidden", { status: 403 });
			// Infura, rate limiting a batch: an error object with no id and no error member
			if (fail === "malformed") return Response.json([{ code: -32005, message: "Too Many Requests" }]);
			const body = (await req.json()) as { id: number } | { id: number }[]; // the client batches
			const answer = ({ id }: { id: number }) =>
				fail === "rpc error"
					? { jsonrpc: "2.0", id, error: { code: -32000, message: "missing trie node" } }
					: fail === "chain not allowed"
						? { jsonrpc: "2.0", id, error: { code: 34, message: "Chain not allowed for this key" } }
						: fail === "internal error"
							? { jsonrpc: "2.0", id, error: { code: -32000, message: "Internal error" } }
							: fail === "proof window"
								? {
										jsonrpc: "2.0",
										id,
										error: { code: -32602, message: "distance to target block exceeds maximum proof window" },
									}
								: { jsonrpc: "2.0", id, result: "0x2a" };
			return Response.json(Array.isArray(body) ? body.map(answer) : answer(body));
		},
	});
	return { url: s.url.origin, calls: () => calls, stop: () => s.stop(true) };
}

const local: ChainInfo = { id: 999, name: "local", drpcSlug: "", alchemySlug: "" };

test("createClient: a transient failure moves to the next provider, and says so", async () => {
	const down = server("503");
	const up = server();
	process.env.RPC_URL_999 = `${down.url},${up.url}`;
	const warnings: string[] = [];
	const client = createClient(local, "logs", (...a) => warnings.push(a.join(" ")));
	try {
		expect(await client.getBlockNumber({ cacheTime: 0 })).toBe(42n);
		expect(await client.getBlockNumber({ cacheTime: 0 })).toBe(42n);
		expect(down.calls()).toBe(2);
		expect(up.calls()).toBe(2);
		expect(warnings).toHaveLength(1); // once a minute per provider
		expect(warnings[0]).toStartWith(`local logs: ${down.url} failed (`);
		expect(warnings[0]).toEndWith(`trying ${up.url}`);
	} finally {
		down.stop();
		up.stop();
	}
});

test("createClient: a provider's own error is the caller's, not a failover", async () => {
	const refusing = server("rpc error");
	const up = server();
	process.env.RPC_URL_999 = `${refusing.url},${up.url}`;
	const client = createClient(local, "logs", () => {});
	try {
		await expect(client.getBlockNumber({ cacheTime: 0 })).rejects.toThrow("missing trie node");
		expect(up.calls()).toBe(0);
	} finally {
		refusing.stop();
		up.stop();
	}
});

test("createClient: a provider that can't serve the chain at all fails over too", async () => {
	const refusing = server("chain not allowed"); // drpc, with a key not allowed this chain
	const up = server();
	process.env.RPC_URL_999 = `${refusing.url},${up.url}`;
	const client = createClient(local, "default", () => {});
	try {
		expect(await client.getBlockNumber({ cacheTime: 0 })).toBe(42n);
		expect(up.calls()).toBe(1);
	} finally {
		refusing.stop();
		up.stop();
	}
});

test("createClient: when every provider fails transiently, the list is tried again", async () => {
	const flaky = server("503", 1);
	process.env.RPC_URL_999 = flaky.url;
	try {
		expect(await createClient(local, "default").getBlockNumber({ cacheTime: 0 })).toBe(42n);
		expect(flaky.calls()).toBe(2);
	} finally {
		flaky.stop();
	}
});

test("createClient: a refusal isn't retried (viem would, 5 times, on HTTP 403)", async () => {
	const refusing = server("403");
	process.env.RPC_URL_999 = refusing.url;
	try {
		await expect(createClient(local, "proof").getBlockNumber({ cacheTime: 0 })).rejects.toThrow();
		expect(refusing.calls()).toBe(1);
	} finally {
		refusing.stop();
	}
});

test("createClient: logs never retries eth_getLogs (the reader shrinks the range), but retries the rest", async () => {
	const flaky = server("503", 1);
	process.env.RPC_URL_999 = flaky.url;
	const client = createClient(local, "logs");
	try {
		await expect(client.getLogs({ fromBlock: 0n, toBlock: 1n })).rejects.toThrow();
		expect(flaky.calls()).toBe(1);
		const again = server("503", 1);
		process.env.RPC_URL_999 = again.url;
		try {
			expect(await createClient(local, "logs").getBlockNumber({ cacheTime: 0 })).toBe(42n);
			expect(again.calls()).toBe(2);
		} finally {
			again.stop();
		}
	} finally {
		flaky.stop();
	}
});

test("createClient: a provider's internal error, or a limit of its own, fails over", async () => {
	// Alchemy, 2026-12-07: Optimism proofs failed with -32000 "Internal error" (drpc served them), and Base
	// proofs near the head with "distance to target block exceeds maximum proof window"
	for (const failure of ["internal error", "proof window"] as const) {
		const broken = server(failure);
		const up = server();
		process.env.RPC_URL_999 = `${broken.url},${up.url}`;
		try {
			expect(await createClient(local, "proof", () => {}).getBlockNumber({ cacheTime: 0 })).toBe(42n);
			expect(up.calls()).toBe(1);
		} finally {
			broken.stop();
			up.stop();
		}
	}
});

test("createClient: a reply with neither a result nor an error fails over (Infura's rate-limited batch)", async () => {
	const malformed = server("malformed");
	const up = server();
	process.env.RPC_URL_999 = `${malformed.url},${up.url}`;
	try {
		expect(await createClient(local, "logs", () => {}).getBlockNumber({ cacheTime: 0 })).toBe(42n);
		expect(malformed.calls()).toBe(1);
		expect(up.calls()).toBe(1);
	} finally {
		malformed.stop();
		up.stop();
	}
});
