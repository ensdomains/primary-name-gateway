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

// The provider can't serve this request at all, whatever is retried: a key without the chain (drpc's
// "Chain not allowed for this key"), a bad key, a method it doesn't have. Not transient (a commit's
// attempts count it), but the next provider may serve it, so clients fail over on it too.
export function isRefusedByProvider(err: unknown): boolean {
	type E = { status?: number; code?: number | string; message?: string; details?: string; cause?: unknown };
	for (let e = err as E | undefined; e; e = e.cause as E | undefined) {
		if (e.status === 401 || e.status === 403) return true;
		if (e.code === -32601) return true; // method not found
		const text = `${e.message ?? ""} ${e.details ?? ""}`;
		if (
			/chain not allowed|not allowed for this key|unauthorized|invalid api key|method not (found|supported|available)/i.test(
				text,
			)
		) {
			return true;
		}
	}
	return false;
}
