// GET /health: what makes the indexer and the gateway unhealthy (503) or only worth a warning.

import { expect, test } from "bun:test";
import { gatewayHealth, MemoryNodeStore, RegistrarGateway } from "@primary-name-gateway/registrar-gateway";
import { Attempts, IndexerDB, RegistrarIndexer } from "@primary-name-gateway/registrar-indexer";
import { ago, type Commit, healthResponse, SCROLL_MAINNET, staleCommit } from "@primary-name-gateway/shared";
import { HttpRequestError } from "viem";

const H = 3600;

test("ago", () => {
	expect(ago(45)).toBe("45 s");
	expect(ago(12 * 60 + 5)).toBe("12 min");
	expect(ago(3 * H + 5 * 60)).toBe("3 h 5 min");
	expect(ago(3 * H)).toBe("3 h");
	expect(ago(52 * H)).toBe("2 d 4 h");
});

test("staleCommit: counted from the newer of the commit and the start", () => {
	expect(staleCommit(1000, 0, H, 1000 + H)).toBeUndefined();
	expect(staleCommit(1000, 0, H, 1001 + H)).toBe("no new valid commit in 1 h (limit 1 h)");
	// restarted with an old commit: it has the limit from its start to find a new one
	expect(staleCommit(1000, 50_000, H, 50_000 + H)).toBeUndefined();
	expect(staleCommit(undefined, 0, H, 2 * H)).toBe("no valid commit in the 2 h since starting (limit 1 h)");
});

test("healthResponse: 503 with problems, 200 with warnings only", async () => {
	expect(healthResponse({ ok: false, problems: ["x"], warnings: [] }).status).toBe(503);
	const ok = healthResponse({ ok: true, problems: [], warnings: ["y"] });
	expect(ok.status).toBe(200);
	expect(await ok.json()).toEqual({ ok: true, problems: [], warnings: ["y"] });
});

function scrollCommit(id: number, validAt: number): Commit {
	return {
		kind: "scroll",
		id,
		l2Block: id,
		status: "valid",
		validAt,
		changeSeq: 0,
		storageHash: "0x",
		l1Block: 1,
		stateRoot: "0x",
	} as unknown as Commit;
}

function makeIndexer() {
	const db = new IndexerDB(":memory:");
	const attempts = new Attempts(5, 6 * H);
	let fail: Error | undefined;
	const indexer = new RegistrarIndexer({
		deployment: SCROLL_MAINNET,
		db,
		l2: { getChanges: async (_from, to) => ({ changes: [], toBlock: to }) },
		source: {
			attempts,
			tick: async () => {
				if (fail) throw fail;
			},
		},
		log: Object.assign(() => {}, { ok() {}, warn() {}, error() {} }),
	});
	return { indexer, db, attempts, failTicks: (err?: Error) => (fail = err) };
}

test("indexer: overdue commits are a problem (Scroll: 6 h)", () => {
	const { indexer, db } = makeIndexer();
	const t0 = indexer.startedAt;
	expect(indexer.health(t0 + 60)).toEqual({ ok: true, problems: [], warnings: [] });
	expect(indexer.health(t0 + 7 * H).problems).toEqual(["no valid commit in the 7 h since starting (limit 6 h)"]);
	db.putCommit(scrollCommit(10, t0 + 7 * H));
	expect(indexer.health(t0 + 8 * H).ok).toBeTrue();
	expect(indexer.health(t0 + 14 * H).problems).toEqual(["no new valid commit in 7 h (limit 6 h)"]);
});

test("indexer: ticks failing in a row are a problem", async () => {
	const { indexer, failTicks } = makeIndexer();
	failTicks(new Error("L1 down"));
	for (let i = 0; i < 3; i++) await expect(indexer.tick()).rejects.toThrow("L1 down");
	expect(indexer.health(indexer.startedAt).problems).toEqual(["the last 3 ticks failed: Error: L1 down"]);
	failTicks();
	await indexer.tick();
	expect(indexer.health(indexer.startedAt).ok).toBeTrue();
});

test("indexer: a failing commit warns, then after 30 min is a problem; a skip warns for a day", () => {
	const { indexer, db, attempts } = makeIndexer();
	const t0 = indexer.startedAt;
	attempts.fail(7, new HttpRequestError({ url: "https://rpc.example", status: 503 }), t0 * 1000);
	let h = indexer.health(t0 + 60);
	expect(h.ok).toBeTrue();
	expect(h.warnings).toHaveLength(1);
	expect(h.warnings[0]).toStartWith("batch 7 failing for 1 min: HTTP request failed"); // transient: no attempts used
	h = indexer.health(t0 + 31 * 60);
	expect(h.problems).toHaveLength(1);
	expect(h.problems[0]).toStartWith("batch 7 failing for 31 min: ");
	// counted attempts are shown
	attempts.fail(8, new Error("storage hash mismatch"), t0 * 1000);
	expect(indexer.health(t0).warnings).toContain(
		"batch 8 failing for 0 s, 1 of 5 attempts used: Error: storage hash mismatch",
	);
	// skipped: no longer failing, a warning for a day
	db.putSkipped(7, "gave up", t0);
	db.putSkipped(8, "gave up too", t0 + 1);
	h = indexer.health(t0 + 60);
	expect(h).toEqual({
		ok: true,
		problems: [],
		warnings: ["2 batches skipped in the last 24 h (newest: 8: gave up too)"],
	});
	expect(indexer.health(t0 + 25 * H).warnings).toEqual([]);
});

test("gateway: no commit, no sync, an overdue commit", () => {
	const store = new MemoryNodeStore();
	const gateway = new RegistrarGateway(store, { indexerURLs: ["http://localhost:1"], keepCommits: 2 });
	const t0 = 1_000_000;
	expect(gatewayHealth(gateway, t0, {}, t0).problems).toEqual(["no commit to serve yet"]);
	expect(gatewayHealth(gateway, t0, {}, t0 + 11 * 60).problems).toEqual([
		"no successful sync in the 11 min since starting",
		"no commit to serve yet",
	]);
	// holding a commit (as a sync leaves it), synced a minute ago
	store.setMeta("info", JSON.stringify({ kind: "scroll" }));
	store.setMeta("held", JSON.stringify([scrollCommit(10, t0)]));
	gateway.lastOkSync = t0 + 5 * H;
	expect(gatewayHealth(gateway, t0, {}, t0 + 5 * H + 60).ok).toBeTrue();
	expect(gatewayHealth(gateway, t0, {}, t0 + 7 * H).problems).toEqual([
		"no successful sync in 2 h",
		"serving commit 10: no new valid commit in 7 h (limit 6 h)",
	]);
	expect(gatewayHealth(gateway, t0, { maxCommitAgeSec: 8 * H, maxSyncAgeSec: 3 * H }, t0 + 7 * H).ok).toBeTrue();
});
