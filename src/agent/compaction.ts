// Group-chat summary for Pi's native compaction. Pi's built-in prompt asks for a coding checkpoint
// (Goal / Progress / Next Steps); a companion needs people, running jokes and promises instead.
// Only the prompt differs: the summary entry, its placement and the provider guard stay Pi's.
import type { Context } from "@earendil-works/chord/context";
import { contentText, type Message, type Model, type Api } from "@earendil-works/pi-ai";
import type { CompactionHooks, HookApi } from "@earendil-works/pi-durable";

const TOOL_RESULT_MAX_CHARS = 2000;

const SYSTEM_PROMPT = `你是群聊 bot「{name}」的上下文整理助手。把较早的群聊记录整理成记忆摘要，供 {name} 之后接着聊。
- 只记录真实发生过的内容，不编造；玩笑、反串和角色扮演标明是玩笑。
- 开头若已有更早的 <summary>，保留其中仍然有效的内容，把新记录合并进去。
- 不要继续对话，不要回答记录里的问题，只输出摘要。
- 不写入密码、token、API key、Cookie 等凭据。`;

const SUMMARY_PROMPT = `把上面的聊天记录整理成以下四节：

## 人物与称呼
- 关键群友的昵称、@用户名、称呼习惯、偏好与相互关系（区分群友与其他 bot）

## 近期话题与群梗
- 正在聊的话题、群里的梗与笑点、氛围和重要互动

## 约定与未完事项
- 答应过的事、待跟进的问题、设定的提醒、没聊完的话题

## 关键事实与媒体结论
- 讨论过的重要图片、视频、文件要点，已核实的查询或工具结论（保留相关消息 #id）`;

/** Pi's transcript shape: the summarizer reads plain text instead of continuing the conversation. */
function transcript(messages: readonly Message[]): string {
	const parts: string[] = [];
	for (const message of messages) {
		if (message.role === "user") {
			const text = contentText(message.content);
			if (text) parts.push(`[User]: ${text}`);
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
			const text = contentText(message.content);
			if (text)
				parts.push(
					`[Tool result]: ${text.length > TOOL_RESULT_MAX_CHARS ? `${text.slice(0, TOOL_RESULT_MAX_CHARS)}\n\n[... ${text.length - TOOL_RESULT_MAX_CHARS} more characters truncated]` : text}`,
				);
		}
	}
	return parts.join("\n\n");
}

/**
 * Summarize through the guarded models (which swap in compaction_model when configured). Undefined on failure, so
 * Pi falls back to its own summary with its retry policy.
 */
export async function summarizeChat(
	compaction: Parameters<CompactionHooks["beforeCompact"]>[0],
	api: HookApi,
	context: Context,
	model: Model<Api>,
	botName: string,
	maxTokens: number,
): Promise<{ kind: "summary"; summary: string } | undefined> {
	const focus = compaction.instructions ? `\n\n额外关注：${compaction.instructions}` : "";
	const now = api.now();
	const message = await api.models.completeSimple(
		model,
		{
			messages: [
				{ role: "system", content: SYSTEM_PROMPT.replaceAll("{name}", botName), timestamp: now },
				{
					role: "user",
					content: [
						{
							type: "text",
							text: `<conversation>\n${transcript(compaction.messages)}\n</conversation>\n\n${SUMMARY_PROMPT}${focus}`,
						},
					],
					timestamp: now,
				},
			],
		},
		{
			cacheRetention: "none",
			maxTokens: model.maxTokens > 0 ? Math.min(maxTokens, model.maxTokens) : maxTokens,
			signal: context.abortSignal,
		},
	);
	context.abortSignal?.throwIfAborted();
	const summary = message.content
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("\n")
		.trim();
	return message.stopReason === "stop" && summary ? { kind: "summary", summary } : undefined;
}
