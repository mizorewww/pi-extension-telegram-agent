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

const RICH_MAX_CHARS = 32_768;
const RICH_MAX_BLOCKS = 500;
const RICH_MAX_NODES = 4096;
const RICH_MAX_DEPTH = 16;
const RICH_RAW_MAX_BYTES = 256 * 1024;
const RICH_TRUNCATED = "[rich message truncated]";
const RICH_UNAVAILABLE = "[rich message unavailable]";
const MEDIA_BLOCKS = new Set(["animation", "audio", "document", "photo", "video", "voice_note", "map"]);
const UNKNOWN_KEYS = [
	"text",
	"expression",
	"summary",
	"title",
	"description",
	"alternative_text",
	"caption",
	"credit",
	"label",
	"content",
	"children",
	"blocks",
	"items",
	"cells",
	"button",
	"buttons",
] as const;

type RichState = { nodes: number; blocks: number; truncated: boolean };
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const prefixLines = (v: string, pfx: string) =>
	v
		.split("\n")
		.map((line) => `${pfx}${line}`)
		.join("\n");

function takeCp(value: string, limit: number): { text: string; len: number; done: boolean } {
	if (limit <= 0) return { text: "", len: 0, done: value.length === 0 };
	let len = 0;
	let end = 0;
	for (const ch of value) {
		if (len >= limit) return { text: value.slice(0, end), len, done: false };
		end += ch.length;
		len++;
	}
	return { text: value, len, done: true };
}

function boundStr(value: string, st: RichState): string {
	const res = takeCp(value.replace(/\r\n?/g, "\n"), RICH_MAX_CHARS);
	if (!res.done) st.truncated = true;
	return res.text;
}

function enter(depth: number, st: RichState, block = false): boolean {
	if (depth > RICH_MAX_DEPTH || ++st.nodes > RICH_MAX_NODES || (block && ++st.blocks > RICH_MAX_BLOCKS)) {
		st.truncated = true;
		return false;
	}
	return true;
}

function joinLim(values: Iterable<string>, sep: string, st: RichState): string {
	let out = "";
	let len = 0;
	for (const val of values) {
		if (!val) continue;
		for (const part of [out ? sep : "", val]) {
			if (!part) continue;
			const taken = takeCp(part, RICH_MAX_CHARS - len);
			out += taken.text;
			len += taken.len;
			if (!taken.done) {
				st.truncated = true;
				return out;
			}
		}
	}
	return out;
}

function* mapBounded<T>(items: readonly T[], st: RichState, fn: (item: T) => string): Generator<string> {
	for (const item of items) {
		if (st.truncated) return;
		yield fn(item);
	}
}

function renderInline(v: unknown, d: number, st: RichState): string {
	if (typeof v === "string") return boundStr(v, st);
	if (v == null || typeof v === "boolean" || typeof v === "number") return "";
	if (Array.isArray(v)) {
		if (!enter(d, st)) return "";
		return joinLim(
			mapBounded(v, st, (item) => renderInline(item, d + 1, st)),
			"",
			st,
		);
	}
	if (!isObj(v) || !enter(d, st)) return "";
	if (v.type === "anchor") return "";
	if ("text" in v) return renderInline(v.text, d + 1, st);
	if (v.type === "button" && isObj(v.button)) return renderInline(v.button.text, d + 1, st);
	if (typeof v.expression === "string") return boundStr(v.expression, st);
	if (typeof v.alternative_text === "string") return boundStr(v.alternative_text, st);
	return renderUnknown(v, d + 1, st, "");
}

function renderCaption(v: unknown, d: number, st: RichState): string {
	if (!isObj(v)) return renderInline(v, d, st);
	if (!enter(d, st)) return "";
	return joinLim([renderInline(v.text, d + 1, st), renderInline(v.credit, d + 1, st)], " — ", st);
}

function renderBlocks(v: unknown, d: number, st: RichState): string {
	if (!Array.isArray(v)) return renderBlock(v, d, st);
	if (!enter(d, st)) return "";
	return joinLim(
		mapBounded(v, st, (item) => renderBlock(item, d + 1, st)),
		"\n",
		st,
	);
}

function renderListItem(v: unknown, d: number, st: RichState): string {
	if (!isObj(v) || !enter(d, st)) return "";
	const body = renderBlocks(v.blocks, d + 1, st);
	const rawLabel = typeof v.label === "string" && v.label.trim() ? v.label.trim() : "-";
	const lr = takeCp(rawLabel, 64);
	if (!lr.done) st.truncated = true;
	const box = v.has_checkbox === true ? (v.is_checked === true ? "[x] " : "[ ] ") : "";
	const pfx = `${lr.text} ${box}`;
	if (!body) return pfx.trimEnd();
	return joinLim(
		body.split("\n").map((line, i) => (i === 0 ? `${pfx}${line}` : `  ${line}`)),
		"\n",
		st,
	);
}

function* renderTableParts(v: Record<string, unknown>, d: number, st: RichState): Generator<string> {
	yield renderInline(v.caption, d, st);
	if (!Array.isArray(v.cells) || !enter(d, st)) return;
	for (const row of v.cells) {
		if (st.truncated) return;
		if (!Array.isArray(row) || !enter(d + 1, st)) continue;
		const cells = mapBounded(row, st, (cell) =>
			isObj(cell) && enter(d + 2, st)
				? renderInline(cell.text, d + 3, st)
						.replace(/\n+/g, " ")
						.trim()
				: "",
		);
		yield joinLim(cells, " | ", st);
	}
}

function renderBlock(v: unknown, d: number, st: RichState): string {
	if (typeof v === "string" || Array.isArray(v)) return renderInline(v, d, st);
	if (!isObj(v) || !enter(d, st, true)) return "";
	const t = typeof v.type === "string" ? v.type : "";
	switch (t) {
		case "paragraph":
		case "heading":
		case "pre":
		case "footer":
		case "thinking":
			return renderInline(v.text, d + 1, st);
		case "divider":
			return "---";
		case "mathematical_expression":
			return typeof v.expression === "string" ? boundStr(v.expression, st) : "";
		case "anchor":
			return "";
		case "list":
			return Array.isArray(v.items)
				? joinLim(
						mapBounded(v.items, st, (x) => renderListItem(x, d + 1, st)),
						"\n",
						st,
					)
				: "";
		case "blockquote":
		case "expandable_blockquote": {
			const q = renderBlocks(v.blocks, d + 1, st);
			const c = renderInline(v.credit, d + 1, st);
			return joinLim([q ? prefixLines(q, "> ") : "", c ? `— ${c}` : ""], "\n", st);
		}
		case "pullquote": {
			const q = renderInline(v.text, d + 1, st);
			const c = renderInline(v.credit, d + 1, st);
			return joinLim([q ? prefixLines(q, "> ") : "", c ? `— ${c}` : ""], "\n", st);
		}
		case "collage":
		case "slideshow":
			return joinLim([renderBlocks(v.blocks, d + 1, st), renderCaption(v.caption, d + 1, st)], "\n", st);
		case "table":
			return joinLim(renderTableParts(v, d + 1, st), "\n", st);
		case "details":
			return joinLim([renderInline(v.summary, d + 1, st), renderBlocks(v.blocks, d + 1, st)], "\n", st);
		case "buttons":
			return Array.isArray(v.buttons)
				? joinLim(
						mapBounded(v.buttons, st, (b) => (isObj(b) && enter(d + 1, st) ? renderInline(b.text, d + 2, st) : "")),
						" | ",
						st,
					)
				: "";
		default:
			if (MEDIA_BLOCKS.has(t)) return renderCaption(v.caption, d + 1, st) || `[${t}]`;
			return renderUnknown(v, d + 1, st, "\n");
	}
}

function renderUnknown(v: Record<string, unknown>, d: number, st: RichState, sep: string): string {
	const parts: string[] = [];
	for (const key of UNKNOWN_KEYS) {
		if (st.truncated) break;
		if (!(key in v)) continue;
		if (key === "caption") parts.push(renderCaption(v[key], d + 1, st));
		else if (key === "blocks") parts.push(renderBlocks(v[key], d + 1, st));
		else parts.push(renderInline(v[key], d + 1, st));
	}
	return joinLim(parts, sep, st);
}

function projectRich(v: unknown): string {
	const st: RichState = { nodes: 0, blocks: 0, truncated: false };
	let text = "";
	if (isObj(v) && Array.isArray(v.blocks)) {
		if (enter(0, st)) text = renderBlocks(v.blocks, 1, st);
	} else if (isObj(v)) {
		if (enter(0, st)) text = renderUnknown(v, 1, st, "\n");
	}
	text = text.replace(/^\n+|\n+$/g, "");
	if (!text && !st.truncated) text = RICH_UNAVAILABLE;
	if (st.truncated) {
		const sep = text ? "\n" : "";
		const lim = RICH_MAX_CHARS - sep.length - RICH_TRUNCATED.length;
		text = `${takeCp(text, lim).text}${sep}${RICH_TRUNCATED}`;
	}
	return text;
}

function boundRichSource(v: unknown): string {
	try {
		const raw = JSON.stringify(v);
		if (raw === undefined) throw new TypeError("unserializable");
		const bytes = Buffer.byteLength(raw, "utf8");
		if (bytes > RICH_RAW_MAX_BYTES) {
			return JSON.stringify({ truncated: true, reason: "raw_bytes", raw_bytes: bytes });
		}
		return raw;
	} catch {
		return JSON.stringify({ truncated: true, reason: "unserializable" });
	}
}

function textOf(msg: any): string | null {
	if (msg.rich_message == null) return msg.text ?? null;
	const proj = projectRich(msg.rich_message);
	return proj && proj !== RICH_UNAVAILABLE ? proj : (msg.text ?? proj);
}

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
	const [media, rText, rMedia] = [mediaOf(msg), r ? (textOf(r) ?? r.caption ?? null) : null, r ? mediaOf(r) : null];
	const rWho = r ? { display_name: nameOf(r.from, r.sender_chat), username: r.from?.username ?? null } : null;
	const snap = rWho && (rText || rMedia) ? { ...rWho, text: rText, media: rMedia } : null;
	const richSource = msg.rich_message != null ? boundRichSource(msg.rich_message) : null;
	const row: MessageRow = Object.assign(
		{ chat_id: chat.id, message_id, date, thread_id: msg.message_thread_id ?? null, edit_date: msg.edit_date ?? null },
		{ sender_id: from?.id ?? sc?.id ?? null, display_name: nameOf(from, sc), username: from?.username ?? null },
		{ sender_chat: json(sc), is_bot: from?.is_bot ? 1 : 0, text: textOf(msg), caption: msg.caption ?? null },
		{ entities: json(msg.entities ?? msg.caption_entities), rich_message: richSource, media: json(media) },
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
		const unchanged =
			ex.text === row.text &&
			ex.caption === row.caption &&
			ex.entities === row.entities &&
			ex.rich_message === row.rich_message;
		const same = row.edit_date === ex.edit_date && (!ordered || unchanged);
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
