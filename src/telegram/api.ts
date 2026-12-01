// Minimal Telegram Bot API client over fetch (with optional HTTP CONNECT proxy). No third-party SDK.
// Docs: https://core.telegram.org/bots/api

import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { type Duplex, Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import tls from "node:tls";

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

function abortError(signal?: AbortSignal): unknown {
	return signal?.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

function extractProxySecrets(proxyUrl: string | undefined): string[] {
	if (!proxyUrl) return [];
	try {
		const parsed = new URL(proxyUrl);
		const secrets: string[] = [];
		if (parsed.password) {
			secrets.push(parsed.password);
			try {
				const decoded = decodeURIComponent(parsed.password);
				if (decoded !== parsed.password) secrets.push(decoded);
			} catch {
				// Keep raw password redacted even when percent-encoding is malformed.
			}
		}
		if (parsed.username && parsed.password) {
			secrets.push(`${parsed.username}:${parsed.password}`);
		}
		return secrets;
	} catch {
		return [];
	}
}

/** Tunnel one HTTP(S) request through an HTTP CONNECT proxy without buffering the response body. */
export async function fetchViaHttpProxy(
	proxyUrl: string,
	targetUrl: string,
	init: RequestInit = {},
): Promise<Response> {
	const proxy = new URL(proxyUrl);
	if (proxy.protocol !== "http:" && proxy.protocol !== "https:") {
		throw new Error(`unsupported proxy protocol: ${proxy.protocol}`);
	}
	const target = new URL(targetUrl);
	if (target.protocol !== "http:" && target.protocol !== "https:") {
		throw new Error(`unsupported target protocol: ${target.protocol}`);
	}
	const signal = init.signal ?? undefined;
	if (signal?.aborted) throw abortError(signal);

	const targetHost = target.hostname.replace(/^\[|\]$/g, "");
	const targetPort = Number(target.port || (target.protocol === "https:" ? 443 : 80));
	const authority = targetHost.includes(":") ? `[${targetHost}]:${targetPort}` : `${targetHost}:${targetPort}`;
	const connectHeaders: Record<string, string> = { host: authority };
	if (proxy.username || proxy.password) {
		let creds: string;
		try {
			creds = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
		} catch {
			throw new Error("invalid proxy credentials encoding");
		}
		connectHeaders["proxy-authorization"] = `Basic ${Buffer.from(creds).toString("base64")}`;
	}

	const method = init.method ?? "GET";
	const headers: Record<string, string> = {};
	if (init.headers) {
		new Headers(init.headers).forEach((value, key) => {
			headers[key] = value;
		});
	}
	let bodyStream: Readable | undefined;
	let bodyBuf: Buffer | undefined;
	if (init.body instanceof FormData) {
		const encoded = new Response(init.body);
		const ct = encoded.headers.get("content-type");
		if (ct) headers["content-type"] = ct;
		if (encoded.body) {
			bodyStream = Readable.fromWeb(encoded.body as NodeReadableStream<Uint8Array>);
		}
	} else if (typeof init.body === "string") {
		bodyBuf = Buffer.from(init.body, "utf8");
	} else if (init.body instanceof Uint8Array) {
		bodyBuf = Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength);
	}
	if (bodyBuf !== undefined) headers["content-length"] = String(bodyBuf.byteLength);
	headers.connection ??= "close";

	if (signal?.aborted) {
		bodyStream?.destroy();
		throw abortError(signal);
	}

	return await new Promise<Response>((resolve, reject) => {
		let settled = false;
		let req: http.ClientRequest | undefined;
		let activeSocket: Duplex | undefined;
		const finish = (fn: () => void) => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener("abort", onAbort);
			fn();
		};
		const onAbort = () => {
			bodyStream?.destroy();
			connectReq.destroy();
			req?.destroy();
			activeSocket?.destroy();
			finish(() => reject(abortError(signal)));
		};

		const proxyRequest = proxy.protocol === "https:" ? https.request : http.request;
		const connectReq = proxyRequest({
			hostname: proxy.hostname.replace(/^\[|\]$/g, ""),
			port: Number(proxy.port || (proxy.protocol === "https:" ? 443 : 80)),
			method: "CONNECT",
			path: authority,
			headers: connectHeaders,
		});
		signal?.addEventListener("abort", onAbort, { once: true });
		connectReq.on("error", (err) => {
			bodyStream?.destroy();
			finish(() => reject(err));
		});
		connectReq.on("connect", (res, socket, head) => {
			if (settled) {
				socket.destroy();
				return;
			}
			if (res.statusCode !== 200) {
				socket.destroy();
				bodyStream?.destroy();
				finish(() => reject(new Error(`proxy CONNECT failed: HTTP ${res.statusCode}`)));
				return;
			}
			if (head.length > 0) socket.unshift(head);
			const isHttps = target.protocol === "https:";
			const tunnelSocket: Duplex = isHttps
				? tls.connect({ socket, ...(isIP(targetHost) ? {} : { servername: targetHost }) })
				: socket;
			activeSocket = tunnelSocket;
			const upstreamRequest = isHttps ? https.request : http.request;
			// Omit `agent` so Node invokes `createConnection` directly instead of dialing via a fresh Agent.
			req = upstreamRequest(
				{
					hostname: targetHost,
					port: targetPort,
					path: `${target.pathname}${target.search}`,
					method,
					headers,
					createConnection: () => tunnelSocket,
				},
				(upstreamRes) => {
					const outHeaders = new Headers();
					for (const [k, v] of Object.entries(upstreamRes.headers)) {
						if (typeof v === "string") outHeaders.set(k, v);
						else if (Array.isArray(v)) {
							for (const item of v) outHeaders.append(k, item);
						}
					}
					const status = upstreamRes.statusCode ?? 502;
					if (method === "HEAD" || status === 204 || status === 205 || status === 304) {
						upstreamRes.resume();
						upstreamRes.once("end", () => tunnelSocket.destroy());
						finish(() => resolve(new Response(null, { status, headers: outHeaders })));
						return;
					}
					let streamEnded = false;
					let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
					const cleanupStream = () => {
						signal?.removeEventListener("abort", onStreamAbort);
					};
					const failStream = (err: unknown) => {
						if (streamEnded) return;
						streamEnded = true;
						cleanupStream();
						upstreamRes.destroy();
						req?.destroy();
						tunnelSocket.destroy();
						streamController?.error(err);
					};
					const onStreamAbort = () => failStream(abortError(signal));

					const stream = new ReadableStream<Uint8Array>({
						start(controller) {
							streamController = controller;
							if (signal?.aborted) {
								failStream(abortError(signal));
								return;
							}
							signal?.addEventListener("abort", onStreamAbort, { once: true });
							upstreamRes.on("data", (chunk: Buffer) => {
								if (streamEnded) return;
								controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
								if (controller.desiredSize !== null && controller.desiredSize <= 0) upstreamRes.pause();
							});
							upstreamRes.on("end", () => {
								if (streamEnded) return;
								streamEnded = true;
								cleanupStream();
								tunnelSocket.destroy();
								controller.close();
							});
							upstreamRes.on("error", (err) => failStream(err));
							upstreamRes.on("close", () => {
								if (!streamEnded) failStream(new Error("proxy response stream closed prematurely"));
							});
						},
						pull() {
							if (!streamEnded) upstreamRes.resume();
						},
						cancel() {
							streamEnded = true;
							cleanupStream();
							upstreamRes.destroy();
							req?.destroy();
							tunnelSocket.destroy();
						},
					});
					finish(() => resolve(new Response(stream, { status, headers: outHeaders })));
				},
			);
			req.on("error", (err) => {
				bodyStream?.destroy();
				tunnelSocket.destroy();
				finish(() => reject(err));
			});
			if (bodyStream) {
				bodyStream.on("error", (err) => {
					req?.destroy();
					tunnelSocket.destroy();
					finish(() => reject(err));
				});
				bodyStream.pipe(req);
			} else if (bodyBuf !== undefined) {
				req.end(bodyBuf);
			} else {
				req.end();
			}
		});
		connectReq.end();
	});
}

export class BotApi {
	token: string;
	proxyUrl?: string;
	private readonly proxySecrets: string[];
	constructor(token: string, proxyUrl?: string) {
		this.token = token;
		this.proxyUrl = proxyUrl?.trim() || undefined;
		this.proxySecrets = extractProxySecrets(this.proxyUrl);
	}

	private redact(error: unknown): never {
		const scrub = (err: unknown) => {
			if (!(err instanceof Error)) return;
			if (this.token && err.message.includes(this.token)) {
				err.message = err.message.replaceAll(this.token, "[REDACTED]");
			}
			for (const secret of this.proxySecrets) {
				if (secret && err.message.includes(secret)) {
					err.message = err.message.replaceAll(secret, "[REDACTED]");
				}
			}
		};
		scrub(error);
		if (error instanceof Error && error.cause) scrub(error.cause);
		throw error;
	}

	private fetchApi(url: string, init: RequestInit): Promise<Response> {
		return this.proxyUrl ? fetchViaHttpProxy(this.proxyUrl, url, init) : fetch(url, init);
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
			res = await this.fetchApi(`${API_BASE}/bot${this.token}/${method}`, {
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
			res = await this.fetchApi(`${API_BASE}/bot${this.token}/${method}`, {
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
			res = await this.fetchApi(`${API_BASE}/file/bot${this.token}/${filePath}`, { signal });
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
