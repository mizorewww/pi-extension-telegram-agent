import { Socket } from "node:net";
import assert from "node:assert/strict";
// The test preload blocks every external fetch, so `npm test` can never make a paid call.

import { test } from "node:test";

test("npm test rejects paid/external fetches even when real credentials exist", async () => {
	assert.throws(() => new Socket().connect(443, "outside.invalid"), /external network is disabled/);
	await assert.rejects(fetch("https://127.invalid"), /external network is disabled/);
	await assert.rejects(fetch("https://api.search.tinyfish.ai/?query=must-not-run"), {
		message: "external network is disabled in npm test",
	});
});
