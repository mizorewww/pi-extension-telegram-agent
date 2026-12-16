// An unaddressed message starts at most one turn, only the newest one is judged, and a reply it needs is not dropped.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type AmbientCandidate, AmbientGate, type AmbientHost, type SamplingState } from "../src/agent/ambient.ts";
import type { MessageRow } from "../src/agent/serialize.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const msg = (id: number): AmbientCandidate => ({ updateId: id, row: { message_id: id } as MessageRow });

function harness(init: SamplingState = "idle") {
	const h = {
		st: init as SamplingState,
		blocked: false,
		unanswered: true,
		judged: [] as number[],
		resumed: [] as number[],
		gate: null as unknown as AmbientGate,
		decide: async (_id: number) => true,
	};
	const host: AmbientHost = {
		blocked: () => h.blocked,
		state: async () => (h.blocked ? "stopping" : h.st),
		cooldownLeft: () => 0,
		decide: async (row) => {
			h.judged.push(row.message_id);
			return h.decide(row.message_id);
		},
		unanswered: async () => h.unanswered,
		reread: (row) => row,
		resume: async (c) => {
			h.resumed.push(c.updateId);
			h.st = "busy";
		},
	};
	h.gate = new AmbientGate(host);
	/** What the runtime does with an unaddressed message: admit, submit, defer when recorded. */
	const admit = async (c: AmbientCandidate) => {
		const v = await h.gate.admit(c, async () => {});
		if (v.kind === "record" && v.retry !== undefined) h.gate.defer(c, v.retry);
		return v.kind;
	};
	return { h, admit };
}

test("an idle yes speaks once and leaves nothing to reconsider", async () => {
	const { h, admit } = harness();
	assert.equal(await admit(msg(1)), "speak");
	await sleep(250);
	assert.deepEqual(h.resumed, []);
	assert.deepEqual(h.judged, [1]);
});

test("messages during a turn collapse into one later decision on the newest", async () => {
	const { h, admit } = harness("busy");
	assert.equal(await admit(msg(1)), "record");
	assert.equal(await admit(msg(2)), "record");
	assert.deepEqual(h.judged, []);
	h.st = "idle";
	h.gate.kick();
	await sleep(250);
	assert.deepEqual(h.judged, [2]);
	assert.deepEqual(h.resumed, [2]);
});

test("a newer message during a decision supersedes it without a second turn", async () => {
	const { h, admit } = harness();
	let release!: () => void;
	const first = new Promise<void>((r) => {
		release = r;
	});
	h.decide = async (id) => {
		if (id === 1) await first;
		return true;
	};
	const one = admit(msg(1));
	await sleep(10);
	assert.equal(await admit(msg(2)), "record");
	release();
	assert.equal(await one, "record");
	await sleep(250);
	assert.deepEqual(h.judged, [1, 2]);
	assert.deepEqual(h.resumed, [2]);
});

test("an answered context or a stopping runtime starts no turn", async () => {
	const answered = harness("busy");
	await answered.admit(msg(1));
	answered.h.unanswered = false;
	answered.h.st = "idle";
	answered.h.gate.kick();
	const stopping = harness("busy");
	await stopping.admit(msg(1));
	stopping.h.blocked = true;
	stopping.h.st = "idle";
	stopping.h.gate.kick();
	await sleep(250);
	assert.deepEqual(answered.h.resumed, []);
	assert.deepEqual(stopping.h.resumed, []);
});
