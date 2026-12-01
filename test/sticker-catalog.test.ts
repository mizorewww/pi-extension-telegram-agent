// Cache-safe append-only sticker additions never mutate the frozen catalog block, respect note budgets and compaction visibility, deduplicate emoji labels, and classify animated GIF stickers with still-image fallback.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync as Database } from "node:sqlite";
import { test } from "node:test";
import { isAnimatedGif, isGifBytes, isVideoMedia, isVisionMedia } from "../src/media/local-cache.ts";
import { prepareMediaImages } from "../src/media/prepare-images.ts";
import {
	assignStickerShortId,
	stickerCatalogAdditions,
	stickerCatalogSnapshot,
	visibleCatalogStickerIds,
} from "../src/media/sticker-catalog.ts";

function schemaDb() {
	const db = new Database(":memory:");
	db.exec(readFileSync("src/db/schema.sql", "utf8"));
	return db;
}

function addSticker(
	db: Database,
	id: string,
	setName: string,
	emoji: string | null,
	visionText: string | null,
	mime = "image/webp",
) {
	db.prepare(
		"INSERT INTO media (file_unique_id, kind, mime, sticker_set, sticker_emoji, vision) VALUES (?, 'sticker', ?, ?, ?, ?)",
	).run(id, mime, setName, emoji, visionText ? JSON.stringify({ text: visionText }) : null);
	db.prepare("INSERT INTO media_file_ids (file_id, file_unique_id) VALUES (?, ?)").run(`fid_${id}`, id);
	assignStickerShortId(db, id);
}

// Valid 1x1 single-frame and 2-frame GIF89a fixtures for magic-byte & still-image fallback checks.
const GIF_HEADER_GCT = [
	0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff,
];
const GIF_FRAME_1 = [
	0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00, 0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02,
	0x02, 0x4c, 0x01, 0x00,
];
const GIF_FRAME_2 = [
	0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00, 0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02,
	0x02, 0x44, 0x01, 0x00,
];
const STATIC_GIF = Uint8Array.from([...GIF_HEADER_GCT, ...GIF_FRAME_1, 0x3b]);
const ANIMATED_GIF = Uint8Array.from([...GIF_HEADER_GCT, ...GIF_FRAME_1, ...GIF_FRAME_2, 0x3b]);

test("append-only sticker catalog additions preserve frozen block, respect budget and compaction, and deduplicate emoji labels", () => {
	const db = schemaDb();
	try {
		addSticker(db, "u1", "pack", "😺", "😺 smiling cat");
		addSticker(db, "u2", "pack", "🔥", "thumbs up");

		const frozen = stickerCatalogSnapshot(db, ["pack"]);
		const frozenBlockBefore = frozen.block;
		assert.ok(frozen.block.includes("s1: 😺 smiling cat"));
		assert.ok(!frozen.block.includes("😺 😺"));
		assert.ok(frozen.block.includes("s2: 🔥 thumbs up"));

		// No additions yet -> empty note, known ids unchanged.
		const none = stickerCatalogAdditions(db, ["pack"], frozen.ids);
		assert.equal(none.note, "");
		assert.equal(none.ids, frozen.ids);

		// Add 22 new stickers to verify 20-per-batch paging, budget fitting, and compaction recovery.
		for (let i = 3; i <= 24; i++) {
			addSticker(db, `u${i}`, "pack", "✨", `✨ item ${i}`);
		}
		// Tight budget fits only complete lines and does not mark unfitted stickers as known.
		const headerLen = "〔系统附注〕表情库新收了这些，之后也可以发：\n".length;
		const firstLineLen = "s3: ✨ item 3".length;
		const tiny = stickerCatalogAdditions(db, ["pack"], frozen.ids, headerLen + firstLineLen - 1);
		assert.equal(tiny.note, "");
		assert.equal(tiny.ids, frozen.ids);

		const oneLine = stickerCatalogAdditions(db, ["pack"], frozen.ids, headerLen + firstLineLen);
		assert.equal(oneLine.note.split("\n").length - 1, 1);
		assert.ok(oneLine.note.includes("s3: ✨ item 3"));
		assert.ok(!oneLine.note.includes("s4:"));

		// Visible ids derive from frozen block + retained notes; once compaction drops `oneLine.note`, s3 is re-announced.
		const retainedKnown = visibleCatalogStickerIds(frozen.ids, [oneLine.note]);
		assert.deepEqual(retainedKnown, ["s1", "s2", "s3"]);
		const afterCompaction = visibleCatalogStickerIds(frozen.ids, []);
		assert.deepEqual(afterCompaction, ["s1", "s2"]);

		const batch1 = stickerCatalogAdditions(db, ["pack"], afterCompaction);
		assert.equal(frozen.block, frozenBlockBefore);
		assert.equal(batch1.note.split("\n").length - 1, 20);
		assert.ok(batch1.note.includes("s3: ✨ item 3"));
		assert.ok(!batch1.note.includes("✨ ✨"));
		assert.ok(!batch1.note.includes("s23:"));

		const batch2 = stickerCatalogAdditions(db, ["pack"], visibleCatalogStickerIds(frozen.ids, [batch1.note]));
		assert.equal(batch2.note.split("\n").length - 1, 2);
		assert.ok(batch2.note.includes("s23: ✨ item 23"));
		assert.ok(batch2.note.includes("s24: ✨ item 24"));

		const batch3 = stickerCatalogAdditions(
			db,
			["pack"],
			visibleCatalogStickerIds(frozen.ids, [batch1.note, batch2.note]),
		);
		assert.equal(batch3.note, "");
	} finally {
		db.close();
	}
});

test("GIF stickers are detected from bytes and retain still-image fallback without ffmpeg", async () => {
	assert.equal(isVideoMedia("sticker", "image/gif"), true);
	assert.equal(isVisionMedia("sticker", "image/gif"), true);
	assert.equal(isVideoMedia("sticker", "video/webm"), true);
	assert.equal(isVideoMedia("sticker", "image/webp"), false);

	assert.equal(isGifBytes(STATIC_GIF), true);
	assert.equal(isAnimatedGif(STATIC_GIF), false);
	assert.equal(isGifBytes(ANIMATED_GIF), true);
	assert.equal(isAnimatedGif(ANIMATED_GIF), true);

	const db = schemaDb();
	const cacheDir = mkdtempSync(join(tmpdir(), "pi-tg-gif-sticker-"));
	try {
		// Even when Telegram DB mime is image/webp, animated GIF bytes fall back to still-image preparation if ffmpeg is absent.
		addSticker(db, "gif_u1", "pack", "🎉", null, "image/webp");
		const api = {
			getFile: async () => ({ file_path: "stickers/file_1.gif" }),
			downloadFile: async () => ANIMATED_GIF,
		};
		const prepared = await prepareMediaImages(db, api, "gif_u1", { cacheDir, videoTranscoder: false });
		assert.equal(prepared.ok, true);
		assert.equal(prepared.kind, "static");
		assert.equal(prepared.images.length, 1);
	} finally {
		db.close();
		rmSync(cacheDir, { recursive: true, force: true });
	}
});
