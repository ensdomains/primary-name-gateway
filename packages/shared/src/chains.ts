import { type Address, createPublicClient, fallback, http, type PublicClient, type Transport } from "viem";
import { isRefusedByProvider, isTransient, retry, TransientError } from "./errors.js";
import { errorLine } from "./log.js";
import { OWNABLE_LAYOUT, PLAIN_LAYOUT, type RegistrarLayout } from "./registrar.js";

export type ChainInfo = {
	id: number;
	name: string;
	drpcSlug: string;
	alchemySlug: string;
	infuraSlug?: string;
	publicRPC?: string; // keyless: what "public" returns, and the last resort for the other purposes
	publicFallback?: false; // the public RPC is too limited to be that last resort: only "public" uses it
	wideLogsRPC?: string; // a public endpoint with wide eth_getLogs, preferred for "logs" over keyed providers
	logStep?: number; // eth_getLogs block range
};

// an L1: also has a consensus layer, whose beacon API serves blobs (the batch inbox reads them)
export type L1ChainInfo = ChainInfo & {
	publicBeacon?: string;
};

export const MAINNET: L1ChainInfo = {
	id: 1,
	name: "mainnet",
	drpcSlug: "ethereum",
	alchemySlug: "eth-mainnet",
	infuraSlug: "mainnet",
	publicRPC: "https://ethereum-rpc.publicnode.com",
	publicBeacon: "https://ethereum-beacon-api.publicnode.com",
};

export const OPTIMISM: ChainInfo = {
	id: 10,
	name: "optimism",
	drpcSlug: "optimism",
	alchemySlug: "opt-mainnet",
	infuraSlug: "optimism-mainnet",
	publicRPC: "https://mainnet.optimism.io",
	logStep: 500000, // the widest range; each range is sized from the last one's log density
};

export const BASE: ChainInfo = {
	id: 8453,
	name: "base",
	drpcSlug: "base",
	alchemySlug: "base-mainnet",
	infuraSlug: "base-mainnet",
	publicRPC: "https://mainnet.base.org",
	publicFallback: false, // rate limits eth_getLogs: the indexer needs a key
	logStep: 500000,
};

export const CELO: ChainInfo = {
	id: 42220,
	name: "celo",
	drpcSlug: "celo",
	alchemySlug: "celo-mainnet", // archive proofs, but eth_getLogs fails over any range
	infuraSlug: "celo-mainnet", // eth_getLogs up to 10000 blocks, proofs only near the head
	publicRPC: "https://forno.celo.org", // archive proofs, eth_getLogs up to 5000 blocks
	logStep: 5000,
};

export const INK: ChainInfo = {
	id: 57073,
	name: "ink",
	drpcSlug: "ink",
	alchemySlug: "ink-mainnet", // archive proofs; free plan: eth_getLogs over 10 blocks (no Infura)
	publicRPC: "https://rpc-gel.inkonchain.com", // archive proofs (8+ days back), eth_getLogs up to 1000 blocks
	logStep: 1000,
};

export const LINEA: ChainInfo = {
	id: 59144,
	name: "linea",
	drpcSlug: "linea",
	alchemySlug: "linea-mainnet",
	infuraSlug: "linea-mainnet",
	publicRPC: "https://rpc.linea.build",
	logStep: 500000,
};

export const ARBITRUM: ChainInfo = {
	id: 42161,
	name: "arbitrum",
	drpcSlug: "arbitrum",
	alchemySlug: "arb-mainnet",
	infuraSlug: "arbitrum-mainnet",
	publicRPC: "https://arb1.arbitrum.io/rpc",
	// eth_getLogs over 10M blocks (Infura: 10k, drpc free: 100): the registrar's history is 177M blocks
	wideLogsRPC: "https://arb1.arbitrum.io/rpc",
	logStep: 10_000_000,
};

// ENS's L2ReverseRegistrar: the same address on every chain it's deployed on (docs/registrar.md)
export const ENS_L2_REVERSE_REGISTRAR: Address = "0x0000000000D8e504002cC26E3Ec46D81971C1664";

export const ROBINHOOD: ChainInfo = {
	id: 4663,
	name: "robinhood",
	drpcSlug: "robinhood",
	alchemySlug: "robinhood-mainnet",
	infuraSlug: "robinhood-mainnet",
	publicRPC: "https://rpc.mainnet.chain.robinhood.com",
	publicFallback: false, // eth_getProof only ~100 blocks back: the indexer needs a key
	// eth_getLogs over up to 10,000,000 blocks
	wideLogsRPC: "https://rpc.mainnet.chain.robinhood.com",
	logStep: 10_000_000,
};

export const SCROLL: ChainInfo = {
	id: 534352,
	name: "scroll",
	drpcSlug: "scroll",
	alchemySlug: "scroll-mainnet", // archive proofs, but eth_getLogs fails over any range
	infuraSlug: "scroll-mainnet", // eth_getLogs up to 10000 blocks, proofs only near the head
	publicRPC: "https://rpc.scroll.io", // archive proofs; batches of at most ~10 requests
	// eth_getLogs over the registrar's whole history (25M blocks) in one request
	wideLogsRPC: "https://rpc.scroll.io",
	logStep: 10_000_000,
};

type DeploymentBase = {
	l1: L1ChainInfo;
	l2: ChainInfo;
	L2ReverseRegistrar: Address;
	layout: RegistrarLayout; // see docs/registrar.md
	registrarCreatedAtBlock: number; // first L2 block to scan for events
};

// An OP Stack L2's block times, as segments: from `block` (whose timestamp is `timestamp`, in whole
// seconds) one block every `ms`, up to the next segment. Header timestamps stay in whole seconds, so
// with blocks under a second apart several blocks share one (Base since Denim: 5 per second).
export type BlockSchedule = readonly { block: number; timestamp: number; ms: number }[];

// the blocks whose header timestamp is `timestamp`: [first, last], or undefined if none
export function blocksAtTimestamp(schedule: BlockSchedule, timestamp: number): [number, number] | undefined {
	for (let i = schedule.length - 1; i >= 0; i--) {
		const s = schedule[i];
		if (timestamp < s.timestamp) continue;
		const end = schedule[i + 1]?.block ?? Number.POSITIVE_INFINITY;
		const first = s.block + Math.ceil(((timestamp - s.timestamp) * 1000) / s.ms);
		const last = Math.min(end, s.block + Math.ceil(((timestamp + 1 - s.timestamp) * 1000) / s.ms)) - 1;
		return first <= last ? [first, last] : undefined;
	}
}

// Bedrock: https://specs.optimism.io/protocol/rollup-node.html
const OP_MAINNET_BLOCKS: BlockSchedule = [{ block: 105235063, timestamp: 1686068903, ms: 2000 }];
// Denim (200 ms blocks): first block 53,556,127 at 2026-11-05 18:00:01 UTC, checked against Base's headers
// (`timestampMs`). https://docs.base.org/upgrades/denim/200ms-blocks
const BASE_BLOCKS: BlockSchedule = [
	{ block: 0, timestamp: 1686789347, ms: 2000 },
	{ block: 53556127, timestamp: 1793901601, ms: 200 },
];

// Celo: an OP Stack L2 since block 31,056,500 (before it, Celo's own L1 blocks), one block a second.
// https://github.com/ethereum-optimism/superchain-registry/blob/main/superchain/configs/mainnet/celo.toml
const CELO_BLOCKS: BlockSchedule = [{ block: 31056500, timestamp: 1742957258, ms: 1000 }];
// one block a second since genesis (checked from block 0 to 63,400,000)
const INK_BLOCKS: BlockSchedule = [{ block: 0, timestamp: 1733498411, ms: 1000 }];

// an L2 whose state is committed to L1 via OP dispute games (Merkle-Patricia tries)
export type OPDeployment = DeploymentBase & {
	kind: "op";
	AnchorStateRegistry: Address;
	l2Blocks: BlockSchedule; // super root games name a timestamp
	gameFinalitySec: number; // typical time from game creation to isGameClaimValid (sets indexer defaults)
};

// Linea: finalized (ZK proven) state roots on L1 (sparse Merkle tries, linea_getProof)
export type LineaDeployment = DeploymentBase & {
	kind: "linea";
	LineaRollup: Address;
};

// an OP Stack L2 proven from its batcher's posts (OPBatchInboxVerifier, docs/op-batch-inbox.md)
export type InboxDeployment = DeploymentBase & {
	kind: "inbox";
	SystemConfig: Address; // batcherHash()
	BatchInbox: Address;
	l2Blocks: BlockSchedule; // starts at the rollup genesis: span batches' timestamps are relative to it
};

// Arbitrum (BoLD): assertions on L1 name L2 blocks (ArbitrumVerifier, docs/chains/arbitrum.md)
export type ArbitrumDeployment = DeploymentBase & {
	kind: "arbitrum";
	Rollup: Address; // RollupProxy: latestConfirmed(), getAssertion(), AssertionCreated
};

// Scroll: finalized (ZK proven) batches on L1, Merkle-Patricia state (ScrollVerifier, docs/chains/scroll.md)
export type ScrollDeployment = DeploymentBase & {
	kind: "scroll";
	ScrollChain: Address; // lastFinalizedBatchIndex(), finalizedStateRoots(batch), FinalizeBatch
};

export type Deployment = OPDeployment | LineaDeployment | InboxDeployment | ArbitrumDeployment | ScrollDeployment;

// https://docs.optimism.io/superchain/addresses
// https://docs.ens.domains/ensip/19/#annex-supported-chains
export const OP_MAINNET: OPDeployment = {
	kind: "op",
	l1: MAINNET,
	l2: OPTIMISM,
	AnchorStateRegistry: "0x23B2C62946350F4246f9f9D027e071f0264FD113",
	L2ReverseRegistrar: ENS_L2_REVERSE_REGISTRAR,
	layout: PLAIN_LAYOUT,
	registrarCreatedAtBlock: 137403854,
	l2Blocks: OP_MAINNET_BLOCKS,
	gameFinalitySec: 7 * 86400, // 3.5d clock + 3.5d airgap
};

// Base: output root games of type 621 (AggregateVerifier: TEE + ZK multiproofs), valid after ~5 days.
// https://github.com/base/contracts/blob/main/src/L1/proofs/AggregateVerifier.sol
// https://docs.base.org/base-chain/network-information/base-contracts
export const BASE_MAINNET: OPDeployment = {
	kind: "op",
	l1: MAINNET,
	l2: BASE,
	AnchorStateRegistry: "0x909f6cf47ed12f010A796527f562bFc26C7F4E72",
	L2ReverseRegistrar: ENS_L2_REVERSE_REGISTRAR,
	layout: OWNABLE_LAYOUT, // L2ReverseRegistrarWithMigration
	registrarCreatedAtBlock: 31808582,
	l2Blocks: BASE_BLOCKS,
	gameFinalitySec: 5 * 86400,
};

// Celo: OP Succinct Lite games (type 42, OPSuccinctFaultDisputeGame): an output root that a challenge
// must answer with a ZK proof. Unchallenged, a game resolves after 3.5 days, then the 3.5-day airgap.
// Data is on EigenDA (alt-DA), so there's no batch inbox variant. No ENS registrar yet: a mock.
export const CELO_MAINNET: OPDeployment = {
	kind: "op",
	l1: MAINNET,
	l2: CELO,
	AnchorStateRegistry: "0x8fE58d2168b5412Cf1Bd212cE6137f8b7300222d",
	L2ReverseRegistrar: "0x07e0B99DDFcc4F0750ab5FB46084cAd9235a918b", // mock, not ENS's
	layout: PLAIN_LAYOUT,
	registrarCreatedAtBlock: 83729711,
	l2Blocks: CELO_BLOCKS,
	gameFinalitySec: 7 * 86400, // 3.5d challenge window + 3.5d airgap
};

// Ink: Optimism's super root games (type 9, the same implementation, permissionless), each super root
// naming only Ink, one every 12 hours; valid after 7 days. No ENS registrar yet (2026-12-10).
// https://github.com/ethereum-optimism/superchain-registry/blob/main/superchain/configs/mainnet/ink.toml
export const INK_MAINNET: OPDeployment = {
	kind: "op",
	l1: MAINNET,
	l2: INK,
	AnchorStateRegistry: "0xEe018bAf058227872540AC60eFbd38b023d9dAe2",
	// not deployed yet: ENS's address and the layout of its other deployments are assumed
	L2ReverseRegistrar: ENS_L2_REVERSE_REGISTRAR,
	layout: PLAIN_LAYOUT,
	registrarCreatedAtBlock: 63400000, // no code there at this block
	l2Blocks: INK_BLOCKS,
	gameFinalitySec: 7 * 86400, // 3.5d clock + 3.5d airgap, as on Optimism
};

// https://docs.linea.build/get-started/build/contracts
export const LINEA_MAINNET: LineaDeployment = {
	kind: "linea",
	l1: MAINNET,
	l2: LINEA,
	LineaRollup: "0xd19d4B5d358258f05D7B411E21A1460D11B0876F",
	L2ReverseRegistrar: ENS_L2_REVERSE_REGISTRAR,
	layout: PLAIN_LAYOUT,
	registrarCreatedAtBlock: 20173340,
};

export const OP_MAINNET_INBOX: InboxDeployment = {
	kind: "inbox",
	l1: MAINNET,
	l2: OPTIMISM,
	SystemConfig: "0x229047fed2591dbec1eF1118d64F7aF3dB9EB290",
	BatchInbox: "0xFF00000000000000000000000000000000000010",
	L2ReverseRegistrar: OP_MAINNET.L2ReverseRegistrar,
	layout: OP_MAINNET.layout,
	registrarCreatedAtBlock: OP_MAINNET.registrarCreatedAtBlock,
	l2Blocks: OP_MAINNET_BLOCKS,
};

export const BASE_MAINNET_INBOX: InboxDeployment = {
	kind: "inbox",
	l1: MAINNET,
	l2: BASE,
	SystemConfig: "0x73a79Fab69143498Ed3712e519A88a918e1f4072",
	BatchInbox: "0xFf00000000000000000000000000000000008453",
	L2ReverseRegistrar: BASE_MAINNET.L2ReverseRegistrar,
	layout: BASE_MAINNET.layout,
	registrarCreatedAtBlock: BASE_MAINNET.registrarCreatedAtBlock,
	l2Blocks: BASE_BLOCKS,
};

// https://docs.arbitrum.io/build-decentralized-apps/reference/contract-addresses
export const ARBITRUM_MAINNET: ArbitrumDeployment = {
	kind: "arbitrum",
	l1: MAINNET,
	l2: ARBITRUM,
	Rollup: "0x4DCeB440657f21083db8aDd07665f8ddBe1DCfc0",
	L2ReverseRegistrar: ENS_L2_REVERSE_REGISTRAR,
	layout: PLAIN_LAYOUT, // no owner(); a name resolves at keccak(addr . 0) (test/ArbitrumVerifier.t.sol)
	registrarCreatedAtBlock: 349263357,
};

// https://l2beat.com/scaling/projects/robinhood (chainId() = 4663 on the rollup)
export const ROBINHOOD_MAINNET: ArbitrumDeployment = {
	kind: "arbitrum",
	l1: MAINNET,
	l2: ROBINHOOD,
	Rollup: "0x23A19d23e89166adedbDcB432518AB01e4272D94",
	// not deployed yet (2026-12-02): ENS's address and the layout of its other deployments are assumed
	L2ReverseRegistrar: ENS_L2_REVERSE_REGISTRAR,
	layout: PLAIN_LAYOUT,
	registrarCreatedAtBlock: 128400000, // no code there at this block
};

// https://docs.scroll.io/en/developers/scroll-contracts/
export const SCROLL_MAINNET: ScrollDeployment = {
	kind: "scroll",
	l1: MAINNET,
	l2: SCROLL,
	ScrollChain: "0xa13BAF47339d63B743e7Da8741db5456DAc1E556",
	L2ReverseRegistrar: ENS_L2_REVERSE_REGISTRAR,
	layout: PLAIN_LAYOUT,
	registrarCreatedAtBlock: 16604272,
};

export const DEPLOYMENTS: Record<string, Deployment> = {
	optimism: OP_MAINNET,
	base: BASE_MAINNET,
	linea: LINEA_MAINNET,
	"optimism-inbox": OP_MAINNET_INBOX,
	"base-inbox": BASE_MAINNET_INBOX,
	arbitrum: ARBITRUM_MAINNET,
	celo: CELO_MAINNET,
	scroll: SCROLL_MAINNET,
	robinhood: ROBINHOOD_MAINNET,
	ink: INK_MAINNET,
};

// ENSIP-19 coin type of an EVM chain: 0x80000000 | chainId (Ethereum mainnet keeps 60)
export function coinTypeFromChainId(chainId: number): bigint {
	if (chainId === 1) return 60n;
	if (!Number.isSafeInteger(chainId) || chainId < 0 || chainId >= 0x80000000) {
		throw new Error(`invalid chain id: ${chainId}`);
	}
	return 0x80000000n | BigInt(chainId);
}

// "default": general calls
// "logs": eth_getLogs over large ranges (never retried: the caller shrinks the range), and the reads
//          that go with them: headers, the finalized head
// "proof": eth_getProof / linea_getProof at historical blocks (OP Stack lookback needs archive state)
// "public": the chain's public RPC only, never a key or an RPC_URL_<id> (which may hold one)
export type RPCPurpose = "default" | "logs" | "proof" | "public";

// Provider limits seen with our keys (2026-11-22):
//   drpc     wide getLogs (capped at 20000 results), proofs only ~100k blocks back
//   alchemy  archive proofs; free plan: getLogs over 10 blocks
//   infura   getLogs over 10000 blocks, proofs within 10000 blocks of the head, linea_getProof
const ORDER: Record<Exclude<RPCPurpose, "public">, ("drpc" | "alchemy" | "infura")[]> = {
	default: ["drpc", "infura", "alchemy"],
	logs: ["drpc", "infura", "alchemy"],
	proof: ["alchemy", "drpc", "infura"],
};

// The providers for a purpose, in order: PROOF_RPC_URL_<chainId> (proof only), RPC_URL_<chainId> (each a
// comma-separated list), the chain's wide-logs endpoint (logs only), DRPC_KEY / ALCHEMY_KEY / INFURA_KEY
// (ordered by purpose), then the public RPC. createClient fails over along it on transient errors.
export function rpcURLs(chain: ChainInfo, purpose: RPCPurpose = "default"): string[] {
	if (purpose === "public") {
		if (!chain.publicRPC) throw new Error(`no public rpc for ${chain.name}`);
		return [chain.publicRPC];
	}
	const env = processEnv();
	const list = (v: string | undefined) =>
		(v ?? "")
			.split(",")
			.map((u) => u.trim())
			.filter(Boolean);
	const urls = [
		...(purpose === "proof" ? list(env[`PROOF_RPC_URL_${chain.id}`]) : []),
		...list(env[`RPC_URL_${chain.id}`]),
	];
	if (purpose === "logs" && chain.wideLogsRPC) urls.push(chain.wideLogsRPC);
	const keyed = {
		drpc: env.DRPC_KEY && `https://lb.drpc.live/${chain.drpcSlug}/${env.DRPC_KEY}`,
		alchemy: env.ALCHEMY_KEY && `https://${chain.alchemySlug}.g.alchemy.com/v2/${env.ALCHEMY_KEY}`,
		infura: env.INFURA_KEY && chain.infuraSlug && `https://${chain.infuraSlug}.infura.io/v3/${env.INFURA_KEY}`,
	};
	for (const provider of ORDER[purpose]) {
		const url = keyed[provider];
		if (url) urls.push(url);
	}
	if (chain.publicRPC && chain.publicFallback !== false) urls.push(chain.publicRPC);
	if (!urls.length) {
		throw new Error(`no rpc for ${chain.name}: set RPC_URL_${chain.id}, DRPC_KEY, ALCHEMY_KEY or INFURA_KEY`);
	}
	return [...new Set(urls)];
}

// the environment where there is one (bun, node, a Worker with nodejs_compat): shared stays runtime-agnostic
function processEnv(): Record<string, string | undefined> {
	return (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
}

// the first provider for a purpose (rpcURLs)
export function rpcURL(chain: ChainInfo, purpose: RPCPurpose = "default"): string {
	return rpcURLs(chain, purpose)[0];
}

// BEACON_URL_<chainId> > public
export function beaconURL(chain: L1ChainInfo): string {
	const url = processEnv()[`BEACON_URL_${chain.id}`] ?? chain.publicBeacon;
	if (!url) throw new Error(`no beacon API for ${chain.name}: set BEACON_URL_${chain.id}`);
	return url;
}

// A client over a purpose's providers (rpcURLs). A transient failure (no connection, a timeout, 5xx, 429,
// a rate limit) or a provider that can't serve the request at all (a key without the chain, a bad key, a
// missing method) moves the request to the next provider; any other error is the caller's (a log range a
// provider refuses has to reach the reader, which shrinks it). When the last one fails transiently, the
// list is tried again, with backoff (CLIENT_RETRY), except for "logs" eth_getLogs. `warn` hears of each
// failover, at most once a minute per provider.
export function createClient(
	chain: ChainInfo,
	purpose: RPCPurpose = "default",
	warn: (...args: unknown[]) => void = console.warn,
	// requests made together go out as one HTTP batch, up to this many (viem's default: 1000)
	batchSize?: number,
): PublicClient {
	const urls = rpcURLs(chain, purpose);
	const logs = purpose === "logs";
	const options = { batch: batchSize ? { batchSize } : true, timeout: logs ? 30_000 : 60_000 };
	// viem's own retries are off: they'd re-run the list on refusals we treat as final (HTTP 403, 413)
	const list = fallback(
		urls.map((url) => answered(http(url, options))),
		{ rank: false, retryCount: 0, shouldThrow: (err) => !failOver(err) },
	);
	const warned = new Map<string, number>();
	const transport: Transport = (params) => {
		const t = list({ ...params, retryCount: 0 });
		if (urls.length > 1) {
			t.value?.onResponse(({ status, error, transport: p }) => {
				const url: string | undefined = p.value?.url;
				if (status !== "error" || !url || !failOver(error)) return;
				const now = Date.now();
				if (now - (warned.get(url) ?? 0) < 60_000) return;
				warned.set(url, now);
				const i = urls.indexOf(url);
				const what = `${chain.name} ${purpose}`;
				const reason = errorLine(error);
				warn(
					i < urls.length - 1
						? `${what}: ${redactURL(url)} failed (${reason}), trying ${redactURL(urls[i + 1])}`
						: `${what}: ${redactURL(url)}, the last provider, failed (${reason})`,
				);
			});
		}
		const request: typeof t.request = (args, opts) =>
			logs && args.method === "eth_getLogs"
				? t.request(args, opts) // an oversized range fails the same way every time, slowly
				: retry(() => t.request(args, opts), CLIENT_RETRY);
		return { ...t, request };
	};
	return createPublicClient({ transport });
}

// 6 attempts over 15.5 s
const CLIENT_RETRY = { attempts: 6, delayMs: 500, when: isTransient };

const failOver = (err: unknown) => isTransient(err) || isRefusedByProvider(err);

// A reply with neither a result nor an error is a failure, so the request fails over. Infura answers a
// rate-limited batch with `[{"code":-32005,"message":"Too Many Requests"}]`: no id, no error member,
// which viem hands to the request as a result of `undefined`. (A missing value is null, not undefined.)
function answered(transport: Transport): Transport {
	return (params) => {
		const t = transport(params);
		const request = (async (args: Parameters<typeof t.request>[0], opts?: Parameters<typeof t.request>[1]) => {
			const result = await t.request(args, opts);
			if (result === undefined) throw new TransientError(`${args.method}: a reply without a result or an error`);
			return result;
		}) as typeof t.request;
		return { ...t, request };
	};
}

// remove secrets from urls before logging
export function redactURL(url: string): string {
	return url.replace(/(\/v2\/|\/v3\/|drpc\.live\/[^/]+\/)[^/]+$/, "$1***");
}
