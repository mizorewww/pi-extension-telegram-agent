// Telegram TransportAdapter wrapping BotApi, executeAgentSend, sticker sync, and media downloads.
import { executeAgentSend } from "../agent/send.ts";
import { TOOL_DEFS } from "../agent/tools.ts";
import { sourceMediaMimeForPath } from "../media/local-cache.ts";
import { ensureStickerCatalog } from "../media/sticker-catalog.ts";
import type { MediaSource, StickerSource, TransportAdapter, TransportCapabilities } from "../transport/types.ts";
import { type BotApi, groupReactionAllowlist } from "./api.ts";

const TELEGRAM_PHOTO_MAX_BYTES = 10 * 1024 * 1024;
const TELEGRAM_DOCUMENT_MAX_BYTES = 50 * 1024 * 1024;

export interface TelegramTransportOptions {
	chatId: number;
}

export function createTelegramTransport(api: BotApi, options: TelegramTransportOptions): TransportAdapter {
	let allowedReactions: ReadonlySet<string> | null = null;

	const capabilities: TransportCapabilities = {
		platform: "telegram",
		markdown: true,
		richMarkdown: true,
		mentions: false,
		maxPhotoBytes: TELEGRAM_PHOTO_MAX_BYTES,
		maxDocumentBytes: TELEGRAM_DOCUMENT_MAX_BYTES,
		allowedReactions: () => allowedReactions,
		protocolAddendum: "",
		sendMessageDescription: TOOL_DEFS[0].description,
	};

	const media: MediaSource = {
		async download({ fileId }, signal) {
			let filePath: string | undefined;
			try {
				filePath = (await api.getFile(fileId, signal)).file_path;
			} catch (error) {
				throw Object.assign(new Error("Telegram file is unavailable"), {
					cause: error,
					outcome: "telegram_file_unavailable",
				});
			}
			if (!filePath) {
				throw Object.assign(new Error("Telegram file is unavailable"), {
					outcome: "telegram_file_unavailable",
				});
			}
			let bytes: Uint8Array;
			try {
				bytes = await api.downloadFile(filePath, signal);
			} catch (error) {
				throw Object.assign(new Error("Telegram file download failed"), {
					cause: error,
					outcome: "telegram_download_failed",
				});
			}
			const extension = /\.[A-Za-z0-9]{1,8}$/.exec(filePath)?.[0] ?? "";
			const mime = sourceMediaMimeForPath(filePath) ?? undefined;
			return {
				bytes,
				...(extension ? { extension } : {}),
				...(mime ? { mime } : {}),
			};
		},
	};

	const stickers: StickerSource = {
		async syncCatalog(db, sets) {
			await ensureStickerCatalog(db, api, [...sets]);
		},
	};

	return {
		capabilities,
		media,
		stickers,
		async init() {
			allowedReactions = await api
				.getChat(options.chatId)
				.then(groupReactionAllowlist)
				.catch(() => null);
		},
		send(params, preparedFiles, ctx) {
			return executeAgentSend(
				params,
				{
					db: ctx.db,
					api,
					chatId: ctx.chatId,
					allowedReactions,
					box: ctx.box,
					triggerMessageId: ctx.triggerMessageId,
				},
				preparedFiles,
			);
		},
		async sendTyping(chatId, signal) {
			await api.sendChatAction(chatId, signal);
		},
	};
}
