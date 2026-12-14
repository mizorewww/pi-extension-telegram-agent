import { fmtDateTime } from "../agent/serialize.ts";
import type { Database } from "../db/db.ts";

export class MessageQueryError extends Error {}
export type MessageQuery = Partial<
	Record<"since" | "until" | "text_contains" | "semantic" | "has_media" | "order", string> &
		Record<"before_id" | "after_id" | "reply_to" | "limit", number> & { ids: number[]; sender: number | string }
>;
type Row = Record<"message_id" | "date" | "is_bot", number> &
	Record<"edit_date" | "sender_id" | "reply_to_message_id" | "media_file_size", number | null> &
	Record<"display_name" | "username" | "alias" | "text" | "caption" | "quote", string | null> &
	Record<"forward_origin" | "media_kind" | "media_file_name" | "vision", string | null>;

const [SELECT, JOINS, NAME_SQL] = [
	"SELECT m.message_id,m.date,m.edit_date,m.sender_id,m.display_name,m.username,a.alias,m.is_bot,m.text,m.caption,m.reply_to_message_id,CASE WHEN p.message_id IS NULL THEN m.quote END AS quote,m.forward_origin,json_extract(m.media,'$.kind') AS media_kind,json_extract(m.media,'$.file_name') AS media_file_name,json_extract(m.media,'$.file_size') AS media_file_size,md.vision FROM messages m",
	"LEFT JOIN telegram_control_messages c ON c.chat_id=m.chat_id AND c.message_id=m.message_id LEFT JOIN telegram_control_messages p ON p.chat_id=m.chat_id AND p.message_id=m.reply_to_message_id LEFT JOIN aliases a ON a.chat_id=m.chat_id AND a.user_id=m.sender_id LEFT JOIN media md ON m.media IS NOT NULL AND md.file_unique_id=CAST(json_extract(m.media,'$.file_unique_id') AS TEXT)",
	"(m.display_name=? COLLATE NOCASE OR m.sender_id IN (SELECT sender_id FROM messages WHERE chat_id=? AND display_name=? COLLATE NOCASE))",
] as const;
const parseTime = (v: string, f: string): number => {
	const ms = Date.parse(v);
	if (!Number.isFinite(ms)) throw new MessageQueryError(`${f}: expected an ISO date/time`);
	return Math.floor(ms / 1000);
};
const str = (v: unknown) => (typeof v === "string" ? v : null);
const jtxt = (s: string | null) => (s ? str(JSON.parse(s).text) : null);
function toDto(r: Row) {
	const { sender_id: id, display_name: name, username, alias, media_kind: kind, media_file_name: file_name } = r;
	const sender = { id, name, username, alias: username ? null : alias, is_bot: r.is_bot === 1 };
	const media = kind ? { kind, description: jtxt(r.vision), file_name, file_size: r.media_file_size } : null;
	return Object.assign(
		{ id: r.message_id, date: fmtDateTime(r.date), ts: r.date, edited: r.edit_date != null, sender },
		{ text: r.text ?? r.caption, reply_to: r.reply_to_message_id, quote: jtxt(r.quote) },
		{ forwarded: r.forward_origin != null, media },
	);
}
export function queryMessages(db: Database, chatId: number, q: MessageQuery) {
	if (q.semantic) throw new MessageQueryError("semantic search unavailable; use text_contains");
	const where = ["m.chat_id=?", "c.message_id IS NULL"];
	const args: (string | number)[] = [chatId];
	const add = (c: string, ...v: (string | number)[]) => where.push(c) && args.push(...v);
	if (q.ids !== undefined) add(`m.message_id IN (${q.ids.map(() => "?").join(",")})`, ...q.ids);
	if (q.since !== undefined) add("m.date>=?", parseTime(q.since, "since"));
	if (q.until !== undefined) add("m.date<?", parseTime(q.until, "until"));
	if (q.before_id !== undefined) add("m.message_id<?", q.before_id);
	if (q.after_id !== undefined) add("m.message_id>?", q.after_id);
	if (q.reply_to !== undefined) add("m.reply_to_message_id=?", q.reply_to);
	if (typeof q.sender === "number") add("m.sender_id=?", q.sender);
	else if (q.sender !== undefined) {
		const s = q.sender.trim();
		if (!s || s === "@") throw new MessageQueryError("sender: expected user id, @username, u<N> or name");
		if (s.startsWith("@")) add("m.username=? COLLATE NOCASE", s.slice(1));
		else if (/^u\d+$/.test(s)) add("a.alias=?", s);
		else add(NAME_SQL, q.sender, chatId, q.sender);
	}
	if (q.has_media === "any") where.push("m.media IS NOT NULL");
	else if (q.has_media === "video") where.push("json_extract(m.media,'$.kind') IN ('video','animation','video_note')");
	else if (q.has_media !== undefined) add("json_extract(m.media,'$.kind')=?", q.has_media);
	const needle = q.text_contains;
	const fts = needle && Array.from(needle).length >= 3 ? `"${needle.replaceAll('"', '""')}"` : null;
	const pat = needle && !fts ? `%${needle.replace(/[\\%_]/g, "\\$&")}%` : null;
	if (pat) add("(m.text LIKE ? ESCAPE '\\' OR m.caption LIKE ? ESCAPE '\\')", pat, pat);
	const [order, limit] = [q.order ?? "desc", q.limit ?? 100];
	if (order === "relevance" && !fts) throw new MessageQueryError("relevance requires text_contains of 3+ chars");
	const sort = order === "relevance" ? "f.rank" : `m.message_id ${order === "asc" ? "ASC" : "DESC"}`;
	const ftsJoin = fts ? "JOIN messages_fts f ON f.rowid=m.rowid AND messages_fts MATCH ?" : "";
	const sql = `${SELECT} ${ftsJoin} ${JOINS} WHERE ${where.join(" AND ")} ORDER BY ${sort} LIMIT ?`;
	const rows = db.prepare(sql).all(...(fts ? [fts] : []), ...args, limit + 1) as unknown as Row[];
	const page = rows.slice(0, limit);
	const next = rows.length > limit ? (page.at(-1)?.message_id ?? null) : null;
	const cursors = { next_before_id: order === "desc" ? next : null, next_after_id: order === "asc" ? next : null };
	return { rows: page.map(toDto), ...cursors };
}
