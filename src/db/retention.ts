import type { Database } from "./db.ts";

const PRUNE_RAW =
	"DELETE FROM raw_updates WHERE received_at < ? AND NOT EXISTS (SELECT 1 FROM pending_telegram_dispatch p WHERE p.update_id = raw_updates.update_id)";

export function applyRetention(db: Database, { rawUpdateDays }: { rawUpdateDays: number }, now = Date.now()) {
	const cutoff = Math.floor(now / 1000 - rawUpdateDays * 86_400);
	return { rawUpdates: Number(db.prepare(PRUNE_RAW).run(cutoff).changes) };
}
