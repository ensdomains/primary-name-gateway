import { Database } from "bun:sqlite";
import type { Change, Commit, CommitKind, CommitStatus } from "@primary-name-gateway/shared";
import { type Address, bytesToHex, type Hex, hexToBytes, zeroAddress } from "viem";

type ChangeRow = {
	seq: number;
	block: number;
	log_index: number;
	kind: Change["kind"];
	addr: string;
	name: Uint8Array;
};

const SCHEMA = "2";

export class IndexerDB {
	readonly db: Database;
	constructor(path: string) {
		this.db = new Database(path, { create: true, strict: true });
		this.db.run("PRAGMA journal_mode = WAL");
		// trie rows are at hashed (random) paths: the page cache keeps the upper levels in memory
		this.db.run(`PRAGMA cache_size = ${-((Number(process.env.INDEXER_CACHE_MB) || 64) << 10)}`); // KiB
		this.db.run("PRAGMA mmap_size = 1073741824");
		this.db.run(`CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
		const schema = this.getState("schema");
		if (schema !== undefined && schema !== SCHEMA) {
			throw new Error(`${path}: schema ${schema}, expected ${SCHEMA} (delete it to re-index)`);
		}
		if (schema === undefined && this.db.query("SELECT 1 FROM sqlite_master WHERE name = 'commits'").get()) {
			throw new Error(`${path}: created by an older version (delete it to re-index)`);
		}
		this.setState("schema", SCHEMA);
		this.db.run(`CREATE TABLE IF NOT EXISTS changes (
			seq INTEGER PRIMARY KEY,
			block INTEGER NOT NULL,
			log_index INTEGER NOT NULL,
			kind TEXT NOT NULL,
			addr TEXT NOT NULL,
			name BLOB NOT NULL
		)`);
		this.db.run(`CREATE INDEX IF NOT EXISTS changes_block ON changes (block)`);
		this.db.run(`CREATE INDEX IF NOT EXISTS changes_key ON changes (kind, addr, seq)`);
		this.db.run(`CREATE TABLE IF NOT EXISTS commits (
			id INTEGER PRIMARY KEY,
			status TEXT NOT NULL,
			l2_block INTEGER NOT NULL,
			json TEXT NOT NULL
		)`);
		this.db.run(`CREATE TABLE IF NOT EXISTS skipped (
			id INTEGER PRIMARY KEY,
			reason TEXT NOT NULL,
			at INTEGER
		)`);
		// when it was skipped (/health), added to existing databases: older skips have none
		if (!this.db.query("SELECT 1 FROM pragma_table_info('skipped') WHERE name = 'at'").get()) {
			this.db.run("ALTER TABLE skipped ADD COLUMN at INTEGER");
		}
	}
	close() {
		this.db.close();
	}

	getState(key: string): string | undefined {
		return this.db.query<{ value: string }, [string]>("SELECT value FROM state WHERE key = ?").get(key)?.value;
	}
	setState(key: string, value: string | number) {
		this.db.run("REPLACE INTO state (key, value) VALUES (?, ?)", [key, String(value)]);
	}

	// -- changes

	lastChangeSeq(): number {
		return this.db.query<{ n: number | null }, []>("SELECT MAX(seq) AS n FROM changes").get()?.n ?? 0;
	}
	// last change at or before block
	changeSeqAtBlock(block: number): number {
		return (
			this.db.query<{ n: number | null }, [number]>("SELECT MAX(seq) AS n FROM changes WHERE block <= ?").get(block)
				?.n ?? 0
		);
	}
	insertChanges(changes: Change[]) {
		const insert = this.db.prepare(
			"INSERT INTO changes (seq, block, log_index, kind, addr, name) VALUES (?, ?, ?, ?, ?, ?)",
		);
		for (const c of changes) insert.run(c.seq, c.block, c.logIndex, c.kind, c.addr, hexToBytes(c.name));
	}
	// in pages: an open read would stop WAL checkpoints while the caller writes trie rows
	*iterateChanges(after = 0, until = Number.MAX_SAFE_INTEGER): Generator<Change> {
		for (;;) {
			const page = this.getChanges(after, until, 10_000);
			yield* page;
			if (page.length < 10_000) return;
			after = page[page.length - 1].seq;
		}
	}
	// changes that set every key written after `seq` back to its value at `seq` (unset: empty)
	revertChanges(seq: number): Pick<Change, "kind" | "addr" | "name">[] {
		const out: Pick<Change, "kind" | "addr" | "name">[] = [];
		const names = this.db
			.query<{ addr: Address }, [number]>("SELECT DISTINCT addr FROM changes WHERE seq > ? AND +kind = 'name'")
			.all(seq);
		const name = this.db.query<{ name: Uint8Array }, [string, number]>(
			"SELECT name FROM changes WHERE kind = 'name' AND addr = ? AND seq <= ? ORDER BY seq DESC LIMIT 1",
		);
		for (const { addr } of names) {
			const prev = name.get(addr, seq);
			out.push({ kind: "name", addr, name: prev ? bytesToHex(prev.name) : "0x" });
		}
		if (this.db.query("SELECT 1 FROM changes WHERE seq > ? AND +kind = 'owner' LIMIT 1").get(seq)) {
			const prev = this.db
				.query<{ addr: Address }, [number]>(
					"SELECT addr FROM changes WHERE kind = 'owner' AND seq <= ? ORDER BY seq DESC LIMIT 1",
				)
				.get(seq);
			out.push({ kind: "owner", addr: prev?.addr ?? zeroAddress, name: "0x" });
		}
		return out;
	}
	getChanges(after: number, until: number, limit: number): Change[] {
		return this.db
			.query<ChangeRow, [number, number, number]>(
				"SELECT * FROM changes WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT ?",
			)
			.all(after, until, limit)
			.map(toChange);
	}

	// An L2's commit sources (op and inbox) replay the same events into the same trie, so they share a
	// database, one at a time. Each source's commits stay in it, and only the active source's are read:
	// switching back resumes where that source left off. (Their ids don't collide: game indexes against
	// L1 block * 10000 + ...; skipped ids likewise, and resume state has its own keys.)
	private kind: CommitKind | undefined;

	// Returns the number of other sources' commits set aside.
	useCommitKind(kind: CommitKind): number {
		this.kind = kind;
		this.setState("commitKind", kind);
		return (
			this.db
				.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM commits WHERE json_extract(json, '$.kind') != ?")
				.get(kind)?.n ?? 0
		);
	}

	// -- commits (of the active source)

	private get kindFilter(): [string, string[]] {
		return this.kind ? ["json_extract(json, '$.kind') = ?", [this.kind]] : ["1", []];
	}

	putCommit(c: Commit) {
		const prev = this.db.query<{ json: string }, [number]>("SELECT json FROM commits WHERE id = ?").get(c.id);
		const kind = prev && JSON.parse(prev.json).kind;
		if (kind && kind !== c.kind) throw new Error(`commit ${c.id} belongs to the ${kind} commit source`);
		this.db.run("REPLACE INTO commits (id, status, l2_block, json) VALUES (?, ?, ?, ?)", [
			c.id,
			c.status,
			c.l2Block,
			JSON.stringify(c),
		]);
	}
	getCommit(id: number): Commit | undefined {
		const row = this.db.query<{ json: string }, [number]>("SELECT json FROM commits WHERE id = ?").get(id);
		const c: Commit | undefined = row && JSON.parse(row.json);
		return c && (!this.kind || c.kind === this.kind) ? c : undefined;
	}
	// newest first (by L2 block, then id)
	getCommits(status: CommitStatus | undefined, limit: number): Commit[] {
		const [kind, args] = this.kindFilter;
		const rows = this.db
			.query<{ json: string }, (string | number)[]>(
				`SELECT json FROM commits WHERE ${kind} ${status ? "AND status = ?" : ""} ORDER BY l2_block DESC, id DESC LIMIT ?`,
			)
			.all(...args, ...(status ? [status] : []), limit);
		return rows.map((x) => JSON.parse(x.json));
	}
	countCommits(): Record<CommitStatus, number> {
		const [kind, args] = this.kindFilter;
		const counts = { pending: 0, valid: 0, invalid: 0 };
		for (const { status, n } of this.db
			.query<{ status: CommitStatus; n: number }, string[]>(
				`SELECT status, COUNT(*) AS n FROM commits WHERE ${kind} GROUP BY status`,
			)
			.all(...args)) {
			counts[status] = n;
		}
		return counts;
	}

	putSkipped(id: number, reason: string, at = Math.floor(Date.now() / 1000)) {
		this.db.run("REPLACE INTO skipped (id, reason, at) VALUES (?, ?, ?)", [id, reason, at]);
	}
	// skipped at or after `since` (unix seconds), newest first
	skippedSince(since: number): { id: number; reason: string; at: number }[] {
		return this.db
			.query<{ id: number; reason: string; at: number }, [number]>(
				"SELECT id, reason, at FROM skipped WHERE at >= ? ORDER BY at DESC, id DESC",
			)
			.all(since);
	}
	isSkipped(id: number): boolean {
		return !!this.db.query("SELECT 1 FROM skipped WHERE id = ?").get(id);
	}
}

function toChange(row: ChangeRow): Change {
	return {
		seq: row.seq,
		block: row.block,
		logIndex: row.log_index,
		kind: row.kind,
		addr: row.addr as Address,
		name: bytesToHex(row.name) as Hex,
	};
}
