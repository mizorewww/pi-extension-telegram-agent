import { extractUpdateMessage } from "./normalize.ts";

export interface ControlSender {
	id: number | null;
	isBot: boolean;
	hasSenderChat: boolean;
}

export type TelegramControlAction =
	| { kind: "help" | "status" | "compact" | "new" | "box_reset" | "task_status" | "usage" }
	| { kind: "model"; data?: string }
	| { kind: "task_cancel"; taskId: string };

/** The command parser, help and Telegram menu share one list. */
export const CONTROL_COMMANDS = [
	["help", "命令与用法", "/help"],
	["status", "状态与用量", "/status"],
	["model", "选择 Pi 可用模型（管理员）", "/model（管理员）"],
	["compact", "压缩上下文（管理员）", "/compact（管理员）"],
	["new", "开启新会话（管理员）", "/new（管理员）"],
	["task", "后台任务与定时任务", "/task [status] · /task cancel <tN|jN|cN>（管理员）"],
	["box", "清空工作区（管理员）", "/box reset（管理员）"],
] as const;
export type TelegramControlCommandToken = (typeof CONTROL_COMMANDS)[number][0];
const COMMAND_TOKENS: ReadonlySet<string> = new Set(CONTROL_COMMANDS.map(([command]) => command));
const isCommandToken = (value: string): value is TelegramControlCommandToken => COMMAND_TOKENS.has(value);

export interface ParsedTelegramControlCommand {
	chatId: number;
	messageId: number;
	edited: boolean;
	sender: ControlSender;
	action: TelegramControlAction;
	callbackQueryId?: string;
}

type RawUser = { id?: unknown; is_bot?: unknown };
type RawCallback = {
	id?: unknown;
	data?: unknown;
	from?: RawUser;
	message?: { chat?: { id?: unknown }; message_id?: unknown; from?: RawUser; sender_chat?: unknown };
};

const isPositiveInt = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const parseSender = (from: RawUser | undefined, hasSenderChat: boolean): ControlSender => ({
	id: from && isPositiveInt(from.id) ? from.id : null,
	isBot: from?.is_bot === true,
	hasSenderChat,
});

/** Callback messages never enter canonical ingestion or routing. Accept only this deployment's group. */
export function parseTelegramControlCallback(
	update: unknown,
	groupChatId: number,
): ParsedTelegramControlCommand | null {
	const query = (update as { callback_query?: RawCallback } | null)?.callback_query;
	if (
		!query ||
		typeof query.id !== "string" ||
		typeof query.data !== "string" ||
		!query.data.startsWith("model:") ||
		Buffer.byteLength(query.data) > 64
	)
		return null;
	const msg = query.message;
	if (!msg || msg.chat?.id !== groupChatId || !isPositiveInt(msg.message_id)) return null;
	return {
		chatId: groupChatId,
		messageId: msg.message_id,
		edited: false,
		callbackQueryId: query.id,
		sender: parseSender(query.from, msg.sender_chat != null && msg.from?.is_bot !== true),
		action: { kind: "model", data: query.data },
	};
}

/** Parse only Telegram's offset-zero bot_command entity (UTF-16 offsets match JS slice). */
export function parseTelegramControlCommand(update: unknown, botUsername: string): ParsedTelegramControlCommand | null {
	const payload = update ? extractUpdateMessage(update) : null;
	if (!payload) return null;
	const msg = payload.message;
	const [source, entities] =
		typeof msg.text === "string" ? [msg.text, msg.entities] : [msg.caption, msg.caption_entities];
	if (typeof source !== "string" || !Array.isArray(entities)) return null;
	const entity = entities.find((e) => e?.type === "bot_command" && e.offset === 0 && isPositiveInt(e.length));
	if (!entity) return null;
	const match = /^\/([a-z0-9_]+)(?:@([a-z0-9_]{5,32}))?$/i.exec(source.slice(0, entity.length));
	const token = match?.[1]?.toLowerCase();
	if (!match || !token || !isCommandToken(token)) return null;
	// `/status@other_bot` belongs to another bot in the group.
	if (match[2] && match[2].toLowerCase() !== botUsername.toLowerCase()) return null;
	const chatId = msg.chat?.id;
	const messageId = msg.message_id;
	if (typeof chatId !== "number" || !Number.isSafeInteger(chatId) || !isPositiveInt(messageId)) return null;
	return {
		chatId,
		messageId,
		edited: payload.edited,
		sender: parseSender(msg.from, msg.sender_chat != null),
		action: parseAction(token, source.slice(entity.length)),
	};
}

function parseAction(command: TelegramControlCommandToken, rest: string): TelegramControlAction {
	if (rest && !/^\s/.test(rest)) return { kind: "usage" };
	const [a, b, extra] = rest.trim().split(/\s+/).filter(Boolean);
	const sub = a?.toLowerCase();
	if (extra) return { kind: "usage" };
	if (command === "task") {
		if (!sub || (sub === "status" && !b)) return { kind: "task_status" };
		return sub === "cancel" && b && /^[tcj]\d+$/.test(b) ? { kind: "task_cancel", taskId: b } : { kind: "usage" };
	}
	if (command === "box") return sub === "reset" && !b ? { kind: "box_reset" } : { kind: "usage" };
	return !sub ? { kind: command } : { kind: "usage" };
}

export const USAGE_TEXT = ["用法：", ...CONTROL_COMMANDS.map(([, , usage]) => usage)].join("\n");

export const HELP_TEXT = [
	"Telegram Agent 控制",
	"查看：/help、/status、/task",
	"管理员：/model、/compact、/new、/box reset、/task cancel",
	"/model 用按钮选择 Pi 可用模型，保存后立即开启新会话。",
	"手动 compact 使用配置的压缩模型（默认当前会话模型）压缩上下文并产生相应费用。",
	"/new 丢弃当前上下文开启新会话（历史保留在 Pi 数据库），之前的群消息不再可见。",
	"/box reset 清空 bot 的工作区（每周一 05:00 也会自动清空）。",
	"/task 列出后台任务与定时任务，/task cancel tN|jN|cN 取消任务、脚本或定时。",
].join("\n");
