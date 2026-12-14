import { createHash } from "node:crypto";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { BotConfig } from "../config.ts";
import type { InlineKeyboardMarkup } from "./api.ts";

const PAGE_SIZE = 8;

export interface ModelMenuView {
	text: string;
	replyMarkup: InlineKeyboardMarkup;
}

export function modelMenuKey(provider: string, model?: string): string {
	return createHash("sha256")
		.update(JSON.stringify([provider, model ?? null]))
		.digest("hex")
		.slice(0, 24);
}

export function renderModelMenu(
	bot: BotConfig,
	models: readonly Model<Api>[],
	data = "model:r:0",
	note?: string,
): ModelMenuView | null {
	const m = /^model:(?:r|p:([a-f0-9]{24})):(\d{1,6})$/.exec(data);
	if (!m) return null;
	const providers = [...new Set(models.map((x) => x.provider))].sort();
	const provider = m[1] ? providers.find((id) => modelMenuKey(id) === m[1]) : undefined;
	if (m[1] && !provider) return null;
	const page = Number(m[2]);
	const choices = provider
		? models
				.filter((x) => x.provider === provider)
				.sort((a, b) => a.id.localeCompare(b.id))
				.map((x) => ({
					text: `${bot.provider === x.provider && bot.model === x.id ? "✓ " : ""}${x.id}`,
					callback_data: `model:s:${modelMenuKey(x.provider, x.id)}`,
				}))
		: providers.map((id) => ({ text: id, callback_data: `model:p:${modelMenuKey(id)}:0` }));
	const pages = Math.max(1, Math.ceil(choices.length / PAGE_SIZE));
	if (page >= pages) return null;
	const rows = choices.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map((b) => [b]);
	const pre = m[1] ? `model:p:${m[1]}` : "model:r";
	const nav = [
		...(page > 0 ? [{ text: "‹ 上一页", callback_data: `${pre}:${page - 1}` }] : []),
		...(page + 1 < pages ? [{ text: "下一页 ›", callback_data: `${pre}:${page + 1}` }] : []),
	];
	if (nav.length) rows.push(nav);
	if (provider) rows.push([{ text: "‹ 提供商", callback_data: "model:r:0" }]);
	const header = choices.length
		? `${provider ?? "请选择提供商"} · ${page + 1}/${pages}`
		: "Pi 暂无可用模型，请先 /login。";
	const lines = [
		`${bot.name} · 模型选择`,
		`当前：${bot.provider}/${bot.model}（${bot.reasoningEffort}）`,
		header,
		"选择后立即保存并开启新会话；忙碌时请稍后重试。",
		"Reasoning 尽量沿用当前档位，不支持时按模型能力调整并显示结果。",
		...(note ? [note] : []),
	];
	return { text: lines.join("\n"), replyMarkup: { inline_keyboard: rows } };
}
