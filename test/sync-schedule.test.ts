// RegistrarGateway.nextSyncMs: a gateway that can't sync, or has nothing to serve, tries again soon
// (1 s, doubling up to the poll interval) instead of waiting a whole poll.

import { expect, test } from "bun:test";
import { MemoryNodeStore, RegistrarGateway } from "@primary-name-gateway/registrar-gateway";

test("failed syncs retry after 1, 2, 4 s... up to the poll interval", async () => {
	const down = Bun.serve({ port: 0, fetch: () => new Response("down", { status: 503 }) });
	const gateway = new RegistrarGateway(new MemoryNodeStore(), { indexerURLs: [down.url.origin], keepCommits: 2 });
	try {
		const delays: number[] = [];
		for (let i = 0; i < 7; i++) {
			await gateway.sync().catch(() => {});
			delays.push(gateway.nextSyncMs(30_000));
		}
		expect(delays).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]);
	} finally {
		down.stop(true);
	}
});
