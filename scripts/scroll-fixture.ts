// Fixture for ScrollVerifier.t.sol, from Scroll mainnet: the newest finalized batch (its state root on L1)
// and, at its L2 block, the registrar's account proof and the storage proofs of a short name and an unset
// address.
//
//   bun scripts/scroll-fixture.ts

import { mkdirSync, writeFileSync } from "node:fs";
import { createClient, primarySlot, REGISTRAR_ABI, SCROLL_MAINNET } from "@primary-name-gateway/shared";
import { bytesToHex, getAbiItem, type Hex, numberToHex, parseAbi } from "viem";

const d = SCROLL_MAINNET;
const l1 = createClient(d.l1);
const l2 = createClient(d.l2, "proof");
const l2logs = createClient(d.l2, "logs");
const abi = parseAbi([
	"function lastFinalizedBatchIndex() view returns (uint256)",
	"function finalizedStateRoots(uint256) view returns (bytes32)",
]);
const batch = await l1.readContract({
	address: d.ScrollChain,
	abi,
	functionName: "lastFinalizedBatchIndex",
	blockTag: "finalized",
});
const stateRoot = await l1.readContract({
	address: d.ScrollChain,
	abi,
	functionName: "finalizedStateRoots",
	args: [batch],
});
// the batch's last L2 block: the finalized head, normally (else walk back)
let block = (await l2.getBlock({ blockTag: "finalized" })).number;
while ((await l2.getBlock({ blockNumber: block })).stateRoot !== stateRoot) block--;

const nameChanged = getAbiItem({ abi: REGISTRAR_ABI, name: "NameForAddrChanged" });
const logs = await l2logs.getLogs({
	address: d.L2ReverseRegistrar,
	event: nameChanged,
	fromBlock: BigInt(d.registrarCreatedAtBlock),
	toBlock: block,
});
const named = logs.reverse().find((l) => l.args.name && l.args.name.length > 0 && l.args.name.length < 32)!;
const addr = named.args.addr!;
const unset = "0x000000000000000000000000000000000000bEEF";
const p = (await l2.request({
	method: "eth_getProof",
	params: [d.L2ReverseRegistrar, [bytesToHex(primarySlot(addr)), bytesToHex(primarySlot(unset))], numberToHex(block)],
} as never)) as { accountProof: Hex[]; storageHash: Hex; storageProof: { key: Hex; value: Hex; proof: Hex[] }[] };

const fixture = {
	note: "Scroll mainnet (scripts/scroll-fixture.ts)",
	captured: new Date().toISOString().slice(0, 10),
	scrollChain: d.ScrollChain,
	registrar: d.L2ReverseRegistrar,
	batchIndex: Number(batch),
	stateRoot,
	l2Block: Number(block),
	addr,
	name: named.args.name,
	unset,
	accountProof: p.accountProof,
	storageHash: p.storageHash,
	storage: p.storageProof,
};
mkdirSync("packages/contracts/test/fixtures", { recursive: true });
writeFileSync("packages/contracts/test/fixtures/scroll.json", `${JSON.stringify(fixture, null, "\t")}\n`);
console.log(`batch ${batch} (L2 block ${block}), name ${JSON.stringify(named.args.name)} for ${addr}`);
