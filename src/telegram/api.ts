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

export interface UploadFile {
	field: string;
	name: string;
	bytes: Uint8Array;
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

	private async request(
		path: string,
		timeoutMs: number,
		opts?: { body?: string | FormData; signal?: AbortSignal },
	): Promise<Response> {
		const timeout = AbortSignal.timeout(timeoutMs);
		const signal = opts?.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
		const body = opts?.body;
		try {
			return await fetch(
				`${API_BASE}/${path}`,
				body === undefined
					? { signal }
					: {
							method: "POST",
							...(typeof body === "string" ? { headers: { "content-type": "application/json" } } : {}),
							body,
							signal,
						},
			);
		} catch (error) {
			if (error instanceof Error && this.token && error.message.includes(this.token)) {
				error.message = error.message.replaceAll(this.token, "[REDACTED]");
			}
			throw error;
		}
	}

	private async api<T>(method: string, body: string | FormData, timeoutMs: number, signal?: AbortSignal): Promise<T> {
		const res = await this.request(`bot${this.token}/${method}`, timeoutMs, { body, signal });
		let parsed: ApiResponse<T>;
		try {
			parsed = (await res.json()) as ApiResponse<T>;
		} catch {
			// intermediaries can answer with HTML/text (e.g. 502 pages); keep the HTTP status
			throw new TelegramApiError(res.status, `non-JSON response (HTTP ${res.status})`, null, "non_json");
		}
		if (!parsed.ok) {
			throw new TelegramApiError(
				parsed.error_code ?? res.status,
				parsed.description ?? "unknown",
				parsed.parameters?.retry_after ?? null,
			);
		}
		return parsed.result as T;
	}

	async call<T = unknown>(
		method: string,
		params: Record<string, unknown> = {},
		timeoutMs: number = CALL_TIMEOUT_MS,
		externalSignal?: AbortSignal,
	): Promise<T> {
		return await this.api<T>(method, JSON.stringify(params), timeoutMs, externalSignal);
	}

	/** Multipart call for uploads; `files` are attached under their field names. */
	async upload<T = unknown>(
		method: string,
		params: Record<string, unknown>,
		files: readonly UploadFile[],
		timeoutMs: number = UPLOAD_TIMEOUT_MS,
	): Promise<T> {
		const form = new FormData();
		for (const [key, value] of Object.entries(params)) {
			form.append(key, typeof value === "string" ? value : JSON.stringify(value));
		}
		for (const file of files) form.append(file.field, new Blob([file.bytes]), file.name);
		return await this.api<T>(method, form, timeoutMs);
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
			{ offset, timeout: timeoutSec, allowed_updates: ["message", "edited_message", "callback_query"] },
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
		return this.call("sendSticker", { chat_id: chatId, sticker: fileId, ...replyParams(replyToMessageId) });
	}

	/** Bots get one non-paid reaction per message; idempotent, so flood-limits are waited out. */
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
		const res = await this.request(`file/bot${this.token}/${filePath}`, DOWNLOAD_TIMEOUT_MS, {
			signal: externalSignal,
		});
		if (!res.ok) {
			await res.body?.cancel();
			throw new TelegramApiError(res.status, `file download failed: ${filePath}`);
		}
		if (Number(res.headers.get("content-length")) > DOWNLOAD_MAX_BYTES) {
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
		const uploads = files.map((file, i) => ({ ...file, field: `f${i}` }));
		const reply = replyParams(replyToMessageId);
		if (uploads.length === 1) {
			const method = kind === "photo" ? "sendPhoto" : "sendDocument";
			const params = { chat_id: chatId, [kind]: "attach://f0", ...reply };
			return [await this.upload<Record<string, unknown>>(method, params, uploads)];
		}
		const media = uploads.map(({ field }) => ({ type: kind, media: `attach://${field}` }));
		const params = { chat_id: chatId, media, ...reply };
		return await this.upload<Record<string, unknown>[]>("sendMediaGroup", params, uploads);
	}
}

function stripVariation(value: string): string {
	return value.replaceAll("\ufe0f", "");
}

// Fixed ReactionTypeEmoji enum (https://core.telegram.org/bots/api#reactiontypeemoji, captured 2026-09-21).
// U+FE0F variation selectors are stripped on lookup so "❤" and "❤️" match; ZWJ sequences stay explicit.
const REACTION_EMOJIS: ReadonlySet<string> = new Set(
	stripVariation(
		"❤ 👍 👎 🔥 🥰 👏 😁 🤔 🤯 😱 🤬 😢 🎉 🤩 🤮 💩 🙏 👌 🕊 🤡 🥱 🥴 😍 🐳 ❤\u200d🔥 🌚 🌭 💯 🤣 ⚡ 🍌 🏆 💔 🤨 😐 🍓 🍾 💋 🖕 😈 😴 😭 🤓 👻 👨\u200d💻 👀 🎃 🙈 😇 😨 🤝 ✍ 🤗 🫡 🎅 🎄 ☃ 💅 🤪 🗿 🆒 💘 🙉 🦄 😘 💊 🙊 😎 👾 🤷\u200d♂ 🤷 🤷\u200d♀ 😡",
	).split(" "),
);

/**
 * Telegram rejects any emoji outside its fixed reaction enum, and a group may narrow that set
 * further (`getChat.available_reactions`); `allowed` is that narrowed set when known.
 */
export function isReactionEmoji(value: string, allowed?: ReadonlySet<string> | null): boolean {
	const emoji = stripVariation(value);
	return REACTION_EMOJIS.has(emoji) && (allowed == null || allowed.has(emoji));
}

/** The group's emoji reaction allowlist, or null when it allows every standard reaction. */
export function groupReactionAllowlist(chat: { available_reactions?: { type: string; emoji?: string }[] }) {
	if (!chat.available_reactions) return null;
	return new Set(
		chat.available_reactions.flatMap((reaction) =>
			reaction.type === "emoji" && reaction.emoji ? [stripVariation(reaction.emoji)] : [],
		),
	);
}
