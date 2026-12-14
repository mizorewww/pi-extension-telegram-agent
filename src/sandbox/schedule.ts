// Weekly work-box reset: wipe once after each Monday 05:00 (process local time),
// only while idle, with durable catchup across restarts via daemon_state.box_reset_at.
import { type Database, getDaemonState, setDaemonState } from "../db/db.ts";
import { errorCategory, log } from "../observability/log.ts";

export const BOX_RESET_CHECK_MS = 10 * 60_000;
const RESET_WEEKDAY = 1; // Monday
const RESET_HOUR = 5;
const KEY = "box_reset_at";

/** The most recent Monday 05:00 local time at or before `now`. */
export function lastWeeklyBoundary(now: Date): Date {
	const boundary = new Date(now);
	boundary.setHours(RESET_HOUR, 0, 0, 0);
	const daysBack = (boundary.getDay() - RESET_WEEKDAY + 7) % 7;
	boundary.setDate(boundary.getDate() - daysBack);
	if (boundary > now) boundary.setDate(boundary.getDate() - 7);
	return boundary;
}

export interface ResettableBox {
	/** A box with active turns, compactions or tasks waits for the next check. */
	busy?(): boolean | Promise<boolean>;
	resetBox(reason: "weekly"): Promise<void>;
}

/** One check: reset the box when its last reset predates the latest boundary. */
export async function runWeeklyBoxReset(db: Database, box: ResettableBox, now = new Date()): Promise<void> {
	const boundary = lastWeeklyBoundary(now).getTime();
	const last = Number(getDaemonState(db, KEY) ?? "NaN");
	if (!Number.isFinite(last)) {
		// First sight of this box: start the weekly clock now instead of wiping it.
		setDaemonState(db, KEY, String(now.getTime()));
		return;
	}
	if (last >= boundary || (await box.busy?.())) return;
	try {
		await box.resetBox("weekly");
		setDaemonState(db, KEY, String(now.getTime()));
	} catch (e: unknown) {
		log.warn("sandbox", "weekly_reset_failed", { category: errorCategory(e) });
	}
}
