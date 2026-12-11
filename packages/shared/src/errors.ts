// A failure that says nothing about the request: the network, a provider's timeout, 5xx or internal
// error, a rate limit. RPC clients fail over to the next provider on these (createClient), and an RPC outage doesn't
// use up a commit's attempts (registrar-indexer Attempts).
export class TransientError extends Error {}

export function isTransient(err: unknown): boolean {
	if (isRateLimited(err)) return true;
	type E = {
		name?: string;
		status?: number;
		code?: number | string;
		message?: string;
		details?: string;
		cause?: unknown;
	};
	for (let e = err as E | undefined; e; e = e.cause as E | undefined) {
		if (e instanceof TransientError) return true;
		if (e.name === "TimeoutError") return true;
		if (e.status !== undefined && (e.status === 408 || e.status >= 500)) return true;
		if (/^(ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR)/.test(String(e.code ?? ""))) return true;
		// the provider broke, whatever the code: Alchemy answers -32000 "Internal error" when its node fails
		if (e.code === -32603) return true;
		const text = `${e.message ?? ""} ${e.details ?? ""}`;
		if (/timed? ?out|socket hang up|network error|internal error|unable to complete request/i.test(text)) return true;
	}
	return false;
}

// The transient failures that say "slow down": HTTP 429, a rate-limit message, or a TypeError (fetch
// failed, or viem choking on a throttled provider's reply without a result). A log reader retries the
// same range after these rather than a smaller one.
export function isRateLimited(err: unknown): boolean {
	type E = { status?: number; message?: string; cause?: unknown };
	for (let e = err as E | undefined; e; e = e.cause as E | undefined) {
		if (e instanceof TypeError) return true;
		if (e.status === 429 || /too many requests|rate limit|compute units per second/i.test(e.message ?? "")) return true;
	}
	return false;
}

// The provider can't serve this request at all, whatever is retried: a key without the chain (drpc's
// "Chain not allowed for this key"), a bad key, a method it doesn't have, or a limit of its own on
// proofs (Alchemy's proof window, Infura's 10,000 blocks). Not transient (a commit's attempts count it),
// but the next provider may serve it, so clients fail over on it too.
export function isRefusedByProvider(err: unknown): boolean {
	type E = { status?: number; code?: number | string; message?: string; details?: string; cause?: unknown };
	for (let e = err as E | undefined; e; e = e.cause as E | undefined) {
		if (e.status === 401 || e.status === 403) return true;
		if (e.code === -32601) return true; // method not found
		const text = `${e.message ?? ""} ${e.details ?? ""}`;
		if (
			/chain not allowed|not allowed for this key|unauthorized|invalid api key|method not (found|supported|available)|maximum proof window|getProof is limited to|not a valid request object/i.test(
				text,
			)
		) {
			return true;
		}
	}
	return false;
}

export type RetryOptions = {
	attempts: number; // in all
	delayMs: number; // before the second attempt, doubling after each
	when?: (err: unknown) => boolean; // the failures worth another attempt (default: any)
	onRetry?: (err: unknown, delayMs: number) => void;
};

// The one retry loop: RPC clients (createClient), and readers working around a provider's quirks.
export async function retry<T>(f: () => Promise<T>, options: RetryOptions): Promise<T> {
	const { attempts, delayMs, when = () => true, onRetry } = options;
	for (let i = 1; ; i++) {
		try {
			return await f();
		} catch (err) {
			if (i >= attempts || !when(err)) throw err;
			const ms = delayMs * 2 ** (i - 1);
			onRetry?.(err, ms);
			await new Promise((resolve) => setTimeout(resolve, ms));
		}
	}
}
