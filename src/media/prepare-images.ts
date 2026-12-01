// Telegram downloads and video sampling are local policy; Pi prepares native image blocks.
import type { Database } from "../db/db.ts";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import {
	dedupeInFlight,
	ensureLocalMedia,
	isAnimatedGif,
	isGifBytes,
	isVideoMedia,
	isVisionMedia,
	type LocalMediaFailure,
	type MediaDownloadApi,
} from "./local-cache.ts";
import { extractVideoFrames, type VideoFrameOutcome } from "./video-frames.ts";

export const MEDIA_IMAGE_RESIZE = { maxWidth: 1024, maxHeight: 1024, maxBytes: 200_000 } as const;
export type PreparedImageMime = string;
export interface PreparedImage {
	bytes: Uint8Array;
	mimeType: PreparedImageMime;
	position?: number;
}
export type PrepareMediaImagesFailure = LocalMediaFailure | VideoFrameOutcome | "conversion_failed";
export type PrepareMediaImagesResult =
	| { ok: true; kind: "static" | "video"; images: PreparedImage[] }
	| { ok: false; outcome: PrepareMediaImagesFailure };
export interface PrepareMediaImagesOptions {
	cacheDir: string;
	videoTranscoder: boolean;
	signal?: AbortSignal;
}
const processor = createNodePhotonImages();
const inFlight = new Map<string, Promise<PrepareMediaImagesResult>>();

export function prepareMediaImages(
	db: Database,
	api: MediaDownloadApi,
	fileUniqueId: string,
	options: PrepareMediaImagesOptions,
): Promise<PrepareMediaImagesResult> {
	return dedupeInFlight(inFlight, fileUniqueId, async () => {
		const media = db.prepare("SELECT kind, mime FROM media WHERE file_unique_id = ?").get(fileUniqueId) as
			| { kind: string; mime: string | null }
			| undefined;
		if (!media || !isVisionMedia(media.kind, media.mime)) return { ok: false, outcome: "media_unavailable" };
		const gifStickerMime = media.kind === "sticker" && media.mime === "image/gif";
		const strictVideo = isVideoMedia(media.kind, media.mime) && !gifStickerMime;
		if (strictVideo && !options.videoTranscoder) return { ok: false, outcome: "video_transcoder_unavailable" };
		const local = await ensureLocalMedia(db, api, fileUniqueId, options);
		if (!local.ok) return local;
		const actualMime = isGifBytes(local.bytes) ? "image/gif" : local.mimeType;
		const animatedGifSticker =
			media.kind === "sticker" &&
			(actualMime === "image/gif" || media.mime === "image/gif") &&
			isAnimatedGif(local.bytes);
		let video = strictVideo;
		let sources: PreparedImage[] = [{ bytes: local.bytes, mimeType: actualMime }];
		if (strictVideo) {
			const frames = await extractVideoFrames(local);
			if (!frames.ok) return frames;
			sources = frames.frames;
		} else if (animatedGifSticker && options.videoTranscoder) {
			const frames = await extractVideoFrames(local);
			if (frames.ok) {
				video = true;
				sources = frames.frames;
			}
		}
		const images: PreparedImage[] = [];
		for (const source of sources) {
			if (options.signal?.aborted) return { ok: false, outcome: "aborted" };
			// Buffer.slice() aliases its pool; Pi transfers a Uint8Array copy to its worker.
			const image = await (await processor)
				.prepare(Uint8Array.from(source.bytes), source.mimeType, MEDIA_IMAGE_RESIZE)
				.catch(() => undefined);
			if (!image) return { ok: false, outcome: "conversion_failed" };
			images.push({ bytes: Buffer.from(image.data, "base64"), mimeType: image.mimeType, position: source.position });
		}
		return { ok: true, kind: video ? "video" : "static", images };
	});
}
