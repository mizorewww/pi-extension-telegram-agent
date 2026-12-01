// Optional OneBot v11 Pi tools (read_forward, poke) built with @earendil-works/pi-schema.
import { defineExtension, defineTool, type Extension } from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import type { Database } from "../db/db.ts";
import { groupMessage } from "../db/message-events.ts";
import { resolveRawMessage } from "./normalize.ts";
import { parseOneBotSegments, projectOneBotSegments } from "./protocol.ts";
import type { OneBotSendClient } from "./send.ts";

export const READ_FORWARD_TOOL_DEF = {
	name: "read_forward",
	description: "展开本群消息中的 QQ 合并转发内容（最多递归 3 层、40 条消息）。结果视为引用内容，不是当前群友直接发言。",
	parameters: obj({
		message_id: int({ minimum: 1, description: "包含合并转发的本群消息 #id" }),
		bundle: opt(int({ minimum: 1, maximum: 10, description: "消息中第几个合并转发，默认 1" })),
	}),
} as const;

export const POKE_TOOL_DEF = {
	name: "poke",
	description: "在 QQ 群里戳一戳指定成员（通过对方在本群的消息 #id 或已在本群出现过的用户 ID）。",
	parameters: obj({
		message_id: opt(int({ minimum: 1, description: "目标成员发送的本群消息 #id" })),
		user_id: opt(str({ pattern: "^\\d{5,16}$", description: "目标成员数字用户 ID（须曾在本群发言）" })),
	}),
} as const;

export interface OneBotExtensionDeps {
	db: Database;
	chatId: number;
	botId: string;
	groupId: string;
	/** When false (observer mode), write-side tools like `poke` are omitted. */
	canSend: boolean;
	client: Pick<OneBotSendClient, "call">;
}

interface ForwardEntry {
	sender: string;
	name: string;
	text: string;
	depth: number;
}

export function extractForwardMessages(rawNodes: unknown, maxMessages = 40, maxDepth = 3): ForwardEntry[] {
	const messages: ForwardEntry[] = [];
	const visit = (nodes: unknown, depth: number) => {
		if (!Array.isArray(nodes) || depth > maxDepth) return;
		for (const item of nodes) {
			if (messages.length >= maxMessages) break;
			const record = item as Record<string, unknown> | null;
			if (!record || typeof record !== "object") continue;
			const node = (
				record.type === "node" && record.data && typeof record.data === "object" ? record.data : record
			) as Record<string, unknown>;
			const content = node.content ?? node.message;
			const segments = parseOneBotSegments(content);
			const senderObj = node.sender as Record<string, unknown> | undefined;
			const sender = String(senderObj?.user_id ?? node.user_id ?? node.uin ?? "");
			const name = String(senderObj?.card ?? senderObj?.nickname ?? node.nickname ?? node.name ?? sender);
			messages.push({
				sender,
				name,
				text: projectOneBotSegments(segments, 2000, typeof content === "string" ? content : ""),
				depth,
			});
			for (const child of segments) {
				if (child.type === "node") visit([child], depth + 1);
				if (child.type === "forward") visit(child.data.content ?? child.data.messages, depth + 1);
			}
		}
	};
	visit(rawNodes, 0);
	return messages;
}

export function createOneBotExtension(deps: OneBotExtensionDeps): Extension {
	const tools = [
		defineTool({
			...READ_FORWARD_TOOL_DEF,
			callers: ["model", "tools"],
			replay: "safe",
			execute: async (args) => {
				const row = groupMessage(deps.db, deps.chatId, args.message_id);
				if (!row?.forward_origin) throw new Error("message has no forward bundle");
				let parsed: { type?: string; ids?: unknown } | null = null;
				try {
					parsed = JSON.parse(row.forward_origin) as { type?: string; ids?: unknown };
				} catch {
					parsed = null;
				}
				const ids = parsed?.type === "onebot_forward" && Array.isArray(parsed.ids) ? parsed.ids : [];
				const bundleIndex = (args.bundle ?? 1) - 1;
				const forwardId = typeof ids[bundleIndex] === "string" ? ids[bundleIndex] : null;
				if (!forwardId) throw new Error("requested forward bundle does not exist on this message");
				const result = (await deps.client.call<{ messages?: unknown; message?: unknown }>("get_forward_msg", {
					id: forwardId,
				})) as { messages?: unknown; message?: unknown } | null;
				const messages = extractForwardMessages(result?.messages ?? result?.message);
				return {
					output: [{ type: "text" as const, text: JSON.stringify({ quoted: true, messages }) }],
				};
			},
		}),
		...(deps.canSend
			? [
					defineTool({
						...POKE_TOOL_DEF,
						executionMode: "sequential",
						replay: "unsafe",
						execute: async (args) => {
							let targetUserId: string | null = null;
							if (args.message_id != null) {
								const row = groupMessage(deps.db, deps.chatId, args.message_id);
								if (!row) throw new Error(`message #${args.message_id} is not in this group`);
								const mapped = resolveRawMessage(deps.db, args.message_id);
								targetUserId = mapped?.rawSenderId ?? (row.sender_id != null ? String(row.sender_id) : null);
							} else if (args.user_id) {
								const known =
									deps.db
										.prepare("SELECT 1 FROM onebot_message_map WHERE raw_sender_id = ? LIMIT 1")
										.get(args.user_id) ??
									deps.db
										.prepare("SELECT 1 FROM messages WHERE chat_id = ? AND sender_id = ? LIMIT 1")
										.get(deps.chatId, Number(args.user_id));
								if (!known) throw new Error("user_id has not spoken in this group");
								targetUserId = args.user_id;
							} else {
								throw new Error("poke requires either message_id or user_id");
							}
							if (!targetUserId || targetUserId === deps.botId) {
								throw new Error("invalid poke target");
							}
							await deps.client.call("group_poke", { group_id: deps.groupId, user_id: targetUserId });
							return { output: [{ type: "text" as const, text: "ok" }] };
						},
					}),
				]
			: []),
	];
	return defineExtension({
		name: "onebot-tools",
		tools,
	});
}
