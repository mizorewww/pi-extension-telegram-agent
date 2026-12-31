import * as pi from "@earendil-works/pi-durable";
import * as s from "@earendil-works/pi-schema";
import { parse as parseMd } from "marked";
import { type Database, groupMessage } from "../db/db.ts";
import type { WorkBox } from "../sandbox/box.ts";
import type { BotApi } from "../telegram/api.ts";
import { insertSentMessage } from "../telegram/ingest.ts";
import { truncateWellFormed } from "./serialize.ts";

const MB = 1024 * 1024;
const PHOTO_EXT = /\.(?:jpe?g|png|webp)$/i;
const STICKER_SQL =
	"SELECT f.file_id FROM media m JOIN media_file_ids f ON f.file_unique_id = m.file_unique_id WHERE m.short_id = ? ORDER BY f.rowid DESC LIMIT 1";
const out = (text: string) => ({ output: [{ type: "text" as const, text }] });
const noRetry = (outcome: string, sent: number[]) => ({
	...out("no_retry"),
	details: { sent, outcome },
	control: { terminate: true as const },
});

const toHtml = (md: string) =>
	(parseMd(md, { async: false, gfm: true }) as string)
		.replace(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/gi, "<b>$1</b>\n")
		.replace(/<li[^>]*>/gi, "• ")
		.replace(/<\/(?:p|li|tr|div)>|<br\s*\/?>/gi, "\n")
		.replace(/<\/t[hd]>/gi, " | ")
		.replace(/<a\s+href="(?!https?:\/\/)[^"]*"[^>]*>([\s\S]*?)<\/a>/gi, "$1")
		.replace(/<a\s+href="(https?:\/\/[^"]+)"[^>]*>/gi, '<a href="$1">')
		.replace(/<(?!\/?(?:b|strong|i|em|u|s|del|code|pre|a|blockquote)(?:\s|>))[^>]+>/gi, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();

const is4xx = (e: unknown) => {
	const { code, kind } = (e ?? {}) as { code?: unknown; kind?: unknown };
	return (
		typeof code === "number" &&
		(kind == null || kind === "api") &&
		code >= 400 &&
		code < 500 &&
		code !== 408 &&
		code !== 429
	);
};

const isAbort = (e: unknown) => e instanceof Error && (e.name === "AbortError" || e.name === "TimeoutError");

const METHOD_UNSUPPORTED_RE =
	/(?:unknown|unsupported)\s+method|method\s+(?:not\s+(?:found|available)|(?:is\s+)?not\s+supported)/i;
const FEATURE_UNSUPPORTED_RE = /not\s+implemented|(?:^|[\s:_])(?:unsupported|not[\s_-]?supported)(?:$|[\s:._,])/i;
const ENTITY_NOT_FOUND_RE =
	/\b(?:chat|user|file|bot|token|message to (?:be )?repl(?:y|ied)|reply message)\s+not\s+found\b/i;
const isUnsupportedMsg = (msg: string) => METHOD_UNSUPPORTED_RE.test(msg) || FEATURE_UNSUPPORTED_RE.test(msg);

function isRichUnsupported(e: unknown, signal?: AbortSignal): boolean {
	if (signal?.aborted || isAbort(e) || !is4xx(e)) return false;
	const { code, description, message } = e as { code: number; description?: unknown; message?: unknown };
	if (code === 401 || code === 403) return false;
	const msg = String(description ?? message ?? "");
	if (code === 404) {
		const unsupported = !msg || /\bnot\s+found\b/i.test(msg) || isUnsupportedMsg(msg);
		return unsupported && !ENTITY_NOT_FOUND_RE.test(msg);
	}
	return code === 400 && isUnsupportedMsg(msg);
}

async function sendText(api: BotApi, chatId: number, md: string, replyTo?: number, signal?: AbortSignal) {
	try {
		return signal
			? await api.sendMessageWithHtml(chatId, toHtml(md) || md, replyTo, signal)
			: await api.sendMessageWithHtml(chatId, toHtml(md) || md, replyTo);
	} catch (e) {
		const msg = String((e as { description?: string }).description ?? (e as Error)?.message ?? "");
		const code = (e as { code?: number }).code;
		if (signal?.aborted || isAbort(e) || !is4xx(e) || code !== 400 || !/parse|entit/i.test(msg)) throw e;
		return signal
			? await api.sendMessage(chatId, md, replyTo, undefined, signal)
			: await api.sendMessage(chatId, md, replyTo);
	}
}

const sendSchema = s.obj({
	message: s.opt(s.str({ maxLength: 4096 })),
	rich: s.opt(s.str({ maxLength: 32768 })),
	sticker: s.opt(s.str()),
	reply_to: s.opt(s.int()),
	reaction: s.opt(s.str({ maxLength: 16 })),
	files: s.opt(
		s.arr(s.obj({ path: s.str(), as: s.opt({ ...s.oneOf(["auto", "photo", "document"]), type: "string" }) }), {
			minItems: 1,
			maxItems: 10,
		}),
	),
});

export function makeSend(db: Database, chatId: number, api: BotApi, box: WorkBox | null) {
	return pi.defineTool({
		name: "send",
		description: "Send text, files, sticker, or reaction to the group chat.",
		parameters: sendSchema,
		callers: ["model"],
		replay: "unsafe",
		executionMode: "sequential",
		async execute(p, _toolApi, ctx) {
			ctx.abortSignal?.throwIfAborted();
			if (!(p.message || p.rich || p.sticker || p.files?.length || p.reaction))
				throw new Error("send requires message, rich, sticker, files, or reaction");
			if (p.message && p.rich) throw new Error("use either message or rich, not both");
			if (p.reaction && p.reply_to == null) throw new Error("reaction requires reply_to");
			if (p.reply_to != null && !groupMessage(db, chatId, p.reply_to))
				throw new Error(`reply_to #${p.reply_to} invalid`);
			if (p.message && (!p.message.trim() || [...p.message].length > 4096))
				throw new Error("message must be 1..4096 chars");
			if (p.rich && (!p.rich.trim() || [...p.rich].length > 32768))
				throw new Error("rich message must be 1..32768 chars");

			const stickerId = p.sticker
				? ((db.prepare(STICKER_SQL).get(p.sticker) as { file_id: string } | undefined)?.file_id ?? null)
				: null;
			if (p.sticker && !stickerId) throw new Error(`unknown or unsendable sticker: ${p.sticker}`);

			const media: Record<"photo" | "document", { name: string; bytes: Uint8Array }[]> = { photo: [], document: [] };
			if (p.files?.length) {
				if (!box) throw new Error("files require a work box");
				let budget = 50 * MB;
				for (const f of p.files) {
					const copy = await box.copyOut(f.path, budget);
					budget -= copy.bytes.byteLength;
					const okPhoto = PHOTO_EXT.test(copy.name) && copy.bytes.byteLength <= 10 * MB;
					if (f.as === "photo" && !okPhoto) throw new Error(`file ${f.path}: photo must be jpg/png/webp <= 10 MB`);
					media[f.as === "photo" || ((f.as ?? "auto") === "auto" && okPhoto) ? "photo" : "document"].push(copy);
				}
			}
			ctx.abortSignal?.throwIfAborted();

			const sent: number[] = [];
			let persistFailed = false;
			const record = (raw: Record<string, unknown>) => {
				sent.push(raw.message_id as number);
				try {
					insertSentMessage(db, raw);
				} catch {
					persistFailed = true;
				}
			};
			const replyTo = () => (sent.length ? undefined : p.reply_to);

			try {
				if (p.rich) {
					try {
						const raw = ctx.abortSignal
							? await api.sendRichMessage(chatId, p.rich, p.reply_to, ctx.abortSignal)
							: await api.sendRichMessage(chatId, p.rich, p.reply_to);
						record(raw);
					} catch (e) {
						if (!isRichUnsupported(e, ctx.abortSignal)) throw e;
						const rest = p.rich.trim().toWellFormed();
						for (let i = 0; i < rest.length; ) {
							ctx.abortSignal?.throwIfAborted();
							const chunk = truncateWellFormed(rest.slice(i), 3800);
							i += chunk.length;
							if (!chunk.trim()) continue;
							record(await sendText(api, chatId, chunk, replyTo(), ctx.abortSignal));
						}
					}
				} else if (p.message) {
					record(await sendText(api, chatId, p.message, p.reply_to, ctx.abortSignal));
				}
				for (const kind of ["photo", "document"] as const) {
					if (!media[kind].length) continue;
					for (const raw of await api.sendFiles(chatId, kind, media[kind], replyTo())) record(raw);
				}
				if (stickerId) record(await api.sendSticker(chatId, stickerId, p.reply_to));
			} catch (err) {
				if (!sent.length && !ctx.abortSignal?.aborted && is4xx(err)) throw err;
				return noRetry(sent.length ? "partial" : "unknown", sent);
			}

			if (p.reaction && p.reply_to != null) {
				try {
					await api.setMessageReaction(chatId, p.reply_to, p.reaction);
				} catch (err) {
					if (!sent.length) {
						if (is4xx(err)) throw err;
						return noRetry("unknown", sent);
					}
				}
			}

			if (persistFailed) return noRetry("committed", sent);
			return { ...out("ok"), details: { sent }, control: { terminate: true as const } };
		},
	});
}
