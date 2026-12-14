import { contentText, type Message } from "@earendil-works/pi-ai";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { type Database, transaction } from "../db/db.ts";
import type { BotApi } from "../telegram/api.ts";

const MAX_CATALOG = 120;
type Sticker = { file_id: string; file_unique_id: string; emoji?: string; is_animated?: boolean; is_video?: boolean };
type Row = { short_id: string; sticker_emoji: string | null; vision: string | null };
const mime = (s: Sticker) => (s.is_video ? "video/webm" : s.is_animated ? "application/x-tgsticker" : "image/webp");
const fmtRow = (r: Row) => {
	let v = "";
	try {
		const text = r.vision ? ((JSON.parse(r.vision) as { text?: string }).text ?? "") : "";
		v = text.replace(/\s+/g, " ").trim().slice(0, 60);
	} catch {
		v = "";
	}
	const desc = [r.sticker_emoji, v].filter(Boolean).join(" ");
	return desc ? `${r.short_id}: ${desc}` : r.short_id;
};

export async function loadStickers(db: Database, api: BotApi, sets: string[]): Promise<string> {
	const names = [...new Set(sets)];
	if (!names.length) return "";
	let total = 0;
	const upsert = db.prepare(`INSERT INTO media (file_unique_id, kind, mime, sticker_set, sticker_emoji)
		VALUES (?, 'sticker', ?, ?, ?) ON CONFLICT(file_unique_id) DO UPDATE SET mime = excluded.mime,
		sticker_set = excluded.sticker_set, sticker_emoji = COALESCE(excluded.sticker_emoji, media.sticker_emoji)`);
	const addFile = db.prepare("INSERT OR IGNORE INTO media_file_ids (file_id, file_unique_id) VALUES (?, ?)");
	const setId = db.prepare("UPDATE media SET short_id = 's' || rowid WHERE file_unique_id = ? AND short_id IS NULL");
	for (const name of names) {
		if (total >= MAX_CATALOG) break;
		const res = await api.call<{ stickers?: Sticker[] }>("getStickerSet", { name }).catch(() => null);
		if (!res?.stickers?.length) continue;
		transaction(db, () => {
			for (const s of res.stickers!.slice(0, MAX_CATALOG - total)) {
				upsert.run(s.file_unique_id, mime(s), name, s.emoji ?? null);
				addFile.run(s.file_id, s.file_unique_id);
				setId.run(s.file_unique_id);
				total++;
			}
		});
	}
	const rows = db
		.prepare(`SELECT short_id, sticker_emoji, vision FROM media m WHERE kind = 'sticker' AND short_id IS NOT NULL
		AND sticker_set IN (SELECT value FROM json_each(?))
		AND EXISTS (SELECT 1 FROM media_file_ids f WHERE f.file_unique_id = m.file_unique_id)
		ORDER BY sticker_set, rowid LIMIT ?`)
		.all(JSON.stringify(names), MAX_CATALOG) as unknown as Row[];
	return rows.length ? `# Sticker 目录\n\n${rows.map(fmtRow).join("\n")}` : "";
}

export function projectStickerNotes(messages: readonly Message[], entries: readonly EntryRecord[]): Message[] {
	const notes = new Map<string, string[]>();
	const key = (m: Message) => `${m.timestamp}\0${contentText(m.content)}`;
	for (const e of entries) {
		const ok = e.kind === "telegram.input" || e.kind === "telegram.message";
		const note = ok ? ((e.data as { stickerNote?: string } | undefined)?.stickerNote ?? "") : "";
		for (const m of e.model ?? []) {
			if (m.role !== "user") continue;
			const q = notes.get(key(m)) ?? [];
			q.push(note);
			notes.set(key(m), q);
		}
	}
	return messages.flatMap((m) => {
		const note = m.role === "user" ? notes.get(key(m))?.shift() : undefined;
		return note ? [m, { role: "user", content: note, timestamp: m.timestamp }] : [m];
	});
}
