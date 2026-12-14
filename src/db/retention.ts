import type { RetentionConfig } from "../config.ts";
import { type Database, transaction } from "./db.ts";

const DAY_MS = 86_400_000;
const BATCH_SIZE = 1024;

export type RetentionResult = {
	rawUpdates: number;
	messageEvents: number;
};

const PRUNE_RAW = `
	DELETE FROM raw_updates WHERE rowid IN (
		SELECT r.rowid FROM raw_updates r WHERE r.received_at < ?
		AND NOT EXISTS (SELECT 1 FROM pending_telegram_dispatch p WHERE p.update_id = r.update_id)
		ORDER BY r.received_at LIMIT ?
	)
`;

const PRUNE_EVENTS = `
	DELETE FROM message_events WHERE ingest_seq IN (
		SELECT e.ingest_seq FROM message_events e WHERE e.event_date < ?
		AND NOT EXISTS (SELECT 1 FROM pending_telegram_dispatch p
			WHERE p.chat_id = e.chat_id AND p.message_id = e.message_id)
		ORDER BY e.event_date, e.ingest_seq LIMIT ?
	)
`;

export function applyRetention(db: Database, config: RetentionConfig, now = Date.now()): RetentionResult {
	const rawCutoffSec = Math.floor((now - config.rawUpdateDays * DAY_MS) / 1000);
	const eventCutoffSec = Math.floor((now - config.messageEventDays * DAY_MS) / 1000);
	return transaction(db, () => {
		const rawUpdates = db.prepare(PRUNE_RAW).run(rawCutoffSec, BATCH_SIZE).changes;
		const messageEvents = db.prepare(PRUNE_EVENTS).run(eventCutoffSec, BATCH_SIZE).changes;
		return { rawUpdates: Number(rawUpdates), messageEvents: Number(messageEvents) };
	});
}
