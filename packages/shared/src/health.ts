// GET /health on the indexer and the gateway, for uptime monitors: 200 when nothing is wrong, 503 with
// the problems otherwise. Warnings are worth a look but don't fail it.
import type { CommitKind } from "./types.js";

export type Health = { ok: boolean; problems: string[]; warnings: string[] };

// How long a chain can go without a new valid commit before something is wrong: a few times the pace
// of its commits (OP Stack and Arbitrum: 20 minutes to an hour, the batch inbox: 10 minutes, Scroll:
// 1.3–2 hours, Linea: a few hours).
export const MAX_COMMIT_AGE_SEC: Record<CommitKind, number> = {
	op: 4 * 3600,
	arbitrum: 4 * 3600,
	inbox: 2 * 3600,
	scroll: 6 * 3600,
	linea: 12 * 3600,
};

export function health(problems: string[], warnings: string[] = []): Health {
	return { ok: !problems.length, problems, warnings };
}

export function healthResponse(h: Health): Response {
	return Response.json(h, {
		status: h.ok ? 200 : 503,
		headers: { "cache-control": "no-store", "access-control-allow-origin": "*" },
	});
}

// A problem if no commit became valid within maxAgeSec. A process that just started gets maxAgeSec
// from its start to find one (a restart after downtime still holds the old commits).
export function staleCommit(
	validAt: number | undefined,
	startedAt: number,
	maxAgeSec: number,
	now = nowSec(),
): string | undefined {
	if (now - Math.max(validAt ?? 0, startedAt) <= maxAgeSec) return;
	return validAt
		? `no new valid commit in ${ago(now - validAt)} (limit ${ago(maxAgeSec)})`
		: `no valid commit in the ${ago(now - startedAt)} since starting (limit ${ago(maxAgeSec)})`;
}

export function nowSec(): number {
	return Math.floor(Date.now() / 1000);
}

// 45 s, 12 min, 3 h 5 min, 2 d 4 h
export function ago(sec: number): string {
	const s = Math.max(0, Math.round(sec));
	if (s < 60) return `${s} s`;
	if (s < 3600) return `${Math.floor(s / 60)} min`;
	const h = Math.floor(s / 3600);
	if (h < 48) return `${h} h${s % 3600 >= 60 ? ` ${Math.floor((s % 3600) / 60)} min` : ""}`;
	return `${Math.floor(h / 24)} d${h % 24 ? ` ${h % 24} h` : ""}`;
}
