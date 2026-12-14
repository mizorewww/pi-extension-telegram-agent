import type { MessageRow } from "../agent/serialize.ts";
import { type Database, transaction } from "../db/db.ts";

type Kind = "inserted" | "edited" | "duplicate" | "ignored";
export type IngestResult = { kind: Kind; chatId?: number; messageId?: number };
const OTHER = ["animation", "video", "video_note", "document", "voice", "audio"] as const;
const [COLS, UPD, MEDIA_SQL, REV_SQL, PREV_SQL, BACKFILL_SQL, SHORT_SQL, RAW_SQL] = [
	"chat_id,message_id,date,thread_id,sender_id,display_name,username,sender_tag,sender_chat,is_bot,text,caption,entities,rich_message,reply_to_message_id,reply_to_sender_id,reply_snapshot,quote,forward_origin,edit_date,media",
	"UPDATE messages SET text=:text,caption=:caption,entities=:entities,rich_message=:rich_message,reply_to_sender_id=COALESCE(:reply_to_sender_id,reply_to_sender_id),reply_snapshot=COALESCE(reply_snapshot,:reply_snapshot),edit_date=:edit_date WHERE chat_id=:chat_id AND message_id=:message_id",
	"INSERT INTO media (file_unique_id,kind,mime,sticker_set,sticker_emoji) VALUES (?,?,?,?,?) ON CONFLICT(file_unique_id) DO UPDATE SET mime=COALESCE(excluded.mime,media.mime),sticker_set=COALESCE(excluded.sticker_set,media.sticker_set),sticker_emoji=COALESCE(excluded.sticker_emoji,media.sticker_emoji)",
	"INSERT OR IGNORE INTO message_revisions (chat_id,message_id,edit_date,text,caption,entities,rich_message) VALUES (:chat_id,:message_id,:edit_date,:text,:caption,:entities,:rich_message)",
	"SELECT text,caption,entities,rich_message,date,edit_date FROM messages WHERE chat_id=? AND message_id=?",
	"UPDATE messages SET reply_snapshot=:reply_snapshot WHERE chat_id=:chat_id AND message_id=:message_id AND reply_snapshot IS NULL",
	"UPDATE media SET short_id='s'||rowid WHERE file_unique_id=? AND short_id IS NULL",
	"INSERT OR IGNORE INTO raw_updates VALUES (?,?,?)",
] as const;
const INS = `INSERT OR IGNORE INTO messages (${COLS}) VALUES (${COLS.replace(/\w+/g, ":$&")})`;
const json = (v: unknown) => (v != null ? JSON.stringify(v) : null);
const nameOf = (f: any, sc: any) => (f ? [f.first_name, f.last_name].filter(Boolean).join(" ") : sc?.title) || null;

function runNamed(db: Database, sql: string, params: object, ignore = false) {
	const stmt = db.prepare(sql);
	stmt.setAllowBareNamedParameters(true);
	if (ignore) stmt.setAllowUnknownNamedParameters(true);
	return stmt.run(params as Record<string, string | number | null>);
}
function mediaOf(msg: any): Record<string, any> | null {
	const kind = msg.photo?.length ? "photo" : msg.sticker ? "sticker" : OTHER.find((k) => msg[k]);
	if (!kind) return null;
	const m = kind === "photo" ? msg.photo.at(-1) : msg[kind];
	const sMime = m.is_video ? "video/webm" : m.is_animated ? "application/x-tgsticker" : "image/webp";
	const fn = typeof m.file_name === "string" ? m.file_name.replace(/[\u0000-\u001f\u007f]+/g, " ").trim() : "";
	const out: Record<string, any> = { kind, file_unique_id: m.file_unique_id, file_id: m.file_id, width: m.width };
	Object.assign(out, { height: m.height, mime: kind === "sticker" ? sMime : m.mime_type });
	if (kind === "sticker") Object.assign(out, { sticker_set: m.set_name, sticker_emoji: m.emoji });
	if (fn) out.file_name = fn.slice(0, 120);
	for (const k of ["file_size", "duration"]) if (Number.isSafeInteger(m[k])) out[k] = m[k];
	return out;
}
function persist(db: Database, msg: any, edited = false, ordered = false): { res: IngestResult; row: MessageRow } {
	const { chat, message_id, date = 0, from = null, sender_chat: sc = null, reply_to_message: r } = msg;
	const [media, rText, rMedia] = [mediaOf(msg), r ? (r.text ?? r.caption ?? null) : null, r ? mediaOf(r) : null];
	const rWho = r ? { display_name: nameOf(r.from, r.sender_chat), username: r.from?.username ?? null } : null;
	const snap = rWho && (rText || rMedia) ? { ...rWho, text: rText, media: rMedia } : null;
	const row: MessageRow = Object.assign(
		{ chat_id: chat.id, message_id, date, thread_id: msg.message_thread_id ?? null, edit_date: msg.edit_date ?? null },
		{ sender_id: from?.id ?? sc?.id ?? null, display_name: nameOf(from, sc), username: from?.username ?? null },
		{ sender_chat: json(sc), is_bot: from?.is_bot ? 1 : 0, text: msg.text ?? null, caption: msg.caption ?? null },
		{ entities: json(msg.entities ?? msg.caption_entities), rich_message: json(msg.rich_message), media: json(media) },
		{ reply_to_message_id: r?.message_id ?? null, reply_to_sender_id: r?.from?.id ?? r?.sender_chat?.id ?? null },
		{ reply_snapshot: json(snap), quote: json(msg.quote), forward_origin: json(msg.forward_origin), sender_tag: null },
	);
	if (media) {
		const { file_unique_id: uid, file_id: fid, kind } = media;
		db.prepare(MEDIA_SQL).run(uid, kind, media.mime ?? null, media.sticker_set ?? null, media.sticker_emoji ?? null);
		db.prepare("INSERT OR IGNORE INTO media_file_ids VALUES (?,?)").run(fid, uid);
		if (kind === "sticker") db.prepare(SHORT_SQL).run(uid);
	}
	const id = { chatId: chat.id as number, messageId: message_id as number };
	const ex: any = edited ? db.prepare(PREV_SQL).get(chat.id, message_id) : null;
	if (ex) {
		const same = row.edit_date === ex.edit_date && (!ordered || ex.text === row.text);
		if (ex.edit_date != null && row.edit_date != null && (row.edit_date < ex.edit_date || same))
			return { res: { kind: "duplicate", ...id }, row };
		runNamed(db, REV_SQL, { ...ex, chat_id: chat.id, message_id, edit_date: ex.edit_date ?? ex.date }, true);
		runNamed(db, UPD, row, true);
		return { res: { kind: "edited", ...id }, row };
	}
	if (runNamed(db, INS, row).changes) return { res: { kind: "inserted", ...id }, row };
	if (row.reply_snapshot) runNamed(db, BACKFILL_SQL, row, true);
	return { res: { kind: "duplicate", ...id }, row };
}
export function ingestUpdate(db: Database, update: any, groupChatId: number): IngestResult {
	const raw = db.prepare(RAW_SQL).run(update.update_id, Math.floor(Date.now() / 1000), JSON.stringify(update));
	if (raw.changes === 0) return { kind: "duplicate" };
	const msg = update.message ?? update.edited_message;
	if (!msg || msg.chat?.id !== groupChatId) return { kind: "ignored" };
	return persist(db, msg, Boolean(!update.message && update.edited_message)).res;
}
export const insertSentMessage = (db: Database, raw: any): MessageRow => persist(db, raw).row;
export function persistEditedControlMessage(db: Database, raw: Record<string, unknown>): void {
	transaction(db, () => persist(db, raw, true, true));
}
