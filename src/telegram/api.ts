// Minimal Telegram Bot API client over fetch. No third-party SDK.
// Docs: https://core.telegram.org/bots/api

const API_BASE = "https://api.telegram.org";
const CALL_TIMEOUT_MS = 10_000;
const UPLOAD_TIMEOUT_MS = 120_000;
const DOWNLOAD_TIMEOUT_MS = 30_000;
const DOWNLOAD_MAX_BYTES = 20 * 1024 * 1024;
const CHAT_ACTION_TIMEOUT_MS = 3500;
// headroom on top of the long-poll window so the server-side timeout fires first
const LONG_POLL_GRACE_MS = 10_000;

export class TelegramApiError extends Error {
	code: number;
	description: string;
	retryAfter: number | null;
	/** `api`: structured Bot API error body; `non_json`: an intermediary answered with HTML/text. */
	kind: "api" | "non_json";
	constructor(code: number, description: string, retryAfter: number | null = null, kind: "api" | "non_json" = "api") {
		super(`telegram api error ${code}: ${description}`);
		this.code = code;
		this.description = description;
		this.retryAfter = retryAfter;
		this.kind = kind;
	}
}

interface ApiResponse<T> {
	ok: boolean;
	result?: T;
	error_code?: number;
	description?: string;
	parameters?: { retry_after?: number };
}

export interface InlineKeyboardMarkup {
	inline_keyboard: { text: string; callback_data: string }[][];
}

function replyParams(replyToMessageId?: number) {
	return replyToMessageId
		? { reply_parameters: { message_id: replyToMessageId, allow_sending_without_reply: true } }
		: {};
}

export class BotApi {
	token: string;
	constructor(token: string) {
		this.token = token;
	}

	private redact(error: unknown): never {
		if (error instanceof Error && this.token && error.message.includes(this.token)) {
			error.message = error.message.replaceAll(this.token, "[REDACTED]");
		}
		throw error;
	}

	async call<T = unknown>(
		method: string,
		params: Record<string, unknown> = {},
		timeoutMs: number = CALL_TIMEOUT_MS,
		externalSignal?: AbortSignal,
	): Promise<T> {
		const signal = externalSignal
			? AbortSignal.any([externalSignal, AbortSignal.timeout(timeoutMs)])
			: AbortSignal.timeout(timeoutMs);
		let res: Response;
		try {
			res = await fetch(`${API_BASE}/bot${this.token}/${method}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(params),
				signal,
			});
		} catch (error) {
			this.redact(error);
		}
		return await parseApiResponse<T>(res);
	}

	/** Multipart call for uploads; `files` are attached under their field names. */
	async upload<T = unknown>(
		method: string,
		params: Record<string, unknown>,
		files: readonly UploadFile[],
		timeoutMs: number = UPLOAD_TIMEOUT_MS,
	): Promise<T> {
		const form = new FormData();
		for (const [key, value] of Object.entries(params))
			form.append(key, typeof value === "string" ? value : JSON.stringify(value));
		for (const file of files) form.append(file.field, new Blob([file.bytes]), file.name);
		let res: Response;
		try {
			res = await fetch(`${API_BASE}/bot${this.token}/${method}`, {
				method: "POST",
				body: form,
				signal: AbortSignal.timeout(timeoutMs),
			});
		} catch (error) {
			this.redact(error);
		}
		return await parseApiResponse<T>(res);
	}

	getMe(): Promise<{ id: number; username: string; first_name: string; is_bot: boolean }> {
		return this.call("getMe");
	}

	getChat(chatId: number): Promise<{ available_reactions?: { type: string; emoji?: string }[] }> {
		return this.call("getChat", { chat_id: chatId });
	}

	getUpdates(offset: number, timeoutSec: number, signal?: AbortSignal): Promise<unknown[]> {
		return this.call(
			"getUpdates",
			{
				offset,
				timeout: timeoutSec,
				allowed_updates: ["message", "edited_message", "callback_query"],
			},
			timeoutSec * 1000 + LONG_POLL_GRACE_MS,
			signal,
		);
	}

	setMyCommands(commands: readonly { command: string; description: string }[]): Promise<true> {
		return this.call<true>("setMyCommands", { commands });
	}

	sendMessage(
		chatId: number,
		text: string,
		replyToMessageId?: number,
		replyMarkup?: InlineKeyboardMarkup,
	): Promise<Record<string, unknown>> {
		return this.call("sendMessage", {
			chat_id: chatId,
			text,
			...(replyMarkup ? { reply_markup: replyMarkup } : {}),
			...replyParams(replyToMessageId),
		});
	}

	answerCallbackQuery(id: string, text?: string): Promise<true> {
		return this.call("answerCallbackQuery", { callback_query_id: id, ...(text ? { text, show_alert: true } : {}) });
	}

	editMessageText(
		chatId: number,
		messageId: number,
		text: string,
		replyMarkup: InlineKeyboardMarkup,
	): Promise<Record<string, unknown>> {
		return this.call("editMessageText", { chat_id: chatId, message_id: messageId, text, reply_markup: replyMarkup });
	}

	sendMessageWithHtml(chatId: number, html: string, replyToMessageId?: number): Promise<Record<string, unknown>> {
		return this.call("sendMessage", {
			chat_id: chatId,
			text: html,
			parse_mode: "HTML",
			...replyParams(replyToMessageId),
		});
	}

	/** Rich Markdown (Bot API 10.1+): Telegram parses it; a 400 proves nothing was created. */
	sendRichMessage(chatId: number, markdown: string, replyToMessageId?: number): Promise<Record<string, unknown>> {
		return this.call("sendRichMessage", {
			chat_id: chatId,
			rich_message: { markdown },
			...replyParams(replyToMessageId),
		});
	}

	sendSticker(chatId: number, fileId: string, replyToMessageId?: number): Promise<Record<string, unknown>> {
		return this.call("sendSticker", {
			chat_id: chatId,
			sticker: fileId,
			...replyParams(replyToMessageId),
		});
	}

	/** Bots get one non-paid reaction per message; re-setting the same emoji is idempotent. */
	/** Idempotent, so a flood-limit answer is simply waited out (batches of reactions hit it). */
	async setMessageReaction(chatId: number, messageId: number, emoji: string): Promise<true> {
		for (let attempt = 0; ; attempt++) {
			try {
				return await this.call<true>("setMessageReaction", {
					chat_id: chatId,
					message_id: messageId,
					reaction: [{ type: "emoji", emoji }],
				});
			} catch (error) {
				const wait = error instanceof TelegramApiError && error.code === 429 ? error.retryAfter : null;
				if (wait == null || wait > 30 || attempt >= 3) throw error;
				await new Promise((resolve) => setTimeout(resolve, wait * 1000));
			}
		}
	}

	/** Current deployment's group-capable processing indicator; draft Thinking is private-only. */
	sendChatAction(chatId: number, signal?: AbortSignal): Promise<true> {
		return this.call<true>("sendChatAction", { chat_id: chatId, action: "typing" }, CHAT_ACTION_TIMEOUT_MS, signal);
	}

	getFile(
		fileId: string,
		signal?: AbortSignal,
	): Promise<{ file_id: string; file_unique_id: string; file_path?: string }> {
		return this.call("getFile", { file_id: fileId }, CALL_TIMEOUT_MS, signal);
	}

	async downloadFile(filePath: string, externalSignal?: AbortSignal): Promise<Uint8Array> {
		const signal = externalSignal
			? AbortSignal.any([externalSignal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)])
			: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
		let res: Response;
		try {
			res = await fetch(`${API_BASE}/file/bot${this.token}/${filePath}`, { signal });
		} catch (error) {
			this.redact(error);
		}
		if (!res.ok) {
			await res.body?.cancel();
			throw new TelegramApiError(res.status, `file download failed: ${filePath}`);
		}
		const declared = Number(res.headers.get("content-length") ?? "0");
		if (declared > DOWNLOAD_MAX_BYTES) {
			await res.body?.cancel();
			throw new TelegramApiError(413, "file exceeds 20 MB download limit");
		}
		if (!res.body) return new Uint8Array(0);
		const chunks: Uint8Array[] = [];
		let total = 0;
		const reader = res.body.getReader();
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				total += value.byteLength;
				if (total > DOWNLOAD_MAX_BYTES) {
					await reader.cancel();
					throw new TelegramApiError(413, "file exceeds 20 MB download limit");
				}
				chunks.push(value);
			}
		} finally {
			reader.releaseLock();
		}
		const out = new Uint8Array(total);
		let offset = 0;
		for (const chunk of chunks) {
			out.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return out;
	}

	/** One photo or document, or an album of 2-10 of the same kind. Returns the sent messages. */
	async sendFiles(
		chatId: number,
		kind: "photo" | "document",
		files: readonly Omit<UploadFile, "field">[],
		replyToMessageId?: number,
	): Promise<Record<string, unknown>[]> {
		const reply = replyParams(replyToMessageId);
		if (files.length === 1) {
			const method = kind === "photo" ? "sendPhoto" : "sendDocument";
			const params = { chat_id: chatId, [kind]: "attach://f0", ...reply };
			return [await this.upload<Record<string, unknown>>(method, params, [{ ...files[0]!, field: "f0" }])];
		}
		const media = files.map((_, index) => ({ type: kind, media: `attach://f${index}` }));
		return await this.upload<Record<string, unknown>[]>(
			"sendMediaGroup",
			{ chat_id: chatId, media, ...reply },
			files.map((file, index) => ({ ...file, field: `f${index}` })),
		);
	}
}

export interface UploadFile {
	field: string;
	name: string;
	bytes: Uint8Array;
}

async function parseApiResponse<T>(res: Response): Promise<T> {
	let body: ApiResponse<T>;
	try {
		body = (await res.json()) as ApiResponse<T>;
	} catch {
		// intermediaries can answer with HTML/text (e.g. 502 pages); keep the HTTP status
		throw new TelegramApiError(res.status, `non-JSON response (HTTP ${res.status})`, null, "non_json");
	}
	if (!body.ok) {
		throw new TelegramApiError(
			body.error_code ?? res.status,
			body.description ?? "unknown",
			body.parameters?.retry_after ?? null,
		);
	}
	return body.result as T;
}

// The fixed ReactionTypeEmoji enum (https://core.telegram.org/bots/api#reactiontypeemoji,
// captured 2026-09-21). Both sides strip U+FE0F variation selectors, so "❤" and "❤️"
// spellings of the same emoji are equivalent; ZWJ sequences stay explicit.
const REACTION_EMOJIS: ReadonlySet<string> = new Set(
	[
		"❤",
		"👍",
		"👎",
		"🔥",
		"🥰",
		"👏",
		"😁",
		"🤔",
		"🤯",
		"😱",
		"🤬",
		"😢",
		"🎉",
		"🤩",
		"🤮",
		"💩",
		"🙏",
		"👌",
		"🕊",
		"🤡",
		"🥱",
		"🥴",
		"😍",
		"🐳",
		"❤\u200d🔥",
		"🌚",
		"🌭",
		"💯",
		"🤣",
		"⚡",
		"🍌",
		"🏆",
		"💔",
		"🤨",
		"😐",
		"🍓",
		"🍾",
		"💋",
		"🖕",
		"😈",
		"😴",
		"😭",
		"🤓",
		"👻",
		"👨\u200d💻",
		"👀",
		"🎃",
		"🙈",
		"😇",
		"😨",
		"🤝",
		"✍",
		"🤗",
		"🫡",
		"🎅",
		"🎄",
		"☃",
		"💅",
		"🤪",
		"🗿",
		"🆒",
		"💘",
		"🙉",
		"🦄",
		"😘",
		"💊",
		"🙊",
		"😎",
		"👾",
		"🤷\u200d♂",
		"🤷",
		"🤷\u200d♀",
		"😡",
	].map((emoji) => emoji.replaceAll("\ufe0f", "")),
);

/**
 * Telegram rejects any emoji outside its fixed reaction enum, and a group may narrow that set
 * further (`getChat.available_reactions`); `allowed` is that narrowed set when known.
 */
export function isReactionEmoji(value: string, allowed?: ReadonlySet<string> | null): boolean {
	const emoji = value.replaceAll("\ufe0f", "");
	return REACTION_EMOJIS.has(emoji) && (allowed == null || allowed.has(emoji));
}

/** The group's emoji reaction allowlist, or null when it allows every standard reaction. */
export function groupReactionAllowlist(chat: { available_reactions?: { type: string; emoji?: string }[] }) {
	if (!chat.available_reactions) return null;
	return new Set(
		chat.available_reactions.flatMap((reaction) =>
			reaction.type === "emoji" && reaction.emoji ? [reaction.emoji.replaceAll("\ufe0f", "")] : [],
		),
	);
}
