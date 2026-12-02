// Offline end-to-end test of Scroll: a mock ScrollChain on anvil holding finalized batches' state roots,
// an in-memory L2 with real headers and Merkle-Patricia state, and the real ScrollCommitSource, indexer,
// gateway, ScrollVerifier and L2ReverseResolver.

import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Foundry } from "@adraffy/blocksmith";
import { serveEZCCIP } from "@adraffy/ezccip/serve";
import { IndexerDB, RegistrarIndexer, ScrollCommitSource, serveIndexer } from "@primary-name-gateway/registrar-indexer";
import { coinTypeFromChainId, PLAIN_LAYOUT, type ScrollDeployment } from "@primary-name-gateway/shared";
import { type Address, createPublicClient, http, type PublicClient, parseAbi } from "viem";
import { createEZCCIP, RegistrarGateway, SqlNodeStore } from "../packages/registrar-gateway/src/index.js";
import { bunSqliteAdapter } from "../packages/registrar-gateway/src/sqlite.js";
import { FakeArbitrumL2 } from "./fake-arbitrum.js";

const CHAIN_ID = 534352;
const MAX_LAG = 3; // the verifier's maxBatchLag
const INDEXER_MAX_LAG = 2;
const REGISTRAR: Address = "0x0000000000D8e504002cC26E3Ec46D81971C1664";
const ADDR: Address = "0x1000000000000000000000000000000000000001";

const RESOLVER_ABI = parseAbi([
	"function verifyName(address addr, bytes proof) view returns (string)",
	"error InvalidBatch(uint256 batchIndex)",
	"error StaleBatch(uint256 batchIndex, uint256 lastFinalizedBatchIndex)",
]);

describe("offline e2e: Scroll", () => {
	let foundry: Foundry;
	let l1: PublicClient;
	let chain: Awaited<ReturnType<Foundry["deploy"]>>;
	let l2: FakeArbitrumL2;
	let db: IndexerDB;
	let indexer: RegistrarIndexer;
	let indexerServer: ReturnType<typeof serveIndexer>;
	let gateway: RegistrarGateway;
	let gatewayDB: Database;
	let ccip: Awaited<ReturnType<typeof serveEZCCIP>>;
	let resolver: Address;
	const logs: string[] = [];

	beforeAll(async () => {
		foundry = await Foundry.launch({ root: `${import.meta.dir}/../packages/contracts`, infoLog: false });
		l1 = createPublicClient({ transport: http(`http://127.0.0.1:${foundry.port}`) });
		chain = await foundry.deploy({ file: "MockScroll", contract: "MockScrollChain" });
		l2 = new FakeArbitrumL2(CHAIN_ID, REGISTRAR, Math.floor(Date.now() / 1000) - 3600);
		const deployment: ScrollDeployment = {
			kind: "scroll",
			l1: { id: 31337, name: "blocksmith", drpcSlug: "", alchemySlug: "" },
			l2: { id: CHAIN_ID, name: "fake", drpcSlug: "", alchemySlug: "" },
			ScrollChain: chain.target as Address,
			L2ReverseRegistrar: REGISTRAR,
			layout: PLAIN_LAYOUT,
			registrarCreatedAtBlock: 0,
		};
		db = new IndexerDB(":memory:");
		indexer = new RegistrarIndexer({
			deployment,
			l2,
			db,
			log: (...a: unknown[]) => logs.push(a.join(" ")),
			source: new ScrollCommitSource({
				deployment,
				l1,
				l2,
				maxAttempts: 1,
				maxBatchLag: INDEXER_MAX_LAG,
				maxWalkBlocks: 100,
				l1BlockTag: "latest", // anvil
			}),
		});
		indexerServer = serveIndexer(indexer, db, 0);
		gatewayDB = new Database(":memory:");
		gateway = new RegistrarGateway(new SqlNodeStore(bunSqliteAdapter(gatewayDB)), {
			indexerURLs: [indexerServer.url.origin],
			keepCommits: 2,
			serveDelaySec: 0,
		});
		ccip = await serveEZCCIP(createEZCCIP(gateway), { log: false });
		const v = await foundry.deploy({ file: "ScrollVerifier", args: [chain.target, MAX_LAG] });
		const r = await foundry.deploy({
			file: "L2ReverseResolver",
			args: [v.target, REGISTRAR, 0, coinTypeFromChainId(CHAIN_ID), [ccip.endpoint]],
		});
		resolver = r.target as Address;
	}, 120_000);

	afterAll(async () => {
		await ccip?.shutdown();
		indexerServer?.stop(true);
		db?.close();
		gatewayDB?.close();
		await foundry?.shutdown();
	});

	// finalize batch `index` ending at L2 block `block` (default: the head)
	async function finalize(index: number, block = l2.head.number) {
		await foundry.confirm(chain.finalize(index, l2.headerOf(block).stateRoot));
	}

	async function sync() {
		await indexer.tick();
		await gateway.sync();
	}

	function verify(id?: number) {
		const { proof } = gateway.proveName(ADDR, id);
		return l1.readContract({ address: resolver, abi: RESOLVER_ABI, functionName: "verifyName", args: [ADDR, proof] });
	}

	test("a finalized batch is served and verifies on L1", async () => {
		l2.setName(ADDR, "first.eth");
		l2.mine();
		await finalize(1);
		await sync();
		expect(db.getCommit(1)).toMatchObject({ kind: "scroll", status: "valid", l2Block: l2.head.number });
		expect(gateway.commits.map((c) => c.id)).toEqual([1]);
		expect(await verify()).toBe("first.eth");
	}, 60_000);

	test("the L2's finalized head behind the batch: waits; ahead of it: walks back", async () => {
		l2.setName(ADDR, "second.eth");
		l2.mine();
		const end = l2.head.number;
		l2.finalized = end - 1; // the L2 node hasn't seen the finalization yet
		await finalize(2, end);
		await sync();
		expect(db.getCommit(2)).toBeUndefined();
		expect(logs.some((l) => l.includes("batch 2: waiting: no L2 block with state root"))).toBeTrue();

		l2.setName(ADDR, "later.eth"); // blocks after the batch, already final on the L2
		l2.mine(5);
		l2.finalized = undefined; // the head
		await sync();
		expect(db.getCommit(2)?.l2Block).toBe(end);
		expect(await verify(2)).toBe("second.eth");
	}, 60_000);

	test("a bundle skips batch indices; stale batches are dropped by the indexer, then refused on L1", async () => {
		const stale = gateway.proveName(ADDR, 2).proof;
		const verifyStale = () =>
			l1.readContract({ address: resolver, abi: RESOLVER_ABI, functionName: "verifyName", args: [ADDR, stale] });
		await finalize(5); // batches 3-5 in one bundle: only 5 has a root
		expect(await verifyStale()).toBe("second.eth"); // 3 behind: within the verifier's MAX_LAG
		await sync();
		expect(gateway.commits.at(-1)?.id).toBe(5);
		expect(await verify(5)).toBe("later.eth");
		expect(db.getCommit(2)?.status).toBe("invalid"); // the indexer drops it sooner (INDEXER_MAX_LAG)
		expect(gateway.commits.map((c) => c.id)).not.toContain(2);
		await finalize(6);
		await expect(verifyStale()).rejects.toThrow(/StaleBatch/); // 4 behind
	}, 60_000);
});
