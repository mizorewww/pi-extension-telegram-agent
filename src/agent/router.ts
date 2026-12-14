// Trigger routing: every non-self group message is admitted to Pi once. Human @/reply/name
// always triggers input; other messages are judged when idle or recorded passively for context.

import type { DatabaseSync as Database } from "node:sqlite";
import { log } from "../observability/log.ts";
import type { IngestResult } from "../telegram/ingest.ts";
import type { MessageRow } from "./serialize.ts";

export type DirectReason = "mention" | "reply" | "name";
export type TriggerResult = "started" | "recorded" | "skipped_stopping";

export interface IncomingMessage {
	updateId: number;
	kind: "inserted" | "edited";
	row: MessageRow;
	direct: DirectReason | null;
}

export interface RoutingRuntime {
	admitTelegram(input: IncomingMessage): Promise<TriggerResult>;
}

export interface BotIdentity {
	userId: number;
	username: string;
	name: string;
}

interface TgEntity {
	type: string;
	offset: number;
	length: number;
	user?: { id: number };
}

/** A mention/text_mention, a reply to the bot, or its configured name in the text. */
export function directReason(db: Database, row: MessageRow, bot: BotIdentity): DirectReason | null {
	const text = row.text ?? row.caption;
	if (row.entities) {
		for (const e of JSON.parse(row.entities) as TgEntity[]) {
			if (
				e.type === "mention" &&
				text?.slice(e.offset, e.offset + e.length).toLowerCase() === `@${bot.username.toLowerCase()}`
			)
				return "mention";
			if (e.type === "text_mention" && e.user?.id === bot.userId) return "mention";
		}
	}
	if (row.reply_to_message_id != null) {
		if (row.reply_to_sender_id === bot.userId) return "reply";
		const parent = db
			.prepare("SELECT sender_id FROM messages WHERE chat_id = ? AND message_id = ?")
			.get(row.chat_id, row.reply_to_message_id) as { sender_id: number | null } | null;
		if (parent?.sender_id === bot.userId) return "reply";
	}
	return nameKeywordTrigger(text, bot.name) ? "name" : null;
}

/**
 * The configured name appears in the text (e.g. "小雪你怎么看"). A name edge made of ASCII
 * letters/digits must sit on a word boundary and matches case-insensitively, so "Al" does not fire
 * on "Also"; CJK names have no word boundaries and match as written.
 */
export function nameKeywordTrigger(text: string | null, name: string): boolean {
	if (!text || !name) return false;
	const word = /[A-Za-z0-9_]/;
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const before = word.test(name[0]!) ? "(?<![A-Za-z0-9_])" : "";
	const after = word.test(name.at(-1)!) ? "(?![A-Za-z0-9_])" : "";
	return new RegExp(`${before}${escaped}${after}`, "i").test(text);
}

export class MessageRouter {
	constructor(
		private readonly db: Database,
		private readonly bot: BotIdentity,
		private readonly runtime: RoutingRuntime,
	) {}

	/** Runs inside the poller's durable handoff; replays are deduplicated by Pi's request id. */
	async route(result: Pick<IngestResult, "kind"> & { updateId: number }, row: MessageRow): Promise<void> {
		if (row.sender_id === this.bot.userId) return;
		if (result.kind !== "inserted" && result.kind !== "edited") return;
		// Other bots never address this one directly: the decider bounds bot-to-bot loops.
		const direct = row.is_bot ? null : directReason(this.db, row, this.bot);
		const outcome = await this.runtime.admitTelegram({
			updateId: result.updateId,
			kind: result.kind,
			row,
			direct,
		});
		log.info("routing", "decision", {
			message_id: row.message_id,
			reason: direct ?? (result.kind === "edited" ? "edit" : "ambient"),
			from_bot: Boolean(row.is_bot),
			outcome,
		});
		// Keep durable handoff pending so the Telegram update retries before acknowledgment
		// whenever the runtime is unavailable.
		if (outcome === "skipped_stopping") throw new Error("Telegram request awaits runtime admission");
	}
}
