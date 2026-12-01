import type { Database } from "../db/db.ts";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type { MediaSource } from "../transport/types.ts";

export const MEDIA_DOWNLOAD_MAX_BYTES = 20 * 1024 * 1024;
const MIMES = {
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	png: "image/png",
	webp: "image/webp",
	gif: "image/gif",
	mp4: "video/mp4",
	webm: "video/webm",
	mov: "video/quicktime",
	m4v: "video/x-m4v",
	mkv: "video/x-matroska",
	avi: "video/x-msvideo",
} as const;
const MIME_TO_EXTENSION: Record<string, keyof typeof MIMES> = {
	"image/jpeg": "jpg",
	"image/png": "png",
	"image/webp": "webp",
	"image/gif": "gif",
	"video/mp4": "mp4",
	"video/webm": "webm",
	"video/quicktime": "mov",
	"video/x-m4v": "m4v",
	"video/x-matroska": "mkv",
	"video/x-msvideo": "avi",
};
export type SourceMediaMime = (typeof MIMES)[keyof typeof MIMES];
export type LocalMediaFailure =
	| "aborted"
	| "media_unavailable"
	| "file_id_unavailable"
	| "telegram_file_unavailable"
	| "unsupported_format"
	| "telegram_download_failed"
	| "empty_file"
	| "download_oversize";
export type LocalMediaResult =
	| { ok: true; bytes: Uint8Array; mimeType: SourceMediaMime; sourceExtension: string; sourcePath: string | null }
	| { ok: false; outcome: LocalMediaFailure };
export interface EnsureLocalMediaOptions {
	cacheDir: string;
	signal?: AbortSignal;
}
export function sourceMediaMimeForPath(path: string): SourceMediaMime | null {
	return MIMES[extname(path).slice(1).toLowerCase() as keyof typeof MIMES] ?? null;
}
export function isVideoMedia(kind: string, mime: string | null | undefined): boolean {
	return (
		["video", "video_note", "animation"].includes(kind) ||
		(kind === "document" && Boolean(mime?.startsWith("video/"))) ||
		(kind === "sticker" && mime === "video/webm")
	);
}
export function isVisionMedia(kind: string, mime: string | null | undefined): boolean {
	return kind === "photo" || (kind === "sticker" && mime !== "application/x-tgsticker") || isVideoMedia(kind, mime);
}
/** The bot's newest Telegram file_id for a media identity. */
export function fileIdFor(db: Database, fileUniqueId: string): string | null {
	return (
		(
			db
				.prepare("SELECT file_id FROM media_file_ids WHERE file_unique_id = ? ORDER BY rowid DESC LIMIT 1")
				.get(fileUniqueId) as { file_id: string } | undefined
		)?.file_id ?? null
	);
}
export function resolveMediaSourcePath(cacheDir: string, storedPath: string | null): string | null {
	return storedPath &&
		basename(storedPath) === storedPath &&
		!storedPath.includes("\0") &&
		sourceMediaMimeForPath(storedPath)
		? join(cacheDir, storedPath)
		: null;
}
export function mediaCacheFileName(identity: string, extension: string): string {
	return `${createHash("sha256").update(identity).digest("hex").slice(0, 32)}.${extension}`;
}
/** Source files are reproducible cache, installed atomically with owner-only permissions. */
export function installMediaCacheFile(
	cacheDir: string,
	identity: string,
	extension: string,
	bytes: Uint8Array,
): string {
	mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
	const target = join(cacheDir, mediaCacheFileName(identity, extension));
	const temporary = `${target}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, bytes, { mode: 0o600, flag: "wx" });
		renameSync(temporary, target);
		return target;
	} finally {
		rmSync(temporary, { force: true });
	}
}
export function dedupeInFlight<T>(inFlight: Map<string, Promise<T>>, key: string, work: () => Promise<T>): Promise<T> {
	let pending = inFlight.get(key);
	if (!pending) {
		pending = work().finally(() => inFlight.delete(key));
		inFlight.set(key, pending);
	}
	return pending;
}
const inFlight = new Map<string, Promise<LocalMediaResult>>();

function sniffMediaFormat(
	bytes: Uint8Array,
	extension?: string,
	mime?: string,
): { mimeType: SourceMediaMime; sourceExtension: string } | null {
	if (extension) {
		const normalized = extension.replace(/^\./, "").toLowerCase();
		const fromExt = MIMES[normalized as keyof typeof MIMES];
		if (fromExt) return { mimeType: fromExt, sourceExtension: normalized };
	}
	if (mime) {
		const fromMime = MIME_TO_EXTENSION[mime.toLowerCase()];
		if (fromMime) return { mimeType: MIMES[fromMime], sourceExtension: fromMime };
	}
	if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
		return { mimeType: "image/png", sourceExtension: "png" };
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
		return { mimeType: "image/jpeg", sourceExtension: "jpg" };
	if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38)
		return { mimeType: "image/gif", sourceExtension: "gif" };
	if (
		bytes.length >= 12 &&
		bytes[0] === 0x52 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x46 &&
		bytes[8] === 0x57 &&
		bytes[9] === 0x45 &&
		bytes[10] === 0x42 &&
		bytes[11] === 0x50
	)
		return { mimeType: "image/webp", sourceExtension: "webp" };
	return null;
}

export function ensureLocalMedia(
	db: Database,
	mediaSource: MediaSource,
	fileUniqueId: string,
	options: EnsureLocalMediaOptions,
): Promise<LocalMediaResult> {
	return dedupeInFlight(inFlight, fileUniqueId, async () => {
		const { cacheDir, signal } = options;
		if (signal?.aborted) return { ok: false, outcome: "aborted" };
		const media = db.prepare("SELECT kind, mime, local_path FROM media WHERE file_unique_id = ?").get(fileUniqueId) as
			| { kind: string; mime: string | null; local_path: string | null }
			| undefined;
		if (!media || !isVisionMedia(media.kind, media.mime)) return { ok: false, outcome: "media_unavailable" };
		const cached = resolveMediaSourcePath(cacheDir, media.local_path);
		if (cached) {
			try {
				const stat = statSync(cached);
				if (stat.isFile() && stat.size > 0 && stat.size <= MEDIA_DOWNLOAD_MAX_BYTES)
					return {
						ok: true,
						bytes: readFileSync(cached),
						mimeType: sourceMediaMimeForPath(cached)!,
						sourceExtension: extname(cached).slice(1),
						sourcePath: cached,
					};
			} catch {
				/* Evicted cache is downloaded again. */
			}
		}
		const fileId = fileIdFor(db, fileUniqueId);
		if (!fileId) return { ok: false, outcome: "file_id_unavailable" };
		let downloaded: { bytes: Uint8Array; mime?: string; extension?: string };
		try {
			downloaded = await mediaSource.download({ fileId, fileUniqueId, maxBytes: MEDIA_DOWNLOAD_MAX_BYTES }, signal);
		} catch (error) {
			if (signal?.aborted) return { ok: false, outcome: "aborted" };
			const outcome = (error as { outcome?: LocalMediaFailure } | null)?.outcome;
			return {
				ok: false,
				outcome:
					outcome === "telegram_file_unavailable" || outcome === "unsupported_format" || outcome === "download_oversize"
						? outcome
						: "telegram_download_failed",
			};
		}
		if (signal?.aborted) return { ok: false, outcome: "aborted" };
		const { bytes } = downloaded;
		if (!bytes.length) return { ok: false, outcome: "empty_file" };
		if (bytes.length > MEDIA_DOWNLOAD_MAX_BYTES) return { ok: false, outcome: "download_oversize" };
		const format = sniffMediaFormat(bytes, downloaded.extension, downloaded.mime ?? media.mime ?? undefined);
		if (!format) return { ok: false, outcome: "unsupported_format" };
		const { mimeType, sourceExtension } = format;
		let sourcePath: string | null = null;
		try {
			sourcePath = installMediaCacheFile(cacheDir, fileUniqueId, sourceExtension, bytes);
			db.prepare("UPDATE media SET local_path = ? WHERE file_unique_id = ?").run(basename(sourcePath), fileUniqueId);
		} catch {
			if (sourcePath) rmSync(sourcePath, { force: true });
			sourcePath = null;
		}
		return { ok: true, bytes, mimeType, sourceExtension, sourcePath };
	});
}
