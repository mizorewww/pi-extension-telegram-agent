import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import * as pi from "@earendil-works/pi-durable";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import { createBashTool, createCodingTools } from "@earendil-works/pi-durable/tools";
import * as s from "@earendil-works/pi-schema";
import type { AppConfig } from "../config.ts";
import { type Database, groupMessage } from "../db/db.ts";
import type { WorkBox } from "../sandbox/box.ts";
import { TaskManager } from "../tasks/manager.ts";
import type { BotApi } from "../telegram/api.ts";
import { queryMessages } from "../tools/messages.ts";
import { runTinyFishTool } from "../tools/search.ts";
import { type SemanticIndex, semanticMessages } from "../tools/semantic.ts";
import { addCron, describeCrons, removeCron } from "./cron.ts";
import { telegramCodemode } from "./extensions/codemode.ts";
import { makeSend } from "./send.ts";
import { messagesTool, messagesToolWithSemantic } from "./tools.ts";

export interface ToolHost {
	harness: () => pi.Harness;
	conversation: () => pi.Conversation;
	onTasks: (tasks: TaskManager) => void;
	resetBox: () => Promise<void>;
}

const out = (text: string) => ({ output: [{ type: "text" as const, text }] });
const structured = <T extends JsonValue>(v: T) => ({ ...out(JSON.stringify(v)), structuredOutput: v });
const STOPPED_CODES = new Set(["interrupted", "restart_limit", "aborted"]);
const SEND_BLOCKED = "no_retry: a previous Telegram send may already have succeeded";

function isBlockedSendEntry(entry: pi.EntryRecord): boolean {
	const msg = entry.model?.[0];
	if (msg?.role !== "toolResult" || msg.toolName !== "send") return false;
	if (msg.details && typeof msg.details === "object" && "outcome" in msg.details) return true;
	if (msg.content.some((part) => part.type === "text" && part.text === "no_retry")) return true;
	const diagnostics = (entry.data as { diagnostics?: readonly { code?: string }[] } | undefined)?.diagnostics;
	return diagnostics?.some((item) => item.code === "interrupted" || item.code === "restart_limit") ?? false;
}

async function hasBlockedSend(api: pi.HookApi, ctx: Context): Promise<boolean> {
	const first = (await api.snapshot(pi.LiveDoc, api.conversationId, ctx))?.run?.first;
	if (first == null) return false;
	let cursor: pi.Cursor | undefined;
	do {
		const page = await api.entries({ minEntryId: first }, 100, cursor, ctx);
		if (page.items.some(isBlockedSendEntry)) return true;
		cursor = page.next;
	} while (cursor);
	return false;
}

async function sendReachedExecute(
	host: ToolHost | undefined,
	code: string,
	api: pi.HookApi,
	ctx: Context,
): Promise<boolean> {
	if (host) {
		const state = (await host.harness().getTask(api.taskId, ctx))?.state;
		// Pi's execute checkpoint is durable before the call; abandoned-at-call proves no side effect.
		return state?.status === "running" && (state.checkpoint as pi.ToolTaskCheckpoint).phase === "execute";
	}
	if (code === "interrupted" || code === "restart_limit") return true;
	const live = await api.snapshot(pi.LiveDoc, api.conversationId, ctx);
	return live?.tools?.some((slot) => slot.taskId === api.taskId && slot.status === "running") ?? false;
}

async function latestOrigin(conversation: pi.Conversation, ctx: Context): Promise<number | null> {
	const { entries } = await conversation.context(ctx);
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i]!;
		if (entry.kind !== "telegram.input" && entry.kind !== "telegram.task") continue;
		const id = (entry.data as { messageId?: unknown } | undefined)?.messageId;
		if (typeof id === "number") return id;
	}
	return null;
}

export async function buildTools(
	db: Database,
	config: AppConfig,
	api: BotApi,
	box: WorkBox | null,
	host?: ToolHost,
	semantic?: SemanticIndex | null,
): Promise<pi.Extension[]> {
	const tools: pi.ToolRegistration[] = [];
	const chatId = config.groupChatId;
	const { send, search, codemode, tasks: tasksEnabled } = config.bot.tools;
	if (send)
		tools.push(
			makeSend(db, chatId, api, box),
			pi.defineTool({
				name: "cron",
				description: "Manage group reminders/schedules: empty lists, remove deletes cN, schedule+prompt adds.",
				parameters: s.obj({
					schedule: s.opt(s.str({ minLength: 2, maxLength: 64 })),
					prompt: s.opt(s.str({ minLength: 1, maxLength: 2000 })),
					remove: s.opt(s.str()),
				}),
				callers: ["model", "tools"],
				executionMode: "sequential",
				replay: "unsafe",
				execute: async (a) => {
					if (a.remove) return out(removeCron(db, a.remove) ? `removed ${a.remove}` : "unknown cron id");
					if (a.schedule && a.prompt) return out(addCron(db, a.schedule, a.prompt));
					if (a.schedule || a.prompt) throw new Error("add needs schedule and prompt");
					return out(describeCrons(db) || "no cron jobs");
				},
			}),
		);
	if (search)
		tools.push(
			pi.defineTool({
				name: "search",
				description: "Search web or read a public page via TinyFish. Provide exactly one of query or url.",
				parameters: s.obj({
					query: s.opt(s.str({ minLength: 1, maxLength: 1000 })),
					url: s.opt(s.str({ minLength: 1, maxLength: 2048 })),
					offset: s.opt(s.int({ minimum: 0 })),
				}),
				replay: "safe",
				execute: async (a, _t, ctx) => {
					ctx.abortSignal?.throwIfAborted();
					return out(await runTinyFishTool(config.tinyfishApiKey, a));
				},
			}),
		);
	if (codemode)
		tools.push(
			semantic
				? pi.defineTool({
						...messagesToolWithSemantic(),
						callers: ["model", "tools"],
						replay: "safe",
						execute: async (a, _t, ctx) => {
							if (a.semantic === undefined) return structured(queryMessages(db, chatId, a));
							ctx.abortSignal?.throwIfAborted();
							const query = { ...a, semantic: a.semantic };
							return structured(await semanticMessages(db, chatId, semantic, query, ctx.abortSignal));
						},
					})
				: pi.defineTool({
						...messagesTool(),
						callers: ["model", "tools"],
						replay: "safe",
						execute: async (a) => structured(queryMessages(db, chatId, a)),
					}),
		);
	if (box) {
		tools.push(
			pi.defineTool({
				name: "tg_download",
				description: "Download one Telegram attachment into /work/inbox (max 20 MB).",
				parameters: s.obj({ message_id: s.int() }),
				structuredOutputSchema: s.obj({ path: s.str(), size: s.int(), kind: s.str() }),
				callers: ["model", "tools"],
				replay: "safe",
				execute: async (a, _t, ctx) => {
					const raw = groupMessage(db, chatId, a.message_id)?.media;
					const m = raw ? (JSON.parse(raw) as { kind: string; file_id?: string; file_size?: number }) : null;
					if (!m) throw new Error("message has no attachment");
					if ((m.file_size ?? 0) > 20 * 1024 * 1024) throw new Error("Telegram downloads are limited to 20 MB");
					if (!m.file_id) throw new Error("attachment is unavailable to this bot");
					const file = await api.getFile(m.file_id, ctx.abortSignal);
					if (!file.file_path) throw new Error("Telegram file is unavailable");
					const bytes = await api.downloadFile(file.file_path, ctx.abortSignal);
					ctx.abortSignal?.throwIfAborted();
					const ext = /\.[A-Za-z0-9]{1,8}$/.exec(file.file_path)?.[0] ?? "";
					const path = await box.writeFile(`inbox/${a.message_id}${ext}`, bytes);
					return structured({ path, size: bytes.byteLength, kind: m.kind });
				},
			}),
		);
		if (host)
			tools.push(
				pi.defineTool({
					name: "sh_reset",
					description: "Clear the work box when asked or when it is broken. Files also expire at the weekly reset.",
					parameters: s.obj({}),
					structuredOutputSchema: s.obj({ reset: s.bool() }),
					callers: ["model", "tools"],
					executionMode: "sequential",
					replay: "unsafe",
					execute: async () => {
						await host.resetBox();
						return structured({ reset: true });
					},
				}),
			);
	}
	const jobs = codemode && send;
	const childTools = ["search", "tg_messages", "tg_download", "read", "write", "edit", "bash", "codemode"].filter(
		(name) =>
			tools.some((tool) => tool.name === name) ||
			(Boolean(box) && ["read", "write", "edit", "bash"].includes(name)) ||
			(codemode && name === "codemode"),
	);
	const manager =
		host && (tasksEnabled || jobs) ? new TaskManager(host.harness, host.conversation, config.tasks, childTools) : null;
	if (manager && host) {
		host.onTasks(manager);
		if (tasksEnabled) {
			const workflows = manager.workflows;
			tools.push(
				pi.defineTool({
					name: "task",
					description:
						"管理后台 Pi 子会话。start 开始耗时调研并立即 send 告知发起人；message 转交补充；cancel 停止；status 查看。任务看不到群聊，brief 必须自包含。报告以 [task tN …] 回来，需要你回复发起人。",
					parameters: s.obj({
						action: { ...s.oneOf(["start", "message", "cancel", "status"]), type: "string" },
						workflow: s.opt(workflows.length ? { ...s.oneOf(workflows), type: "string" } : s.str()),
						title: s.opt(s.str({ minLength: 1, maxLength: 80 })),
						brief: s.opt(s.str({ minLength: 1, maxLength: 8000 })),
						task_id: s.opt(s.str()),
						text: s.opt(s.str({ minLength: 1, maxLength: 4000 })),
						for_message: s.opt(s.int()),
					}),
					callers: ["model"],
					executionMode: "sequential",
					replay: "safe",
					execute: async (a, toolApi, ctx) => {
						if (a.action === "status") return out(await manager.describe());
						if (a.action === "cancel")
							return out((await manager.cancel(a.task_id ?? "")) ? "cancelled" : "unknown task");
						if (a.action === "message") {
							if (!a.task_id || !a.text) throw new Error("message needs task_id and text");
							await manager.message(a.task_id, a.text, toolApi, ctx);
							return out("forwarded");
						}
						const origin = a.for_message ?? (await latestOrigin(host.conversation(), ctx));
						if (!origin || !a.title || !a.brief) throw new Error("start needs title, brief and an origin message");
						if (!groupMessage(db, chatId, origin)) throw new Error("origin is not a group message");
						return out(
							`started ${await manager.start("task", origin, a.title, a.brief, a.workflow, toolApi, ctx)}; tell the requester now`,
						);
					},
				}),
			);
		}
		if (jobs)
			tools.push(
				pi.defineTool({
					name: "job",
					description:
						"在后台运行耗时的 codemode 脚本，不调用模型。没有 send、task、job；结果以 [job jN …] 回到聊天，到时回复发起人。启动后先用 send 告知。脚本和已完成工具调用由 Pi 持久化恢复。",
					parameters: s.obj({
						title: s.str({ minLength: 1, maxLength: 80 }),
						code: s.str({ minLength: 1 }),
						for_message: s.opt(s.int({ description: "发起人的消息 #id；默认当前触发消息" })),
					}),
					callers: ["model"],
					executionMode: "sequential",
					replay: "safe",
					execute: async (a, toolApi, ctx) => {
						const origin = a.for_message ?? (await latestOrigin(host.conversation(), ctx));
						if (!origin || !groupMessage(db, chatId, origin)) throw new Error("job needs a real origin message");
						return out(
							`started ${await manager.start("job", origin, a.title, a.code, undefined, toolApi, ctx)}; tell the requester now`,
						);
					},
				}),
			);
	}
	const extensions: pi.Extension[] = [
		pi.defineExtension({
			name: "telegram-tools",
			tools,
			wraps: [
				pi.wrapTool(createBashTool(), (bash) => ({
					...bash,
					execute: (args, toolApi, ctx) =>
						bash.execute(
							{ ...args, timeout: Math.min(600, typeof args.timeout === "number" ? args.timeout : 60) },
							toolApi,
							ctx,
						),
				})),
			],
			hooks: [
				pi.hook(pi.ToolTask, {
					beforeTool: async (call, toolApi, ctx) => {
						if (call.name !== "send") return;
						if (await hasBlockedSend(toolApi, ctx)) return { block: SEND_BLOCKED };
					},
					afterTool: async (call, result, toolApi, ctx) => {
						if (call.name !== "send") return;
						const code = result.diagnostics?.find((item) => STOPPED_CODES.has(item.code ?? ""))?.code;
						if (!code || !(await sendReachedExecute(host, code, toolApi, ctx))) return;
						return {
							output: [{ type: "text", text: "no_retry" }],
							details: { outcome: "unknown", sent: [] },
							control: { terminate: true },
						};
					},
				}),
			],
		}),
	];
	if (box) extensions.push(createCodingTools({ images: await createNodePiImages() }));
	if (codemode) extensions.push(telegramCodemode());
	if (manager) extensions.push(manager.extension);
	return extensions;
}
