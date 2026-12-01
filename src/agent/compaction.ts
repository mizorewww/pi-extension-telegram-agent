// Chat-oriented compaction prompt and Pi Durable `beforeCompact` hook handler.
import { clampThinkingLevel, type Context, type Message } from "@earendil-works/pi-ai";
import type { CompactionHooks, HookApi } from "@earendil-works/pi-durable";
import type { Context as ChordContext } from "@earendil-works/chord/context";
import { log } from "../observability/log.ts";

/** Match Pi Durable's tool result truncation bound for serialized summary inputs. */
const TOOL_RESULT_MAX_CHARS = 2000;

function messageText(content: string | readonly { type: string; text?: string }[]): string {
	if (typeof content === "string") return content;
	return content
		.flatMap((block) => (block.type === "text" && typeof block.text === "string" ? [block.text] : []))
		.join("\n");
}

function truncate(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, maxChars)}\n\n[... ${text.length - maxChars} more characters truncated]`;
}

/**
 * Serialize compacted model messages into plain text so the summarizer reads a transcript
 * rather than continuing it. Mirrors Pi Durable's transcript shape (omitting system/thinking
 * blocks while keeping prior `<summary>` / `<previous-summary>` entries verbatim).
 */
export function serializeCompactionTranscript(messages: readonly Message[]): string {
	const parts: string[] = [];
	for (const message of messages) {
		if (message.role === "user") {
			const text = messageText(message.content);
			if (text.length > 0) parts.push(`[User]: ${text}`);
		} else if (message.role === "assistant") {
			const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
			const calls = message.content.flatMap((block) =>
				block.type === "toolCall"
					? [
							`${block.name}(${Object.entries(block.arguments)
								.map(([key, value]) => `${key}=${JSON.stringify(value)}`)
								.join(", ")})`,
						]
					: [],
			);
			if (text.length > 0) parts.push(`[Assistant]: ${text.join("\n")}`);
			if (calls.length > 0) parts.push(`[Assistant tool calls]: ${calls.join("; ")}`);
		} else if (message.role === "toolResult") {
			const text = messageText(message.content);
			if (text.length > 0) parts.push(`[Tool result]: ${truncate(text, TOOL_RESULT_MAX_CHARS)}`);
		}
	}
	return parts.join("\n\n");
}

function chatCompactionSystemPrompt(botName: string): string {
	const label = botName.trim() || "bot";
	return [
		`你是群聊 bot「${label}」的上下文整理助手。请把较早的群聊记录整理成结构化记忆摘要，供后续对话衔接。`,
		"规则：",
		"- 只记录对话里真实发生过的内容，不编造、不脑补；玩笑、反串和角色扮演明确标注为玩笑。",
		"- 若开头已有更早的 <summary> 或 <previous-summary>，保留其中仍有效的人物关系、群梗、约定与背景，并将新对话自然合并进去。",
		"- 不要继续对话，也不要回答记录中的问题，只输出结构化摘要。",
		"- 绝对不要写入密码、token、API key、Cookie 或其他敏感凭据。",
		"- 保持群聊语境，不要套用写代码任务的 Goal / Progress / Next Steps 模板。",
	].join("\n");
}

const CHAT_COMPACTION_TAIL_PROMPT = [
	"请将上面的聊天记录整理成结构化记忆摘要，按以下四节输出：",
	"## 人物与称呼",
	"- 关键群友的昵称、@用户名或标识、称呼习惯、偏好与相互关系（区分群友与其他 bot）。",
	"## 近期话题与群梗",
	"- 正在聊的主要话题、群里形成的梗或笑点、讨论氛围与重要互动。",
	"## 约定与未完事项",
	"- 答应过的事、待跟进的问题、设定的提醒或尚未聊完的话题。",
	"## 关键事实与媒体结论",
	"- 近期讨论过的重要图片、视频、文件要点，以及已核实的查询或工具结论（尽量保留相关消息 #id）。",
].join("\n");

/** Build the chat-oriented compaction request context from Pi Durable's selected messages. */
export function buildChatCompactionContext(
	messages: readonly Message[],
	botName: string,
	instructions?: string,
	timestamp = Date.now(),
): Context {
	const focus = instructions ? `\n\nAdditional focus: ${instructions}` : "";
	const userText = `<conversation>\n${serializeCompactionTranscript(messages)}\n</conversation>\n\n${CHAT_COMPACTION_TAIL_PROMPT}${focus}`;
	return {
		messages: [
			{ role: "system", content: chatCompactionSystemPrompt(botName), timestamp },
			{ role: "user", content: [{ type: "text", text: userText }], timestamp },
		],
	};
}

export interface ChatCompactionRequest {
	compaction: Parameters<CompactionHooks["beforeCompact"]>[0];
	api: HookApi;
	ctx: ChordContext;
	modelRef: { provider: string; model: string };
	botName: string;
	reserveTokens: number;
}

/**
 * Summarize a group-chat compaction range inside Pi Durable's native `CompactionTask.beforeCompact` hook.
 * Returns `undefined` on non-abort failure so Pi Durable's built-in durable retry path can recover.
 */
export async function summarizeChatCompaction({
	compaction,
	api,
	ctx,
	modelRef,
	botName,
	reserveTokens,
}: ChatCompactionRequest): Promise<{ readonly kind: "summary"; readonly summary: string } | undefined> {
	const model = api.models.getModel(modelRef.provider, modelRef.model);
	if (!model) return undefined;
	const maxTokens = Math.min(
		Math.floor(0.8 * reserveTokens),
		model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY,
	);
	const effort = clampThinkingLevel(model, "off");
	const summaryContext = buildChatCompactionContext(compaction.messages, botName, compaction.instructions, api.now());
	const message = await api.models.completeSimple(model, summaryContext, {
		cacheRetention: "none",
		maxTokens,
		reasoning: effort === "off" ? undefined : effort,
		signal: ctx.abortSignal,
	});
	ctx.abortSignal?.throwIfAborted();
	if (message.usage) {
		log.info("agent", "compaction_response", {
			outcome: message.stopReason,
			input_tokens: message.usage.input,
			output_tokens: message.usage.output,
			cache_read: message.usage.cacheRead,
		});
	}
	if (message.stopReason !== "stop" || message.content.some((block) => block.type === "toolCall")) {
		log.warn("agent", "chat_compaction_fallback", { outcome: message.stopReason });
		return undefined;
	}
	const summary = message.content
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("\n")
		.trim();
	if (!summary) {
		log.warn("agent", "chat_compaction_fallback", { outcome: "empty_response" });
		return undefined;
	}
	return { kind: "summary", summary };
}
