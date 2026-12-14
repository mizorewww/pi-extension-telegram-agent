import { awaitWithContext, BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type {
	ManualCompactResult,
	ModelControlResult,
	ModelControlSelection,
	NewSessionResult,
} from "../agent/runtime.ts";
import type { BotConfig, TelegramAdmin } from "../config.ts";
import { type Database, transaction } from "../db/db.ts";
import { log } from "../observability/log.ts";
import { renderBotStatus, type RuntimeControlSnapshot } from "../observability/status.ts";
import { updateBotModelConfig } from "../onboarding/config-core.ts";
import type { BotApi, InlineKeyboardMarkup } from "./api.ts";
import {
	CONTROL_COMMANDS,
	HELP_TEXT,
	type ParsedTelegramControlCommand,
	type TelegramControlAction,
	USAGE_TEXT,
} from "./control-parse.ts";
import { insertSentMessage, persistEditedControlMessage } from "./ingest.ts";
import { modelMenuKey, renderModelMenu } from "./model-menu.ts";
import { classifyTelegramCreateFailure, localFailureCategory } from "./send.ts";

export {
	type ControlSender,
	type ParsedTelegramControlCommand,
	parseTelegramControlCallback,
	parseTelegramControlCommand,
	type TelegramControlAction,
	type TelegramControlCommandToken,
} from "./control-parse.ts";

const MAX_REPLY_CHARS = 3500;
const ADMIN_ACTIONS = new Set<TelegramControlAction["kind"]>(["compact", "new", "model", "box_reset", "task_cancel"]);
const COMPACT_ERRORS: Record<Exclude<ManualCompactResult, { ok: true }>["code"], string> = {
	busy: "busy，请稍后重试",
	stopping: "正在停止",
	unavailable: "runtime unavailable",
	nothing_to_compact: "没有足够上下文可压缩",
	failed: "compact 失败（详情仅保留在本机日志）",
};
const MODEL_ERRORS: Partial<Record<Exclude<ModelControlResult, { ok: true }>["code"], string>> = {
	unauthenticated_provider: "Pi 认证不可用，请检查服务端登录后重试。原模型保持不变。",
	image_input_unsupported: "hybrid 媒体模式需要支持图片输入的模型。",
	context_window_too_small: "该模型的上下文窗口过小，需要大于 16384 tokens。",
	busy: "Bot 正忙，请稍后重试。",
	config_write_failed: "配置保存失败，原模型保持不变。",
};

export interface TelegramControlRuntime {
	readonly catalog: Pick<ModelRuntime, "getAvailableSnapshot">;
	refreshModels(signal: AbortSignal): Promise<void>;
	controlSnapshot(): Promise<RuntimeControlSnapshot>;
	compactForControl(): Promise<ManualCompactResult>;
	resetBoxForControl(): Promise<{ ok: true } | { ok: false; code: "unavailable" | "failed" }>;
	taskStatusForControl(): Promise<string | null>;
	cancelTaskForControl(taskId: string): Promise<{ ok: true } | { ok: false; code: "unavailable" | "unknown_task" }>;
	newSessionForControl(): Promise<NewSessionResult>;
	changeModelForControl(
		provider: string,
		model: string,
		persist: (selection: ModelControlSelection) => { rollback(): void },
	): Promise<ModelControlResult>;
}

export interface TelegramControlResult {
	chatId: number;
	replyToMessageId: number;
	text: string | null;
	replyMarkup?: InlineKeyboardMarkup;
	callbackNotice?: string;
}

type ActionResult = { text?: string; replyMarkup?: InlineKeyboardMarkup; callbackNotice?: string; outcome: string };

export class TelegramControlCommandService {
	constructor(
		private readonly db: Database,
		readonly bot: BotConfig,
		private readonly rootDir: string,
		readonly runtime: TelegramControlRuntime,
		private readonly admins: readonly TelegramAdmin[],
	) {}

	async handle(command: ParsedTelegramControlCommand): Promise<TelegramControlResult> {
		const callback = Boolean(command.callbackQueryId);
		const base = { chatId: command.chatId, replyToMessageId: command.messageId };
		if (!callback && !this.consumeReply(command.chatId, command.messageId)) return { ...base, text: null };
		const { sender, action } = command;
		if (command.edited || sender.id == null || sender.isBot || sender.hasSenderChat) return { ...base, text: null };
		const authorized = !(callback || ADMIN_ACTIONS.has(action.kind)) || this.admins.includes(sender.id);
		const startedAt = Date.now();
		let result: ActionResult;
		if (!authorized) {
			const notice = "权限不足：此操作仅限 telegram_admins 白名单。";
			result = { text: callback ? undefined : notice, callbackNotice: notice, outcome: "permission_denied" };
		} else if (
			callback &&
			!this.db
				.prepare(
					`SELECT 1 FROM telegram_control_messages c JOIN messages m USING (chat_id, message_id)
					 WHERE c.chat_id = ? AND c.message_id = ? AND m.is_bot = 1`,
				)
				.get(command.chatId, command.messageId)
		) {
			result = { callbackNotice: `菜单已失效，请重新发送 /${action.kind}。`, outcome: "stale_menu" };
		} else {
			result = await this.execute(action);
		}
		log.info("telegram_control", "command", {
			command: action.kind,
			sender_id: sender.id,
			authorized,
			outcome: result.outcome,
			duration_ms: Date.now() - startedAt,
		});
		let text = result.text || null;
		if (text && text.length > MAX_REPLY_CHARS) text = `${text.slice(0, MAX_REPLY_CHARS - 1)}…`;
		return { ...base, text, replyMarkup: result.replyMarkup, callbackNotice: result.callbackNotice };
	}

	/** Mark commands and their replies once, across every future session. */
	consumeReply(chatId: number, messageId: number): boolean {
		return (
			this.db
				.prepare("INSERT OR IGNORE INTO telegram_control_messages (chat_id, message_id) VALUES (?, ?)")
				.run(chatId, messageId).changes > 0
		);
	}

	private async execute(action: TelegramControlAction): Promise<ActionResult> {
		const { runtime } = this;
		switch (action.kind) {
			case "help":
				return { text: HELP_TEXT, outcome: "ok" };
			case "usage":
				return { text: USAGE_TEXT, outcome: "usage" };
			case "status":
				return { text: renderBotStatus(this.bot, await runtime.controlSnapshot()), outcome: "ok" };
			case "model":
				return this.model(action.data);
			case "task_status": {
				const text = await runtime.taskStatusForControl();
				return text == null
					? { text: "没有开启后台任务。", outcome: "unavailable" }
					: { text: `任务：\n${text}`, outcome: "ok" };
			}
			case "task_cancel": {
				const res = await runtime.cancelTaskForControl(action.taskId);
				return res.ok
					? { text: `已取消 ${action.taskId}。`, outcome: "ok" }
					: { text: `没有可取消的任务（${res.code}）。`, outcome: res.code };
			}
			case "box_reset": {
				const res = await runtime.resetBoxForControl();
				return res.ok
					? { text: "工作区已清空。", outcome: "ok" }
					: { text: `清空失败（${res.code}）。`, outcome: res.code };
			}
			case "compact": {
				const res = await runtime.compactForControl();
				return res.ok
					? { text: `compact 完成，epoch=${res.epoch}`, outcome: "ok" }
					: { text: COMPACT_ERRORS[res.code], outcome: res.code };
			}
			case "new": {
				const res = await runtime.newSessionForControl();
				return res.ok
					? { text: `已开启新会话，epoch=${res.epoch}`, outcome: "ok" }
					: { text: `新会话失败（${res.code}）。`, outcome: res.code };
			}
		}
	}

	private async model(data?: string): Promise<ActionResult> {
		const models = this.runtime.catalog.getAvailableSnapshot();
		const pick = data ? /^model:s:([a-f0-9]{24})$/.exec(data) : null;
		if (!pick) {
			const view = renderModelMenu(this.bot, models, data, data ? undefined : "正在同步 Pi 模型和认证…");
			return view
				? { ...view, outcome: "ok" }
				: { callbackNotice: "菜单已失效，请重新发送 /model。", outcome: "stale_menu" };
		}
		const model = models.find((m) => modelMenuKey(m.provider, m.id) === pick[1]);
		if (!model) return { callbackNotice: "模型已不可用，请重新发送 /model。", outcome: "unknown_model" };
		const res = await this.runtime.changeModelForControl(model.provider, model.id, (value) =>
			updateBotModelConfig(this.rootDir, value),
		);
		if (!res.ok)
			return { callbackNotice: MODEL_ERRORS[res.code] ?? `切换失败（${res.code}），请稍后重试。`, outcome: res.code };
		return {
			text: `已选择 ${model.provider}/${model.id}\nReasoning：${res.reasoningEffort}\n已保存，重启后仍然生效。`,
			replyMarkup: { inline_keyboard: [[{ text: "选择模型", callback_data: "model:r:0" }]] },
			outcome: "ok",
		};
	}
}

interface PendingMenu {
	page?: string;
	cancelled?: boolean;
	edit?: Promise<void>;
	done?: Promise<void>;
}

export class TelegramControlCoordinator {
	private readonly shutdown = new AbortController();
	private readonly menus = new Map<number, PendingMenu>();
	private refresh?: Promise<boolean>;

	constructor(
		private readonly db: Database,
		private readonly commands: TelegramControlCommandService,
		private readonly api: BotApi,
	) {}

	async drain(): Promise<void> {
		this.shutdown.abort();
		await Promise.allSettled([this.refresh, ...[...this.menus.values()].flatMap((menu) => [menu.done, menu.edit])]);
	}

	private async edit(chatId: number, id: number, text: string, replyMarkup?: InlineKeyboardMarkup): Promise<void> {
		const raw = await this.api.editMessageText(chatId, id, text, replyMarkup ?? { inline_keyboard: [] });
		persistEditedControlMessage(this.db, raw);
	}

	private queueEdit(menu: PendingMenu | undefined, run: () => Promise<void>): Promise<void> {
		const next = menu?.edit ? menu.edit.catch(() => {}).then(run) : run();
		if (menu) menu.edit = next;
		return next;
	}

	private renderMenu(page?: string, note?: string) {
		const models = this.commands.runtime.catalog.getAvailableSnapshot();
		return (
			(page ? renderModelMenu(this.commands.bot, models, page, note) : null) ??
			renderModelMenu(this.commands.bot, models, undefined, note)!
		);
	}

	private sync(chatId: number, id: number): void {
		if (this.shutdown.signal.aborted) return;
		if (!this.refresh) {
			const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(15_000)]);
			this.refresh = awaitWithContext(
				this.commands.runtime.refreshModels(signal),
				withAbortSignal(signal, BACKGROUND_CONTEXT),
			)
				.then(
					() => true,
					() => {
						if (!this.shutdown.signal.aborted)
							log.warn("telegram_control", "model_sync_failed", { category: "refresh_failed" });
						return false;
					},
				)
				.finally(() => {
					this.refresh = undefined;
				});
		}
		const menu: PendingMenu = {};
		this.menus.set(id, menu);
		menu.done = this.refresh
			.then((ok) =>
				this.queueEdit(menu, async () => {
					if (this.shutdown.signal.aborted || menu.cancelled) return;
					const view = this.renderMenu(
						menu.page,
						ok ? "已同步 Pi 模型和认证。" : "同步失败，保留原目录。请重新发送 /model 重试。",
					);
					await this.edit(chatId, id, view.text, view.replyMarkup);
				}),
			)
			.catch(() =>
				log.warn("telegram_control", "operation_failed", { operation: "menu_sync", category: "request_failed" }),
			)
			.finally(() => {
				if (this.menus.get(id) === menu) this.menus.delete(id);
			});
	}

	async dispatch(command: ParsedTelegramControlCommand): Promise<void> {
		let operation = "command";
		try {
			const result = await this.commands.handle(command);
			if (command.callbackQueryId) {
				const menu = this.menus.get(command.messageId);
				const data = command.action.kind === "model" ? command.action.data : undefined;
				const selected = Boolean(data?.startsWith("model:s:"));
				if (selected && result.text != null && menu) menu.cancelled = true;
				await this.api.answerCallbackQuery(command.callbackQueryId, result.callbackNotice).catch(() =>
					log.warn("telegram_control", "operation_failed", {
						operation: "callback_answer",
						message_id: command.messageId,
						category: "request_failed",
					}),
				);
				const text = result.text;
				if (text == null) return;
				operation = "menu_edit";
				if (menu && !selected) menu.page = data;
				await this.queueEdit(menu, async () => {
					const view = selected || !menu ? { text, replyMarkup: result.replyMarkup } : this.renderMenu(data);
					await this.edit(result.chatId, command.messageId, view.text, view.replyMarkup);
				});
				return;
			}
			if (result.text == null) return;
			operation = "reply";
			const raw = await this.api.sendMessage(result.chatId, result.text, result.replyToMessageId, result.replyMarkup);
			operation = "reply_marker";
			const sent = transaction(this.db, () => {
				const row = insertSentMessage(this.db, raw);
				this.commands.consumeReply(row.chat_id, row.message_id);
				return row;
			});
			if (command.action.kind === "model" && result.replyMarkup) this.sync(sent.chat_id, sent.message_id);
		} catch (error) {
			const category =
				operation === "reply" ? classifyTelegramCreateFailure(error).category : localFailureCategory(error);
			log.warn("telegram_control", "operation_failed", { operation, message_id: command.messageId, category });
			if (operation === "command" && command.callbackQueryId)
				await this.api.answerCallbackQuery(command.callbackQueryId, "操作失败，请稍后重试。").catch(() => {});
		}
	}
}

export async function publishTelegramControlMenu(api: BotApi): Promise<void> {
	try {
		await api.setMyCommands(CONTROL_COMMANDS.map(([command, description]) => ({ command, description })));
	} catch {
		log.warn("telegram_control", "menu_publish_failed", { category: "request_failed" });
	}
}
