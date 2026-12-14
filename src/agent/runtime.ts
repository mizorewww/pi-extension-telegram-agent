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
import { isVisionMedia, parseMedia, readVisionText, VisionService } from "../media/vision.ts";
import { errorCategory, log } from "../observability/log.ts";
import { WorkBox } from "../sandbox/box.ts";
import { BOX_RESET_CHECK_MS, runWeeklyBoxReset } from "../sandbox/schedule.ts";
import type { TaskManager } from "../tasks/manager.ts";
import type { BotApi } from "../telegram/api.ts";
import { SemanticIndex } from "../tools/semantic.ts";
import { describeCrons, removeCron, tickCrons } from "./cron.ts";
import { DEFAULT_DECIDER_THRESHOLD, type Decider, type DeciderMedia } from "./decider.ts";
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

type ModelSel = Pick<BotConfig, "provider" | "model" | "reasoningEffort">;
type AmbientPending = { updateId: number; row: MessageRow };

const release: string = JSON.parse(readFileSync(findPackageJSON(".", import.meta.url)!, "utf8")).version;
const RESERVE = 16_384;
const AMBIENT_RETRY_MS = 100;
const DECIDER_MAX_MEDIA = 4;
const DECIDER_MEDIA_WAIT_MS = 3_000;
const FOREGROUND_IMAGE_WAIT_MS = 5_000;
const MAX_NOTED_MEDIA = 256;
const AMBIG = /no_retry|interrupted|restart_limit|aborted|blocked/;
const fail = <C extends string>(code: C) => ({ ok: false as const, code });

export class BotRuntime {
	private harness!: pi.Harness;
	private conversation!: pi.Conversation;
	private tasks: TaskManager | null = null;
	private persona = "";
	private stickers = "";
	private stopping = false;
	private changing = false;
	private doneAt = 0;
	private ambientPending: AmbientPending | null = null;
	private ambientTimer?: ReturnType<typeof setTimeout>;
	private ambientRun?: Promise<void>;
	private cronId?: ReturnType<typeof setInterval>;
	private cronRun?: Promise<void>;
	private boxResetId?: ReturnType<typeof setInterval>;
	private boxResetRun?: Promise<void>;
	private typingId?: ReturnType<typeof setInterval>;
	private readonly vision: VisionService;
	private readonly notedMedia = new Set<number>();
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
		this.vision = new VisionService(
			this.db,
			this.deps.api,
			() => this.models,
			() => this.bot,
			this.config.media,
		);
	}
	get catalog() {
		return this.models;
	}
	async init(): Promise<void> {
		if (this.win(true) <= RESERVE) throw new Error("main model context window must exceed 16384 tokens");
		await this.workBox?.ensure();
		if (this.config.media.maxPerTurn > 0) this.vision.warnIfNoVideoTranscoder();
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
			this.scheduleAmbient();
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
		if (mode !== "startup") this.clearAmbient();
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
		if (restart) this.notedMedia.clear();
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
	private rememberNoted(messageId: number): void {
		this.notedMedia.delete(messageId);
		this.notedMedia.add(messageId);
		while (this.notedMedia.size > MAX_NOTED_MEDIA) {
			const oldest = this.notedMedia.values().next().value;
			if (oldest === undefined) break;
			this.notedMedia.delete(oldest);
		}
	}
	private markNoted(messageId: number, note: string): string {
		this.rememberNoted(messageId);
		return note;
	}
	private cachedNote(row: MessageRow): string | null {
		const m = parseMedia(row.media);
		const t = m?.kind ? readVisionText(this.mediaMeta(m.file_unique_id)?.vision) : "";
		return t
			? truncateWellFormed(`[media_update #${row.message_id}] [${m!.kind === "photo" ? "图片" : m!.kind}: ${t}]`, 4_000)
			: null;
	}
	private async deciderMedia(prev: readonly MessageRow[], row: MessageRow): Promise<DeciderMedia[]> {
		const wanted = [...prev.filter((x) => row.date - x.date <= 600), row]
			.flatMap((item) => {
				if (this.cachedNote(item)) return [];
				const m = parseMedia(item.media);
				return m && isVisionMedia(m.kind, m.mime) && (m.file_unique_id || m.file_id)
					? [{ messageId: item.message_id, kind: m.kind ?? "media", ref: m }]
					: [];
			})
			.slice(-DECIDER_MAX_MEDIA);
		if (!wanted.length) return [];
		const deadline = Date.now() + DECIDER_MEDIA_WAIT_MS;
		const settled = await Promise.all(
			wanted.map((item) => this.vision.prepareImages(item.ref, Math.max(0, deadline - Date.now())).catch(() => null)),
		);
		return wanted.flatMap((item, index) => {
			const prep = settled[index];
			return prep?.ok ? [{ messageId: item.messageId, kind: item.kind, images: prep.images }] : [];
		});
	}
	private async mediaForTurn(row: MessageRow, speak: boolean, kind: "inserted" | "edited") {
		const [notes, images] = [[] as string[], [] as ImageContent[]];
		const maxMedia = this.config.media.mode === "hybrid" ? Math.max(0, this.config.media.maxPerTurn) : 0;
		if (!speak) {
			if (kind === "inserted") {
				const n = this.cachedNote(row);
				if (n) return { notes: [this.markNoted(row.message_id, n)], images };
				if (maxMedia > 0) {
					const m = parseMedia(row.media);
					if (m && isVisionMedia(m.kind, m.mime)) this.vision.enqueue(m);
				}
			}
			return { notes, images };
		}
		const rid = row.reply_to_message_id;
		const reply = rid != null && rid !== row.message_id ? groupMessage(this.db, this.config.groupChatId, rid) : null;
		const seen = new Set<string>();
		let handled = 0;
		for (const item of reply ? [row, reply] : [row]) {
			const n = this.cachedNote(item);
			if (n) {
				notes.push(this.markNoted(item.message_id, n));
				continue;
			}
			if (handled >= maxMedia || images.length >= maxMedia) continue;
			const m = parseMedia(item.media);
			const key = m?.file_unique_id ?? m?.file_id ?? "";
			if (!m || !isVisionMedia(m.kind, m.mime) || !key || seen.has(key)) continue;
			seen.add(key);
			handled++;
			const prep = await this.vision.prepareImages(m, FOREGROUND_IMAGE_WAIT_MS).catch(() => null);
			if (prep?.ok && prep.images.length) {
				for (const img of prep.images.slice(0, maxMedia - images.length)) images.push(img.image);
				this.rememberNoted(item.message_id);
			}
			this.vision.enqueue(m);
		}
		const recentNotes: string[] = [];
		for (const x of recentGroupMessages(this.db, this.config.groupChatId, 6, row.message_id - 1)) {
			if (x.message_id === reply?.message_id || row.date - x.date > 600 || this.notedMedia.has(x.message_id)) continue;
			const n = this.cachedNote(x);
			if (n) recentNotes.push(this.markNoted(x.message_id, n));
		}
		if (recentNotes.length) notes.unshift(...recentNotes);
		return { notes, images };
	}
	private clearAmbient(): void {
		this.ambientPending = null;
		clearTimeout(this.ambientTimer);
		this.ambientTimer = undefined;
	}
	private async decideAmbient(row: MessageRow): Promise<boolean> {
		const decider = this.deps.decider;
		if (!decider) return !row.is_bot;
		const prev = recentGroupMessages(this.db, this.config.groupChatId, 6, row.message_id - 1);
		const earlierNotes = prev.map((x) => this.cachedNote(x)).filter((n): n is string => Boolean(n));
		const earlier = [renderMessages(this.db, prev), ...earlierNotes].filter(Boolean).join("\n").slice(-6_000);
		const recent = [renderMessages(this.db, [row]), this.cachedNote(row)].filter(Boolean).join("\n").slice(-6_000);
		const media = decider.seesImages ? await this.deciderMedia(prev, row) : [];
		const prob = await decider.decide({ earlier, recent, media });
		return prob == null ? !row.is_bot : prob >= (this.bot.decider?.threshold ?? DEFAULT_DECIDER_THRESHOLD);
	}
	private async hasUnansweredUser(): Promise<boolean> {
		const [view, inbox] = await Promise.all([
			this.conversation.context(bg),
			this.harness.snapshot(pi.InboxDoc, this.conversation.id, bg),
		]);
		return (
			Boolean(inbox?.items.some((i) => i.mode === "write")) ||
			view.messages.findLast((m) => m.role !== "system")?.role === "user"
		);
	}
	private scheduleAmbient(minDelay = 0): void {
		if (this.stopping || this.changing || this.ambientRun || !this.ambientPending || !this.deps.decider) return;
		clearTimeout(this.ambientTimer);
		const delay = Math.max(minDelay, this.bot.cooldownMs - (Date.now() - this.doneAt));
		this.ambientTimer = setTimeout(() => {
			this.ambientTimer = undefined;
			this.runAmbient();
		}, delay).unref();
	}
	private runAmbient(): void {
		if (this.stopping || this.changing || this.ambientRun || !this.ambientPending) return;
		const pending = this.ambientPending;
		let retry: number | undefined;
		this.ambientRun = this.flushAmbient()
			.then((d) => {
				retry = d ?? undefined;
			})
			.catch((err: unknown) => {
				if (this.ambientPending === pending) this.clearAmbient();
				if (!this.stopping && !(err instanceof pi.ConversationBusy)) log.warn("ambient", "failed");
			})
			.finally(() => {
				this.ambientRun = undefined;
				if (this.ambientPending) this.scheduleAmbient(retry);
			});
	}
	private async flushAmbient(): Promise<number | null> {
		const pending = this.ambientPending;
		if (!pending || this.stopping || this.changing || !this.deps.decider) return null;
		const st = await this.samplingState();
		if (st === "stopping") {
			this.clearAmbient();
			return null;
		}
		if (st !== "idle") return st === "cooldown" ? 1 : AMBIENT_RETRY_MS;
		if (this.ambientPending !== pending) return null;
		if (!(await this.hasUnansweredUser())) {
			if (this.ambientPending === pending) this.ambientPending = null;
			return null;
		}
		if (this.stopping || this.changing || this.ambientPending !== pending) return null;
		const row = groupMessage(this.db, this.config.groupChatId, pending.row.message_id) ?? pending.row;
		const speak = await this.decideAmbient(row);
		if (this.ambientPending !== pending) return null;
		if (!speak || this.stopping) {
			this.ambientPending = null;
			return null;
		}
		if (this.changing) return AMBIENT_RETRY_MS;
		const after = await this.samplingState();
		if (after === "stopping") {
			this.clearAmbient();
			return null;
		}
		if (after !== "idle") return after === "cooldown" ? 1 : AMBIENT_RETRY_MS;
		if (this.ambientPending !== pending || !(await this.hasUnansweredUser())) {
			if (this.ambientPending === pending) this.ambientPending = null;
			return null;
		}
		this.ambientPending = null;
		await this.conversation.submit({ type: "continue", requestId: `ambient:${pending.updateId}` }, bg);
		return null;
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
		let latch = false;
		let retryDelay = 0;
		const pending = !direct && kind === "inserted" && this.deps.decider ? { updateId: input.updateId, row } : null;
		let media: { notes: string[]; images: ImageContent[] } | undefined;
		if (direct) this.clearAmbient();
		else if (kind === "inserted") {
			if (!this.deps.decider) speak = !row.is_bot;
			else {
				const st = await this.samplingState();
				if (st === "stopping") return "skipped_stopping";
				this.clearAmbient();
				if (st === "idle" && !this.ambientRun) {
					this.ambientPending = pending;
					let finish!: () => void;
					const run = new Promise<void>((r) => {
						finish = r;
					});
					this.ambientRun = run;
					try {
						const decided = await this.decideAmbient(row);
						if (this.stopping || this.changing) return "skipped_stopping";
						if (this.ambientPending === pending && decided) {
							const after = await this.samplingState();
							if (after === "stopping") return "skipped_stopping";
							if (this.ambientPending === pending) {
								if (after === "idle") {
									speak = true;
									media = await this.mediaForTurn(row, true, kind);
									if (this.stopping || this.changing) return "skipped_stopping";
									if (this.ambientPending !== pending) speak = false;
								} else {
									latch = true;
									retryDelay = after === "cooldown" ? 0 : AMBIENT_RETRY_MS;
								}
							}
						}
					} finally {
						if (this.ambientPending === pending) this.ambientPending = null;
						if (this.ambientRun === run) this.ambientRun = undefined;
						finish();
						if (this.ambientPending) this.scheduleAmbient();
					}
				} else {
					latch = true;
					retryDelay = st === "busy" || st === "compacting" ? AMBIENT_RETRY_MS : 0;
				}
			}
		}
		const { notes, images } = media ?? (await this.mediaForTurn(row, speak, kind));
		if (this.stopping || this.changing) return "skipped_stopping";
		const editRep = row.reply_to_message_id != null ? ` ↪ #${row.reply_to_message_id}:` : "";
		const line =
			kind === "edited"
				? `[message_edit #${row.message_id}]${editRep} ${truncateWellFormed(row.text ?? row.caption ?? "", 4_000) || "[empty]"}`
				: truncateWellFormed(renderMessages(this.db, [row]), 4_000);
		const text = [line, ...notes].join("\n");
		const content = images.length > 0 ? [{ type: "text" as const, text }, ...images] : text;
		const m = parseMedia(row.media);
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
		if (latch && pending && !this.stopping && !this.changing && this.deps.decider) {
			if (!this.ambientPending || pending.updateId >= this.ambientPending.updateId) {
				this.ambientPending = pending;
				this.scheduleAmbient(retryDelay);
			}
		}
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
			if (!decider) this.clearAmbient();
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
			this.scheduleAmbient();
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
				this.clearAmbient();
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
			this.clearAmbient();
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
			this.scheduleAmbient();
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
			() => {
				this.clearAmbient();
				return true;
			},
			() => false,
		);
	}
	async stop(): Promise<void> {
		this.stopping = true;
		this.clearAmbient();
		this.setTyping(false);
		clearInterval(this.cronId);
		clearInterval(this.boxResetId);
		try {
			await Promise.allSettled([
				this.cronRun,
				this.boxResetRun,
				this.ambientRun,
				this.vision.stop(),
				this.semantic?.stop(),
			]);
			await this.harness?.close(bg);
		} finally {
			await this.workBox?.interrupt();
		}
	}
}
