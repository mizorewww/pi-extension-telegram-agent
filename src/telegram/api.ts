import { Api, GrammyError, InputFile } from "grammy";

const DOWNLOAD_MAX = 20 * 1024 * 1024;
const UPDATES = ["message", "edited_message", "callback_query"] as const;
const sig = (ms: number, s?: AbortSignal): AbortSignal & NonNullable<Parameters<Api["getMe"]>[0]> =>
	(s ? AbortSignal.any([s, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms)) as AbortSignal &
		NonNullable<Parameters<Api["getMe"]>[0]>;
const reply = (id?: number) => (id ? { reply_parameters: { message_id: id, allow_sending_without_reply: true } } : {});

type Msg = Record<string, unknown>;
type FileInfo = { file_id: string; file_unique_id: string; file_path?: string };
type BotCmd = { command: string; description: string };
type ReactionArg = Parameters<Api["setMessageReaction"]>[2];
type RichMessageArg = Parameters<Api["sendRichMessage"]>[1];
export type InlineKeyboardMarkup = { inline_keyboard: { text: string; callback_data: string }[][] };
export type UploadFile = { field: string; name: string; bytes: Uint8Array };
type FileArg = Omit<UploadFile, "field">;

export class TelegramApiError extends Error {
	constructor(
		public code: number,
		public description: string,
		public retryAfter: number | null = null,
		public kind: "api" | "http" | "non_json" = "api",
	) {
		super(`telegram api error ${code}: ${description}`);
		this.name = "TelegramApiError";
	}
}

export class BotApi {
	private readonly g: Api;
	constructor(public token: string) {
		this.g = new Api(token);
	}
	private async run<T>(fn: () => Promise<unknown>): Promise<T> {
		try {
			return (await fn()) as T;
		} catch (e) {
			if (e instanceof TelegramApiError) throw e;
			if (e instanceof GrammyError)
				throw new TelegramApiError(e.error_code, e.description, e.parameters.retry_after ?? null);
			throw new TelegramApiError(502, "telegram http error", null, "http");
		}
	}
	call<T = unknown>(method: string, params: Msg = {}, ms = 10_000, signal?: AbortSignal): Promise<T> {
		const s = sig(ms, signal);
		const raw = this.g.raw as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
		return this.run<T>(() => (method === "getMe" ? this.g.getMe(s) : raw[method]!(params, s)));
	}
	getMe = () =>
		this.run<{ id: number; username: string; first_name: string; is_bot: boolean }>(() => this.g.getMe(sig(10_000)));
	getUpdates = (offset: number, timeout: number, s?: AbortSignal) =>
		this.run<unknown[]>(() =>
			this.g.getUpdates({ offset, timeout, allowed_updates: [...UPDATES] }, sig(timeout * 1000 + 10_000, s)),
		);
	setMyCommands = (commands: readonly BotCmd[]) =>
		this.run<true>(() => this.g.setMyCommands(commands, undefined, sig(10_000)));
	sendMessage = (c: number, text: string, r?: number, m?: InlineKeyboardMarkup, s?: AbortSignal) =>
		this.run<Msg>(() =>
			this.g.sendMessage(c, text, { ...reply(r), ...(m ? { reply_markup: m } : {}) }, sig(10_000, s)),
		);
	sendMessageWithHtml = (c: number, text: string, r?: number, s?: AbortSignal) =>
		this.run<Msg>(() => this.g.sendMessage(c, text, { parse_mode: "HTML", ...reply(r) }, sig(10_000, s)));
	sendRichMessage = (c: number, markdown: string, r?: number, s?: AbortSignal) => {
		const rich: RichMessageArg = { markdown };
		return this.run<Msg>(() => this.g.sendRichMessage(c, rich, reply(r), sig(10_000, s)));
	};
	sendSticker = (c: number, sticker: string, r?: number) =>
		this.run<Msg>(() => this.g.sendSticker(c, sticker, reply(r), sig(10_000)));
	editMessageText = (c: number, id: number, text: string, reply_markup: InlineKeyboardMarkup) =>
		this.run<Msg>(() => this.g.editMessageText(c, id, text, { reply_markup }, sig(10_000)));
	answerCallbackQuery = (id: string, text?: string) =>
		this.run<true>(() => this.g.answerCallbackQuery(id, text ? { text, show_alert: true } : undefined, sig(10_000)));
	sendChatAction = (c: number, s?: AbortSignal) =>
		this.run<true>(() => this.g.sendChatAction(c, "typing", undefined, sig(3500, s)));
	getFile = (file_id: string, s?: AbortSignal) => this.run<FileInfo>(() => this.g.getFile(file_id, sig(10_000, s)));
	setMessageReaction = (c: number, id: number, emoji: string) =>
		this.run<true>(() =>
			this.g.setMessageReaction(c, id, [{ type: "emoji", emoji }] as ReactionArg, undefined, sig(10_000)),
		);
	sendFiles(chat: number, kind: "photo" | "document", files: readonly FileArg[], r?: number): Promise<Msg[]> {
		const f = (x: FileArg) => new InputFile(x.bytes, x.name);
		if (files.length === 1) {
			const send = () =>
				kind === "photo"
					? this.g.sendPhoto(chat, f(files[0]!), reply(r), sig(120_000))
					: this.g.sendDocument(chat, f(files[0]!), reply(r), sig(120_000));
			return this.run<Msg[]>(async () => [await send()]);
		}
		const media =
			kind === "photo"
				? files.map((x) => ({ type: "photo" as const, media: f(x) }))
				: files.map((x) => ({ type: "document" as const, media: f(x) }));
		return this.run<Msg[]>(() => this.g.sendMediaGroup(chat, media, reply(r), sig(120_000)));
	}
	downloadFile(filePath: string, externalSignal?: AbortSignal): Promise<Uint8Array> {
		return this.run<Uint8Array>(async () => {
			const url = `https://api.telegram.org/file/bot${this.token}/${filePath}`;
			const res = await fetch(url, { signal: sig(30_000, externalSignal) });
			if (!res.ok || Number(res.headers.get("content-length")) > DOWNLOAD_MAX) {
				await res.body?.cancel();
				throw new TelegramApiError(
					res.ok ? 413 : res.status,
					res.ok ? "file exceeds 20 MB" : "file download failed",
					null,
					"http",
				);
			}
			if (!res.body) return new Uint8Array(0);
			const chunks: Uint8Array[] = [];
			let total = 0;
			for await (const chunk of res.body) {
				total += chunk.byteLength;
				if (total > DOWNLOAD_MAX) throw new TelegramApiError(413, "file exceeds 20 MB", null, "http");
				chunks.push(chunk);
			}
			return Buffer.concat(chunks, total);
		});
	}
}
