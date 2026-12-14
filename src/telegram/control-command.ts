import { awaitWithContext, BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { Api, Model } from "@earendil-works/pi-ai";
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

function asRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

export function parseTelegramControlCommand(update: unknown, botUsername: string): TelegramControlCommand | null {
	const m = asRecord(asRecord(update)?.message);
	const entities = Array.isArray(m?.entities) ? m.entities : null;
	const ent = entities?.find((e) => {
		const rec = asRecord(e);
		return rec?.type === "bot_command" && rec.offset === 0 && typeof rec.length === "number" && rec.length > 0;
	});
	const entRec = asRecord(ent);
	const chat = asRecord(m?.chat);
	const from = asRecord(m?.from);
	if (
		!entRec ||
		typeof entRec.length !== "number" ||
		typeof m?.text !== "string" ||
		typeof m.message_id !== "number" ||
		typeof chat?.id !== "number" ||
		typeof from?.id !== "number"
	)
		return null;
	const rawCmd = m.text.slice(0, entRec.length).toLowerCase();
	const at = rawCmd.indexOf("@");
	const cmd = at === -1 ? rawCmd : rawCmd.slice(0, at);
	const mention = at === -1 ? undefined : rawCmd.slice(at + 1);
	if (mention !== undefined && mention !== botUsername.toLowerCase()) return null;
	const rest = m.text.slice(entRec.length).trim();
	const simple: Record<string, string> = {
		"/help": "help",
		"/status": "status",
		"/model": "model",
		"/new": "new",
		"/compact": "compact",
	};
	let action: TelegramControlAction | null = null;
	if (Object.hasOwn(simple, cmd)) {
		action = rest ? { kind: "usage" } : { kind: simple[cmd] };
	} else if (cmd === "/task") {
		const cancel = rest.match(/^cancel\s+(\S+)$/i);
		action = !rest ? { kind: "task" } : cancel ? { kind: "task_cancel", data: cancel[1] } : { kind: "usage" };
	} else if (cmd === "/box") {
		action = /^reset$/i.test(rest) ? { kind: "box_reset" } : { kind: "usage" };
	}
	if (!action) return null;
	const sender = { id: from.id, isBot: Boolean(from.is_bot), hasSenderChat: Boolean(m.sender_chat) };
	return { chatId: chat.id, messageId: m.message_id, sender, action };
}

export function parseTelegramControlCallback(update: unknown, groupChatId: number): TelegramControlCommand | null {
	const cq = asRecord(asRecord(update)?.callback_query);
	const msg = asRecord(cq?.message);
	const cqFrom = asRecord(cq?.from);
	const msgChat = asRecord(msg?.chat);
	const msgFrom = asRecord(msg?.from);
	if (!cq?.id || typeof cqFrom?.id !== "number" || msgChat?.id !== groupChatId || typeof msg?.message_id !== "number")
		return null;
	if (!msgFrom?.is_bot || typeof cq.data !== "string" || !cq.data.startsWith("model:")) return null;
	const sender = { id: cqFrom.id, isBot: Boolean(cqFrom.is_bot), hasSenderChat: false };
	return {
		chatId: msgChat.id,
		messageId: msg.message_id,
		callbackQueryId: String(cq.id),
		sender,
		action: { kind: "model", data: cq.data },
	};
}

const HELP =
	"Telegram Agent 控制\n/help 帮助\n/status 状态\n/task 任务\n/task cancel <id> 取消任务（管理员）\n/model 模型（管理员）\n/new 新会话（管理员）\n/compact 压缩（管理员）\n/box reset 清空工作区（管理员）";
const MENU_SQL =
	"SELECT 1 FROM telegram_control_messages c JOIN messages m USING (chat_id, message_id) WHERE c.chat_id=? AND c.message_id=? AND m.is_bot=1";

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
		switch (cmd.action.kind) {
			case "help":
			case "usage":
				return { text: HELP };
			case "status": {
				const s = await this.runtime.controlSnapshot();
				const u = [...Object.values(s.usage.models), ...Object.values(s.usage.tools)];
				const tok = u.reduce((n, x) => n + x.totalTokens, 0);
				const cost = u.reduce((n, x) => n + x.cost.total, 0);
				const head = `${this.bot.name}\n状态：${s.state} · epoch=${s.epoch}`;
				const model = `模型：${s.provider}/${s.model}（${this.bot.reasoningEffort}）`;
				return { text: `${head}\n${model}\n用量：${tok} tokens · $${cost.toFixed(4)}` };
			}
			case "task":
				return { text: (await this.runtime.taskStatusForControl()) ?? "暂无任务。" };
		}
		if (!this.isAdmin(cmd)) return { text: "权限不足：仅管理员可执行此命令。" };
		if (cmd.action.kind === "model") {
			const view = this.renderModel("model:r:0", "正在刷新模型列表…");
			return view ? { text: view.text, replyMarkup: view.replyMarkup } : { text: "模型列表暂不可用。" };
		}
		if (cmd.action.kind === "task_cancel") {
			const id = cmd.action.data ?? "";
			const r = await this.runtime.cancelTaskForControl(id);
			return { text: r.ok ? `已取消 ${id}。` : `未找到任务：${id}。` };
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

const REFRESH_TIMEOUT_MS = 20_000;

export class TelegramControlCoordinator {
	private readonly pending = new Map<string, { chatId: number; messageId: number; data: string }>();
	private readonly edits = new Map<string, Promise<void>>();
	private refresh: Promise<void> | null = null;
	private abort: AbortController | null = null;
	private closed = false;
	constructor(
		private readonly db: Database,
		private readonly service: TelegramControlCommandService,
		private readonly api: BotApi,
	) {}
	private enqueueEdit(key: string, fn: () => Promise<void>): Promise<void> {
		const prev = this.edits.get(key) ?? Promise.resolve();
		const tracked = prev
			.then(fn)
			.catch(() => {})
			.finally(() => {
				if (this.edits.get(key) === tracked) this.edits.delete(key);
			});
		this.edits.set(key, tracked);
		return tracked;
	}
	private async applyMenuEdit(
		chatId: number,
		messageId: number,
		text: string,
		markup: InlineKeyboardMarkup,
	): Promise<void> {
		const raw = await this.api.editMessageText(chatId, messageId, text, markup).catch(() => null);
		if (raw && typeof raw === "object" && "message_id" in raw) persistEditedControlMessage(this.db, raw);
	}
	private startRefresh(): void {
		if (this.closed || this.refresh) return;
		const ac = new AbortController();
		this.abort = ac;
		const signal = AbortSignal.any([ac.signal, AbortSignal.timeout(REFRESH_TIMEOUT_MS)]);
		const run = awaitWithContext(
			this.service.runtime.refreshModels(signal),
			withAbortSignal(signal, BACKGROUND_CONTEXT),
		)
			.then(
				() => "已同步",
				() => "模型列表刷新失败，以下为缓存列表。",
			)
			.then((note) => {
				if (this.closed) return;
				for (const key of [...this.pending.keys()]) {
					void this.enqueueEdit(key, async () => {
						const cur = this.pending.get(key);
						if (!cur || this.closed) return;
						this.pending.delete(key);
						const view = this.service.renderModel(cur.data, note) ?? this.service.renderModel("model:r:0", note);
						if (!view) return;
						await this.applyMenuEdit(cur.chatId, cur.messageId, view.text, view.replyMarkup);
					});
				}
			})
			.catch(() => {})
			.finally(() => {
				if (this.refresh === run) this.refresh = null;
				if (this.abort === ac) this.abort = null;
			});
		this.refresh = run;
	}
	async dispatch(cmd: TelegramControlCommand): Promise<void> {
		if (this.closed) return;
		const reply = await this.service.handle(cmd);
		if (this.closed) return;
		if (cmd.callbackQueryId) {
			const key = `${cmd.chatId}:${cmd.messageId}`;
			const data = cmd.action.data ?? "";
			if (reply.text && reply.replyMarkup) {
				const text = reply.text;
				const markup = reply.replyMarkup;
				if (data.startsWith("model:s:")) this.pending.delete(key);
				else {
					const item = this.pending.get(key);
					if (item) item.data = data;
				}
				await this.enqueueEdit(key, () => this.applyMenuEdit(cmd.chatId, cmd.messageId, text, markup));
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
		if (!this.closed && cmd.action.kind === "model" && reply.replyMarkup) {
			const key = `${row.chat_id}:${row.message_id}`;
			this.pending.set(key, { chatId: row.chat_id, messageId: row.message_id, data: "model:r:0" });
			this.startRefresh();
		}
	}
	async drain(): Promise<void> {
		this.closed = true;
		this.pending.clear();
		this.abort?.abort();
		await this.refresh;
		await Promise.allSettled([...this.edits.values()]);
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
