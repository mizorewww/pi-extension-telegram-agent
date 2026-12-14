// Telegram-to-Pi adapter. Pi owns sessions, queues, runs, tools, compaction and recovery.
import { mkdirSync, readFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context, type Context } from "@earendil-works/chord/context";
import { clampThinkingLevel, contentText } from "@earendil-works/pi-ai";
import { estimateContextTokens, estimateMessageTokens, estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
	AgentDoc,
	CompactionTask,
	configure,
	createRegistry,
	defineDoc,
	defineExtension,
	GenerationTask,
	Harness,
	hook,
	LiveDoc,
	ResetEntry,
	type Conversation,
	type EntryRecord,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { type AppConfig, type BotConfig, MIN_COMPACTION_RESERVE } from "../config.ts";
import { groupMessage, recentGroupMessages, type Database } from "../db/db.ts";
import { isVisionMedia } from "../media/local-cache.ts";
import { prepareMediaImages } from "../media/prepare-images.ts";
import {
	batchStickerCandidates,
	ensureStickerCatalog,
	projectStickerNotes,
	stickerCatalogSnapshot,
	type StickerCatalogSnapshot,
} from "../media/sticker-catalog.ts";
import { createPiVisionExecutor, ensureVision, type VisionExecutor } from "../media/vision.ts";
import type { VisionScheduler } from "../media/vision-scheduler.ts";
import { errorCategory, log } from "../observability/log.ts";
import type { ContextComposition, RuntimeControlSnapshot } from "../observability/status.ts";
import { WorkBox } from "../sandbox/box.ts";
import type { TaskManager } from "../tasks/manager.ts";
import { TelegramTypingLease } from "../telegram/activity.ts";
import { type BotApi, groupReactionAllowlist } from "../telegram/api.ts";
import type { SemanticIndex } from "../tools/semantic.ts";
import { summarizeChat } from "./compaction.ts";
import { describeCrons, removeCron, tickCrons, type CronJob } from "./cron.ts";
import type { Decider, DeciderMedia, DeciderSlice } from "./decider.ts";
import {
	chatModelIssue,
	classifyPiProviderFailure,
	createInstalledPiModelRuntime,
	preflightBotModels,
	refreshCatalog,
} from "./model-runtime.ts";
import { buildSystemPrompt, REPLY_RECOVERY_PROMPT } from "./prompt.ts";
import { guardModels } from "./provider-guard.ts";
import type { IncomingMessage, TriggerResult } from "./router.ts";
import { buildBotRuntimeTools, SendCount } from "./runtime-tools.ts";
import { boundedText, renderMediaUpdate, renderMessageEdit, renderMessages, type MessageRow } from "./serialize.ts";

export type ModelControlSelection = Pick<BotConfig, "provider" | "model" | "reasoningEffort">;
export type ModelControlResult =
	| { ok: true; epoch: number; reasoningEffort: BotConfig["reasoningEffort"] }
	| {
			ok: false;
			code:
				| NonNullable<ReturnType<typeof chatModelIssue>>
				| "busy"
				| "stopping"
				| "unavailable"
				| "config_write_failed"
				| "failed";
	  };
export type NewSessionResult =
	| { ok: true; epoch: number }
	| { ok: false; code: "busy" | "stopping" | "unavailable" | "failed" };
export type ManualCompactResult =
	| { ok: true; epoch: number; tokensBefore: number }
	| { ok: false; code: "busy" | "stopping" | "unavailable" | "nothing_to_compact" | "failed" };

// Only Telegram-specific session metadata belongs here; Pi owns transcript and queue state.
export const TelegramState = defineDoc<{
	epoch: number;
	release: string;
	/** Frozen with the context so a later description backfill cannot change the system prompt. */
	stickerCatalog: StickerCatalogSnapshot | null;
}>({
	kind: "telegram.state",
	version: 2,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ epoch: 1, release: "", stickerCatalog: null }),
	migrate: (value) => {
		const { epoch, release, stickerCatalog } = value;
		const catalog =
			stickerCatalog &&
			typeof stickerCatalog === "object" &&
			!Array.isArray(stickerCatalog) &&
			typeof stickerCatalog.ids === "string" &&
			typeof stickerCatalog.block === "string"
				? { ids: stickerCatalog.ids, block: stickerCatalog.block }
				: null;
		return {
			epoch: typeof epoch === "number" ? epoch : 1,
			release: typeof release === "string" ? release : "",
			stickerCatalog: catalog,
		};
	},
	checkpointWhen: () => false,
});

const release: string = JSON.parse(readFileSync(findPackageJSON(".", import.meta.url)!, "utf8")).version;
const MAX_MESSAGE_CHARS = 4_000;
/** Per decider field; the decider reads only recent canonical lines, never the bot's context. */
const DECIDER_SLICE_CHARS = 6_000;
const DECIDER_EARLIER_MESSAGES = 6;
const DECIDER_MEDIA_WAIT_MS = 3_000;
/** Bounded wait for on-demand vision on turns that speak so slow vision never stalls the poller. */
const VISION_WAIT_MS = 2_500;
const RECENT_MEDIA_LOOKBACK = 6;
const RECENT_MEDIA_WINDOW_SEC = 10 * 60;

const metadata = (entry: EntryRecord) =>
	entry.data as { messageId?: number; direct?: boolean; phase?: string; stickerNote?: string } | undefined;

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | null> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<null>((resolve) => {
				timer = setTimeout(() => resolve(null), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

function parseVisionMedia(row: MessageRow): { kind: string; fileUniqueId: string } | null {
	if (!row.media) return null;
	const { kind, mime, file_unique_id } = JSON.parse(row.media) as {
		kind?: unknown;
		mime?: unknown;
		file_unique_id?: unknown;
	};
	if (typeof kind !== "string" || typeof file_unique_id !== "string" || !file_unique_id) return null;
	return isVisionMedia(kind, typeof mime === "string" ? mime : undefined)
		? { kind, fileUniqueId: file_unique_id }
		: null;
}

function cachedVision(db: Database, fileUniqueId: string): { described: boolean; text: string | null } {
	const row = db.prepare("SELECT vision FROM media WHERE file_unique_id = ?").get(fileUniqueId) as
		| { vision: string | null }
		| undefined;
	if (!row?.vision) return { described: false, text: null };
	const text = (JSON.parse(row.vision) as { text?: string | null }).text?.trim() || null;
	return { described: true, text };
}

/** Local breakdown by part, calibrated against Pi's context token estimate when plausible. */
function contextComposition(entries: readonly EntryRecord[], estimated: number): ContextComposition {
	const parts: ContextComposition = { system: 0, tools: 0, summary: 0, messages: 0 };
	for (const entry of entries) {
		for (const message of entry.model ?? []) {
			const tokens = estimateMessageTokens(message);
			if (message.role === "system") {
				const tools =
					(message.toolsAdded?.length ? estimateTextTokens(JSON.stringify(message.toolsAdded)) : 0) +
					(message.toolsRemoved?.length ? estimateTextTokens(JSON.stringify(message.toolsRemoved)) : 0);
				parts.tools += tools;
				parts.system += Math.max(0, tokens - tools);
			} else if (entry.kind === "pi.compaction") parts.summary += tokens;
			else parts.messages += tokens;
		}
		const stickerNote = metadata(entry)?.stickerNote;
		if (stickerNote) parts.messages += estimateTextTokens(stickerNote);
	}
	const raw = parts.system + parts.tools + parts.summary + parts.messages;
	const ratio = raw > 0 ? estimated / raw : 1;
	// Ignore proxies that report only uncached delta tokens (e.g. cacheRead=0 with <25% of context).
	const scale = ratio >= 0.25 && ratio <= 4 ? ratio : 1;
	return {
		system: Math.round(parts.system * scale),
		tools: Math.round(parts.tools * scale),
		summary: Math.round(parts.summary * scale),
		messages: Math.round(parts.messages * scale),
	};
}

export class BotRuntime {
	private harness!: Harness;
	private conversation!: Conversation;
	private tasks: TaskManager | null = null;
	private persona = "";
	private stopping = false;
	private changing = false;
	private completedAt = 0;
	private cronRunning: Promise<void> | null = null;
	private cronTimer: ReturnType<typeof setInterval> | null = null;
	private lastCompact: RuntimeControlSnapshot["lastCompact"] = null;
	private reactions: ReadonlySet<string> | null = null;
	private readonly typing: TelegramTypingLease;
	readonly workBox: WorkBox | null;

	constructor(
		private readonly db: Database,
		readonly bot: BotConfig,
		private readonly config: AppConfig,
		private models: ModelRuntime,
		private readonly deps: {
			api: BotApi;
			decider: Decider | null;
			videoTranscoder: boolean;
			visionExecutor?: VisionExecutor;
			visionScheduler?: VisionScheduler;
			semantic?: SemanticIndex;
		},
	) {
		this.workBox = bot.tools.sandbox && config.sandbox ? new WorkBox(config.sandbox) : null;
		this.typing = new TelegramTypingLease((signal) => deps.api.sendChatAction(config.groupChatId, signal));
	}

	async init(): Promise<void> {
		if (this.contextWindow() <= MIN_COMPACTION_RESERVE)
			throw new Error("main model context window must exceed 16384 tokens");
		await this.workBox?.ensure();
		await ensureStickerCatalog(this.db, this.deps.api, this.bot.stickerSets);
		this.reactions = await this.deps.api
			.getChat(this.config.groupChatId)
			.then(groupReactionAllowlist)
			.catch(() => null);
		const registry = createRegistry();
		const tools = await buildBotRuntimeTools({
			db: this.db,
			bot: this.bot,
			config: this.config,
			...this.deps,
			box: this.workBox,
			harness: () => this.harness,
			conversation: () => this.conversation,
			allowedReactions: () => this.reactions,
			currentMessage: (_api, ctx) => this.currentMessage(ctx),
			resetBox: (reason) => this.resetBox(reason),
		});
		this.tasks = tools.tasks;
		for (const extension of tools.extensions) registry.install(extension);
		const finishTurn = () => {
			this.typing.stop();
			this.completedAt = Date.now();
		};
		registry.install(
			defineExtension({
				name: "telegram-policy",
				hooks: [
					hook(GenerationTask, {
						beforeRequest: async (request, api, ctx) => {
							if (api.conversationId !== this.conversation.id) return;
							this.typing.start();
							return {
								messages: projectStickerNotes(request.messages, (await this.conversation.context(ctx)).entries),
							};
						},
						afterResponse: (message, api) => {
							if (api.conversationId !== this.conversation.id) return;
							if (message.stopReason === "error" || message.stopReason === "aborted") finishTurn();
							log.info("agent", "response", {
								...(message.stopReason === "error"
									? { category: classifyPiProviderFailure(message.errorMessage) }
									: {}),
								outcome: message.stopReason,
								input_tokens: message.usage.input,
								output_tokens: message.usage.output,
								cache_read: message.usage.cacheRead,
							});
						},
						onYield: (_answer, api, ctx) =>
							api.conversationId === this.conversation.id ? this.repairReply(ctx) : undefined,
						afterRun: (_run, api) => {
							if (api.conversationId === this.conversation.id) finishTurn();
							return undefined;
						},
					}),
					hook(CompactionTask, {
						beforeCompact: (compaction, api, ctx) => {
							const model = api.models.getModel(this.bot.provider, this.bot.model);
							return api.conversationId === this.conversation.id && model
								? summarizeChat(compaction, api, ctx, model, this.bot.name, Math.floor(0.8 * MIN_COMPACTION_RESERVE))
								: undefined;
						},
					}),
				],
			}),
		);
		const directory = join(this.config.dataDir, "pi");
		mkdirSync(directory, { recursive: true });
		this.harness = await Harness.open(
			await openNodeSqliteStorage(join(directory, "agent.sqlite")),
			{
				models: () =>
					guardModels(this.models, () => ({
						timeoutMs: this.bot.providerTimeoutMs,
						mainModel: { provider: this.bot.provider, id: this.bot.model },
						contextWindow: this.contextWindow(),
						summaryModel: this.bot.compactionModel
							? this.models.getModel(this.bot.compactionModel.provider, this.bot.compactionModel.model)
							: undefined,
					})),
				registry,
				env: () => this.workBox?.env,
				settings: () => ({
					stream: { cacheRetention: this.bot.cacheRetention, timeoutMs: this.bot.providerTimeoutMs, maxRetries: 0 },
					retry: { enabled: this.bot.providerRetries > 0, maxRetries: this.bot.providerRetries, baseDelayMs: 10_000 },
					compaction: {
						enabled: true,
						reserveTokens: MIN_COMPACTION_RESERVE,
						keepRecentTokens: Math.min(
							this.bot.compactionKeepRecent,
							Math.floor((this.displayContextWindow() - MIN_COMPACTION_RESERVE) / 2),
						),
						backgroundTokens: 0,
					},
					afterFailedRun: "continue",
					steeringMode: "all",
					followUpMode: "all",
				}),
				onReport: (report) =>
					log.error("agent", "pi_runtime_failure", {
						kind: report.kind,
						...("extension" in report && report.extension ? { extension: report.extension } : {}),
						category: errorCategory(report.error),
					}),
			},
			context,
		);
		this.conversation = await this.harness.root(context);
		this.persona = readFileSync(this.bot.personaPath, "utf8");
		await this.configureModel(this.bot, "startup");
		this.harness.resume();
		if (this.bot.tools.send) {
			const tick = () => {
				this.cronRunning ??= tickCrons(this.db, (job) => this.fireCron(job))
					.catch((error: unknown) => log.warn("cron", "tick_failed", { category: errorCategory(error) }))
					.finally(() => {
						this.cronRunning = null;
					});
			};
			tick();
			this.cronTimer = setInterval(tick, 15_000);
			this.cronTimer.unref();
		}
	}

	private state() {
		return this.harness.snapshot(TelegramState, this.conversation.id, context);
	}
	private live() {
		return this.harness.snapshot(LiveDoc, this.conversation.id, context);
	}
	private async active() {
		const live = await this.live();
		return Boolean(live?.run || live?.compactions?.length);
	}
	private mediaOptions() {
		return { cacheDir: join(this.config.dataDir, "media"), videoTranscoder: this.deps.videoTranscoder };
	}
	private displayContextWindow() {
		return Math.min(
			this.models.getModel(this.bot.provider, this.bot.model)?.contextWindow ?? this.config.contextWindow,
			this.config.contextWindow,
		);
	}
	private contextWindow() {
		return Math.min(this.displayContextWindow(), this.bot.compactionThreshold + MIN_COMPACTION_RESERVE);
	}

	/** A release resets the transcript only. Keep Telegram delivery state and child tasks. */
	private async configureModel(selection: ModelControlSelection, mode: "startup" | "switch" | "new"): Promise<number> {
		const id = this.conversation.id;
		const current = stickerCatalogSnapshot(this.db, this.bot.stickerSets);
		const previous = await this.state();
		const agent = await this.harness.snapshot(AgentDoc, id, context);
		const catalog =
			mode === "startup" && previous?.release === release && previous.stickerCatalog?.ids === current.ids
				? previous.stickerCatalog
				: current;
		const instructions = buildSystemPrompt(this.persona, this.bot.tools, catalog.block);
		const restart =
			previous &&
			(mode !== "startup" ||
				previous.release !== release ||
				agent?.instructions !== instructions ||
				agent.model?.provider !== selection.provider ||
				agent.model.modelId !== selection.model ||
				agent.thinkingLevel !== selection.reasoningEffort);
		return this.conversation.commit(async (tx) => {
			if (restart) await this.conversation.admit(tx, { type: "write", entry: { kind: ResetEntry.kind, head: "self" } });
			await configure(tx, id, {
				model: { provider: selection.provider, modelId: selection.model },
				thinkingLevel: selection.reasoningEffort,
				instructions,
				cwd: "/work",
			});
			const state = await tx.doc(TelegramState, id);
			if (restart) state.epoch++;
			state.release = release;
			state.stickerCatalog = catalog;
			return state.epoch;
		}, context);
	}

	async samplingState(): Promise<RuntimeControlSnapshot["state"]> {
		if (this.stopping) return "stopping";
		const live = await this.live();
		if (this.changing || live?.run) return "busy";
		if (live?.compactions?.length) return "compacting";
		return Date.now() - this.completedAt < this.bot.cooldownMs ? "cooldown" : "idle";
	}

	async isBusyForMaintenance(): Promise<boolean> {
		return this.stopping || this.changing || (await this.tasksBusy()) || (await this.active());
	}

	/**
	 * Admit one Telegram update to Pi without awaiting generation. Human direct requests (and all
	 * human inserts when no decider is configured) steer via `input`; other messages are decided
	 * when idle or recorded via passive `write` so recent group context stays intact without loops.
	 */
	async admitTelegram(input: IncomingMessage): Promise<TriggerResult> {
		if (this.stopping || this.changing) return "skipped_stopping";
		const { row, kind, direct } = input;
		const requestId = `tg:${input.updateId}`;
		// Check before deciding: Pi rejects reusing a requestId across write/input types on replay.
		const existing = await this.conversation.commit(
			(tx) => tx.submissionByRequest(this.conversation.id, requestId),
			context,
		);
		if (existing) return existing.type === "input" ? "started" : "recorded";

		let speak = Boolean(direct);
		if (!speak && kind === "inserted") {
			if (!this.deps.decider) {
				speak = !row.is_bot;
			} else {
				const status = await this.samplingState();
				if (status === "stopping") return "skipped_stopping";
				if (status === "idle") {
					const probability = await this.deps.decider.decide(
						await this.deciderSlice(row, this.deps.decider.seesImages),
					);
					log.info("routing", "decider", { message_id: row.message_id, probability });
					// Never fail-open on another bot's message: classifier outages must not start bot-to-bot loops.
					speak = probability == null ? !row.is_bot : probability >= this.bot.decider!.threshold;
				}
			}
		}

		const mediaNotes = speak
			? await this.mediaNotesForTurn(row)
			: kind === "inserted"
				? this.cachedMediaNotes(row)
				: [];
		if (this.stopping || this.changing) return "skipped_stopping";

		const line =
			kind === "edited"
				? renderMessageEdit(this.db, row, undefined, MAX_MESSAGE_CHARS)
				: renderMessages(this.db, [row], MAX_MESSAGE_CHARS);
		const content = [line, ...mediaNotes].join("\n");
		const stickerNote =
			kind === "inserted"
				? boundedText(
						batchStickerCandidates(this.db, this.config.groupChatId, [row.message_id], this.bot.stickerSets),
						MAX_MESSAGE_CHARS,
					)
				: "";
		const data: Record<string, string | number | boolean> = { messageId: row.message_id };
		if (direct) data.direct = true;
		if (stickerNote) data.stickerNote = stickerNote;

		await this.conversation.submit(
			speak
				? { type: "input", requestId, content, whenBusy: "steer", entry: { kind: "telegram.input", data } }
				: {
						type: "write",
						requestId,
						entry: {
							kind: "telegram.message",
							model: [{ role: "user", content, timestamp: Date.now() }],
							data,
						},
					},
			context,
		);
		return speak ? "started" : "recorded";
	}

	/** Bounded canonical group slice for the classifier: last 6 lines as earlier, current as recent. */
	private async deciderSlice(row: MessageRow, withMedia: boolean): Promise<DeciderSlice> {
		const earlierRows = recentGroupMessages(
			this.db,
			this.config.groupChatId,
			DECIDER_EARLIER_MESSAGES,
			row.message_id - 1,
		);
		const render = (list: MessageRow[]) => renderMessages(this.db, list, MAX_MESSAGE_CHARS).slice(-DECIDER_SLICE_CHARS);
		return {
			earlier: render(earlierRows),
			recent: render([row]),
			media: withMedia ? await this.deciderMedia(row) : [],
		};
	}

	/** Current message's image for a multimodal decider within a short wait; slow media stays text. */
	private async deciderMedia(row: MessageRow): Promise<DeciderMedia[]> {
		const media = parseVisionMedia(row);
		if (!media) return [];
		// Do not pass the timeout signal into shared `prepareMediaImages` deduplication, or it would abort `ensureVision`.
		const prepared = await withTimeout(
			prepareMediaImages(this.db, this.deps.api, media.fileUniqueId, this.mediaOptions()).catch(() => null),
			DECIDER_MEDIA_WAIT_MS,
		);
		return prepared?.ok ? [{ messageId: row.message_id, kind: media.kind, images: prepared.images }] : [];
	}

	/** Free cached vision lookup for passive chatter; never triggers an inference call. */
	private cachedMediaNotes(row: MessageRow): string[] {
		const media = parseVisionMedia(row);
		if (!media) return [];
		const { text } = cachedVision(this.db, media.fileUniqueId);
		return text ? [renderMediaUpdate(row.message_id, media.kind, text, MAX_MESSAGE_CHARS)] : [];
	}

	/** On-demand vision for speaking turns: current/reply first, plus recent undescribed media and at most one recent cached item. */
	private async mediaNotesForTurn(row: MessageRow): Promise<string[]> {
		const toTarget = (item: MessageRow) => {
			const media = parseVisionMedia(item);
			return media ? { messageId: item.message_id, ...media, ...cachedVision(this.db, media.fileUniqueId) } : null;
		};
		const replyRow =
			row.reply_to_message_id != null && row.reply_to_message_id !== row.message_id
				? groupMessage(this.db, this.config.groupChatId, row.reply_to_message_id)
				: null;
		const primary = [row, replyRow]
			.filter((item): item is MessageRow => item != null)
			.map(toTarget)
			.filter((item) => item != null);
		const primaryIds = new Set(primary.map((item) => item.messageId));
		const nearby = recentGroupMessages(this.db, this.config.groupChatId, RECENT_MEDIA_LOOKBACK, row.message_id - 1)
			.reverse()
			.filter((item) => !primaryIds.has(item.message_id) && row.date - item.date <= RECENT_MEDIA_WINDOW_SEC)
			.map(toTarget)
			.filter((item) => item != null);
		const recentCached = nearby.find((item) => item.described && item.text);
		const targets = [...primary, ...nearby.filter((item) => !item.described), ...(recentCached ? [recentCached] : [])];
		if (targets.length === 0) return [];

		if (this.deps.visionExecutor && this.config.media.maxPerTurn > 0) {
			const toDescribe = [...new Set(targets.filter((item) => !item.described).map((item) => item.fileUniqueId))].slice(
				0,
				this.config.media.maxPerTurn,
			);
			if (toDescribe.length > 0) {
				const options = { ...this.mediaOptions(), scheduler: this.deps.visionScheduler };
				await withTimeout(
					Promise.allSettled(
						toDescribe.map((id) => ensureVision(this.db, this.deps.api, id, this.deps.visionExecutor!, options)),
					),
					VISION_WAIT_MS,
				);
			}
		}
		return targets
			.sort((a, b) => a.messageId - b.messageId)
			.flatMap((item) => {
				const text = item.text ?? cachedVision(this.db, item.fileUniqueId).text;
				return text ? [renderMediaUpdate(item.messageId, item.kind, text, MAX_MESSAGE_CHARS)] : [];
			});
	}

	private async currentMessage(ctx: Context): Promise<number | null> {
		const { entries } = await this.conversation.context(ctx);
		const hit = entries.findLast(
			(entry) =>
				(entry.kind === "telegram.input" || entry.kind === "telegram.task") && metadata(entry)?.messageId != null,
		);
		return hit ? (metadata(hit)?.messageId ?? null) : null;
	}

	/** One bounded retry when a direct request or task completion yielded privately with no send. */
	private async repairReply(ctx: Context) {
		if (!this.bot.tools.send) return;
		const first = (await this.harness.snapshot(LiveDoc, this.conversation.id, ctx))?.run?.first;
		if (first == null) return;
		const send = await this.harness.snapshot(SendCount, this.conversation.id, ctx);
		if (send && send.run === first && (send.sent || send.blocked)) return;
		const runEntries = (await this.conversation.context(ctx)).entries.filter((entry) => entry.id >= first);
		const needsReply = runEntries.some((entry) => {
			const data = metadata(entry);
			return (
				(entry.kind === "telegram.input" && data?.direct) ||
				(entry.kind === "telegram.task" && data?.phase !== "progress")
			);
		});
		if (!needsReply) return;
		const retried = runEntries.some(
			(entry) =>
				entry.kind === "pi.user" &&
				entry.model?.some((message) => contentText(message.content).startsWith(REPLY_RECOVERY_PROMPT)),
		);
		if (retried) return;
		return { kind: "continue" as const, continue: REPLY_RECOVERY_PROMPT };
	}

	async controlSnapshot(): Promise<RuntimeControlSnapshot> {
		const [state, view, status, usage] = await Promise.all([
			this.state(),
			this.conversation.context(context),
			this.samplingState(),
			this.harness.usage(context),
		]);
		const estimated = estimateContextTokens(view.messages).tokens;
		const composed = contextComposition(view.entries, estimated);
		return {
			state: status,
			epoch: state!.epoch,
			provider: this.bot.provider,
			model: this.bot.model,
			reasoningEffort: this.bot.reasoningEffort,
			contextWindow: this.displayContextWindow(),
			currentContextTokens: Math.max(
				estimated,
				composed.system + composed.tools + composed.summary + composed.messages,
			),
			context: composed,
			cooldownMs: this.bot.cooldownMs,
			decider: this.bot.decider,
			lastCompact: this.lastCompact,
			usage,
		};
	}

	async compactForControl(): Promise<ManualCompactResult> {
		if (this.stopping || this.changing) return { ok: false, code: "stopping" };
		if (await this.active()) return { ok: false, code: "busy" };
		const tokensBefore = estimateContextTokens((await this.conversation.context(context)).messages).tokens;
		const result = await this.harness.waitForTask(await this.conversation.compact(undefined, context), context);
		const outcome = result.state.outcome;
		const summary = outcome.status === "completed" ? outcome.result : undefined;
		if (summary && summary.entryId == null && summary.submissionId == null)
			return { ok: false, code: "nothing_to_compact" };
		const placement =
			summary?.submissionId == null
				? undefined
				: await (await this.harness.submission(summary.submissionId, context))!.wait(context);
		const ok = summary?.entryId != null || placement?.status === "done";
		this.lastCompact = { at: Date.now(), outcome: ok ? "ok" : "failed" };
		return ok ? { ok: true, epoch: (await this.state())!.epoch, tokensBefore } : { ok: false, code: "failed" };
	}

	async newSessionForControl(): Promise<NewSessionResult> {
		if (this.stopping) return { ok: false, code: "stopping" };
		if (this.changing) return { ok: false, code: "busy" };
		this.changing = true;
		try {
			await this.conversation.abort(context);
			await this.tasks?.clear();
			this.typing.stop();
			const epoch = await this.configureModel(this.bot, "new");
			await this.workBox?.reset();
			return { ok: true, epoch };
		} catch {
			return { ok: false, code: "failed" };
		} finally {
			this.changing = false;
		}
	}

	get catalog() {
		return this.models;
	}

	async refreshModels(signal: AbortSignal) {
		const candidate = await createInstalledPiModelRuntime({ cwd: this.config.configDir });
		try {
			await refreshCatalog(candidate, signal);
			const { decider } = preflightBotModels(this.config, candidate);
			if (this.stopping || this.changing) throw new Error("busy");
			signal.throwIfAborted();
			const previous = this.models;
			this.models = candidate;
			this.deps.decider = decider;
			if (this.deps.visionExecutor) this.deps.visionExecutor = createPiVisionExecutor(candidate, this.bot);
			await previous.settleCredentialWrites().catch(() => {});
		} catch (error) {
			await candidate.settleCredentialWrites().catch(() => {});
			throw error;
		}
	}

	async changeModelForControl(
		provider: string,
		modelId: string,
		persist: (selection: ModelControlSelection) => { rollback(): void },
	): Promise<ModelControlResult> {
		if (this.stopping) return { ok: false, code: "stopping" };
		if (this.changing) return { ok: false, code: "busy" };
		const issue = chatModelIssue(this.models, provider, modelId, this.config.media.mode === "hybrid");
		if (issue) return { ok: false, code: issue };
		const model = this.models.getModel(provider, modelId)!;
		const selection = {
			provider,
			model: modelId,
			reasoningEffort: clampThinkingLevel(model, this.bot.reasoningEffort),
		};
		this.changing = true;
		let write: ReturnType<typeof persist> | undefined;
		try {
			if ((await this.active()) || (await this.tasksBusy())) return { ok: false, code: "busy" };
			// A configured OAuth account may already have lost its refresh token. Ask Pi to
			// resolve it before replacing the working model or resetting its transcript.
			if (this.models.isUsingOAuth(provider) && process.env.PI_OFFLINE === undefined) {
				const auth = await this.models.getAuth(model, { signal: AbortSignal.timeout(5000) }).catch(() => undefined);
				if (!auth) return { ok: false, code: "unauthenticated_provider" };
			}
			write = persist(selection);
			const epoch =
				provider === this.bot.provider && modelId === this.bot.model
					? (await this.state())!.epoch
					: await this.configureModel(selection, "switch");
			Object.assign(this.bot, selection);
			return { ok: true, epoch, reasoningEffort: selection.reasoningEffort };
		} catch {
			write?.rollback();
			return { ok: false, code: write ? "failed" : "config_write_failed" };
		} finally {
			this.changing = false;
		}
	}

	private async fireCron(job: CronJob): Promise<boolean> {
		if (this.stopping || this.changing) return false;
		try {
			await this.conversation.submit(
				{
					type: "input",
					requestId: `cron:${job.id}:${job.next}`,
					whenBusy: "followUp",
					content: `[系统] [cron ${job.id} · ${job.schedule}] ${job.prompt}`,
				},
				context,
			);
			return true;
		} catch {
			log.warn("cron", "fire_failed", { category: "local_failure" });
			return false;
		}
	}

	async taskStatusForControl(): Promise<string | null> {
		const crons = this.bot.tools.send ? describeCrons(this.db) : "";
		const parts = [await this.tasks?.describe(), crons].filter(Boolean);
		return parts.length ? parts.join("\n") : this.bot.tools.send ? "no tasks or cron jobs" : null;
	}

	async cancelTaskForControl(id: string): Promise<{ ok: true } | { ok: false; code: "unavailable" | "unknown_task" }> {
		if (id.startsWith("c")) return removeCron(this.db, id) ? { ok: true } : { ok: false, code: "unknown_task" };
		return this.tasks && (await this.tasks.cancel(id))
			? { ok: true }
			: { ok: false, code: this.tasks ? "unknown_task" : "unavailable" };
	}

	async tasksBusy(): Promise<boolean> {
		return this.tasks?.busy() ?? false;
	}

	async resetBoxForControl(): Promise<{ ok: true } | { ok: false; code: "unavailable" | "failed" }> {
		if (!this.workBox) return { ok: false, code: "unavailable" };
		try {
			await this.resetBox("admin");
			return { ok: true };
		} catch {
			return { ok: false, code: "failed" };
		}
	}

	async resetBox(reason: "tool" | "weekly" | "admin"): Promise<void> {
		if (!this.workBox) return;
		if (reason === "tool") {
			await this.workBox.reset();
			return;
		}
		if (this.changing) throw new Error("session change in progress");
		this.changing = true;
		try {
			await this.conversation.abort(context);
			await this.tasks?.clear();
			await this.workBox.reset();
			await this.conversation.submit(
				{
					type: "write",
					entry: {
						kind: "telegram.note",
						model: [{ role: "user", content: "[系统] 工作区已清空。", timestamp: Date.now() }],
					},
				},
				context,
			);
		} finally {
			this.changing = false;
		}
	}

	async stop(): Promise<void> {
		this.stopping = true;
		this.typing.stop();
		if (this.cronTimer) clearInterval(this.cronTimer);
		await this.cronRunning;
		try {
			await this.harness?.close(context);
		} finally {
			await this.workBox?.interrupt();
		}
	}
}
