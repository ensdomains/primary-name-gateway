// Every primary name set with a signature on the ENS L2 reverse registrars, checked for the
// abi.encodePacked ambiguity in the signed message (docs/signed-names.md).
//
//   bun scripts/signed-names.ts [optimism base arbitrum linea scroll] [--decode | --report]
//
// Per chain, resumable, into data/signed-names/<chain>.sqlite:
//   1. changes: every NameForAddrChanged event (raw name bytes) and its transaction
//   2. txs: each transaction's sender, target, and its input if it carries a signature call
//   3. calls: the signature calls found in those inputs (direct, or inside a multicall or smart
//      account), with the message they sign, the recovered signer, and flags
// Then data/signed-names/all.sqlite: every chain's calls, with the views `suspicious` and `conflicts`.
// --decode skips the RPC stages: it decodes the transactions fetched so far (a partial result while
// a scan is paused). --report only rebuilds all.sqlite and the summary.

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import {
	createClient,
	DEPLOYMENTS,
	type Deployment,
	errorLine,
	isTransient,
	retry,
} from "@primary-name-gateway/shared";
import {
	type Address,
	bytesToHex,
	decodeAbiParameters,
	encodePacked,
	getAddress,
	type Hex,
	hashMessage,
	hexToBytes,
	keccak256,
	numberToHex,
	parseAbiParameters,
	recoverAddress,
	TransactionNotFoundError,
	toEventSelector,
	toFunctionSelector,
} from "viem";
import { normalize } from "viem/ens";

const CHAINS = ["optimism", "base", "arbitrum", "linea", "scroll"];
const DIR = "data/signed-names";

const NAME_CHANGED = toEventSelector("event NameForAddrChanged(address indexed addr, string name)");
// both sign abi.encodePacked(registrar, selector, <addresses>, signatureExpiry, name, coinTypes)
const FOR_ADDR = {
	fn: "forAddr",
	selector: toFunctionSelector("setNameForAddrWithSignature(address,uint256,string,uint256[],bytes)"),
	// `bytes name`: the same encoding as `string`, without decoding it as UTF-8
	params: parseAbiParameters("address, uint256, bytes, uint256[], bytes"),
} as const;
const FOR_OWNABLE = {
	fn: "forOwnable",
	selector: toFunctionSelector("setNameForOwnableWithSignature(address,address,uint256,string,uint256[],bytes)"),
	params: parseAbiParameters("address, address, uint256, bytes, uint256[], bytes"),
} as const;

const log = (chain: string, ...args: unknown[]) => console.log(`${chain.padEnd(9)}`, ...args);

function open(chain: string): Database {
	mkdirSync(DIR, { recursive: true });
	const db = new Database(`${DIR}/${chain}.sqlite`, { create: true, strict: true });
	db.run("PRAGMA journal_mode = WAL");
	db.run("CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
	db.run(`CREATE TABLE IF NOT EXISTS changes (
		block INTEGER NOT NULL, log_index INTEGER NOT NULL, tx TEXT NOT NULL, addr TEXT NOT NULL, name BLOB NOT NULL,
		PRIMARY KEY (block, log_index))`);
	db.run("CREATE INDEX IF NOT EXISTS changes_tx ON changes (tx)");
	// input only when it carries a signature selector (Base's batch transactions are large)
	db.run(`CREATE TABLE IF NOT EXISTS txs (
		hash TEXT PRIMARY KEY, block INTEGER NOT NULL, sender TEXT NOT NULL, target TEXT, selector TEXT, input TEXT)`);
	db.run(`CREATE TABLE IF NOT EXISTS calls (
		tx TEXT NOT NULL, offset INTEGER NOT NULL, block INTEGER NOT NULL, fn TEXT NOT NULL, direct INTEGER NOT NULL,
		addr TEXT NOT NULL, owner TEXT, signer TEXT NOT NULL, expiry INTEGER NOT NULL, name BLOB NOT NULL,
		coin_types TEXT NOT NULL, signature TEXT NOT NULL, message TEXT NOT NULL,
		signer_ok INTEGER, emitted INTEGER NOT NULL, name_utf8 INTEGER NOT NULL, name_nul INTEGER NOT NULL,
		name_normalized INTEGER NOT NULL, coin_types_ok INTEGER NOT NULL,
		PRIMARY KEY (tx, offset))`);
	return db;
}

const getState = (db: Database, key: string) =>
	db.query<{ value: string }, [string]>("SELECT value FROM state WHERE key = ?").get(key)?.value;
const setState = (db: Database, key: string, value: string | number) =>
	db.run("REPLACE INTO state (key, value) VALUES (?, ?)", [key, String(value)]);

// a long scan waits out rate limits and outages: 2 s doubling, about 4 minutes in all
const PATIENT = { attempts: 8, delayMs: 2000 };

// a provider's refusal of the range itself: retrying it is pointless, a smaller one may work
const RANGE_REFUSED = /limit|exceed|range|too many|response size/i;

type RawLog = { blockNumber: Hex; logIndex: Hex; transactionHash: Hex; topics: Hex[]; data: Hex };

// 1. every NameForAddrChanged, from the registrar's creation to the finalized head, in ranges sized
// by the last one's density
async function scanChanges(chain: string, d: Deployment, db: Database) {
	const client = createClient(d.l2, "logs", (...a) => log(chain, ...a));
	const head = Number((await client.getBlock({ blockTag: "finalized" })).number);
	let from = Number(getState(db, "scannedTo") ?? d.registrarCreatedAtBlock - 1) + 1;
	let step = 5000;
	const max = d.l2.logStep ?? 10_000;
	const insert = db.prepare("INSERT OR IGNORE INTO changes VALUES (?, ?, ?, ?, ?)");
	const t0 = Date.now();
	let last = t0;
	while (from <= head) {
		const to = Math.min(head, from + step - 1);
		let logs: RawLog[];
		try {
			// a range too wide fails at once (and shrinks below); anything else is asked again
			logs = await retry(
				async () => {
					const r = await client.request({
						method: "eth_getLogs",
						params: [
							{
								address: d.L2ReverseRegistrar,
								topics: [NAME_CHANGED],
								fromBlock: numberToHex(from),
								toBlock: numberToHex(to),
							},
						],
					} as never);
					// providers failing over now and then answer with no result at all
					if (!Array.isArray(r)) throw new Error(`eth_getLogs ${from}-${to}: no result`);
					return r as RawLog[];
				},
				{ ...PATIENT, when: (err) => !RANGE_REFUSED.test(errorLine(err)) },
			);
		} catch (err) {
			if (step <= 1) throw err;
			// shrink, but don't cap for good: a fallback provider's limit (Infura's 10,000 blocks, seen
			// while the first one hiccups) would slow every later range
			step = Math.max(1, step >> 3);
			continue;
		}
		db.transaction(() => {
			for (const l of logs) {
				const [name] = decodeAbiParameters([{ type: "bytes" }], l.data);
				const addr = getAddress(`0x${l.topics[1].slice(26)}`);
				insert.run(Number(l.blockNumber), Number(l.logIndex), l.transactionHash, addr, hexToBytes(name));
			}
			setState(db, "scannedTo", to);
		})();
		const fit = logs.length ? Math.floor(((to - from + 1) * 5000) / logs.length) : Number.POSITIVE_INFINITY;
		step = Math.max(1, Math.min(max, 2 * step, fit));
		from = to + 1;
		if (Date.now() - last > 10_000) {
			last = Date.now();
			const pct = (100 * (from - d.registrarCreatedAtBlock)) / (head - d.registrarCreatedAtBlock + 1);
			log(chain, `events: L2 block ${from.toLocaleString("en-US")} (${pct.toFixed(1)}%)`);
		}
	}
	const n = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM changes").get()!.n;
	log(chain, `events: ${n.toLocaleString("en-US")} through L2 block ${head.toLocaleString("en-US")}`);
}

// 2. the transactions those events came from
async function fetchTxs(chain: string, d: Deployment, db: Database) {
	// HTTP batches of 50: Base's migration transactions are large, and viem refuses replies over 10 MB
	const client = createClient(d.l2, "default", (...a) => log(chain, ...a), 50);
	// grouped on the tx index: a DISTINCT over every event, sorted, took Base's 3.8M events minutes
	const todo = db
		.query<{ tx: string }, []>(
			`SELECT tx FROM (SELECT tx, MIN(block) AS first FROM changes GROUP BY tx)
			WHERE NOT EXISTS (SELECT 1 FROM txs WHERE hash = tx) ORDER BY first`,
		)
		.all()
		.map((r) => r.tx as Hex);
	const total = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM (SELECT 1 FROM changes GROUP BY tx)").get()!.n;
	log(chain, `transactions: ${total.toLocaleString("en-US")}, ${todo.length.toLocaleString("en-US")} to fetch`);
	const insert = db.prepare("INSERT OR REPLACE INTO txs VALUES (?, ?, ?, ?, ?, ?)");
	const signed = [FOR_ADDR.selector.slice(2), FOR_OWNABLE.selector.slice(2)];
	// SIGNED_NAMES_WORKERS batches of 50 in flight (default 4): on Base, 4 sustained about 160 a second;
	// 8 and more spend their time backing off the providers' rate limits, 2 stalled
	let next = 0;
	let done = 0;
	let last = Date.now();
	const worker = async () => {
		while (next < todo.length) {
			const batch = todo.slice(next, next + 50);
			next += batch.length;
			const txs = await retry(() => Promise.all(batch.map((hash) => client.getTransaction({ hash }))), {
				...PATIENT,
				// a provider under load sometimes answers null for a transaction that exists
				when: (err) => isTransient(err) || err instanceof TransactionNotFoundError,
			});
			db.transaction(() => {
				for (const tx of txs) {
					const input = signed.some((s) => tx.input.includes(s)) ? tx.input : null;
					insert.run(tx.hash, Number(tx.blockNumber), tx.from, tx.to, tx.input.slice(0, 10), input);
				}
			})();
			done += batch.length;
			if (Date.now() - last > 10_000) {
				last = Date.now();
				log(chain, `transactions: ${done.toLocaleString("en-US")} of ${todo.length.toLocaleString("en-US")}`);
			}
		}
	};
	await Promise.all(Array.from({ length: Number(process.env.SIGNED_NAMES_WORKERS ?? 4) }, worker));
}

const PLAUSIBLE = (ct: bigint) => ct === 60n || (ct >= 0x80000000n && ct < 0x100000000n);

function nameFlags(name: Uint8Array) {
	let utf8 = true;
	let text = "";
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(name);
	} catch {
		utf8 = false;
	}
	let normalized = false;
	if (utf8) {
		try {
			normalized = normalize(text) === text;
		} catch {}
	}
	return { utf8, nul: name.includes(0), normalized };
}

// 3. the signature calls in those transactions: every occurrence of either selector in the input
async function decodeCalls(chain: string, d: Deployment, db: Database) {
	const registrar = getAddress(d.L2ReverseRegistrar);
	const coinType = 0x80000000n | BigInt(d.l2.id);
	const emittedQ = db.prepare<{ n: number }, [string, string, Uint8Array]>(
		"SELECT COUNT(*) AS n FROM changes WHERE tx = ? AND addr = ? AND name = ?",
	);
	const txs = db
		.query<{ hash: Hex; block: number; target: string | null; input: Hex }, []>(
			"SELECT hash, block, target, input FROM txs WHERE input IS NOT NULL ORDER BY block",
		)
		.all();
	const rows: (string | number | Uint8Array | null)[][] = [];
	for (const tx of txs) {
		for (const kind of [FOR_ADDR, FOR_OWNABLE]) {
			const sel = kind.selector.slice(2);
			for (let at = tx.input.indexOf(sel, 2); at >= 0; at = tx.input.indexOf(sel, at + 1)) {
				if (at % 2) continue; // not on a byte boundary
				let args: readonly unknown[];
				try {
					args = decodeAbiParameters(kind.params, `0x${tx.input.slice(at + 8)}`);
				} catch {
					continue; // the selector's bytes by chance
				}
				const ownable = kind === FOR_OWNABLE;
				const addr = getAddress(args[0] as Address);
				const owner = ownable ? getAddress(args[1] as Address) : undefined;
				const [expiry, name, coinTypes, signature] = args.slice(ownable ? 2 : 1) as [
					bigint,
					Hex,
					readonly bigint[],
					Hex,
				];
				const signer = owner ?? addr;
				const packed = ownable
					? encodePacked(
							["address", "bytes4", "address", "address", "uint256", "bytes", "uint256[]"],
							[registrar, kind.selector, addr, signer, expiry, name, coinTypes],
						)
					: encodePacked(
							["address", "bytes4", "address", "uint256", "bytes", "uint256[]"],
							[registrar, kind.selector, addr, expiry, name, coinTypes],
						);
				const message = hashMessage({ raw: keccak256(packed) });
				// a 65-byte signature is an account's; the others (ERC-1271, ERC-6492) are checked by contracts
				let signerOk: number | null = null;
				if ((signature.length - 2) / 2 === 65) {
					signerOk = Number((await recoverAddress({ hash: message, signature }).catch(() => undefined)) === signer);
				}
				const nameBytes = hexToBytes(name);
				const flags = nameFlags(nameBytes);
				rows.push([
					tx.hash,
					at / 2 - 1,
					tx.block,
					kind.fn,
					Number(at === 2 && tx.target?.toLowerCase() === registrar.toLowerCase()),
					addr,
					owner ?? null,
					signer,
					Number(expiry),
					nameBytes,
					JSON.stringify(coinTypes.map(String)),
					signature,
					message,
					signerOk,
					Number(emittedQ.get(tx.hash, addr, nameBytes)!.n > 0),
					Number(flags.utf8),
					Number(flags.nul),
					Number(flags.normalized),
					Number(coinTypes.every(PLAUSIBLE) && coinTypes.includes(coinType)),
				]);
			}
		}
	}
	const insert = db.prepare("INSERT OR REPLACE INTO calls VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
	db.transaction(() => {
		db.run("DELETE FROM calls");
		for (const r of rows) insert.run(...r);
	})();
	log(
		chain,
		`signature calls: ${rows.length.toLocaleString("en-US")} in ${txs.length.toLocaleString("en-US")} transactions`,
	);
}

// all.sqlite: every chain's calls, and what stands out
function report(chains: string[]) {
	const all = new Database(`${DIR}/all.sqlite`, { create: true, strict: true });
	all.run("DROP VIEW IF EXISTS suspicious");
	all.run("DROP VIEW IF EXISTS conflicts");
	all.run("DROP TABLE IF EXISTS calls");
	all.run("DROP TABLE IF EXISTS chains");
	all.run("CREATE TABLE chains (chain TEXT PRIMARY KEY, events INTEGER, txs INTEGER, scanned_to INTEGER)");
	let created = false;
	for (const chain of chains) {
		all.run("ATTACH ? AS c", [`${DIR}/${chain}.sqlite`]);
		if (!created) {
			all.run("CREATE TABLE calls AS SELECT ? AS chain, * FROM c.calls WHERE 0", [chain]);
			created = true;
		}
		all.run("INSERT INTO calls SELECT ?, * FROM c.calls", [chain]);
		all.run(
			`INSERT INTO chains SELECT ?, (SELECT COUNT(*) FROM c.changes), (SELECT COUNT(DISTINCT tx) FROM c.changes),
			(SELECT value FROM c.state WHERE key = 'scannedTo')`,
			[chain],
		);
		all.run("DETACH c");
	}
	// one signed message used with more than one (name, coinTypes) split: the ambiguity exploited
	all.run(`CREATE VIEW conflicts AS
		SELECT message, COUNT(DISTINCT hex(name) || coin_types) AS splits, group_concat(DISTINCT chain) AS chains
		FROM calls WHERE emitted GROUP BY message HAVING splits > 1`);
	all.run(`CREATE VIEW suspicious AS
		SELECT chain, tx, block, fn, addr, signer, name, coin_types,
			trim(iif(name_nul, 'NUL bytes in the name; ', '') || iif(NOT name_utf8, 'name not UTF-8; ', '')
			|| iif(NOT coin_types_ok, 'implausible coin type; ', '') || iif(signer_ok = 0, 'signer mismatch; ', '')
			|| iif(message IN (SELECT message FROM conflicts), 'message used with another split; ', ''), '; ') AS why
		FROM calls WHERE emitted AND (name_nul OR NOT name_utf8 OR NOT coin_types_ok OR signer_ok = 0
			OR message IN (SELECT message FROM conflicts))`);

	const n = (x: number) => x.toLocaleString("en-US");
	const rows = all
		.query<Record<string, number | string>, []>(
			`SELECT chain, events, txs,
			(SELECT COUNT(*) FROM calls c WHERE c.chain = s.chain AND emitted) AS signed,
			(SELECT COUNT(*) FROM calls c WHERE c.chain = s.chain AND NOT direct AND emitted) AS indirect,
			(SELECT COUNT(DISTINCT signer) FROM calls c WHERE c.chain = s.chain AND emitted) AS signers,
			(SELECT COUNT(*) FROM calls c WHERE c.chain = s.chain AND emitted AND signer_ok IS NULL) AS contract_sigs,
			(SELECT COUNT(*) FROM calls c WHERE c.chain = s.chain AND emitted AND NOT name_normalized) AS unnormalized,
			(SELECT COUNT(*) FROM suspicious u WHERE u.chain = s.chain) AS suspicious
			FROM chains s`,
		)
		.all();
	console.log();
	console.table(
		rows.map((r) => ({
			chain: r.chain,
			events: n(Number(r.events)),
			transactions: n(Number(r.txs)),
			"signed sets": n(Number(r.signed)),
			"via a contract": n(Number(r.indirect)),
			signers: n(Number(r.signers)),
			"contract signatures": n(Number(r.contract_sigs)),
			"not normalized": n(Number(r.unnormalized)),
			suspicious: n(Number(r.suspicious)),
		})),
	);
	const replayed = all
		.query<{ n: number }, []>(
			"SELECT COUNT(*) AS n FROM (SELECT message FROM calls WHERE emitted GROUP BY message HAVING COUNT(DISTINCT chain) > 1)",
		)
		.get()!.n;
	const conflicts = all.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM conflicts").get()!.n;
	console.log(`signed messages used on more than one chain: ${n(replayed)}`);
	console.log(`signed messages used with more than one (name, coinTypes) split: ${n(conflicts)}`);
	const sus = all
		.query<{ chain: string; tx: string; addr: string; name: Uint8Array; coin_types: string; why: string }, []>(
			"SELECT chain, tx, addr, name, coin_types, why FROM suspicious ORDER BY chain, block",
		)
		.all();
	for (const s of sus.slice(0, 50)) {
		console.log(`  ${s.chain} ${s.tx} ${s.addr} name=${bytesToHex(s.name)} coinTypes=${s.coin_types}: ${s.why}`);
	}
	if (sus.length > 50) console.log(`  … ${n(sus.length - 50)} more: SELECT * FROM suspicious`);
	console.log(`\n${DIR}/all.sqlite: tables calls, chains; views suspicious, conflicts`);
}

const args = process.argv.slice(2);
const reportOnly = args.includes("--report");
const decodeOnly = args.includes("--decode");
const chains = args.filter((a) => !a.startsWith("--"));
for (const c of chains) if (!CHAINS.includes(c)) throw new Error(`not one of ${CHAINS.join(", ")}: ${c}`);
const run = chains.length ? chains : CHAINS;
if (!reportOnly) {
	// each chain on its own: one that fails leaves the others running (rerun it to resume)
	await Promise.all(
		run.map(async (chain) => {
			const d = DEPLOYMENTS[chain];
			const db = open(chain);
			try {
				if (!decodeOnly) {
					await scanChanges(chain, d, db);
					await fetchTxs(chain, d, db);
				}
				await decodeCalls(chain, d, db);
			} catch (err) {
				process.exitCode = 1;
				log(chain, `failed (rerun to resume): ${errorLine(err)}`);
			} finally {
				db.close();
			}
		}),
	);
}
report(CHAINS.filter((c) => Bun.file(`${DIR}/${c}.sqlite`).size > 0));
