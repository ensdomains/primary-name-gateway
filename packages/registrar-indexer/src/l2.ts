import {
	type ArbitrumDeployment,
	blocksAtTimestamp,
	type Change,
	type Deployment,
	type InboxDeployment,
	L2_TO_L1_MESSAGE_PASSER,
	type LineaPathProof,
	type OPDeployment,
	REGISTRAR_ABI,
	type RpcBlockHeader,
	type ScrollDeployment,
	toLog,
} from "@primary-name-gateway/shared";
import {
	type Address,
	BlockNotFoundError,
	decodeAbiParameters,
	getAbiItem,
	type Hex,
	numberToHex,
	type PublicClient,
} from "viem";

// a registrar event before it gets a sequence number
export type RegistrarChange = Omit<Change, "seq">;

export type L2BlockRef = { number: number; timestamp: number };

// What the indexer needs from any L2: the registrar's events (see docs/registrar.md).
export interface ChangeReader {
	// events in [fromBlock, toBlock'] for some toBlock' <= toBlock, in chain order
	getChanges(fromBlock: number, toBlock: number): Promise<{ changes: RegistrarChange[]; toBlock: number }>;
	// the L2's finalized head, if events above it could still reorg (the indexer never syncs past it)
	finalizedBlock?(): Promise<L2BlockRef>;
}

// what an OP output root commits to (and the registrar account under it)
export type BlockWitness = {
	stateRoot: Hex;
	blockHash: Hex;
	messagePasserStorageRoot: Hex;
	accountProof: Hex[]; // registrar account
	storageHash: Hex; // registrar storage root
};

export interface OPL2Reader extends ChangeReader {
	finalizedBlock(): Promise<L2BlockRef>;
	// L2 block with this timestamp (super roots are keyed by timestamp)
	blockAtTimestamp(timestamp: bigint): Promise<number>;
	// must be called while the L2 still has state for `block` (soon after the commit is proposed)
	getBlockWitness(block: number): Promise<BlockWitness>;
}

export interface InboxL2Reader extends ChangeReader {
	finalizedBlock(): Promise<L2BlockRef>;
	// a block's header fields, by number or hash
	header(block: number | Hex): Promise<RpcBlockHeader>;
	// the registrar's account at `block`
	account(block: number): Promise<{ accountProof: Hex[]; storageHash: Hex }>;
}

export interface LineaL2Reader extends ChangeReader {
	// linea_getProof(registrar, [], block).accountProof: only available for recent finalized blocks
	getAccountProof(block: number): Promise<LineaPathProof>;
}

const NAME_CHANGED = getAbiItem({ abi: REGISTRAR_ABI, name: "NameForAddrChanged" });
const OWNERSHIP_TRANSFERRED = getAbiItem({ abi: REGISTRAR_ABI, name: "OwnershipTransferred" });

// Logs per eth_getLogs to aim for: drpc answers up to about 15,000 of the registrar's logs (20,000 is
// refused), and a refused range can take half a minute. On Base, density ranges from 0.001 to over 3
// logs per block, so each range is sized from the last one's density.
const TARGET_LOGS = 5000;

// A rate limit (HTTP 429, Infura's "Too Many Requests"), or viem choking on a reply without a result
// (a throttled provider's answer): the same range again later, not a smaller one.
export function isRateLimited(err: unknown): boolean {
	if (err instanceof TypeError) return true;
	for (let e = err as { status?: number; message?: string; cause?: unknown } | undefined; e; e = e.cause as typeof e) {
		if (e.status === 429 || /too many requests|rate limit/i.test(e.message ?? "")) return true;
	}
	return false;
}

export class RPCChangeReader implements ChangeReader {
	private logStep: number;
	private maxLogStep: number;
	rateLimitWaitMs = 2000; // the first wait; doubles, 5 times, then the tick fails
	constructor(
		readonly deployment: Deployment,
		readonly logsClient: PublicClient, // eth_getLogs (large ranges)
		readonly log?: (...args: unknown[]) => void,
	) {
		this.maxLogStep = deployment.l2.logStep ?? 10000;
		// start small (the density is unknown) and double while sparse
		this.logStep = Math.min(this.maxLogStep, TARGET_LOGS);
	}

	get registrar(): Address {
		return this.deployment.L2ReverseRegistrar;
	}

	async getChanges(fromBlock: number, toBlock: number) {
		const events =
			this.deployment.layout.ownerSlot === undefined ? [NAME_CHANGED] : [NAME_CHANGED, OWNERSHIP_TRANSFERRED];
		for (let waits = 0; ; ) {
			const end = Math.min(toBlock, fromBlock + this.logStep - 1);
			const t0 = Date.now();
			try {
				const logs = await this.logsClient.getLogs({
					address: this.registrar,
					events,
					fromBlock: BigInt(fromBlock),
					toBlock: BigInt(end),
					strict: true,
				});
				logs.sort((a, b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex);
				const changes = logs.map((log): RegistrarChange => {
					const at = { block: Number(log.blockNumber), logIndex: log.logIndex };
					if (log.eventName === "OwnershipTransferred") {
						return { ...at, kind: "owner", addr: log.args.newOwner, name: "0x" };
					}
					// raw bytes: names are not necessarily valid UTF-8
					const [name] = decodeAbiParameters([{ type: "bytes" }], log.data);
					return { ...at, kind: "name", addr: log.args.addr, name };
				});
				// the next range: TARGET_LOGS at this one's density, at most double (density can jump)
				const fit = logs.length ? Math.floor(((end - fromBlock + 1) * TARGET_LOGS) / logs.length) : Infinity;
				this.logStep = Math.max(1, Math.min(this.maxLogStep, 2 * this.logStep, fit));
				return { changes, toBlock: end };
			} catch (err) {
				if (isRateLimited(err)) {
					if (waits === 5) throw err;
					const ms = this.rateLimitWaitMs * 2 ** waits++;
					toLog(this.log).warn(
						`getLogs rate limited: retrying the same ${end - fromBlock + 1} blocks in ${ms / 1000}s`,
					);
					await new Promise((resolve) => setTimeout(resolve, ms));
					continue;
				}
				// range too large or too many results (providers cap results, eg. drpc at 20000): shrink and retry.
				// By 8: a refusal is slow, and a jump into a dense stretch can be 1000x; the next success resizes.
				if (this.logStep <= 1) throw err;
				// a fixed range limit (eg. infura: "exceeds limit of 10000"): never grow past it
				const limit = /limit of (\d+)|only (\d+) are allowed/.exec(String(err instanceof Error ? err.message : err));
				if (limit) this.maxLogStep = Math.max(1, Math.min(this.maxLogStep, Number(limit[1] ?? limit[2])));
				this.logStep = Math.max(1, Math.min(this.logStep >> 3, this.maxLogStep));
				const why = String(err instanceof Error ? err.message : err)
					.split("\n")[0]
					.replace(/https?:\/\/\S+/g, "<rpc>");
				const sec = Math.round((Date.now() - t0) / 1000);
				toLog(this.log).warn(
					`getLogs over ${end - fromBlock + 1} blocks failed after ${sec}s (${why}): step = ${this.logStep}`,
				);
			}
		}
	}
}

export class RPCOPReader extends RPCChangeReader implements OPL2Reader {
	constructor(
		override readonly deployment: OPDeployment,
		logsClient: PublicClient,
		readonly proofClient: PublicClient, // eth_getProof at historical blocks (archive)
		log?: (...args: unknown[]) => void,
	) {
		super(deployment, logsClient, log);
	}

	async finalizedBlock(): Promise<L2BlockRef> {
		const b = await retryNotFound(() => this.logsClient.getBlock({ blockTag: "finalized" }));
		return { number: Number(b.number), timestamp: Number(b.timestamp) };
	}

	async blockAtTimestamp(timestamp: bigint): Promise<number> {
		const ts = Number(timestamp);
		const range = blocksAtTimestamp(this.deployment.l2Blocks, ts);
		if (!range) throw new Error(`no L2 block at timestamp ${ts}`);
		// a super root names one block per timestamp: several (blocks under a second apart) is ambiguous
		if (range[0] !== range[1]) throw new Error(`L2 blocks ${range[0]} to ${range[1]} all have timestamp ${ts}`);
		const n = range[0];
		const block = await this.logsClient.getBlock({ blockNumber: BigInt(n) }); // checks the schedule
		if (Number(block.timestamp) !== ts) {
			throw new Error(`no L2 block at timestamp ${ts} (block ${n} has ${block.timestamp})`);
		}
		return n;
	}

	async getBlockWitness(block: number): Promise<BlockWitness> {
		const blockNumber = BigInt(block);
		const [b, messagePasser, registrar] = await Promise.all([
			this.proofClient.getBlock({ blockNumber }),
			this.proofClient.getProof({ address: L2_TO_L1_MESSAGE_PASSER, storageKeys: [], blockNumber }),
			this.proofClient.getProof({ address: this.registrar, storageKeys: [], blockNumber }),
		]);
		return {
			stateRoot: b.stateRoot,
			blockHash: b.hash,
			messagePasserStorageRoot: messagePasser.storageHash,
			accountProof: registrar.accountProof,
			storageHash: registrar.storageHash,
		};
	}
}

type LineaGetProof = {
	Method: "linea_getProof";
	Parameters: [Address, Hex[], Hex];
	ReturnType: { accountProof: LineaPathProof };
};

export class RPCLineaReader extends RPCChangeReader implements LineaL2Reader {
	constructor(
		deployment: Deployment,
		logsClient: PublicClient,
		readonly proofClient: PublicClient, // linea_getProof (Shomei)
		log?: (...args: unknown[]) => void,
	) {
		super(deployment, logsClient, log);
	}

	async getAccountProof(block: number): Promise<LineaPathProof> {
		const { accountProof } = await this.proofClient.request<LineaGetProof>({
			method: "linea_getProof",
			params: [this.registrar, [], numberToHex(block)],
		});
		return accountProof;
	}
}

// headers by number or hash, account proofs and the finalized head: the batch inbox and Arbitrum
export class RPCInboxReader extends RPCChangeReader implements InboxL2Reader {
	constructor(
		override readonly deployment: InboxDeployment | ArbitrumDeployment | ScrollDeployment,
		logsClient: PublicClient,
		readonly proofClient: PublicClient, // eth_getProof
		log?: (...args: unknown[]) => void,
	) {
		super(deployment, logsClient, log);
	}

	async finalizedBlock(): Promise<L2BlockRef> {
		const b = await retryNotFound(() => this.logsClient.getBlock({ blockTag: "finalized" }));
		return { number: Number(b.number), timestamp: Number(b.timestamp) };
	}

	async header(block: number | Hex): Promise<RpcBlockHeader> {
		const byHash = typeof block === "string";
		const h = (await this.proofClient.request({
			method: byHash ? "eth_getBlockByHash" : "eth_getBlockByNumber",
			params: [byHash ? block : numberToHex(block), false],
		} as never)) as RpcBlockHeader | null;
		if (!h) throw new Error(`no L2 block ${block}`);
		return h;
	}

	async account(block: number): Promise<{ accountProof: Hex[]; storageHash: Hex }> {
		const { accountProof, storageHash } = await this.proofClient.getProof({
			address: this.registrar,
			storageKeys: [],
			blockNumber: BigInt(block),
		});
		return { accountProof, storageHash };
	}
}

// Some providers (Infura, public RPCs) answer eth_getBlockByNumber with null now and then, for a block
// that exists: viem's BlockNotFoundError. Ask again before failing.
const NOT_FOUND_ATTEMPTS = 4; // in all, waiting 0.5 s, 1 s, then 1.5 s between them

export async function retryNotFound<T>(get: () => Promise<T>): Promise<T> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await get();
		} catch (err) {
			if (!(err instanceof BlockNotFoundError) || attempt === NOT_FOUND_ATTEMPTS) throw err;
			await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
		}
	}
}
