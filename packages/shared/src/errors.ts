// A failure that says nothing about the request: the network, a provider's timeout or 5xx, a rate
// limit. RPC clients fail over to the next provider on these (createClient), and an RPC outage doesn't
// use up a commit's attempts (registrar-indexer Attempts).
export class TransientError extends Error {}

export function isTransient(err: unknown): boolean {
	type E = { name?: string; status?: number; code?: string; message?: string; cause?: unknown };
	for (let e = err as E | undefined; e; e = e.cause as E | undefined) {
		if (e instanceof TransientError || e instanceof TypeError) return true; // TypeError: fetch failed
		if (e.name === "TimeoutError") return true;
		if (e.status !== undefined && (e.status === 408 || e.status === 429 || e.status >= 500)) return true;
		if (/^(ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR)/.test(e.code ?? "")) return true;
		if (/too many requests|rate limit|timed? ?out|socket hang up|network error/i.test(e.message ?? "")) return true;
	}
	return false;
}
