import { log } from "../observability/log.ts";
import { type Database, getDaemonState, setDaemonState, transaction } from "../db/db.ts";

export type CronJob = { id: string; schedule: string; prompt: string; next: number; once: boolean };

const FIELD = /^(\*|\d+(-\d+)?)(\/[1-9]\d*)?(,(\*|\d+(-\d+)?)(\/[1-9]\d*)?)*$/;
function field(expr: string, min: number, max: number) {
	if (!FIELD.test(expr)) throw new Error("invalid cron field");
	const values = new Set<number>();
	for (const part of expr.split(",")) {
		const [range, step = "1"] = part.split("/");
		const [lo, hi = lo] = range === "*" ? [min, max] : range!.split("-").map(Number);
		if (lo! < min || hi! > max || lo! > hi!) throw new Error("invalid cron range");
		for (let i = lo!; i <= hi!; i += Number(step)) values.add(i);
	}
	return values;
}

export function parseSchedule(spec: string, now = Date.now()): { next: number; once: boolean } {
	const rel = /^\+?(\d+)\s*(s|m|h|d)$/i.exec(spec.trim());
	if (rel) {
		const ms = Number(rel[1]) * { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[rel[2]!.toLowerCase() as "s"]!;
		if (ms < 10_000 || ms > 366 * 86_400_000) throw new Error("delay must be 10s..366d");
		return { next: now + ms, once: true };
	}
	const parts = spec.trim().split(/\s+/);
	if (parts.length !== 5) {
		const next = Date.parse(spec);
		if (!Number.isFinite(next) || next <= now)
			throw new Error("expected future ISO datetime, +Nm/h/d, or 5-field cron");
		return { next, once: true };
	}
	const minute = field(parts[0]!, 0, 59),
		hour = field(parts[1]!, 0, 23),
		day = field(parts[2]!, 1, 31),
		month = field(parts[3]!, 1, 12),
		weekday = field(parts[4]!, 0, 7);
	if (weekday.has(7)) weekday.add(0);
	// Skip unmatched local dates. On eligible dates walk actual minutes, including both
	// occurrences of a repeated DST hour. A Gregorian weekday/date cycle spans 400 years.
	const date = new Date((Math.floor(now / 60000) + 1) * 60000);
	const end = date.getFullYear() + 400;
	while (date.getFullYear() < end) {
		if (!month.has(date.getMonth() + 1) || !day.has(date.getDate()) || !weekday.has(date.getDay())) {
			date.setHours(24, 0, 0, 0);
			continue;
		}
		if (hour.has(date.getHours()) && minute.has(date.getMinutes())) return { next: date.getTime(), once: false };
		date.setTime(date.getTime() + 60000);
	}
	throw new Error("invalid cron schedule");
}

const read = (db: Database): CronJob[] => JSON.parse(getDaemonState(db, "crons") ?? "[]") as CronJob[];
const write = (db: Database, jobs: CronJob[]) => setDaemonState(db, "crons", JSON.stringify(jobs));
const fmt = (ms: number) => new Date(ms).toLocaleString("sv-SE");

export const describeCrons = (db: Database): string =>
	read(db)
		.map(
			(j) =>
				`${j.id} [${j.once ? "once" : j.schedule} -> ${fmt(j.next)}] ${j.prompt.replace(/\s+/g, " ").slice(0, 80)}`,
		)
		.join("\n");

export function addCron(db: Database, schedule: string, prompt: string): string {
	const parsed = parseSchedule(schedule);
	const job = transaction(db, () => {
		const jobs = read(db);
		if (jobs.length >= 16) throw new Error("cron limit (16) reached");
		const seq = Number(getDaemonState(db, "cron_seq") ?? "0") + 1;
		setDaemonState(db, "cron_seq", String(seq));
		const created: CronJob = { id: `c${seq}`, schedule: schedule.trim(), prompt: prompt.trim(), ...parsed };
		write(db, [...jobs, created]);
		return created;
	});
	return `${job.id} scheduled for ${fmt(job.next)}`;
}

export function removeCron(db: Database, id: string): boolean {
	return transaction(db, () => {
		const jobs = read(db);
		const kept = jobs.filter((j) => j.id !== id);
		if (kept.length !== jobs.length) write(db, kept);
		return kept.length !== jobs.length;
	});
}

export async function tickCrons(
	db: Database,
	fire: (job: CronJob) => boolean | Promise<boolean>,
	now = Date.now(),
): Promise<void> {
	for (const job of read(db)) {
		if (job.next > now) continue;
		try {
			if (!(await fire(job))) continue;
			transaction(db, () => {
				const jobs = read(db);
				const current = jobs.find((j) => j.id === job.id && j.next === job.next);
				if (!current) return;
				if (!current.once) {
					try {
						current.next = parseSchedule(current.schedule, now).next;
					} catch {
						log.warn("cron", "invalid_schedule", { job_id: job.id });
						current.once = true;
					}
				}
				if (current.once) jobs.splice(jobs.indexOf(current), 1);
				write(db, jobs);
			});
		} catch {
			log.warn("cron", "dispatch_failed", { job_id: job.id });
		}
	}
}
