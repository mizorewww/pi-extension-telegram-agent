import type { RetentionConfig } from "../config.ts";
import type { Database } from "./db.ts";

const DAY_MS = 86_400_000;
const BATCH_SIZE = 1024;

export type RetentionResult = {
	rawUpdates: number;
};

export function applyRetention(
	db: Database,
	config: Pick<RetentionConfig, "rawUpdateDays">,
	now = Date.now(),
): RetentionResult {
	const rawCutoffSec = Math.floor((now - config.rawUpdateDays * DAY_MS) / 1000);
	const rawUpdates = db
		.prepare(`
			DELETE FROM raw_updates WHERE rowid IN (
				SELECT r.rowid FROM raw_updates r WHERE r.received_at < ?
				AND NOT EXISTS (SELECT 1 FROM pending_telegram_dispatch p WHERE p.update_id = r.update_id)
				ORDER BY r.received_at LIMIT ?
			)
		`)
		.run(rawCutoffSec, BATCH_SIZE).changes;
	return { rawUpdates: Number(rawUpdates) };
}
