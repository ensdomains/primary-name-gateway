import {
	type ArbitrumCommit,
	type ArbitrumDeployment,
	ASSERTION_CONFIRMED,
	ASSERTION_PENDING,
	assertionHash,
	assertionStateHash,
	BOLD_ROLLUP_ABI,
	decodeArbitrumCommitProof,
	encodeArbitrumCommitProof,
	encodeBlockHeader,
	encodeMPTProof,
	MACHINE_FINISHED,
} from "@primary-name-gateway/shared";
import { type BlockTag, getAbiItem, type Hex, type PublicClient } from "viem";
import {
	Attempts,
	type CommitSource,
	errorMessage,
	NotFinalizedError,
	type RegistrarIndexer,
	SyncError,
	TRANSIENT_RETRY_SEC,
} from "./indexer.js";
import type { InboxL2Reader } from "./l2.js";

export type ArbitrumSourceConfig = {
	deployment: ArbitrumDeployment;
	l1: PublicClient;
	l2: InboxL2Reader; // headers by hash, account proofs, the finalized head
	// L1 blocks back on first start (default: the confirm period and a day, so some are confirmed)
	lookbackBlocks?: number;
	// accept unchallenged pending assertions this many L1 blocks old: must equal the verifier's minAgeL1Blocks
	// (default 0: confirmed assertions only)
	minAgeL1Blocks?: number;
	maxAttempts: number;
	transientRetrySec?: number; // default TRANSIENT_RETRY_SEC
	logStep?: number; // L1 eth_getLogs range (default 10,000: Infura's limit)
	l1BlockTag?: BlockTag; // L1 state to trust (default "finalized": assertions and statuses can't reorg)
};

const CURSOR = "arbitrumNextL1Block";
const ASSERTION_CREATED = getAbiItem({ abi: BOLD_ROLLUP_ABI, name: "AssertionCreated" });

type Node = { secondChildBlock: bigint; status: number };

// Commits from Arbitrum's BoLD rollup (ArbitrumVerifier, docs/chains/arbitrum.md): every finished assertion
// names an L2 block (its after state's block hash). It is valid once confirmed (about 6.4 days), or
// with minAgeL1Blocks, once it is that old and nothing on its way from the last confirmed assertion has
// a rival. A confirmed assertion's proof is one link from its parent; an early one's starts at the
// last confirmed ancestor, so its proof is rebuilt when it becomes valid.
//
// Assertions are read from finalized L1 only, and their L2 blocks must be at or below the L2's
// finalized head (addCommit), so nothing stored can reorg.
export class ArbitrumCommitSource implements CommitSource {
	private readonly attempts: Attempts;
	private confirmPeriod: number | undefined;

	constructor(readonly config: ArbitrumSourceConfig) {
		this.attempts = new Attempts(config.maxAttempts, config.transientRetrySec ?? TRANSIENT_RETRY_SEC);
	}

	status() {
		return { minAgeL1Blocks: this.config.minAgeL1Blocks ?? 0 };
	}

	async tick(indexer: RegistrarIndexer) {
		this.applyMinAge(indexer);
		const head = Number((await this.config.l1.getBlock({ blockTag: this.config.l1BlockTag ?? "finalized" })).number);
		await this.discover(indexer, head);
		await this.refreshStatuses(indexer, head);
	}

	// Which assertions are valid depends on minAgeL1Blocks. When it changes, valid ones go back to pending
	// and are checked again under the new rule (as OPCommitSource does for minAgeSec).
	private applyMinAge(indexer: RegistrarIndexer) {
		const { db } = indexer;
		const minAge = String(this.config.minAgeL1Blocks ?? 0);
		const prev = db.getState("minAgeL1Blocks");
		if (prev === minAge) return;
		if (prev !== undefined) {
			const valid = db.getCommits("valid", Number.MAX_SAFE_INTEGER);
			db.db.transaction(() => {
				for (const c of valid) db.putCommit({ ...c, status: "pending", validAt: undefined });
			})();
			indexer.log.warn(
				`minAgeL1Blocks changed from ${prev} to ${minAge}: checking ${valid.length} valid assertions again`,
			);
		}
		db.setState("minAgeL1Blocks", minAge);
	}

	private async getConfirmPeriod(): Promise<number> {
		this.confirmPeriod ??= Number(
			await retry(() =>
				this.config.l1.readContract({
					address: this.config.deployment.Rollup,
					abi: BOLD_ROLLUP_ABI,
					functionName: "confirmPeriodBlocks",
				}),
			),
		);
		return this.confirmPeriod;
	}

	// new assertions, in order, from the cursor to the finalized L1 head
	private async discover(indexer: RegistrarIndexer, head: number) {
		const { l1, deployment, logStep = 10_000 } = this.config;
		const { db } = indexer;
		const lookback = this.config.lookbackBlocks ?? (await this.getConfirmPeriod()) + 7200;
		let next = Number(db.getState(CURSOR) ?? -1);
		// on first start, and after downtime: older assertions can't be served
		if (next < Math.max(0, head - lookback)) {
			next = Math.max(0, head - lookback);
			db.setState(CURSOR, next);
			indexer.log(`starting at L1 block ${next} (${lookback} blocks of assertions)`);
		}
		while (next <= head) {
			const to = Math.min(head, next + logStep - 1);
			const logs = await retry(() =>
				l1.getLogs({
					address: deployment.Rollup,
					event: ASSERTION_CREATED,
					fromBlock: BigInt(next),
					toBlock: BigInt(to),
				}),
			);
			for (const log of logs) {
				const id = Number(log.blockNumber) * 10000 + log.logIndex;
				if (db.getCommit(id) || db.isSkipped(id)) continue;
				if ((await this.tryAssertion(indexer, id, log)) === "retry") {
					db.setState(CURSOR, Number(log.blockNumber)); // in order: this one first, next tick
					return;
				}
			}
			next = to + 1;
			db.setState(CURSOR, next);
		}
	}

	private async tryAssertion(
		indexer: RegistrarIndexer,
		id: number,
		log: Awaited<ReturnType<PublicClient["getLogs"]>>[number] & {
			args: Partial<{
				assertionHash: Hex;
				parentAssertionHash: Hex;
				assertion: { afterState: Parameters<typeof assertionStateHash>[0] };
				afterInboxBatchAcc: Hex;
			}>;
		},
	): Promise<"done" | "retry"> {
		const { l1, l2 } = this.config;
		const { assertionHash, parentAssertionHash, assertion, afterInboxBatchAcc } = log.args;
		if (!assertionHash || !parentAssertionHash || !assertion || !afterInboxBatchAcc) return "done";
		const afterState = assertion.afterState;
		if (afterState.machineStatus !== MACHINE_FINISHED) {
			indexer.db.putSkipped(id, `${assertionHash}: machine not finished`);
			return "done";
		}
		try {
			const header = await l2.header(afterState.globalState.bytes32Vals[0]);
			const l2Block = Number(BigInt(header.number));
			const [account, block] = await Promise.all([l2.account(l2Block), l1.getBlock({ blockNumber: log.blockNumber! })]);
			const afterStateHash = assertionStateHash(afterState);
			const commit: Omit<ArbitrumCommit, "changeSeq"> = {
				id,
				kind: "arbitrum",
				createdAt: Number(block.timestamp),
				l2Block,
				storageHash: account.storageHash,
				status: "pending",
				assertionHash,
				parentAssertionHash,
				afterStateHash,
				afterInboxBatchAcc,
				l1Block: Number(log.blockNumber),
				// one link from its parent: valid as soon as it's confirmed (the parent is too, by then)
				commitProof: encodeArbitrumCommitProof({
					anchor: parentAssertionHash,
					chain: [afterStateHash, afterInboxBatchAcc],
					afterState,
					l2Header: encodeBlockHeader(header),
				}),
				accountProof: encodeMPTProof(account.accountProof),
			};
			await indexer.addCommit(commit, account.storageHash);
			return "done";
		} catch (err) {
			if (err instanceof NotFinalizedError || err instanceof SyncError) {
				indexer.log.warn(`assertion ${id}: waiting: ${err.message}`);
				return "retry";
			}
			const f = this.attempts.fail(id, err);
			if (!f.skip) {
				indexer.log.warn(`assertion ${id}: ${this.attempts.describe(f)}:`, errorMessage(err));
				return "retry";
			}
			indexer.log.error(`assertion ${id}: skipped after ${f.counted} attempts:`, errorMessage(err));
			indexer.db.putSkipped(id, `${assertionHash}: ${errorMessage(err)}`);
			return "done";
		}
	}

	private async refreshStatuses(indexer: RegistrarIndexer, head: number) {
		const { minAgeL1Blocks = 0 } = this.config;
		const { db } = indexer;
		const all = db.getCommits(undefined, 100_000) as ArbitrumCommit[];
		const byHash = new Map(all.map((c) => [c.assertionHash, c]));
		// What might change: confirmed-only, the pending assertions a confirm period old. With
		// minAgeL1Blocks, the pending ones that old and the valid unconfirmed ones, with every link back.
		const period = await this.getConfirmPeriod();
		const due = all.filter(
			(c) =>
				(c.status === "pending" && c.l1Block + (minAgeL1Blocks || period) <= head) ||
				(minAgeL1Blocks > 0 && c.status === "valid"),
		);
		if (!due.length) return;
		// the rollup's view on finalized L1
		const hashes = minAgeL1Blocks
			? [...new Set(all.flatMap((c) => [c.assertionHash, c.parentAssertionHash]))]
			: due.map((c) => c.assertionHash);
		const nodes = await this.readNodes(hashes, this.config.l1BlockTag ?? "finalized");
		// From the last confirmed ancestor to `c`, if every pending link's parent has no rival.
		const chainOf = (c: ArbitrumCommit): { anchor: Hex; chain: Hex[] } | undefined => {
			const chain: Hex[] = [];
			for (let cur: ArbitrumCommit | undefined = c; cur; cur = byHash.get(cur.parentAssertionHash)) {
				chain.unshift(cur.afterStateHash, cur.afterInboxBatchAcc);
				const parent = nodes.get(cur.parentAssertionHash);
				if (!parent) return; // unknown
				if (parent.secondChildBlock !== 0n) return; // challenged
				if (parent.status === ASSERTION_CONFIRMED) return { anchor: cur.parentAssertionHash, chain };
			}
		};
		const now = Math.floor(Date.now() / 1000); // wall-clock: the gateway compares validAt with its own clock
		for (const c of due) {
			const node = nodes.get(c.assertionHash);
			if (!node) continue;
			const confirmed = node.status === ASSERTION_CONFIRMED;
			if (c.status === "pending") {
				if (confirmed) {
					db.putCommit({ ...c, status: "valid", validAt: now });
					indexer.log.ok(`assertion ${c.id}: valid, confirmed (L2 block ${c.l2Block})`);
				} else if (minAgeL1Blocks && node.status === ASSERTION_PENDING && c.l1Block + minAgeL1Blocks <= head) {
					const link = chainOf(c);
					if (!link) continue;
					const { afterState, l2Header } = decodeArbitrumCommitProof(c.commitProof);
					const commitProof = encodeArbitrumCommitProof({ ...link, afterState, l2Header });
					db.putCommit({ ...c, status: "valid", validAt: now, commitProof });
					indexer.log.ok(`assertion ${c.id}: valid, unchallenged ${link.chain.length / 2} links from a confirmed one`);
				}
			}
		}
		// Accepted early: walk each proof's chain on latest L1, as the verifier does, so a rival is seen
		// within a tick rather than after L1 finality (validity itself is only judged on finalized L1).
		const early = due.filter((c) => c.status === "valid" && nodes.get(c.assertionHash)?.status !== ASSERTION_CONFIRMED);
		if (!early.length) return;
		const links = new Map(early.map((c) => [c.id, proofLinks(c)]));
		const latest = await this.readNodes([...new Set([...links.values()].flat())], "latest");
		for (const c of early) {
			if (chainAccepted(links.get(c.id)!, latest)) continue;
			db.putCommit({ ...c, status: "invalid" });
			indexer.log.error(`assertion ${c.id}: invalid (challenged before confirmation)`);
		}
	}

	// the rollup's view of these assertions, in batches of 25 (Infura answers part of a large batch with nothing)
	private async readNodes(hashes: Hex[], blockTag: BlockTag): Promise<Map<Hex, Node>> {
		const { l1, deployment } = this.config;
		const nodes = new Map<Hex, Node>();
		for (let i = 0; i < hashes.length; i += 25) {
			const batch = hashes.slice(i, i + 25);
			const got = await retry(() =>
				Promise.all(
					batch.map((h) =>
						l1.readContract({
							address: deployment.Rollup,
							abi: BOLD_ROLLUP_ABI,
							functionName: "getAssertion",
							args: [h],
							blockTag,
						}),
					),
				),
			);
			for (const [j, h] of batch.entries()) nodes.set(h, got[j]);
		}
		return nodes;
	}
}

// the assertions a commit's proof walks: its anchor, then each link's
function proofLinks(c: ArbitrumCommit): Hex[] {
	const { anchor, chain } = decodeArbitrumCommitProof(c.commitProof);
	const hashes = [anchor];
	for (let i = 0; i < chain.length; i += 2)
		hashes.push(assertionHash(hashes[hashes.length - 1], chain[i], chain[i + 1]));
	return hashes;
}

// ArbitrumVerifier._verifyChain with minAgeL1Blocks: a confirmed anchor, then each link confirmed, or
// pending with a parent that has no rival child
function chainAccepted(hashes: Hex[], nodes: Map<Hex, Node>): boolean {
	if (nodes.get(hashes[0])?.status !== ASSERTION_CONFIRMED) return false;
	for (let i = 1; i < hashes.length; i++) {
		const node = nodes.get(hashes[i]);
		if (node?.status === ASSERTION_CONFIRMED) continue;
		if (node?.status !== ASSERTION_PENDING || nodes.get(hashes[i - 1])?.secondChildBlock !== 0n) return false;
	}
	return true;
}

// Infura sometimes answers eth_getLogs with nothing: ask again before failing the tick
async function retry<T>(f: () => Promise<T>): Promise<T> {
	for (let i = 1; ; i++) {
		try {
			return await f();
		} catch (err) {
			if (i === 4) throw err;
			await new Promise((resolve) => setTimeout(resolve, 500 * i));
		}
	}
}
