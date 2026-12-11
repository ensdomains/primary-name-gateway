// Which failures use up a commit's attempts (indexer.ts Attempts): an RPC outage shouldn't skip a
// commit for good, but a broken commit, or an outage that lasts past transientRetrySec, still is.

import { expect, test } from "bun:test";
import { Attempts, isTransient, TransientError } from "@primary-name-gateway/registrar-indexer";
import { HttpRequestError, InvalidInputRpcError, RpcRequestError, TimeoutError } from "viem";

const url = "https://rpc.example";

test("transient: a provider's internal error, whatever its code", () => {
	// Alchemy (Optimism, 2026-12-07): -32000 "Internal error", which viem reports as invalid input
	const alchemy = new RpcRequestError({ body: {}, url, error: { code: -32000, message: "Internal error" } });
	expect(isTransient(new InvalidInputRpcError(alchemy))).toBeTrue();
	expect(isTransient(new RpcRequestError({ body: {}, url, error: { code: -32603, message: "oops" } }))).toBeTrue();
	expect(
		isTransient(
			new RpcRequestError({
				body: {},
				url,
				error: { code: -32001, message: "Unable to complete request at this time." },
			}),
		),
	).toBeTrue();
});

test("transient: Alchemy's compute-unit rate limit", () => {
	const message = "Your app has exceeded its compute units per second capacity.";
	expect(isTransient(new RpcRequestError({ body: {}, url, error: { code: 429, message } }))).toBeTrue();
});

test("transient: the network, timeouts, 5xx, rate limits", () => {
	expect(isTransient(new HttpRequestError({ url, status: 503 }))).toBeTrue();
	expect(isTransient(new HttpRequestError({ url, status: 429 }))).toBeTrue();
	expect(isTransient(new HttpRequestError({ url, cause: new TypeError("fetch failed") }))).toBeTrue();
	expect(isTransient(new TimeoutError({ body: {}, url }))).toBeTrue();
	expect(isTransient(Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" }))).toBeTrue();
	expect(isTransient(new Error("wrapped", { cause: new TransientError("beacon blobs 1: 503") }))).toBeTrue();
	expect(
		isTransient(new RpcRequestError({ body: {}, url, error: { code: -32005, message: "Too Many Requests" } })),
	).toBeTrue();
});

test("not transient: the provider answered, or the commit is broken", () => {
	expect(isTransient(new HttpRequestError({ url, status: 400 }))).toBeFalse();
	expect(
		isTransient(new RpcRequestError({ body: {}, url, error: { code: -32000, message: "missing trie node" } })),
	).toBeFalse();
	expect(isTransient(new Error("output root mismatch"))).toBeFalse();
	expect(isTransient(undefined)).toBeFalse();
});

test("transient failures don't count until transientRetrySec; others do", () => {
	const a = new Attempts(3, 60);
	const outage = new HttpRequestError({ url, status: 502 });
	for (let t = 0; t < 59_000; t += 1000)
		expect(a.fail(1, outage, t)).toEqual({ skip: false, counted: 0, transient: true });
	// still failing a minute later: it counts now
	expect(a.fail(1, outage, 60_000)).toEqual({ skip: false, counted: 1, transient: false });
	expect(a.fail(1, outage, 61_000).counted).toBe(2);
	expect(a.fail(1, outage, 62_000)).toEqual({ skip: true, counted: 3, transient: false });

	const broken = new Error("bad blob");
	expect(a.fail(2, broken, 0).skip).toBeFalse();
	expect(a.fail(2, broken, 0).skip).toBeFalse();
	expect(a.fail(2, broken, 0)).toEqual({ skip: true, counted: 3, transient: false });
	expect(a.describe({ counted: 2, transient: false })).toBe("attempt 2 of 3 failed");
});
