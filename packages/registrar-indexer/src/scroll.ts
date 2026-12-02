import { encodeMPTProof, type ScrollCommit, type ScrollDeployment } from "@primary-name-gateway/shared";
import { type BlockTag, encodeAbiParameters, type Hex, type PublicClient, parseAbi } from "viem";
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

export type ScrollSourceConfig = {
	deployment: ScrollDeployment;
	l1: PublicClient;
	l2: InboxL2Reader;
	maxAttempts: number;
	transientRetrySec?: number; // default TRANSIENT_RETRY_SEC
	// a commit is invalid once this many batches behind the newest finalized one (the verifier's maxBatchLag)
	maxBatchLag: number;
	// how far back from the L2's finalized head to look for a batch's last block (default 20,000)
	maxWalkBlocks?: number;
	l1BlockTag?: BlockTag; // default "finalized"
};

export const SCROLL_CHAIN_ABI = parseAbi([
	"function lastFinalizedBatchIndex() view returns (uint256)",
	"function finalizedStateRoots(uint256 batchIndex) view returns (bytes32)",
]);

// Scroll's commits: the newest finalized batch on L1 (ScrollChain finalizes bundles and keeps the
// state root of each bundle's last batch; finalized batches can't be reverted). The root is the
// post-state of the batch's last L2 block, a Merkle-Patricia root: the verifier reads it from L1 by
// batch index (ScrollVerifier), so the commit proof is just that index. L1 doesn't say which L2 block it
// is, so the block whose stateRoot matches is found walking back from the L2's finalized head, which is
// that block when the L2 node has seen the same finalization.
export class ScrollCommitSource implements CommitSource {
	private readonly attempts: Attempts;

	constructor(readonly config: ScrollSourceConfig) {
		this.attempts = new Attempts(config.maxAttempts, config.transientRetrySec ?? TRANSIENT_RETRY_SEC);
	}

	private get blockTag(): BlockTag {
		return this.config.l1BlockTag ?? "finalized";
	}

	async tick(indexer: RegistrarIndexer) {
		const { l1, deployment } = this.config;
		const blockTag = this.blockTag;
		const block = await l1.getBlock({ blockTag });
		const batch = Number(
			await l1.readContract({
				address: deployment.ScrollChain,
				abi: SCROLL_CHAIN_ABI,
				functionName: "lastFinalizedBatchIndex",
				blockNumber: block.number!,
			}),
		);
		this.invalidate(indexer, batch);
		const { db } = indexer;
		if (db.getCommit(batch) || db.isSkipped(batch)) return;
		const stateRoot = await l1.readContract({
			address: deployment.ScrollChain,
			abi: SCROLL_CHAIN_ABI,
			functionName: "finalizedStateRoots",
			args: [BigInt(batch)],
			blockNumber: block.number!,
		});
		try {
			await this.indexBatch(indexer, batch, stateRoot, Number(block.number), Number(block.timestamp));
		} catch (err) {
			if (err instanceof NotFinalizedError || err instanceof SyncError) {
				indexer.log.warn(`batch ${batch}: waiting: ${err.message}`);
				return;
			}
			const f = this.attempts.fail(batch, err);
			if (!f.skip) {
				indexer.log.warn(`batch ${batch}: ${this.attempts.describe(f)}:`, errorMessage(err));
				return;
			}
			indexer.log.error(`batch ${batch}: skipped after ${f.counted} attempts:`, errorMessage(err));
			db.putSkipped(batch, `${stateRoot}: ${errorMessage(err)}`);
		}
	}

	// the L2 block whose post-state is `stateRoot`
	private async findBlock(stateRoot: Hex): Promise<number> {
		const { l2, maxWalkBlocks = 20_000 } = this.config;
		const head = (await l2.finalizedBlock()).number;
		const CHUNK = 10; // Scroll's public RPC refuses large batches
		for (let n = head; n > head - maxWalkBlocks && n >= 0; n -= CHUNK) {
			const numbers = Array.from({ length: Math.min(CHUNK, n + 1) }, (_, i) => n - i);
			const headers = await Promise.all(numbers.map((b) => l2.header(b)));
			const hit = headers.find((h) => h.stateRoot === stateRoot);
			if (hit) return Number(BigInt(hit.number));
		}
		// usually the L2 node hasn't seen this finalization yet: its finalized head is older
		throw new NotFinalizedError(`no L2 block with state root ${stateRoot} at or below the finalized head ${head}`);
	}

	private async indexBatch(
		indexer: RegistrarIndexer,
		batch: number,
		stateRoot: Hex,
		l1Block: number,
		createdAt: number,
	) {
		const { l2 } = this.config;
		const l2Block = await this.findBlock(stateRoot);
		const account = await l2.account(l2Block);
		const commit: Omit<ScrollCommit, "changeSeq"> = {
			id: batch,
			kind: "scroll",
			createdAt,
			l1Block,
			l2Block,
			stateRoot,
			storageHash: account.storageHash,
			status: "valid", // finalized (ZK proven)
			validAt: Math.floor(Date.now() / 1000), // wall-clock: the gateway compares this against its own clock
			commitProof: encodeAbiParameters([{ type: "uint256" }], [BigInt(batch)]),
			accountProof: encodeMPTProof(account.accountProof),
		};
		await indexer.addCommit(commit, account.storageHash);
	}

	// commits the verifier would refuse: too many batches behind the newest finalized one
	private invalidate(indexer: RegistrarIndexer, newest: number) {
		for (const c of indexer.db.getCommits("valid", 1000)) {
			if (c.kind !== "scroll" || newest - c.id <= this.config.maxBatchLag) continue;
			indexer.db.putCommit({ ...c, status: "invalid" });
			indexer.log.warn(`batch ${c.id}: invalid (more than ${this.config.maxBatchLag} batches behind ${newest})`);
		}
	}
}
