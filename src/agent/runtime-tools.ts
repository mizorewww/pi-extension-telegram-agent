import type { JsonValue } from "@earendil-works/chord/json";
import * as pi from "@earendil-works/pi-durable";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import * as s from "@earendil-works/pi-schema";
import type { AppConfig } from "../config.ts";
import { type Database, groupMessage } from "../db/db.ts";
import type { WorkBox } from "../sandbox/box.ts";
import type { BotApi } from "../telegram/api.ts";
import { queryMessages } from "../tools/messages.ts";
import { runTinyFishTool } from "../tools/search.ts";
import { addCron, describeCrons, removeCron } from "./cron.ts";
import { telegramCodemode } from "./extensions/codemode.ts";
import { makeSend } from "./send.ts";
import { messagesToolWithSemantic } from "./tools.ts";

const out = (text: string) => ({ output: [{ type: "text" as const, text }] });
const structured = <T extends JsonValue>(v: T) => ({ ...out(JSON.stringify(v)), structuredOutput: v });

export async function buildTools(db: Database, config: AppConfig, api: BotApi, box: WorkBox | null) {
	const tools: pi.ToolRegistration[] = [];
	const chatId = config.groupChatId;
	const { send, search, codemode } = config.bot.tools;
	if (send)
		tools.push(
			makeSend(db, chatId, api, box),
			pi.defineTool({
				name: "cron",
				description: "Manage group reminders/schedules: empty lists, remove deletes cN, schedule+prompt adds.",
				parameters: s.obj({
					schedule: s.opt(s.str({ minLength: 2, maxLength: 64 })),
					prompt: s.opt(s.str({ minLength: 1, maxLength: 2000 })),
					remove: s.opt(s.str()),
				}),
				callers: ["model", "tools"],
				executionMode: "sequential",
				replay: "unsafe",
				execute: async (a) => {
					if (a.remove) return out(removeCron(db, a.remove) ? `removed ${a.remove}` : "unknown cron id");
					if (a.schedule && a.prompt) return out(addCron(db, a.schedule, a.prompt));
					if (a.schedule || a.prompt) throw new Error("add needs schedule and prompt");
					return out(describeCrons(db) || "no cron jobs");
				},
			}),
		);
	if (search)
		tools.push(
			pi.defineTool({
				name: "search",
				description: "Search web or read a public page via TinyFish. Provide exactly one of query or url.",
				parameters: s.obj({
					query: s.opt(s.str({ minLength: 1, maxLength: 1000 })),
					url: s.opt(s.str({ minLength: 1, maxLength: 2048 })),
					offset: s.opt(s.int({ minimum: 0 })),
				}),
				replay: "safe",
				execute: async (a, _t, ctx) => {
					ctx.abortSignal?.throwIfAborted();
					return out(await runTinyFishTool(config.tinyfishApiKey, a));
				},
			}),
		);
	if (codemode)
		tools.push(
			pi.defineTool({
				...messagesToolWithSemantic(),
				callers: ["model", "tools"],
				replay: "safe",
				execute: async (a) => structured(queryMessages(db, chatId, a)),
			}),
		);
	if (box)
		tools.push(
			pi.defineTool({
				name: "tg_download",
				description: "Download one Telegram attachment into /work/inbox (max 20 MB).",
				parameters: s.obj({ message_id: s.int() }),
				structuredOutputSchema: s.obj({ path: s.str(), size: s.int(), kind: s.str() }),
				callers: ["model", "tools"],
				replay: "safe",
				execute: async (a, _t, ctx) => {
					const raw = groupMessage(db, chatId, a.message_id)?.media;
					const m = raw ? (JSON.parse(raw) as { kind: string; file_id?: string; file_size?: number }) : null;
					if (!m) throw new Error("message has no attachment");
					if ((m.file_size ?? 0) > 20 * 1024 * 1024) throw new Error("Telegram downloads are limited to 20 MB");
					if (!m.file_id) throw new Error("attachment is unavailable to this bot");
					const file = await api.getFile(m.file_id, ctx.abortSignal);
					if (!file.file_path) throw new Error("Telegram file is unavailable");
					const bytes = await api.downloadFile(file.file_path, ctx.abortSignal);
					ctx.abortSignal?.throwIfAborted();
					const ext = /\.[A-Za-z0-9]{1,8}$/.exec(file.file_path)?.[0] ?? "";
					const path = await box.writeFile(`inbox/${a.message_id}${ext}`, bytes);
					return structured({ path, size: bytes.byteLength, kind: m.kind });
				},
			}),
		);
	const extensions: pi.Extension[] = [pi.defineExtension({ name: "telegram-tools", tools })];
	if (box) extensions.push(createCodingTools({ images: await createNodePiImages() }));
	if (codemode) extensions.push(telegramCodemode());
	return extensions;
}
