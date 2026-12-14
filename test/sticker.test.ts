// Positional notes must never rewrite provider history or poison native compaction input.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { projectStickerNotes } from "../src/media/sticker-catalog.ts";
test("sticker projection preserves prefixes and native stored messages", () => {
	const first = Object.freeze({ role: "user", content: "same batch", timestamp: 1 }) as Message;
	const second = Object.freeze({ role: "user", content: "same batch", timestamp: 1 }) as Message;
	const next = Object.freeze({ role: "user", content: "new batch", timestamp: 2 }) as Message;
	const entries = [
		{ kind: "telegram.message", model: [first], data: { stickerNote: "" } },
		{ kind: "telegram.input", model: [second], data: { stickerNote: "〔系统附注〕sticker s1" } },
	] as unknown as EntryRecord[];
	for (const entry of entries) {
		Object.freeze(entry.data);
		Object.freeze(entry.model);
		Object.freeze(entry);
	}
	const before = JSON.stringify(entries);
	const initial = projectStickerNotes([first, second], entries);
	assert.deepEqual(initial, [first, second, { role: "user", content: "〔系统附注〕sticker s1", timestamp: 1 }]);
	const later = projectStickerNotes(
		[first, second, next],
		[
			...entries,
			{
				kind: "telegram.message",
				model: [next],
				data: { stickerNote: "〔系统附注〕sticker s2" },
			} as unknown as EntryRecord,
		],
	);
	assert.deepEqual(later.slice(0, initial.length), initial);
	assert.deepEqual(later.slice(initial.length), [
		next,
		{ role: "user", content: "〔系统附注〕sticker s2", timestamp: 2 },
	]);
	assert.equal(JSON.stringify(entries), before);
	assert.deepEqual(
		entries.flatMap((entry) => entry.model ?? []),
		[first, second],
	);
});
