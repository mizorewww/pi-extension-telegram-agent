import { awaitWithContext, BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { Update } from "grammy/types";
import type { BotRuntime } from "../agent/runtime.ts";
import type { BotConfig } from "../config.ts";
import { type Database, transaction } from "../db/db.ts";
import { updateBotModelConfig } from "../onboarding/config-core.ts";
import type { BotApi, InlineKeyboardMarkup } from "./api.ts";
import { insertSentMessage, persistEditedControlMessage } from "./ingest.ts";
import { modelMenuKey, renderModelMenu } from "./model-menu.ts";

export type TelegramControlAction = { kind: string; data?: string };
export type TelegramControlSender = { id: number; isBot: boolean; hasSenderChat: boolean };
export type TelegramControlCommand = {
	chatId: number;
	messageId: number;
	callbackQueryId?: string;
	sender: TelegramControlSender;
	action: TelegramControlAction;
};
export type ControlReply = { text: string | null; callbackNotice?: string; replyMarkup?: InlineKeyboardMarkup };
export type ControlRuntime = Pick<
	BotRuntime,
	| "refreshModels"
	| "controlSnapshot"
	| "compactForControl"
	| "newSessionForControl"
	| "changeModelForControl"
	| "resetBoxForControl"
	| "taskStatusForControl"
	| "cancelTaskForControl"
> & { catalog: { getAvailableSnapshot(): readonly Model<Api>[] } };

const SIMPLE: Record<string, string> = {
	"/help": "help",
	"/status": "status",
	"/model": "model",
	"/new": "new",
	"/compact": "compact",
};
const HELP =
	"Telegram Agent 控制\n/help 帮助\n/status 状态\n/task [status] 查看后台任务与定时任务\n/task cancel <tN|jN|cN> 取消任务、脚本或定时（管理员）\n/model 模型（管理员）\n/new 新会话（管理员）\n/compact 压缩（管理员）\n/box reset 清空工作区（管理员）";
const MENU_SQL =
	"SELECT 1 FROM telegram_control_messages c JOIN messages m USING (chat_id, message_id) WHERE c.chat_id=? AND c.message_id=? AND m.is_bot=1";
const REFRESH_TIMEOUT_MS = 20_000;

export function parseTelegramControlCommand(update: unknown, botUsername: string): TelegramControlCommand | null {
	const m = (update as Partial<Update> | null)?.message;
	const ent = m?.entities?.find((e) => e.type === "bot_command" && e.offset === 0 && e.length > 0);
	if (!m || !ent || typeof m.text !== "string" || typeof m.message_id !== "number") return null;
	if (typeof m.chat?.id !== "number" || typeof m.from?.id !== "number") return null;
	const raw = m.text.slice(0, ent.length).toLowerCase();
	const at = raw.indexOf("@");
	const [cmd, mention] = at < 0 ? [raw] : [raw.slice(0, at), raw.slice(at + 1)];
	if (mention !== undefined && mention !== botUsername.toLowerCase()) return null;
	const rawRest = m.text.slice(ent.length);
	const trimmed = rawRest.trim();
	const tokens = trimmed ? trimmed.split(/\s+/) : [];
	const badBoundary = Boolean(rawRest) && !/^\s/.test(rawRest);
	let action: TelegramControlAction | null = null;
	if (Object.hasOwn(SIMPLE, cmd)) {
		action = { kind: badBoundary || tokens.length ? "usage" : SIMPLE[cmd]! };
	} else if (cmd === "/task") {
		if (badBoundary) action = { kind: "usage" };
		else if (tokens.length === 0 || (tokens.length === 1 && tokens[0]!.toLowerCase() === "status"))
			action = { kind: "task" };
		else if (tokens.length === 2 && tokens[0]!.toLowerCase() === "cancel" && /^[tcj]\d+$/.test(tokens[1]!))
			action = { kind: "task_cancel", data: tokens[1]! };
		else action = { kind: "usage" };
	} else if (cmd === "/box") {
		action = {
			kind: !badBoundary && tokens.length === 1 && tokens[0]!.toLowerCase() === "reset" ? "box_reset" : "usage",
		};
	}
	if (!action) return null;
	const sender = { id: m.from.id, isBot: Boolean(m.from.is_bot), hasSenderChat: Boolean(m.sender_chat) };
	return { chatId: m.chat.id, messageId: m.message_id, sender, action };
}

export function parseTelegramControlCallback(update: unknown, groupChatId: number): TelegramControlCommand | null {
	const cq = (update as Partial<Update> | null)?.callback_query;
	const msg = cq?.message;
	if (!cq?.id || !msg || typeof cq.from?.id !== "number" || msg.chat?.id !== groupChatId) return null;
	if (typeof msg.message_id !== "number" || !("from" in msg && msg.from?.is_bot)) return null;
	if (typeof cq.data !== "string" || !cq.data.startsWith("model:")) return null;
	const sender = { id: cq.from.id, isBot: Boolean(cq.from.is_bot), hasSenderChat: false };
	return {
		chatId: msg.chat.id,
		messageId: msg.message_id,
		callbackQueryId: String(cq.id),
		sender,
		action: { kind: "model", data: cq.data },
	};
}

export class TelegramControlCommandService {
	private readonly admins: Set<number>;
	constructor(
		private readonly db: Database,
		private readonly bot: BotConfig,
		private readonly root: string,
		readonly runtime: ControlRuntime,
		admins: readonly number[],
	) {
		this.admins = new Set(admins);
	}
	consumeReply(chatId: number, messageId: number): void {
		this.db
			.prepare("INSERT OR IGNORE INTO telegram_control_messages (chat_id, message_id) VALUES (?, ?)")
			.run(chatId, messageId);
	}
	isAdmin = (cmd: TelegramControlCommand): boolean =>
		!cmd.sender.isBot && !cmd.sender.hasSenderChat && this.admins.has(cmd.sender.id);
	renderModel = (data = "model:r:0", note?: string) =>
		renderModelMenu(this.bot, this.runtime.catalog.getAvailableSnapshot(), data, note);
	async handle(cmd: TelegramControlCommand): Promise<ControlReply> {
		if (!cmd.callbackQueryId) this.consumeReply(cmd.chatId, cmd.messageId);
		if (cmd.sender.isBot) return { text: null };
		if (cmd.callbackQueryId) {
			if (!this.db.prepare(MENU_SQL).get(cmd.chatId, cmd.messageId))
				return { text: null, callbackNotice: "菜单已失效，请重新发送 /model。" };
			if (!this.isAdmin(cmd)) return { text: null, callbackNotice: "权限不足：仅管理员可切换模型。" };
			const data = cmd.action.data ?? "";
			if (data.startsWith("model:s:")) {
				const target = this.runtime.catalog
					.getAvailableSnapshot()
					.find((m) => modelMenuKey(m.provider, m.id) === data.slice(8));
				if (!target) return { text: null, callbackNotice: "模型已不可用，请重新发送 /model。" };
				const r = await this.runtime.changeModelForControl(target.provider, target.id, (sel) =>
					updateBotModelConfig(this.root, sel),
				);
				if (!r.ok) return { text: null, callbackNotice: `切换模型失败：${r.code}` };
				return {
					text: `已选择 ${target.provider}/${target.id}（${r.reasoningEffort}）`,
					replyMarkup: { inline_keyboard: [] },
				};
			}
			const view = this.renderModel(data);
			return view
				? { text: view.text, replyMarkup: view.replyMarkup }
				: { text: null, callbackNotice: "菜单已失效，请重新发送 /model。" };
		}
		if (cmd.action.kind === "help" || cmd.action.kind === "usage") return { text: HELP };
		if (cmd.action.kind === "status") {
			const s = await this.runtime.controlSnapshot();
			const u = [...Object.values(s.usage.models), ...Object.values(s.usage.tools)];
			const tok = u.reduce((n, x) => n + x.totalTokens, 0);
			const cost = u.reduce((n, x) => n + x.cost.total, 0);
			return {
				text: `${this.bot.name}\n状态：${s.state} · epoch=${s.epoch}\n模型：${s.provider}/${s.model}（${this.bot.reasoningEffort}）\n用量：${tok} tokens · $${cost.toFixed(4)}`,
			};
		}
		if (cmd.action.kind === "task") {
			const text = await this.runtime.taskStatusForControl();
			return { text: text == null ? "没有开启后台任务。" : `任务：\n${text}` };
		}
		if (!this.isAdmin(cmd)) return { text: "权限不足：仅管理员可执行此命令。" };
		if (cmd.action.kind === "model") {
			const view = this.renderModel("model:r:0", "正在刷新模型列表…");
			return view ? { text: view.text, replyMarkup: view.replyMarkup } : { text: "模型列表暂不可用。" };
		}
		if (cmd.action.kind === "task_cancel") {
			const id = cmd.action.data ?? "";
			const r = await this.runtime.cancelTaskForControl(id);
			return {
				text: r.ok ? `已取消 ${id}。` : String(r.code) === "unavailable" ? "没有开启后台任务。" : `未找到任务：${id}。`,
			};
		}
		if (cmd.action.kind === "new") {
			const r = await this.runtime.newSessionForControl();
			return { text: r.ok ? `已开启新会话（epoch=${r.epoch}）。` : `开启新会话失败：${r.code}。` };
		}
		if (cmd.action.kind === "compact") {
			const r = await this.runtime.compactForControl();
			return {
				text: r.ok ? `已完成压缩（epoch=${r.epoch}，压缩前 ${r.tokensBefore} tokens）。` : `压缩失败：${r.code}。`,
			};
		}
		if (cmd.action.kind === "box_reset") {
			const r = await this.runtime.resetBoxForControl();
			return { text: r.ok ? "已清空工作区。" : `清空工作区失败：${r.code}。` };
		}
		return { text: null };
	}
}

export class TelegramControlCoordinator {
	private readonly ac = new AbortController();
	private readonly pending = new Map<number, { chatId: number; data: string }>();
	private refresh: Promise<void> | null = null;
	private edits = Promise.resolve();
	constructor(
		private readonly db: Database,
		private readonly service: TelegramControlCommandService,
		private readonly api: BotApi,
	) {}
	private enqueueEdit(fn: () => Promise<void>): Promise<void> {
		this.edits = this.edits.then(fn).catch(() => {});
		return this.edits;
	}
	private async applyMenuEdit(
		chatId: number,
		messageId: number,
		text: string,
		markup: InlineKeyboardMarkup,
	): Promise<void> {
		if (this.ac.signal.aborted) return;
		const raw = await this.api.editMessageText(chatId, messageId, text, markup).catch(() => null);
		if (raw && typeof raw === "object" && "message_id" in raw) persistEditedControlMessage(this.db, raw);
	}
	private startRefresh(): void {
		if (this.ac.signal.aborted || this.refresh) return;
		const signal = AbortSignal.any([this.ac.signal, AbortSignal.timeout(REFRESH_TIMEOUT_MS)]);
		const run = awaitWithContext(
			this.service.runtime.refreshModels(signal),
			withAbortSignal(signal, BACKGROUND_CONTEXT),
		)
			.then(
				() => "已同步",
				() => "模型列表刷新失败，以下为缓存列表。",
			)
			.then((note) => {
				if (this.ac.signal.aborted) return;
				for (const messageId of [...this.pending.keys()]) {
					void this.enqueueEdit(async () => {
						const cur = this.pending.get(messageId);
						if (!cur || this.ac.signal.aborted) return;
						this.pending.delete(messageId);
						const view = this.service.renderModel(cur.data, note) ?? this.service.renderModel("model:r:0", note);
						if (view) await this.applyMenuEdit(cur.chatId, messageId, view.text, view.replyMarkup);
					});
				}
			})
			.catch(() => {})
			.finally(() => {
				if (this.refresh === run) this.refresh = null;
			});
		this.refresh = run;
	}
	async dispatch(cmd: TelegramControlCommand): Promise<void> {
		if (this.ac.signal.aborted) return;
		const reply = await this.service.handle(cmd);
		if (this.ac.signal.aborted) return;
		if (cmd.callbackQueryId) {
			const data = cmd.action.data ?? "";
			if (reply.text && reply.replyMarkup) {
				const { text, replyMarkup } = reply;
				if (data.startsWith("model:s:")) this.pending.delete(cmd.messageId);
				else {
					const item = this.pending.get(cmd.messageId);
					if (item) item.data = data;
				}
				await this.enqueueEdit(() => this.applyMenuEdit(cmd.chatId, cmd.messageId, text, replyMarkup));
			}
			await this.api.answerCallbackQuery(cmd.callbackQueryId, reply.callbackNotice).catch(() => {});
			return;
		}
		if (!reply.text) return;
		const raw = await this.api.sendMessage(cmd.chatId, reply.text, cmd.messageId, reply.replyMarkup).catch(() => null);
		if (!raw) return;
		const row = transaction(this.db, () => {
			const inserted = insertSentMessage(this.db, raw);
			this.service.consumeReply(inserted.chat_id, inserted.message_id);
			return inserted;
		});
		if (!this.ac.signal.aborted && cmd.action.kind === "model" && reply.replyMarkup) {
			this.pending.set(row.message_id, { chatId: row.chat_id, data: "model:r:0" });
			this.startRefresh();
		}
	}
	async drain(): Promise<void> {
		this.pending.clear();
		this.ac.abort();
		await this.refresh;
		await this.edits;
	}
}

export async function publishTelegramControlMenu(api: Pick<BotApi, "setMyCommands">): Promise<void> {
	await api
		.setMyCommands([
			{ command: "help", description: "查看控制命令" },
			{ command: "status", description: "查看运行状态" },
			{ command: "task", description: "查看任务与定时任务" },
			{ command: "model", description: "切换模型（管理员）" },
			{ command: "new", description: "开启新会话（管理员）" },
			{ command: "compact", description: "压缩上下文（管理员）" },
			{ command: "box", description: "管理工作区（/box reset）" },
		])
		.catch(() => {});
}
