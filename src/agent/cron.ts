import { Cron } from "croner";
import { type Database, getDaemonState, setDaemonState, transaction } from "../db/db.ts";

export type CronJob = { id: string; schedule: string; prompt: string; next: number; once: boolean };
const UNITS = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const read = (db: Database): CronJob[] => JSON.parse(getDaemonState(db, "crons") ?? "[]") as CronJob[];
const write = (db: Database, jobs: CronJob[]) => setDaemonState(db, "crons", JSON.stringify(jobs));
const fmt = (ms: number) => new Date(ms).toLocaleString("sv-SE");
const brief = (s: string) => s.replace(/\s+/g, " ").slice(0, 80);

export function parseSchedule(spec: string, now = Date.now()): { next: number; once: boolean } {
	const s = spec.trim();
	const rel = /^\+?(\d+)\s*(s|m|h|d)$/i.exec(s);
	if (rel) {
		const ms = Number(rel[1]) * UNITS[rel[2]!.toLowerCase() as keyof typeof UNITS];
		if (ms < 10_000 || ms > 366 * 86_400_000) throw new Error("delay must be 10s..366d");
		return { next: now + ms, once: true };
	}
	if (s.split(/\s+/).length === 5 && !s.includes(":")) {
		const next = new Cron(s, { mode: "5-part" }).nextRun(new Date(now));
		if (!next) throw new Error("invalid cron schedule");
		return { next: next.getTime(), once: false };
	}
	const next = Date.parse(s);
	if (!Number.isFinite(next) || next <= now) throw new Error("expected future ISO, +Nm/h/d, or 5-field cron");
	return { next, once: true };
}
export const describeCrons = (db: Database): string =>
	read(db)
		.map((j) => `${j.id} [${j.once ? "once" : j.schedule} -> ${fmt(j.next)}] ${brief(j.prompt)}`)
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
export const removeCron = (db: Database, id: string): boolean =>
	transaction(db, () => {
		const jobs = read(db);
		const kept = jobs.filter((j) => j.id !== id);
		if (kept.length === jobs.length) return false;
		write(db, kept);
		return true;
	});
export async function tickCrons(db: Database, fire: (job: CronJob) => boolean | Promise<boolean>, now = Date.now()) {
	for (const job of read(db)) {
		if (job.next > now) continue;
		try {
			if (!(await fire(job))) continue;
		} catch {
			continue;
		}
		transaction(db, () => {
			const jobs = read(db);
			const cur = jobs.find((j) => j.id === job.id && j.next === job.next);
			if (!cur) return;
			try {
				if (!cur.once) cur.next = parseSchedule(cur.schedule, now).next;
			} catch {
				cur.once = true;
			}
			if (cur.once) jobs.splice(jobs.indexOf(cur), 1);
			write(db, jobs);
		});
	}
}
