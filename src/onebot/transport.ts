// OneBot v11 TransportAdapter wiring WebSocket client, normalization, media, send, batcher, and tools.
import { join } from "node:path";
import type { Extension } from "@earendil-works/pi-durable";
import { nameKeywordTrigger } from "../agent/router.ts";
import type { Database } from "../db/db.ts";
import { errorCategory, log } from "../observability/log.ts";
import type { TransportAdapter, TransportCapabilities } from "../transport/types.ts";
import { OneBotBatcher } from "./batch.ts";
import { createOneBotExtension } from "./extensions.ts";
import { createOneBotMediaSource, createOneBotStickerSource } from "./media.ts";
import {
	clearPendingOneBotDispatches,
	ingestOneBotEvent,
	listPendingOneBotDispatches,
	resolveArchiveId,
	resolveRawMessage,
} from "./normalize.ts";
import { extractQuotedEvent, normalizeOneBotEvent, type OneBotEvent } from "./protocol.ts";
import {
	executeOneBotSend,
	ONEBOT_DOCUMENT_MAX_BYTES,
	ONEBOT_PHOTO_MAX_BYTES,
	ONEBOT_REACTION_SET,
	pruneStaleStagedUploads,
} from "./send.ts";
import { OneBotClient, type OneBotLoginInfo } from "./ws-client.ts";

const MAX_BUFFERED_STARTUP_EVENTS = 256;

export function buildOneBotProtocolAddendum(canSend: boolean): string {
	const lines = [
		"## OneBot / QQ 群约束",
		"",
		"- QQ 群消息不支持 Markdown 渲染，请直接发纯文本；超过 4000 字的长内容会自动转为 reply.md 文件发送。",
		"- 需要 @ 群成员时通过 send 的 mentions 参数传入用户 ID 或群内别名（u<N>），不能 @ 全体成员。",
		`- 可用 reaction 贴 QQ 系统表情（需配 reply_to），如：${[...ONEBOT_REACTION_SET].join("、")}。`,
		canSend
			? "- 遇到合并转发消息时可用 read_forward 查看；需要戳一戳群成员时可用 poke。"
			: "- 遇到合并转发消息时可用 read_forward 查看。",
	];
	return lines.join("\n");
}

const ONEBOT_SEND_DESCRIPTION =
	"QQ 群唯一的公开输出通道，普通 Assistant 文本不会发到群里。至少提供 message、sticker、reaction、files 之一。直接调用结束本轮；脚本内调用不会。结果 no_retry 表示发送可能已经生效，绝不能重发。";

export interface OneBotTransportOptions {
	db: Database;
	chatId: number;
	botId: string;
	botName: string;
	groupId: string;
	wsUrl: string;
	accessToken?: string;
	allowRemote?: boolean;
	stickerDir?: string;
	dataDir: string;
	/** When false (observer mode), write-side tools like `poke` are disabled. Default: true. */
	canSend?: boolean;
	directQuietMs?: number;
	ambientQuietMs?: number;
}

export interface OneBotInboundMessage {
	chatId: number;
	messageId: number;
	direct: boolean;
}

export interface OneBotTransport extends TransportAdapter {
	readonly client: OneBotClient;
	verifyLogin(): Promise<OneBotLoginInfo>;
	start(onBatch: (items: OneBotInboundMessage[]) => Promise<void>): Promise<void>;
	stop(): Promise<void>;
}

export function createOneBotTransport(options: OneBotTransportOptions): OneBotTransport {
	const canSend = options.canSend !== false;
	const canStageLocalUpload = options.allowRemote !== true;
	let inboundHandler: ((items: OneBotInboundMessage[]) => Promise<void>) | null = null;
	let batcher: OneBotBatcher<OneBotInboundMessage> | null = null;
	let stopping = false;
	const bufferedRawEvents: Record<string, unknown>[] = [];

	const media = createOneBotMediaSource({ stickerDir: options.stickerDir });
	const stickers = createOneBotStickerSource({ stickerDir: options.stickerDir });
	const outboundDir = join(options.dataDir, "onebot-outbound");

	const handleRawEvent = (raw: Record<string, unknown>) => {
		if (stopping) return;
		if (!inboundHandler) {
			if (bufferedRawEvents.length < MAX_BUFFERED_STARTUP_EVENTS) bufferedRawEvents.push(raw);
			return;
		}
		const event = normalizeOneBotEvent(raw, options.botId, options.groupId);
		if (!event) return;
		void processInbound(event).catch((error: unknown) => {
			log.warn("onebot_ingest", "event_failed", { category: errorCategory(error) });
		});
	};

	const client = new OneBotClient({
		url: options.wsUrl,
		botId: options.botId,
		accessToken: options.accessToken,
		allowRemote: options.allowRemote,
		onEvent: handleRawEvent,
	});

	function isDirectEvent(event: OneBotEvent, parentEvent: OneBotEvent | null): boolean {
		if (event.isPoke || event.mentionIds.includes(options.botId)) return true;
		if (parentEvent?.rawSenderId === options.botId) return true;
		if (event.replyToRawId) {
			const parentArchiveId = resolveArchiveId(options.db, event.replyToRawId);
			if (parentArchiveId != null && resolveRawMessage(options.db, parentArchiveId)?.rawSenderId === options.botId) {
				return true;
			}
		}
		return nameKeywordTrigger(event.text, options.botName);
	}

	async function processInbound(event: OneBotEvent): Promise<void> {
		let parentEvent: OneBotEvent | null = null;
		if (event.replyToRawId && resolveArchiveId(options.db, event.replyToRawId) == null) {
			const parentRaw = await client
				.call<Record<string, unknown>>("get_msg", { message_id: event.replyToRawId })
				.catch(() => null);
			if (parentRaw && typeof parentRaw === "object") {
				parentEvent = extractQuotedEvent(event, parentRaw);
				if (parentEvent) {
					// Persist verified same-group parent before child so reply_to_message_id resolves natively.
					ingestOneBotEvent(options.db, parentEvent, options.chatId, null, { markPendingDispatch: false });
				}
			}
		}
		const direct = isDirectEvent(event, parentEvent);
		const ingested = ingestOneBotEvent(options.db, event, options.chatId, parentEvent, {
			markPendingDispatch: true,
			direct,
		});
		log.info("onebot_ingest", "event_committed", {
			kind: ingested.kind,
			chat_id: ingested.chatId,
			message_id: ingested.messageId,
		});
		if (ingested.kind !== "inserted") return;
		batcher?.enqueue({ chatId: ingested.chatId, messageId: ingested.messageId, direct });
	}

	const capabilities: TransportCapabilities = {
		platform: "onebot",
		markdown: false,
		richMarkdown: false,
		mentions: true,
		maxPhotoBytes: ONEBOT_PHOTO_MAX_BYTES,
		maxDocumentBytes: ONEBOT_DOCUMENT_MAX_BYTES,
		allowedReactions: () => ONEBOT_REACTION_SET,
		protocolAddendum: buildOneBotProtocolAddendum(canSend),
		sendMessageDescription: ONEBOT_SEND_DESCRIPTION,
	};

	const extensions = (): Extension[] => [
		createOneBotExtension({
			db: options.db,
			chatId: options.chatId,
			botId: options.botId,
			groupId: options.groupId,
			canSend,
			client,
		}),
	];

	return {
		client,
		capabilities,
		media,
		stickers,
		async verifyLogin() {
			client.connect();
			return await client.waitReady();
		},
		async init() {
			pruneStaleStagedUploads(outboundDir);
			client.connect();
			await client.waitReady();
		},
		send(params, preparedFiles, ctx) {
			return executeOneBotSend(params, preparedFiles, ctx, {
				client,
				media,
				botId: options.botId,
				botName: options.botName,
				groupId: options.groupId,
				outboundDir,
				canStageLocalUpload,
			});
		},
		extensions,
		async start(onBatch) {
			inboundHandler = onBatch;
			batcher = new OneBotBatcher<OneBotInboundMessage>({
				directQuietMs: options.directQuietMs,
				ambientQuietMs: options.ambientQuietMs,
				isDirect: (item) => item.direct,
				onBatch: async (items) => {
					await inboundHandler?.(items);
					clearPendingOneBotDispatches(
						options.db,
						options.chatId,
						items.map((item) => item.messageId),
					);
				},
				onError: (error) => {
					log.warn("onebot_ingest", "batch_failed", { category: errorCategory(error) });
				},
			});
			client.connect();
			await client.waitReady();
			// Replay any unacknowledged dispatches committed before a previous crash.
			for (const pending of listPendingOneBotDispatches(options.db, options.chatId)) {
				batcher.enqueue(pending);
			}
			// Flush events buffered during startup before start() installed the handler.
			for (const raw of bufferedRawEvents.splice(0)) {
				const event = normalizeOneBotEvent(raw, options.botId, options.groupId);
				if (event) {
					void processInbound(event).catch((error: unknown) => {
						log.warn("onebot_ingest", "event_failed", { category: errorCategory(error) });
					});
				}
			}
		},
		async stop() {
			stopping = true;
			bufferedRawEvents.length = 0;
			await batcher?.stop({ drain: false });
			client.stop();
		},
	};
}
