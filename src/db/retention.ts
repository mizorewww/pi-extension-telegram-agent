import type { Database } from "./db.ts";

const DAY_SECONDS = 86_400;
const PRUNE_RAW_UPDATES =
	"DELETE FROM raw_updates WHERE received_at < ? AND NOT EXISTS (SELECT 1 FROM pending_telegram_dispatch p WHERE p.update_id = raw_updates.update_id)";

export function applyRetention(
	db: Database,
	{ rawUpdateDays }: { rawUpdateDays: number },
	now = Date.now(),
): { rawUpdates: number } {
	const cutoff = Math.floor(now / 1000 - rawUpdateDays * DAY_SECONDS);
	const res = db.prepare(PRUNE_RAW_UPDATES).run(cutoff);
	return { rawUpdates: Number(res.changes) };
}
