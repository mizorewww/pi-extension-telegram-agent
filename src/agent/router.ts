import type { Database } from "../db/db.ts";
import type { MessageRow } from "./serialize.ts";

export type DirectReason = "mention" | "reply" | "name";
export type TriggerResult = "started" | "recorded" | "skipped_stopping";
export type BotIdentity = { userId: number; username: string; name: string };
type Kind = "inserted" | "edited";
export type IncomingMessage = { updateId: number; kind: Kind; row: MessageRow; direct: DirectReason | null };
export type RoutingRuntime = { admitTelegram(input: IncomingMessage): Promise<TriggerResult> };
type Entity = { type: string; offset: number; length: number; user?: { id: number } };

export function nameKeywordTrigger(text: string | null, name: string): boolean {
	if (!text || !name) return false;
	const b = (c: string, s: string) => (/[A-Za-z0-9_]/.test(c) ? s : "");
	const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`${b(name[0]!, "(?<![A-Za-z0-9_])")}${esc}${b(name.at(-1)!, "(?![A-Za-z0-9_])")}`, "i").test(text);
}
export function directReason(db: Database, row: MessageRow, bot: BotIdentity): DirectReason | null {
	const text = row.text ?? row.caption;
	const tag = bot.username ? `@${bot.username.toLowerCase()}` : "";
	for (const e of row.entities ? (JSON.parse(row.entities) as Entity[]) : []) {
		if (tag && e.type === "mention" && text?.slice(e.offset, e.offset + e.length).toLowerCase() === tag)
			return "mention";
		if (e.type === "text_mention" && e.user?.id === bot.userId) return "mention";
	}
	if (row.reply_to_message_id != null) {
		if (row.reply_to_sender_id === bot.userId) return "reply";
		const q = "SELECT sender_id FROM messages WHERE chat_id = ? AND message_id = ?";
		const p = db.prepare(q).get(row.chat_id, row.reply_to_message_id) as { sender_id: number | null } | undefined;
		if (p?.sender_id === bot.userId) return "reply";
	}
	return nameKeywordTrigger(text, bot.name) ? "name" : null;
}
export class MessageRouter {
	constructor(
		private db: Database,
		private bot: BotIdentity,
		private runtime: RoutingRuntime,
	) {}
	async route(result: { kind: string; updateId: number }, row: MessageRow): Promise<void> {
		if (row.sender_id === this.bot.userId || (result.kind !== "inserted" && result.kind !== "edited")) return;
		const direct = row.is_bot ? null : directReason(this.db, row, this.bot);
		const out = await this.runtime.admitTelegram({ updateId: result.updateId, kind: result.kind, row, direct });
		if (out === "skipped_stopping") throw new Error("Telegram request awaits runtime admission");
	}
}
