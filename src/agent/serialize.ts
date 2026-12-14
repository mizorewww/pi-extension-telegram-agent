import type { Database } from "../db/db.ts";

export type MessageRow = Record<"chat_id" | "message_id" | "date" | "is_bot", number> &
	Record<"thread_id" | "sender_id" | "reply_to_message_id" | "reply_to_sender_id" | "edit_date", number | null> &
	Record<"display_name" | "username" | "sender_tag" | "sender_chat" | "text" | "caption", string | null> &
	Record<"entities" | "rich_message" | "reply_snapshot" | "quote" | "forward_origin" | "media", string | null>;

const PSQL =
	"SELECT display_name,username,COALESCE(text,caption) AS text,media FROM messages WHERE chat_id=? AND message_id=?";
const p2 = (n: number) => String(n).padStart(2, "0");
export function truncateWellFormed(value: string, maxUnits: number): string {
	if (value.length <= maxUnits) return value.toWellFormed();
	let end = Math.max(0, maxUnits);
	if (end > 0 && value.charCodeAt(end - 1) >= 0xd800 && value.charCodeAt(end - 1) <= 0xdbff) end--;
	return value.slice(0, end).toWellFormed();
}

const bound = (t: string, n: number) =>
	t.length > n && n > 12 ? `${truncateWellFormed(t, n - 12)}\n[truncated]` : truncateWellFormed(t, n);
export function fmtDateTime(sec: number): string {
	const d = new Date(sec * 1000);
	const day = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
	return `${day} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
}
const isCtrl = (db: Database, chatId: number, id: number) =>
	Boolean(db.prepare("SELECT 1 FROM telegram_control_messages WHERE chat_id=? AND message_id=?").get(chatId, id));
function aliasOf(db: Database, chatId: number, userId: number): string {
	const r: any = db.prepare("SELECT alias FROM aliases WHERE chat_id=? AND user_id=?").get(chatId, userId);
	if (r) return r.alias;
	const id = db.prepare("INSERT INTO aliases VALUES (?,?,'')").run(chatId, userId).lastInsertRowid;
	db.prepare("UPDATE aliases SET alias=? WHERE rowid=?").run(`u${id}`, id);
	return `u${id}`;
}
function mediaTag(raw: string): string {
	const m: any = JSON.parse(raw);
	if (m.kind === "sticker") return `[sticker${m.sticker_emoji ? ` ${m.sticker_emoji}` : ""}]`;
	if (m.kind === "photo") return "[图片]";
	const [b, k] = [m.file_size as number | undefined, 1024];
	const sz = !b ? "" : b < k ? `${b} B` : b < k * k ? `${Math.round(b / k)} KB` : `${(b / k / k).toFixed(1)} MB`;
	const fn = m.file_name ? `"${String(m.file_name).replaceAll('"', "'")}"` : "";
	return `[${[m.kind, fn, sz, m.duration && `${m.duration}s`].filter(Boolean).join(" ")}]`;
}
export function renderMessages(db: Database, rows: readonly MessageRow[], max = Infinity): string {
	const vis = new Set<number>();
	let last = "";
	const out: string[] = [];
	for (const m of rows) {
		if (isCtrl(db, m.chat_id, m.message_id)) continue;
		const [day, time] = fmtDateTime(m.date).split(" ");
		const name = m.display_name ?? (m.sender_id != null ? String(m.sender_id) : "?");
		const tag = m.username ? `@${m.username}` : m.sender_id != null ? aliasOf(db, m.chat_id, m.sender_id) : "";
		const who = [tag, m.is_bot && "bot", m.sender_tag && `tag:${m.sender_tag}`].filter(Boolean).join(" · ");
		const head = `[${time}] #${m.message_id} ${who ? `${name} (${who})` : name}`;
		const raw = [m.text ?? m.caption, m.media && mediaTag(m.media), m.edit_date && "(edited)"].filter(Boolean);
		const pid = m.reply_to_message_id;
		const anchor = pid == null ? "" : ` ↪ #${pid}`;
		const body = bound(raw.join(" "), Math.max(0, max - head.length - anchor.length - 2));
		let reply = anchor;
		if (pid == null || !isCtrl(db, m.chat_id, pid)) {
			const rLim = Math.max(0, max - head.length - body.length - 2);
			if (pid != null && !vis.has(pid)) {
				const p: any = m.reply_snapshot ? JSON.parse(m.reply_snapshot) : db.prepare(PSQL).get(m.chat_id, pid);
				if (!p) reply += " (原消息不可见)";
				else {
					reply += ` ${p.username ? `@${p.username}` : (p.display_name ?? "?")}`;
					const pt = p.text ? String(p.text).replace(/\s+/g, " ").trim() : "";
					if (pt) reply += ` "${bound(pt, Math.max(0, rLim - reply.length - 3))}"`;
					else if (p.media) reply += ` ${mediaTag(typeof p.media === "string" ? p.media : JSON.stringify(p.media))}`;
				}
			}
			const q: string | undefined = m.quote ? JSON.parse(m.quote).text : undefined;
			if (q) reply += ` quote="${bound(q.replace(/\s+/g, " "), Math.max(0, rLim - reply.length - 9))}"`;
			reply = anchor + bound(reply.slice(anchor.length), Math.max(0, rLim - anchor.length));
		}
		out.push(`${day !== last ? `--- ${day} ---\n` : ""}${head}${reply}:${body ? ` ${body}` : ""}`);
		last = day!;
		vis.add(m.message_id);
	}
	return out.join("\n");
}
