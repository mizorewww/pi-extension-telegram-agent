import { type Database, getDaemonState } from "../db/db.ts";
import type { LogRecord } from "./log.ts";

type Input = { chatId: number; sinceMs: number; now?: number; logs?: readonly LogRecord[] };
export function buildDebugReport(db: Database, { chatId, sinceMs, now = Date.now(), logs = [] }: Input) {
	const latest = db.prepare("SELECT COALESCE(MAX(message_id),0) id FROM messages WHERE chat_id=?").get(chatId);
	return {
		schema: 5,
		generated_at: new Date(now).toISOString(),
		window_ms: sinceMs,
		archive: { chat_id: chatId, latest_message_id: (latest as { id: number }).id },
		poll_offset: Number(getDaemonState(db, "update_offset") ?? "0"),
		pending_dispatch: db.prepare("SELECT update_id, message_id, kind FROM pending_telegram_dispatch").get() ?? null,
		logs: logs.filter((r) => Date.parse(r.ts) >= now - sinceMs).slice(-100),
	};
}
export function parseDebugDuration(input: string): number | null {
	const m = /^(\d+)(s|m|h|d)$/.exec(input.trim().toLowerCase());
	const ms = m ? Number(m[1]) * { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "s" | "m" | "h" | "d"] : 0;
	return Number.isSafeInteger(ms) && ms >= 1_000 && ms <= 7 * 86_400_000 ? ms : null;
}
