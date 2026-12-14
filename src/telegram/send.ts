import type { BotApi } from "./api.ts";
import { TelegramApiError } from "./api.ts";
import { formatTelegramMarkdown, TelegramMarkdownError } from "./markdown.ts";

function isSqliteBusy(error: unknown): boolean {
	const value = error as { code?: unknown; errno?: unknown; message?: unknown } | null;
	const code = typeof value?.code === "string" ? value.code.toUpperCase() : "";
	if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") return true;
	if (value?.errno === 5 || value?.errno === 6) return true;
	const message = typeof value?.message === "string" ? value.message.toLowerCase() : "";
	return message.includes("database is locked") || message.includes("database is busy");
}

export function localFailureCategory(error: unknown): "sqlite_busy" | "sqlite_closed" | "local_failure" {
	if (isSqliteBusy(error)) return "sqlite_busy";
	const message = error instanceof Error ? error.message.toLowerCase() : "";
	if (message.includes("database") && (message.includes("closed") || message.includes("not open"))) {
		return "sqlite_closed";
	}
	return "local_failure";
}

export interface TelegramCreateFailure {
	outcome: "rejected" | "unknown";
	category:
		| "invalid_request"
		| "telegram_4xx"
		| "rate_limited"
		| "timeout"
		| "server_error"
		| "non_json"
		| "network_error";
}

/**
 * Only a structured, non-timeout Telegram 4xx proves that no message was created.
 * Everything else crosses an unknown commit boundary and must not be retried.
 */
export function classifyTelegramCreateFailure(error: unknown): TelegramCreateFailure {
	if (error instanceof TelegramMarkdownError) return { outcome: "rejected", category: "invalid_request" };
	if (error instanceof TelegramApiError) {
		if (error.kind === "non_json") return { outcome: "unknown", category: "non_json" };
		if (error.code === 408) return { outcome: "unknown", category: "timeout" };
		if (error.code === 429) return { outcome: "unknown", category: "rate_limited" };
		if (error.code >= 500) return { outcome: "unknown", category: "server_error" };
		if (error.code >= 400 && error.code < 500) return { outcome: "rejected", category: "telegram_4xx" };
		return { outcome: "unknown", category: "network_error" };
	}
	const name = error instanceof Error ? error.name : "";
	if (name === "TimeoutError" || name === "AbortError") return { outcome: "unknown", category: "timeout" };
	return { outcome: "unknown", category: "network_error" };
}

const PARSE_REJECTIONS = ["can't parse", "cannot parse", "failed to parse", "parse error"];
const FORMAT_REJECTIONS = [
	...PARSE_REJECTIONS,
	"message entit",
	"entity offset",
	"entity length",
	"entities are not valid",
];
/** A 400 whose description proves Telegram rejected the format before creating any message. */
function isFormatRejection(error: unknown, phrases: readonly string[]): error is TelegramApiError {
	if (!(error instanceof TelegramApiError) || error.kind !== "api" || error.code !== 400) return false;
	const description = error.description.toLowerCase();
	return phrases.some((phrase) => description.includes(phrase));
}

/** Agent Markdown send with one plain fallback only after a definite HTML parse rejection. */
export async function sendMarkdown(api: BotApi, chatId: number, markdown: string, replyToMessageId?: number) {
	const formatted = formatTelegramMarkdown(markdown);
	let raw: Record<string, unknown>;
	let transport: "formatted" | "plain_fallback" = "formatted";
	try {
		raw = await api.sendMessageWithHtml(chatId, formatted.html, replyToMessageId);
	} catch (error) {
		if (!isFormatRejection(error, FORMAT_REJECTIONS)) throw error;
		transport = "plain_fallback";
		raw = await api.sendMessage(chatId, formatted.text, replyToMessageId);
	}
	return { raw, transport };
}
