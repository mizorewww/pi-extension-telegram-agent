// Whether the bot joins unaddressed group messages. One decision runs at a time, only the newest
// unaddressed message is a candidate, and each candidate starts at most one turn.
import * as pi from "@earendil-works/pi-durable";
import { log } from "../observability/log.ts";
import type { MessageRow } from "./serialize.ts";

export type SamplingState = "idle" | "busy" | "cooldown" | "stopping" | "compacting";
export type AmbientCandidate = { updateId: number; row: MessageRow };
export type Admission = { kind: "speak" } | { kind: "record"; retry?: number } | { kind: "stopping" };
export type AmbientHost = {
	/** Stopping, or a control change owns the conversation. */
	blocked(): boolean;
	state(): Promise<SamplingState>;
	cooldownLeft(): number;
	decide(row: MessageRow): Promise<boolean>;
	/** The newest context message still waits for the bot. */
	unanswered(): Promise<boolean>;
	/** Rereads the archived row, so a later decision sees edits. */
	reread(row: MessageRow): MessageRow;
	/** Starts a turn on the context as it stands. */
	resume(c: AmbientCandidate): Promise<void>;
};

export const AMBIENT_RETRY_MS = 100;
const SPEAK = { kind: "speak" } as const;
const RECORD = { kind: "record" } as const;
const STOPPING = { kind: "stopping" } as const;
const retryAfter = (s: SamplingState) => ({ kind: "record" as const, retry: s === "cooldown" ? 1 : AMBIENT_RETRY_MS });

export class AmbientGate {
	/** The newest unaddressed message still waiting for a decision; a newer one replaces it. */
	private candidate: AmbientCandidate | null = null;
	private deciding?: Promise<unknown>;
	private timer?: ReturnType<typeof setTimeout>;
	constructor(private host: AmbientHost) {}

	/** Drops the candidate: an addressed message, a cron turn or a control change answers for it. */
	clear(): void {
		this.candidate = null;
		clearTimeout(this.timer);
		this.timer = undefined;
	}

	/**
	 * Judges a new unaddressed message before it is submitted. "speak" makes the message itself the
	 * turn; "record" with a retry keeps it as the candidate for `defer` once it is in the context.
	 * `prepare` runs only for "speak", while the message is still the newest candidate.
	 */
	async admit(c: AmbientCandidate, prepare: () => Promise<void>): Promise<Admission> {
		const st = await this.host.state();
		if (st === "stopping") return STOPPING;
		this.clear();
		if (st !== "idle" || this.deciding) return retryAfter(st);
		this.candidate = c;
		return this.exclusive(async () => {
			try {
				const yes = await this.host.decide(c.row);
				if (this.host.blocked()) return STOPPING;
				if (!yes || this.candidate !== c) return RECORD;
				const after = await this.host.state();
				if (after === "stopping") return STOPPING;
				if (this.candidate !== c) return RECORD;
				if (after !== "idle") return retryAfter(after);
				await prepare();
				if (this.host.blocked()) return STOPPING;
				return this.candidate === c ? SPEAK : RECORD;
			} finally {
				if (this.candidate === c) this.candidate = null;
			}
		});
	}

	/** Makes a recorded message the candidate unless a newer one already is. */
	defer(c: AmbientCandidate, retry: number): void {
		if (this.host.blocked() || (this.candidate && this.candidate.updateId > c.updateId)) return;
		this.candidate = c;
		this.kick(retry);
	}

	/** Reconsiders the candidate once the bot is idle and its cooldown has passed. */
	kick(minDelay = 0): void {
		if (this.host.blocked() || this.deciding || !this.candidate) return;
		clearTimeout(this.timer);
		const delay = Math.max(minDelay, this.host.cooldownLeft());
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.reconsider();
		}, delay).unref();
	}

	/** Clears the candidate and waits for a running decision. */
	stop(): Promise<unknown> | undefined {
		this.clear();
		return this.deciding;
	}

	private reconsider(): void {
		const c = this.candidate;
		if (!c || this.host.blocked() || this.deciding) return;
		let retry = 0;
		void this.exclusive(
			async () => {
				retry = (await this.decideLater(c)) ?? 0;
			},
			() => retry,
		).catch((err: unknown) => {
			if (this.candidate === c) this.clear();
			if (!this.host.blocked() && !(err instanceof pi.ConversationBusy)) log.warn("ambient", "failed");
		});
	}

	/** Returns a retry delay while the bot is not ready, or null once the candidate is settled. */
	private async decideLater(c: AmbientCandidate): Promise<number | null> {
		const ready = async (): Promise<number | "stop" | null> => {
			const st = await this.host.state();
			if (st === "stopping") return "stop";
			return st === "idle" ? null : retryAfter(st).retry;
		};
		let wait = await ready();
		if (wait === "stop") return this.settle(null);
		if (wait !== null || this.candidate !== c) return wait;
		if (!(await this.host.unanswered())) return this.settle(c);
		if (this.host.blocked() || this.candidate !== c) return null;
		const yes = await this.host.decide(this.host.reread(c.row));
		if (this.candidate !== c) return null;
		if (!yes) return this.settle(c);
		if (this.host.blocked()) return AMBIENT_RETRY_MS;
		wait = await ready();
		if (wait === "stop") return this.settle(null);
		if (wait !== null) return wait;
		if (this.candidate !== c || !(await this.host.unanswered())) return this.settle(c);
		this.candidate = null;
		await this.host.resume(c);
		return null;
	}

	/** Forgets `c` if it is still the candidate, or every candidate for null. */
	private settle(c: AmbientCandidate | null): null {
		if (c === null) this.clear();
		else if (this.candidate === c) this.candidate = null;
		return null;
	}

	private async exclusive<T>(fn: () => Promise<T>, retry: () => number = () => 0): Promise<T> {
		const run = fn();
		this.deciding = run;
		try {
			return await run;
		} finally {
			this.deciding = undefined;
			this.kick(retry());
		}
	}
}
