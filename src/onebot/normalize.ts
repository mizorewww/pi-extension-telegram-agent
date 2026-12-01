// Direct OneBot v11 -> CanonicalMessage ingestion into archive.sqlite with onebot_message_map.
import { createHash } from "node:crypto";
import { extname } from "node:path";
import { type Database, transaction } from "../db/db.ts";
import { appendMediaUpdateEvents } from "../db/message-events.ts";
import { assignStickerShortId } from "../media/sticker-catalog.ts";
import type { CanonicalMessage, MediaInfo, ReplySnapshot } from "../telegram/normalize.ts";
import type { OneBotEvent, Segment } from "./protocol.ts";

export function resolveRawMessage(
	db: Database,
	archiveId: number,
): { rawMessageId: string; rawSenderId: string } | null {
	const row = db
		.prepare("SELECT raw_message_id, raw_sender_id FROM onebot_message_map WHERE archive_id = ?")
		.get(archiveId) as { raw_message_id: string; raw_sender_id: string } | undefined;
	return row ? { rawMessageId: row.raw_message_id, rawSenderId: row.raw_sender_id } : null;
}

export function resolveArchiveId(db: Database, rawMessageId: string): number | null {
	const row = db.prepare("SELECT archive_id FROM onebot_message_map WHERE raw_message_id = ?").get(rawMessageId) as
		| { archive_id: number }
		| undefined;
	return row ? row.archive_id : null;
}

function allocateArchiveId(
	db: Database,
	chatId: number,
	rawMessageId: string,
	rawSenderId: string,
): { archiveId: number; inserted: boolean } {
	const existing = resolveArchiveId(db, rawMessageId);
	if (existing != null) return { archiveId: existing, inserted: false };
	const mapMax = (
		db.prepare("SELECT COALESCE(MAX(archive_id), 0) AS max_id FROM onebot_message_map").get() as { max_id: number }
	).max_id;
	const msgMax = (
		db.prepare("SELECT COALESCE(MAX(message_id), 0) AS max_id FROM messages WHERE chat_id = ?").get(chatId) as {
			max_id: number;
		}
	).max_id;
	const archiveId = Math.max(mapMax, msgMax) + 1;
	db.prepare("INSERT INTO onebot_message_map (archive_id, raw_message_id, raw_sender_id) VALUES (?, ?, ?)").run(
		archiveId,
		rawMessageId,
		rawSenderId,
	);
	return { archiveId, inserted: true };
}

function isStickerImage(data: Record<string, unknown>): boolean {
	return (
		data.sub_type === 1 ||
		data.sub_type === "1" ||
		data.emoji_id != null ||
		(typeof data.summary === "string" && /表情/.test(data.summary))
	);
}

function sanitizeFileName(raw: unknown): string | undefined {
	if (typeof raw !== "string" || raw.includes("://")) return undefined;
	const base = raw
		.split(/[\\/]/)
		.at(-1)
		?.replace(/[\u0000-\u001f\u007f]+/g, " ")
		.trim()
		.slice(0, 120);
	return base || undefined;
}

function mediaUrlFromSegment(seg: Segment): string | null {
	const candidates = [seg.data.url, seg.data.file];
	for (const candidate of candidates) {
		if (typeof candidate === "string" && /^https?:\/\//i.test(candidate)) return candidate;
	}
	return null;
}

export function extractOneBotMedia(event: OneBotEvent): MediaInfo | null {
	const index = event.segments.findIndex((seg) => ["image", "mface", "file", "video", "record"].includes(seg.type));
	if (index < 0) return null;
	const seg = event.segments[index]!;
	const data = seg.data;
	const fileName = sanitizeFileName(data.file_name ?? data.name ?? data.file);
	const ext = fileName ? extname(fileName).toLowerCase() : "";
	const kind: MediaInfo["kind"] =
		seg.type === "mface" || (seg.type === "image" && isStickerImage(data))
			? "sticker"
			: seg.type === "image"
				? ext === ".gif"
					? "animation"
					: "photo"
				: seg.type === "video"
					? "video"
					: seg.type === "record"
						? "voice"
						: "document";
	const stableKey =
		seg.type === "mface" && data.emoji_package_id != null && data.emoji_id != null
			? `mface:${data.emoji_package_id}:${data.emoji_id}`
			: typeof data.file_unique === "string" && data.file_unique
				? `onebot:${kind}:${data.file_unique}`
				: `onebot:${event.groupId}:${event.rawMessageId}:${index}`;
	const fileUniqueId = `ob_${createHash("sha256").update(stableKey).digest("hex").slice(0, 24)}`;
	const url = mediaUrlFromSegment(seg);
	const fileId = url ?? `onebot-ref:${event.rawMessageId}:${index}`;
	const mime =
		ext === ".gif"
			? "image/gif"
			: ext === ".png"
				? "image/png"
				: ext === ".webp"
					? "image/webp"
					: ext === ".jpg" || ext === ".jpeg"
						? "image/jpeg"
						: ext === ".mp4"
							? "video/mp4"
							: undefined;
	const fileSize = Number(data.file_size);
	return {
		kind,
		file_unique_id: fileUniqueId,
		file_id: fileId,
		...(mime ? { mime } : {}),
		...(fileName ? { file_name: fileName } : {}),
		...(Number.isSafeInteger(fileSize) && fileSize > 0 ? { file_size: fileSize } : {}),
		...(kind === "sticker" && typeof data.summary === "string" ? { sticker_emoji: data.summary.slice(0, 24) } : {}),
	};
}

function toSafeSenderId(rawSenderId: string): number | null {
	const numeric = Number(rawSenderId);
	return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
}

export function toCanonicalMessage(
	db: Database,
	event: OneBotEvent,
	chatId: number,
	archiveId: number,
	parentEvent?: OneBotEvent | null,
): CanonicalMessage {
	const media = extractOneBotMedia(event);
	const trimmedText = event.text.trim();
	const entities = event.mentionIds
		.filter((id) => /^\d+$/.test(id))
		.map((id) => ({ type: "text_mention", offset: 0, length: 0, user: { id: Number(id) } }));
	const replyToMessageId = event.replyToRawId ? resolveArchiveId(db, event.replyToRawId) : null;
	let replyToSenderId: number | null = parentEvent ? toSafeSenderId(parentEvent.rawSenderId) : null;
	if (replyToSenderId == null && replyToMessageId != null) {
		const parentRow = db
			.prepare("SELECT sender_id FROM messages WHERE chat_id = ? AND message_id = ?")
			.get(chatId, replyToMessageId) as { sender_id: number | null } | undefined;
		replyToSenderId = parentRow?.sender_id ?? null;
	}
	const replySnapshot: ReplySnapshot | null = parentEvent
		? {
				display_name: parentEvent.displayName,
				username: null,
				text: parentEvent.text.trim() || null,
				media: extractOneBotMedia(parentEvent),
			}
		: null;
	const forwardIds = event.segments
		.filter((seg) => seg.type === "forward" && seg.data.id != null)
		.map((seg) => String(seg.data.id));
	return {
		chat_id: chatId,
		message_id: archiveId,
		date: event.timestampSec,
		thread_id: null,
		sender_id: toSafeSenderId(event.rawSenderId),
		display_name: event.displayName,
		username: null,
		sender_tag: null,
		sender_chat: null,
		is_bot: event.isBot,
		text: trimmedText || null,
		caption: null,
		entities: entities.length > 0 ? entities : null,
		rich_message: null,
		rich_truncated: false,
		reply_to_message_id: replyToMessageId,
		reply_to_sender_id: replyToSenderId,
		reply_snapshot: replySnapshot,
		quote: null,
		forward_origin: forwardIds.length > 0 ? { type: "onebot_forward", ids: forwardIds } : null,
		edit_date: null,
		media,
	};
}

function persistCanonicalRow(db: Database, m: CanonicalMessage): void {
	if (m.media) {
		db.prepare(
			`INSERT INTO media (file_unique_id, kind, mime, sticker_set, sticker_emoji)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT(file_unique_id) DO UPDATE SET
			   mime = COALESCE(excluded.mime, media.mime),
			   sticker_set = COALESCE(excluded.sticker_set, media.sticker_set),
			   sticker_emoji = COALESCE(excluded.sticker_emoji, media.sticker_emoji)`,
		).run(
			m.media.file_unique_id,
			m.media.kind,
			m.media.mime ?? null,
			m.media.sticker_set ?? null,
			m.media.sticker_emoji ?? null,
		);
		db.prepare("INSERT OR IGNORE INTO media_file_ids (file_id, file_unique_id) VALUES (?, ?)").run(
			m.media.file_id,
			m.media.file_unique_id,
		);
		if (m.media.kind === "sticker") assignStickerShortId(db, m.media.file_unique_id);
	}
	db.prepare(
		`INSERT OR IGNORE INTO messages (
			chat_id, message_id, date, thread_id, sender_id, display_name, username,
			sender_tag, sender_chat, is_bot, text, caption, entities, rich_message,
			reply_to_message_id, reply_to_sender_id, reply_snapshot, quote, forward_origin, edit_date, media
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	).run(
		m.chat_id,
		m.message_id,
		m.date,
		m.thread_id,
		m.sender_id,
		m.display_name,
		m.username,
		m.sender_tag,
		m.sender_chat,
		m.is_bot ? 1 : 0,
		m.text,
		m.caption,
		m.entities ? JSON.stringify(m.entities) : null,
		m.rich_message,
		m.reply_to_message_id,
		m.reply_to_sender_id,
		m.reply_snapshot ? JSON.stringify(m.reply_snapshot) : null,
		m.quote ? JSON.stringify(m.quote) : null,
		m.forward_origin ? JSON.stringify(m.forward_origin) : null,
		m.edit_date,
		m.media ? JSON.stringify(m.media) : null,
	);
	if (m.media) {
		const cached = db
			.prepare("SELECT json_extract(vision, '$.text') AS text FROM media WHERE file_unique_id = ?")
			.get(m.media.file_unique_id) as { text: string | null } | undefined;
		if (cached?.text) appendMediaUpdateEvents(db, m.media.file_unique_id, cached.text);
	}
}

export interface OneBotIngestResult {
	kind: "inserted" | "duplicate";
	chatId: number;
	messageId: number;
	canonical: CanonicalMessage | null;
}

export interface OneBotIngestOptions {
	markPendingDispatch?: boolean;
	direct?: boolean;
}

export interface PendingOneBotDispatch {
	chatId: number;
	messageId: number;
	direct: boolean;
}

export function listPendingOneBotDispatches(db: Database, chatId: number): PendingOneBotDispatch[] {
	const rows = db
		.prepare(
			"SELECT chat_id, message_id, direct FROM pending_onebot_dispatch WHERE chat_id = ? ORDER BY message_id ASC",
		)
		.all(chatId) as Array<{ chat_id: number; message_id: number; direct: number }>;
	return rows.map((row) => ({
		chatId: row.chat_id,
		messageId: row.message_id,
		direct: Boolean(row.direct),
	}));
}

export function clearPendingOneBotDispatches(db: Database, chatId: number, messageIds: readonly number[]): void {
	if (messageIds.length === 0) return;
	transaction(db, () => {
		const del = db.prepare("DELETE FROM pending_onebot_dispatch WHERE chat_id = ? AND message_id = ?");
		for (const id of messageIds) del.run(chatId, id);
	});
}

export function ingestOneBotEvent(
	db: Database,
	event: OneBotEvent,
	chatId: number,
	parentEvent?: OneBotEvent | null,
	options: OneBotIngestOptions = {},
): OneBotIngestResult {
	return transaction(db, () => {
		const { archiveId, inserted } = allocateArchiveId(db, chatId, event.rawMessageId, event.rawSenderId);
		if (!inserted) return { kind: "duplicate", chatId, messageId: archiveId, canonical: null };
		const canonical = toCanonicalMessage(db, event, chatId, archiveId, parentEvent);
		persistCanonicalRow(db, canonical);
		if (options.markPendingDispatch) {
			db.prepare("INSERT OR IGNORE INTO pending_onebot_dispatch (chat_id, message_id, direct) VALUES (?, ?, ?)").run(
				chatId,
				archiveId,
				options.direct ? 1 : 0,
			);
		}
		return { kind: "inserted", chatId, messageId: archiveId, canonical };
	});
}

export function persistSentOneBotMessage(
	db: Database,
	params: {
		chatId: number;
		botId: string;
		botName: string;
		rawMessageId: string;
		text: string | null;
		replyToArchiveId?: number | null;
		media?: MediaInfo | null;
		timestampSec?: number;
	},
): number {
	return transaction(db, () => {
		const { archiveId, inserted } = allocateArchiveId(db, params.chatId, params.rawMessageId, params.botId);
		if (!inserted) return archiveId;
		const canonical: CanonicalMessage = {
			chat_id: params.chatId,
			message_id: archiveId,
			date: params.timestampSec ?? Math.floor(Date.now() / 1000),
			thread_id: null,
			sender_id: toSafeSenderId(params.botId),
			display_name: params.botName,
			username: null,
			sender_tag: null,
			sender_chat: null,
			is_bot: true,
			text: params.text,
			caption: null,
			entities: null,
			rich_message: null,
			rich_truncated: false,
			reply_to_message_id: params.replyToArchiveId ?? null,
			reply_to_sender_id: null,
			reply_snapshot: null,
			quote: null,
			forward_origin: null,
			edit_date: null,
			media: params.media ?? null,
		};
		persistCanonicalRow(db, canonical);
		return archiveId;
	});
}
