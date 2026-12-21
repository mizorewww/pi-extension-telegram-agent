import type { RetentionConfig } from "../config.ts";
import { type Database, transaction } from "./db.ts";

const DAY_MS = 86_400_000;
const BATCH_SIZE = 1024;

const PRUNE_RAW = `
	DELETE FROM raw_updates WHERE rowid IN (
		SELECT r.rowid FROM raw_updates r WHERE r.received_at < ?
		AND NOT EXISTS (SELECT 1 FROM pending_telegram_dispatch p WHERE p.update_id = r.update_id)
		ORDER BY r.received_at LIMIT ?
	)
`;

export function applyRetention(db: Database, config: RetentionConfig, now = Date.now()): number {
	const rawCutoffSec = Math.floor((now - config.rawUpdateDays * DAY_MS) / 1000);
	return transaction(db, () => Number(db.prepare(PRUNE_RAW).run(rawCutoffSec, BATCH_SIZE).changes));
}
