import { mkdirSync, readFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as bg, type Context } from "@earendil-works/chord/context";
import { clampThinkingLevel, contentText, type ImageContent } from "@earendil-works/pi-ai";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import * as pi from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { AppConfig, BotConfig } from "../config.ts";
import { type Database, groupMessage, recentGroupMessages } from "../db/db.ts";
import { loadStickers, projectStickerNotes } from "../media/sticker-catalog.ts";
import { errorCategory, log } from "../observability/log.ts";
import { WorkBox } from "../sandbox/box.ts";
import { BOX_RESET_CHECK_MS, runWeeklyBoxReset } from "../sandbox/schedule.ts";
import type { TaskManager } from "../tasks/manager.ts";
import type { BotApi } from "../telegram/api.ts";
import { SemanticIndex } from "../tools/semantic.ts";
import { describeCrons, removeCron, tickCrons } from "./cron.ts";
import type { Decider } from "./decider.ts";
import { chatModelIssue, createInstalledPiModelRuntime, preflightBotModels, refreshCatalog } from "./model-runtime.ts";
import { buildSystemPrompt, REPLY_RECOVERY_PROMPT, SYSTEM_NOTE_LABEL } from "./prompt.ts";
import { guardModels } from "./provider-guard.ts";
import type { IncomingMessage, TriggerResult } from "./router.ts";
import { buildTools } from "./runtime-tools.ts";
import { type MessageRow, renderMessages, truncateWellFormed } from "./serialize.ts";

export const TelegramState = pi.defineDoc<{ epoch: number; release: string; stickers: string }>({
	kind: "telegram.state",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ epoch: 1, release: "", stickers: "" }),
	checkpointWhen: () => false,
});

type Media = { kind?: string; mime?: string; file_unique_id?: string; file_id?: string; file_size?: number };
type ModelSel = Pick<BotConfig, "provider" | "model" | "reasoningEffort">;

const release: string = JSON.parse(readFileSync(findPackageJSON(".", import.meta.url)!, "utf8")).version;
const RESERVE = 16_384;
const MIME: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };
const AMBIG = /no_retry|interrupted|restart_limit|aborted|blocked/;
const fail = <C extends string>(code: C) => ({ ok: false as const, code });
const isImg = (m: Media) => m.kind === "photo" || (m.kind === "sticker" && !/tgsticker|webm/.test(m.mime ?? ""));
const parseMedia = (row: MessageRow): Media | null => (row.media ? (JSON.parse(row.media) as Media) : null);

export class BotRuntime {
	private harness!: pi.Harness;
	private conversation!: pi.Conversation;
	private tasks: TaskManager | null = null;
	private persona = "";
	private stickers = "";
	private stopping = false;
	private changing = false;
	private doneAt = 0;
	private cronId?: ReturnType<typeof setInterval>;
	private cronRun?: Promise<void>;
	private boxResetId?: ReturnType<typeof setInterval>;
	private boxResetRun?: Promise<void>;
	private typingId?: ReturnType<typeof setInterval>;
	readonly workBox: WorkBox | null;
	private readonly semantic: SemanticIndex | null;
	constructor(
		private db: Database,
		readonly bot: BotConfig,
		private config: AppConfig,
		private models: ModelRuntime,
		private deps: { api: BotApi; decider: Decider | null },
	) {
		this.workBox = bot.tools.sandbox && config.sandbox ? new WorkBox(config.sandbox) : null;
		this.semantic = config.semantic
			? new SemanticIndex(db, config.groupChatId, config.semantic, () => this.models)
			: null;
	}
	get catalog() {
		return this.models;
	}
	async init(): Promise<void> {
		if (this.win(true) <= RESERVE) throw new Error("main model context window must exceed 16384 tokens");
		await this.workBox?.ensure();
		const b = this.bot;
		this.stickers = await loadStickers(this.db, this.deps.api, b.stickerSets);
		const registry = pi.createRegistry();
		const toolHost = {
			harness: () => this.harness,
			conversation: () => this.conversation,
			onTasks: (tasks: TaskManager) => {
				this.tasks = tasks;
			},
			resetBox: () => this.resetBox("tool"),
		};
		for (const ext of await buildTools(this.db, this.config, this.deps.api, this.workBox, toolHost, this.semantic))
			registry.install(ext);
		const done = () => {
			this.setTyping(false);
			this.doneAt = Date.now();
		};
		const isRoot = (api: { conversationId: pi.ConversationId }) => api.conversationId === this.conversation?.id;
		const genHook = pi.hook(pi.GenerationTask, {
			beforeRequest: async (req, api, ctx) => {
				if (!isRoot(api)) return;
				this.setTyping(true);
				return { messages: projectStickerNotes(req.messages, (await this.conversation.context(ctx)).entries) };
			},
			afterResponse: (m, api) => {
				if (isRoot(api) && (m.stopReason === "error" || m.stopReason === "aborted")) done();
			},
			onYield: (_a, api, ctx) => (isRoot(api) ? this.repairReply(ctx) : undefined),
			afterRun: (_r, api) => {
				if (isRoot(api)) done();
				return undefined;
			},
		});
		registry.install(pi.defineExtension({ name: "telegram-policy", hooks: [genHook] }));
		const dir = join(this.config.dataDir, "pi");
		mkdirSync(dir, { recursive: true });
		const models = () =>
			guardModels(this.models, () => ({
				timeoutMs: b.providerTimeoutMs,
				mainModel: { provider: b.provider, id: b.model },
				contextWindow: this.win(true),
				summaryModel: b.compactionModel
					? this.models.getModel(b.compactionModel.provider, b.compactionModel.model)
					: undefined,
			}));
		const settings = (): pi.HarnessSettings => ({
			stream: { cacheRetention: b.cacheRetention, timeoutMs: b.providerTimeoutMs, maxRetries: 0 },
			retry: { enabled: b.providerRetries > 0, maxRetries: b.providerRetries, baseDelayMs: 10_000 },
			compaction: {
				enabled: true,
				reserveTokens: RESERVE,
				keepRecentTokens: Math.min(b.compactionKeepRecent, Math.floor((this.win() - RESERVE) / 2)),
				backgroundTokens: 0,
			},
			afterFailedRun: "continue",
			steeringMode: "all",
			followUpMode: "all",
		});
		const storage = await openNodeSqliteStorage(join(dir, "agent.sqlite"));
		this.harness = await pi.Harness.open(storage, { models, registry, env: () => this.workBox?.env, settings }, bg);
		this.conversation = await this.harness.root(bg);
		this.persona = readFileSync(b.personaPath, "utf8");
		await this.configureModel(b, "startup");
		this.harness.resume();
		this.semantic?.start();
		if (b.tools.send) {
			const tick = () => {
				this.cronRun ??= tickCrons(this.db, (j) => this.fireCron(j))
					.catch(() => log.warn("cron", "failed"))
					.finally(() => {
						this.cronRun = undefined;
					});
			};
			tick();
			this.cronId = setInterval(tick, 15_000).unref();
		}
		if (this.workBox) {
			const box = {
				busy: () => this.isBusyForMaintenance(),
				resetBox: (reason: "weekly") => this.resetBox(reason),
			};
			const tickBox = () => {
				this.boxResetRun ??= runWeeklyBoxReset(this.db, box)
					.catch((e: unknown) => log.warn("sandbox", "weekly_reset_failed", { category: errorCategory(e) }))
					.finally(() => {
						this.boxResetRun = undefined;
					});
			};
			tickBox();
			this.boxResetId = setInterval(tickBox, BOX_RESET_CHECK_MS).unref();
		}
	}
	private setTyping(on: boolean) {
		if (!on) {
			clearInterval(this.typingId);
			this.typingId = undefined;
			return;
		}
		if (this.typingId) return;
		const send = () => void this.deps.api.sendChatAction(this.config.groupChatId).catch(() => {});
		send();
		this.typingId = setInterval(send, 4_000).unref();
	}
	private win(cap = false) {
		const m = this.models.getModel(this.bot.provider, this.bot.model);
		const w = Math.min(m?.contextWindow ?? this.config.contextWindow, this.config.contextWindow);
		return cap ? Math.min(w, this.bot.compactionThreshold + RESERVE) : w;
	}
	private live = (ctx: Context = bg) => this.harness.snapshot(pi.LiveDoc, this.conversation.id, ctx);
	async state(ctx: Context = bg): Promise<{ epoch: number; release: string }> {
		const s = await this.harness.snapshot(TelegramState, this.conversation.id, ctx);
		return { epoch: s?.epoch ?? 1, release: s?.release ?? "" };
	}
	async samplingState(): Promise<"idle" | "busy" | "cooldown" | "stopping" | "compacting"> {
		if (this.stopping) return "stopping";
		const live = await this.live();
		if (this.changing || live?.run) return "busy";
		if (live?.compactions?.length) return "compacting";
		return Date.now() - this.doneAt < this.bot.cooldownMs ? "cooldown" : "idle";
	}
	async tasksBusy(): Promise<boolean> {
		return (await this.tasks?.busy()) ?? false;
	}
	async isBusyForMaintenance(): Promise<boolean> {
		if (this.stopping || this.changing || (await this.tasksBusy())) return true;
		const live = await this.live();
		return Boolean(live?.run || live?.compactions?.length);
	}
	async controlSnapshot() {
		const [st, state, usage] = await Promise.all([this.state(), this.samplingState(), this.harness.usage(bg)]);
		return { state, epoch: st.epoch, provider: this.bot.provider, model: this.bot.model, usage };
	}
	private async configureModel(sel: ModelSel, mode: "startup" | "switch" | "new"): Promise<number> {
		const id = this.conversation.id;
		const [prev, agent] = await Promise.all([
			this.harness.snapshot(TelegramState, id, bg),
			this.conversation.agent(bg),
		]);
		const stickers = mode === "startup" && prev?.release === release ? prev.stickers : this.stickers;
		const instructions = buildSystemPrompt(this.persona, this.bot.tools, stickers);
		const same =
			mode === "startup" &&
			prev?.release === release &&
			agent.instructions === instructions &&
			agent.model?.provider === sel.provider &&
			agent.model?.modelId === sel.model &&
			agent.thinkingLevel === sel.reasoningEffort;
		const restart = prev != null && !same;
		return this.conversation.commit(async (tx) => {
			if (restart)
				await this.conversation.admit(tx, { type: "write", entry: { kind: pi.ResetEntry.kind, head: "self" } });
			const model = { provider: sel.provider, modelId: sel.model };
			await pi.configure(tx, id, { model, thinkingLevel: sel.reasoningEffort, instructions, cwd: "/work" });
			const s = await tx.doc(TelegramState, id);
			if (restart) s.epoch++;
			s.release = release;
			s.stickers = stickers;
			return s.epoch;
		}, bg);
	}
	private mediaMeta(uid?: string) {
		if (!uid) return undefined;
		return this.db.prepare("SELECT vision, short_id FROM media WHERE file_unique_id = ?").get(uid) as
			| { vision: string | null; short_id: string | null }
			| undefined;
	}
	private cachedNote(row: MessageRow): string | null {
		const m = parseMedia(row);
		const v = m?.kind ? this.mediaMeta(m.file_unique_id)?.vision : null;
		const t = v ? (JSON.parse(v) as { text?: string | null }).text?.trim() : "";
		return t
			? truncateWellFormed(`[media_update #${row.message_id}] [${m!.kind === "photo" ? "图片" : m!.kind}: ${t}]`, 4_000)
			: null;
	}
	private async fetchImage(m: Media): Promise<ImageContent | null> {
		const fid =
			m.file_id ??
			(m.file_unique_id
				? (
						this.db
							.prepare("SELECT file_id FROM media_file_ids WHERE file_unique_id = ? ORDER BY rowid DESC LIMIT 1")
							.get(m.file_unique_id) as { file_id: string } | undefined
					)?.file_id
				: undefined);
		if (!fid || (m.file_size ?? 0) > 20 * 1024 * 1024) return null;
		const sig = AbortSignal.timeout(5_000);
		const file = await this.deps.api.getFile(fid, sig).catch(() => null);
		const ext = file?.file_path?.split(".").pop()?.toLowerCase() ?? "";
		const mimeType = MIME[ext] ?? (m.mime?.startsWith("image/") ? m.mime : m.kind === "photo" ? "image/jpeg" : null);
		if (!file?.file_path || !mimeType) return null;
		const bytes = await this.deps.api.downloadFile(file.file_path, sig).catch(() => null);
		return bytes?.byteLength ? { type: "image", data: Buffer.from(bytes).toString("base64"), mimeType } : null;
	}
	private async mediaForTurn(row: MessageRow, speak: boolean, kind: "inserted" | "edited") {
		const [notes, images] = [[] as string[], [] as ImageContent[]];
		if (!speak) {
			const n = kind === "inserted" ? this.cachedNote(row) : null;
			return { notes: n ? [n] : notes, images };
		}
		const rid = row.reply_to_message_id;
		const reply = rid != null && rid !== row.message_id ? groupMessage(this.db, this.config.groupChatId, rid) : null;
		const seen = new Set<string>();
		for (const item of reply ? [reply, row] : [row]) {
			const n = this.cachedNote(item);
			if (n) notes.push(n);
			else if (this.config.media.mode === "hybrid" && images.length < this.config.media.maxPerTurn) {
				const m = parseMedia(item);
				const key = m?.file_unique_id ?? m?.file_id ?? "";
				if (m && isImg(m) && key && !seen.has(key)) {
					seen.add(key);
					const img = await this.fetchImage(m);
					if (img) images.push(img);
				}
			}
		}
		for (const x of recentGroupMessages(this.db, this.config.groupChatId, 6, row.message_id - 1).reverse()) {
			if (x.message_id === reply?.message_id || row.date - x.date > 600) continue;
			const n = this.cachedNote(x);
			if (n) {
				notes.unshift(n);
				break;
			}
		}
		return { notes, images };
	}
	async admitTelegram(input: IncomingMessage): Promise<TriggerResult> {
		if (this.stopping || this.changing) return "skipped_stopping";
		const { row, kind, direct } = input;
		const requestId = `tg:${input.updateId}`;
		const existing = await this.conversation.commit(
			(tx) => tx.submissionByRequest(this.conversation.id, requestId),
			bg,
		);
		if (existing) return existing.type === "input" ? "started" : "recorded";
		let speak = Boolean(direct);
		if (!speak && kind === "inserted") {
			if (!this.deps.decider) speak = !row.is_bot;
			else {
				const st = await this.samplingState();
				if (st === "stopping") return "skipped_stopping";
				if (st === "idle") {
					const prev = recentGroupMessages(this.db, this.config.groupChatId, 6, row.message_id - 1);
					const prob = await this.deps.decider.decide({
						earlier: renderMessages(this.db, prev).slice(-6_000),
						recent: renderMessages(this.db, [row]).slice(-6_000),
						media: [],
					});
					speak = prob == null ? !row.is_bot : prob >= this.bot.decider!.threshold;
				}
			}
		}
		const { notes, images } = await this.mediaForTurn(row, speak, kind);
		if (this.stopping || this.changing) return "skipped_stopping";
		const editRep = row.reply_to_message_id != null ? ` ↪ #${row.reply_to_message_id}:` : "";
		const line =
			kind === "edited"
				? `[message_edit #${row.message_id}]${editRep} ${truncateWellFormed(row.text ?? row.caption ?? "", 4_000) || "[empty]"}`
				: truncateWellFormed(renderMessages(this.db, [row]), 4_000);
		const text = [line, ...notes].join("\n");
		const content = images.length > 0 ? [{ type: "text" as const, text }, ...images] : text;
		const m = parseMedia(row);
		const sid = m?.kind === "sticker" ? this.mediaMeta(m.file_unique_id)?.short_id : null;
		const stickerNote = sid ? `${SYSTEM_NOTE_LABEL} #${row.message_id} sticker id=${sid}` : undefined;
		const data: Record<string, string | number | boolean> = stickerNote
			? { messageId: row.message_id, direct: Boolean(direct), stickerNote }
			: { messageId: row.message_id, direct: Boolean(direct) };
		const model = [{ role: "user" as const, content: text, timestamp: Date.now() }];
		await this.conversation.submit(
			speak
				? { type: "input", requestId, content, whenBusy: "steer", entry: { kind: "telegram.input", data } }
				: { type: "write", requestId, entry: { kind: "telegram.message", model, data } },
			bg,
		);
		return speak ? "started" : "recorded";
	}
	private async repairReply(ctx: Context) {
		if (!this.bot.tools.send) return;
		const first = (await this.live(ctx))?.run?.first;
		if (first == null) return;
		const run = (await this.conversation.context(ctx)).entries.filter((e) => e.id >= first);
		const idx = run.findLastIndex((e) => {
			const d = e.data as { direct?: boolean; phase?: string } | undefined;
			if (e.kind === "telegram.input") return Boolean(d?.direct);
			return e.kind === "telegram.task" && d?.phase !== "progress";
		});
		if (idx < 0) return;
		const tail = run.slice(idx + 1);
		const sent = tail.some((e) => {
			const m = e.model?.[0];
			if (m?.role !== "toolResult") return false;
			const t = contentText(m.content);
			return m.toolName === "send" ? !m.isError || AMBIG.test(t) : t.includes("no_retry");
		});
		const retried = tail.some(
			(e) => e.kind === "pi.user" && e.model?.some((m) => contentText(m.content).startsWith(REPLY_RECOVERY_PROMPT)),
		);
		return !sent && !retried ? { kind: "continue" as const, continue: REPLY_RECOVERY_PROMPT } : undefined;
	}
	async refreshModels(signal: AbortSignal): Promise<void> {
		const cand = await createInstalledPiModelRuntime({ cwd: this.config.configDir });
		try {
			await refreshCatalog(cand, signal);
			const { decider } = preflightBotModels(this.config, cand);
			if (this.stopping || this.changing) throw new Error("busy");
			signal.throwIfAborted();
			const prev = this.models;
			this.models = cand;
			this.deps.decider = decider;
			await prev.settleCredentialWrites().catch(() => {});
		} catch (err) {
			await cand.settleCredentialWrites().catch(() => {});
			throw err;
		}
	}
	private async runControl<T>(fn: () => Promise<T>, idle = false) {
		if (this.stopping || this.changing) return fail(this.stopping ? "stopping" : "busy");
		this.changing = true;
		try {
			if (idle) {
				const live = await this.live();
				if (live?.run || live?.compactions?.length) return fail("busy");
			}
			return await fn();
		} catch {
			return fail("failed");
		} finally {
			this.changing = false;
		}
	}
	async changeModelForControl(prov: string, id: string, persist: (s: ModelSel) => { rollback(): void }) {
		if (this.stopping || this.changing) return fail(this.stopping ? "stopping" : "busy");
		const issue = chatModelIssue(this.models, prov, id, this.config.media.mode === "hybrid");
		if (issue) return fail(issue);
		const model = this.models.getModel(prov, id)!;
		const sel = { provider: prov, model: id, reasoningEffort: clampThinkingLevel(model, this.bot.reasoningEffort) };
		return this.runControl(async () => {
			if (await this.tasksBusy()) return fail("busy");
			if (this.models.isUsingOAuth(prov) && process.env.PI_OFFLINE === undefined) {
				if (!(await this.models.getAuth(model, { signal: AbortSignal.timeout(5_000) }).catch(() => undefined)))
					return fail("unauthenticated_provider");
			}
			let write: { rollback(): void } | undefined;
			try {
				write = persist(sel);
				const same = prov === this.bot.provider && id === this.bot.model;
				const epoch = same ? (await this.state()).epoch : await this.configureModel(sel, "switch");
				Object.assign(this.bot, sel);
				return { ok: true as const, epoch, reasoningEffort: sel.reasoningEffort };
			} catch {
				write?.rollback();
				return fail(write ? "failed" : "config_write_failed");
			}
		}, true);
	}
	compactForControl() {
		return this.runControl(async () => {
			const tokensBefore = estimateContextTokens((await this.conversation.context(bg)).messages).tokens;
			const res = await this.harness.waitForTask(await this.conversation.compact(undefined, bg), bg);
			const s = res.state.outcome.status === "completed" ? res.state.outcome.result : undefined;
			if (s && s.entryId == null && s.submissionId == null) return fail("nothing_to_compact");
			const sub = s?.submissionId == null ? undefined : await this.harness.submission(s.submissionId, bg);
			const p = await sub?.wait(bg);
			return s?.entryId != null || p?.status === "done"
				? { ok: true as const, epoch: (await this.state()).epoch, tokensBefore }
				: fail("failed");
		}, true);
	}
	newSessionForControl() {
		return this.runControl(async () => {
			await this.conversation.abort(bg);
			await this.tasks?.clear();
			this.setTyping(false);
			const epoch = await this.configureModel(this.bot, "new");
			await this.workBox?.reset();
			return { ok: true as const, epoch };
		});
	}
	private noteBoxReset() {
		const model = [{ role: "user" as const, content: "[系统] 工作区已清空。", timestamp: Date.now() }];
		return this.conversation.submit({ type: "write", entry: { kind: "telegram.note", model } }, bg);
	}
	async resetBox(reason: "tool" | "weekly" | "admin"): Promise<void> {
		if (!this.workBox) return;
		if (reason === "tool") {
			await this.workBox.reset();
			await this.noteBoxReset();
			return;
		}
		if (this.stopping || this.changing) throw new Error(this.stopping ? "stopping" : "busy");
		this.changing = true;
		try {
			if (reason === "weekly") {
				const live = await this.live();
				if (live?.run || live?.compactions?.length || (await this.tasksBusy())) throw new Error("busy");
			} else {
				await this.conversation.abort(bg);
				await this.tasks?.clear();
				this.setTyping(false);
			}
			await this.workBox.reset();
			await this.noteBoxReset();
		} finally {
			this.changing = false;
		}
	}
	async resetBoxForControl() {
		if (!this.workBox) return fail("unavailable");
		if (this.stopping || this.changing) return fail(this.stopping ? "stopping" : "busy");
		try {
			await this.resetBox("admin");
			return { ok: true as const };
		} catch {
			return fail("failed");
		}
	}
	async taskStatusForControl(): Promise<string | null> {
		const crons = this.bot.tools.send ? describeCrons(this.db) : "";
		const parts = [await this.tasks?.describe(), crons].filter(Boolean);
		return parts.length ? parts.join("\n") : this.bot.tools.send ? "no tasks or cron jobs" : null;
	}
	async cancelTaskForControl(id: string) {
		if (id.startsWith("c")) return removeCron(this.db, id) ? { ok: true as const } : fail("unknown_task");
		if (!this.tasks) return fail("unavailable");
		return (await this.tasks.cancel(id)) ? { ok: true as const } : fail("unknown_task");
	}
	private async fireCron(j: { id: string; schedule: string; prompt: string; next: number }): Promise<boolean> {
		if (this.stopping || this.changing) return false;
		const req = {
			type: "input" as const,
			requestId: `cron:${j.id}:${j.next}`,
			whenBusy: "followUp" as const,
			content: `[系统] [cron ${j.id} · ${j.schedule}] ${j.prompt}`,
		};
		return this.conversation.submit(req, bg).then(
			() => true,
			() => false,
		);
	}
	async stop(): Promise<void> {
		this.stopping = true;
		this.setTyping(false);
		clearInterval(this.cronId);
		clearInterval(this.boxResetId);
		await Promise.allSettled([this.cronRun, this.boxResetRun]);
		try {
			await this.harness?.close(bg);
		} finally {
			try {
				await this.semantic?.stop();
			} finally {
				await this.workBox?.interrupt();
			}
		}
	}
}
