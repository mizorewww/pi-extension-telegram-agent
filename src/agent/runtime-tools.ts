// Telegram tools are ordinary Pi Durable tools; Pi owns validation, code mode and nested-call cleanup.
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { createBashTool, createCodingTools } from "@earendil-works/pi-durable/tools";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import {
	defineDoc,
	defineExtension,
	defineTool,
	hook,
	LiveDoc,
	ToolTask,
	wrapTool,
	type Conversation,
	type ConversationId,
	type Extension,
	type Harness,
	type ToolExecutionApi,
	type ToolRegistration,
	type ToolTaskCheckpoint,
	type Tx,
} from "@earendil-works/pi-durable";
import type { AppConfig, BotConfig } from "../config.ts";
import { groupMessage, type Database } from "../db/db.ts";
import { fileIdFor, MEDIA_DOWNLOAD_MAX_BYTES } from "../media/local-cache.ts";
import { log } from "../observability/log.ts";
import type { WorkBox } from "../sandbox/box.ts";
import { TaskManager } from "../tasks/manager.ts";
import type { BotApi } from "../telegram/api.ts";
import { queryMessages, semanticMessages } from "../tools/messages.ts";
import type { SemanticIndex } from "../tools/semantic.ts";
import { runTinyFishTool } from "../tools/search.ts";
import { addCron, describeCrons, removeCron } from "./cron.ts";
import { telegramCodemode } from "./extensions/codemode.ts";
import { executeAgentSend } from "./send.ts";
import {
	CODEMODE_TOOL_DEFS,
	CRON_TOOL_DEF,
	messagesToolWithSemantic,
	JOB_TOOL_DEF,
	MAX_SENDS_PER_TURN,
	sendToolWithFiles,
	TOOL_DEFS,
	taskToolDefinition,
	type MessagesParams,
	type SendParams,
} from "./tools.ts";

export interface BotRuntimeToolHost {
	db: Database;
	bot: BotConfig;
	config: AppConfig;
	api: BotApi;
	box: WorkBox | null;
	/** Present when semantic recall is configured; tg_messages then offers semantic search. */
	semantic?: SemanticIndex;
	harness(): Harness;
	conversation(): Conversation;
	allowedReactions(): ReadonlySet<string> | null;
	currentMessage(api: ToolExecutionApi, context: Context): Promise<number | null>;
	resetBox(reason: "tool"): Promise<void>;
}

export const SendCount = defineDoc<{ run: number; count: number; sent?: boolean; blocked: boolean }>({
	kind: "telegram.send-count",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ run: 0, count: 0, sent: false, blocked: false }),
	checkpointWhen: () => false,
});
const output = (text: string) => ({ output: [{ type: "text" as const, text }] });
const structured = (value: JsonValue) => ({ ...output(JSON.stringify(value)), structuredOutput: value });

async function sendState(tx: Tx, conversationId: ConversationId, taskId: number) {
	const run = (await tx.doc(LiveDoc, conversationId)).run?.first ?? taskId;
	const state = await tx.doc(SendCount, conversationId);
	if (state.run !== run) {
		state.run = run;
		state.count = 0;
		state.sent = false;
		state.blocked = false;
	}
	return state;
}

async function updateSend(host: BotRuntimeToolHost, run: number, patch: { blocked?: boolean; sent?: boolean }) {
	const conversation = host.conversation();
	await conversation.commit(async (tx) => {
		const state = await tx.doc(SendCount, conversation.id);
		if (state.run !== run) return;
		if (patch.sent) state.sent = true;
		if (patch.blocked !== undefined) state.blocked = patch.blocked;
	}, BACKGROUND_CONTEXT);
}

async function send(host: BotRuntimeToolHost, params: SendParams, api: ToolExecutionApi, context: Context) {
	context.abortSignal?.throwIfAborted();
	const createsMessage = Boolean(params.message || params.rich || params.sticker || params.files?.length);
	const triggerMessageId = await host.currentMessage(api, context);
	context.abortSignal?.throwIfAborted();
	let run = 0;
	if (createsMessage) {
		// Persist blocked before Telegram create so a crash or failed receipt never makes it retryable.
		run = await api.commit(async (tx) => {
			const state = await sendState(tx, api.conversationId, api.taskId);
			if (state.blocked) throw new Error("no_retry: previous send outcome is unknown");
			if (state.count >= MAX_SENDS_PER_TURN) throw new Error("send limit reached; stop this script");
			state.count++;
			state.blocked = true;
			return state.run;
		}, context);
	}
	let result: Awaited<ReturnType<typeof executeAgentSend>>;
	try {
		result = await executeAgentSend(params, {
			db: host.db,
			api: host.api,
			chatId: host.config.groupChatId,
			allowedReactions: host.allowedReactions(),
			box: host.box,
			triggerMessageId,
		});
	} catch (error) {
		if (createsMessage) {
			// executeAgentSend only throws on deterministic rejection before any Telegram create.
			try {
				await updateSend(host, run, { blocked: false });
			} catch {
				log.warn("agent", "send_receipt_failed", { category: "local_failure" });
			}
		}
		throw error;
	}
	if (createsMessage && !("outcome" in result.details)) {
		// Leave blocked = true on unknown/partial/committed outcomes or if this local receipt fails.
		try {
			await updateSend(host, run, { blocked: false, sent: result.details.sent.length > 0 });
		} catch {
			log.warn("agent", "send_receipt_failed", { category: "local_failure" });
		}
	}
	return result;
}

async function download(host: BotRuntimeToolHost, messageId: number, signal?: AbortSignal) {
	const row = groupMessage(host.db, host.config.groupChatId, messageId);
	const media = row?.media
		? (JSON.parse(row.media) as { kind: string; file_unique_id: string; file_size?: number })
		: null;
	if (!media) throw new Error("message has no attachment");
	if ((media.file_size ?? 0) > MEDIA_DOWNLOAD_MAX_BYTES) throw new Error("Telegram downloads are limited to 20 MB");
	const fileId = fileIdFor(host.db, media.file_unique_id);
	if (!fileId) throw new Error("attachment is unavailable to this bot");
	const file = await host.api.getFile(fileId, signal);
	if (!file.file_path) throw new Error("Telegram file is unavailable");
	const bytes = await host.api.downloadFile(file.file_path, signal);
	signal?.throwIfAborted();
	const extension = /\.[A-Za-z0-9]{1,8}$/.exec(file.file_path)?.[0] ?? "";
	const path = await host.box!.writeFile(`inbox/${messageId}${extension}`, bytes);
	return { path, size: bytes.byteLength, kind: media.kind };
}

export async function buildBotRuntimeTools(
	host: BotRuntimeToolHost,
): Promise<{ extensions: Extension[]; tasks: TaskManager | null }> {
	const tools: ToolRegistration[] = [];
	// Nested codemode calls may run concurrently even for a sequential model tool.
	let sending: Promise<unknown> = Promise.resolve();
	if (host.bot.tools.send)
		tools.push(
			defineTool({
				...(host.box ? sendToolWithFiles() : TOOL_DEFS[0]),
				executionMode: "sequential",
				replay: "unsafe",
				execute: (args, api, context) => {
					const result = sending.then(() => send(host, args, api, context));
					sending = result.catch(() => {});
					return result;
				},
			}),
			defineTool({
				...CRON_TOOL_DEF,
				callers: ["model", "tools"],
				executionMode: "sequential",
				replay: "unsafe",
				execute: async (args) => {
					if (args.remove)
						return output(removeCron(host.db, args.remove) ? `removed ${args.remove}` : "unknown cron id");
					if (args.schedule || args.prompt) {
						if (!args.schedule || !args.prompt) throw new Error("add needs both schedule and prompt");
						return output(addCron(host.db, args.schedule, args.prompt));
					}
					return output(describeCrons(host.db) || "no cron jobs");
				},
			}),
		);
	if (host.bot.tools.search)
		tools.push(
			defineTool({
				...TOOL_DEFS[1],
				replay: "safe",
				execute: async (args, _api, context) =>
					output(await runTinyFishTool(host.config.tinyfishApiKey, args, {}, context.abortSignal)),
			}),
		);
	if (host.bot.tools.codemode) {
		const semantic = host.semantic;
		tools.push(
			defineTool({
				...(semantic ? messagesToolWithSemantic() : CODEMODE_TOOL_DEFS[0]),
				callers: ["model", "tools"],
				replay: "safe",
				execute: async (args: MessagesParams, _api, context) =>
					structured(
						semantic && args.semantic !== undefined
							? await semanticMessages(
									host.db,
									host.config.groupChatId,
									semantic,
									{ ...args, semantic: args.semantic },
									context.abortSignal,
								)
							: queryMessages(host.db, host.config.groupChatId, args),
					),
			}),
		);
	}
	if (host.box)
		tools.push(
			defineTool({
				...CODEMODE_TOOL_DEFS[1],
				callers: ["model", "tools"],
				replay: "safe",
				execute: async (args, _api, context) => structured(await download(host, args.message_id, context.abortSignal)),
			}),
			defineTool({
				...CODEMODE_TOOL_DEFS[2],
				callers: ["model", "tools"],
				executionMode: "sequential",
				replay: "unsafe",
				execute: async () => {
					await host.resetBox("tool");
					return structured({ reset: true });
				},
			}),
		);
	const extensions: Extension[] = [];
	if (host.box) extensions.push(createCodingTools({ images: await createNodePiImages() }));
	if (host.bot.tools.codemode) extensions.push(telegramCodemode());
	const childTools = ["search", "tg_messages", "tg_download", "read", "write", "edit", "bash", "codemode"].filter(
		(name) =>
			tools.some((tool) => tool.name === name) ||
			(host.box && ["read", "write", "edit", "bash"].includes(name)) ||
			(host.bot.tools.codemode && name === "codemode"),
	);
	const jobs = host.bot.tools.codemode && host.bot.tools.send;
	const tasks =
		host.bot.tools.tasks || jobs
			? new TaskManager(host.harness, host.conversation, host.config.tasks, childTools)
			: null;
	if (tasks && host.bot.tools.tasks)
		tools.push(
			defineTool({
				...taskToolDefinition(tasks.workflows),
				executionMode: "sequential",
				replay: "safe",
				execute: async (args, api, context) => {
					if (args.action === "status") return output(await tasks.describe());
					if (args.action === "cancel")
						return output((await tasks.cancel(args.task_id ?? "")) ? "cancelled" : "unknown task");
					if (args.action === "message") {
						if (!args.task_id || !args.text) throw new Error("message needs task_id and text");
						await tasks.message(args.task_id, args.text, api, context);
						return output("forwarded");
					}
					const origin = args.for_message ?? (await host.currentMessage(api, context));
					if (!origin || !args.title || !args.brief) throw new Error("start needs title, brief and an origin message");
					if (!groupMessage(host.db, host.config.groupChatId, origin)) throw new Error("origin is not a group message");
					return output(
						`started ${await tasks.start("task", origin, args.title, args.brief, args.workflow, api, context)}; tell the requester now`,
					);
				},
			}),
		);
	if (tasks && jobs)
		tools.push(
			defineTool({
				...JOB_TOOL_DEF,
				executionMode: "sequential",
				replay: "safe",
				execute: async (args, api, context) => {
					const origin = args.for_message ?? (await host.currentMessage(api, context));
					if (!origin || !groupMessage(host.db, host.config.groupChatId, origin))
						throw new Error("job needs a real origin message");
					return output(
						`started ${await tasks.start("job", origin, args.title, args.code, undefined, api, context)}; tell the requester now`,
					);
				},
			}),
		);
	extensions.unshift(
		defineExtension({
			name: "telegram-tools",
			tools,
			wraps: [
				wrapTool(createBashTool(), (bash) => ({
					...bash,
					execute: (args, api, context) =>
						bash.execute(
							{ ...args, timeout: Math.min(600, typeof args.timeout === "number" ? args.timeout : 60) },
							api,
							context,
						),
				})),
			],
			hooks: [
				hook(ToolTask, {
					beforeTool: async (call, api, context) => {
						if (call.name !== "send") return;
						const live = await host.harness().snapshot(LiveDoc, api.conversationId, context);
						const run = live?.run?.first ?? api.taskId;
						const count = await host.harness().snapshot(SendCount, api.conversationId, context);
						if (count?.blocked && count.run === run)
							return { block: "no_retry: a previous Telegram send may already have succeeded" };
					},
					afterTool: async (call, result, api, context) => {
						if (call.name !== "send") return;
						const stopped = result.diagnostics?.some((item) =>
							["interrupted", "restart_limit", "aborted"].includes(item.code ?? ""),
						);
						const state = stopped ? (await host.harness().getTask(api.taskId, context))?.state : undefined;
						// Pi's execute checkpoint is durable before the call; abandoned-at-call proves no side effect.
						const interrupted =
							state?.status === "running" && (state.checkpoint as ToolTaskCheckpoint).phase === "execute";
						if (!interrupted) return;
						try {
							await host.conversation().commit(async (tx) => {
								(await sendState(tx, api.conversationId, api.taskId)).blocked = true;
							}, BACKGROUND_CONTEXT);
						} catch {
							log.warn("agent", "send_receipt_failed", { category: "local_failure" });
						}
						return {
							output: [{ type: "text", text: "no_retry" }],
							details: { outcome: "unknown", sent: [] },
							control: { terminate: true },
						};
					},
				}),
			],
		}),
	);
	if (tasks) extensions.push(tasks.extension);
	return { extensions, tasks };
}
