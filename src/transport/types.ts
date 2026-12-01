// Minimal transport boundary shared by platform adapters (Telegram, OneBot, etc.).
import type { Extension } from "@earendil-works/pi-durable";
import type { Database } from "../db/db.ts";
import type { WorkBox } from "../sandbox/box.ts";
import type { degradedSendResult, SendParams, successfulSendResult } from "../agent/tools.ts";

export type TransportPlatform = "telegram" | "onebot";

export interface TransportCapabilities {
	readonly platform: TransportPlatform;
	readonly markdown: boolean;
	readonly richMarkdown: boolean;
	readonly mentions: boolean;
	readonly maxPhotoBytes: number;
	readonly maxDocumentBytes: number;
	readonly allowedReactions: () => ReadonlySet<string> | null;
	/** Short platform-specific protocol note appended to system prompt when non-empty. */
	readonly protocolAddendum: string;
	/** Provider-facing send tool description. */
	readonly sendMessageDescription: string;
}

export interface MediaDownloadRequest {
	fileId: string;
	fileUniqueId: string;
	maxBytes: number;
}

export interface DownloadedMedia {
	bytes: Uint8Array;
	mime?: string;
	extension?: string;
}

export interface MediaSource {
	/** Download canonical media by file_id / file_unique_id into bytes. */
	download(request: MediaDownloadRequest, signal?: AbortSignal): Promise<DownloadedMedia>;
}

export interface StickerSource {
	/** Sync platform sticker sets or local sticker directory into db.media. */
	syncCatalog(db: Database, sets: readonly string[]): Promise<void>;
}

export interface PreparedFile {
	name: string;
	bytes: Uint8Array;
	as?: "auto" | "photo" | "document";
}

export interface PreparedFiles {
	photos: PreparedFile[];
	documents: PreparedFile[];
}

export interface TransportSendContext {
	db: Database;
	chatId: number;
	box: WorkBox | null;
	triggerMessageId: number | null;
	signal?: AbortSignal;
}

export type SendToolResult = ReturnType<typeof successfulSendResult> | ReturnType<typeof degradedSendResult>;

export interface TransportAdapter {
	readonly capabilities: TransportCapabilities;
	readonly media: MediaSource;
	readonly stickers: StickerSource;
	init?(): Promise<void>;
	send(params: SendParams, preparedFiles: PreparedFiles, ctx: TransportSendContext): Promise<SendToolResult>;
	sendTyping?(chatId: number, signal: AbortSignal): Promise<void>;
	extensions?(): Extension[];
	stop?(): Promise<void>;
}
