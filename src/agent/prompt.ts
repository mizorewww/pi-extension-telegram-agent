export const SYSTEM_NOTE_LABEL = "〔系统附注〕";
export const REPLY_RECOVERY_PROMPT =
	"本轮有需要公开回应的消息，但尚未调用 send。请按人设通过一次最终 send 公开回应；普通 Assistant 文本不会发送到群里。";

export function buildSystemPrompt(
	persona: string,
	tools: { send: boolean; search?: boolean; codemode?: boolean; sandbox?: boolean; tasks?: boolean },
	stickers = "",
): string {
	const rules = [
		tools.send
			? "群聊发言必须显式调用 send；只有 send 会公开发到群里，普通文本与工具结果仅你可见；最终公开回复单独调一次 send；返回 no_retry 或结果未知绝不重发。"
			: "你只能观察，不能发言。",
		tools.send && "需要定时提醒或周期任务时可用 cron 管理。",
		tools.search && "需外部信息用 search 并注明来源。",
		tools.codemode && "codemode 批量调用工具并过滤输出；公开图片须用 send。",
		tools.sandbox && "read/write/edit/bash 操作 /work；核对原图用 tg_download 后 read。",
		tools.tasks &&
			"耗时工作可交给 task 按工作流（对应目录 AGENTS.md）在后台执行；[task tN …] 的 ↪ #id 为发起消息，进展与结果仅你可见，须通过 send 回复群友。",
		tools.codemode &&
			tools.send &&
			"耗时脚本可用 job 在后台运行；[job jN …] 的状态与结果仅你可见，须通过 send 回复发起人。",
	].filter(Boolean);
	const proto = `# 群聊协议\n格式：[HH:mm:ss] #<id> 名字 (@username 或 u<N> · bot · tag:<标签>): 内容；↪ #<id> 回复，quote="..." 引用，--- YYYY-MM-DD --- 日期，[message_edit #id] 编辑，[media_update #id] 视觉描述。[task tN …]、[job jN …]、[系统] … 仅你可见；「${SYSTEM_NOTE_LABEL}」为系统附注，勿回应。人类 @你、回复你或叫你名字时必须通过 send 公开回应；未点名可沉默；勿制造 bot 循环对话。`;
	const body = `${proto}\n\n## 工具与公开回复\n${rules.map((r) => `- ${r}`).join("\n")}\n\n---\n\n# 人格\n${persona.trim()}`;
	return stickers.trim() ? `${body}\n\n---\n\n${stickers.trim()}` : body;
}
