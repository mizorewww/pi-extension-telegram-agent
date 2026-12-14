// Telegram downloads and video sampling are local policy; Pi prepares native image blocks.
import type { Database } from "../db/db.ts";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import {
	dedupeInFlight,
	ensureLocalMedia,
	isVideoMedia,
	isVisionMedia,
	type LocalMediaFailure,
	type MediaDownloadApi,
} from "./local-cache.ts";
import { extractVideoFrames, type VideoFrameOutcome } from "./video-frames.ts";

export const MEDIA_IMAGE_RESIZE = { maxWidth: 1024, maxHeight: 1024, maxBytes: 200_000 } as const;
export interface PreparedImage {
	image: import("@earendil-works/pi-ai").ImageContent;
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
const processor = createNodePiImages();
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
		const video = isVideoMedia(media.kind, media.mime);
		if (video && !options.videoTranscoder) return { ok: false, outcome: "video_transcoder_unavailable" };
		const local = await ensureLocalMedia(db, api, fileUniqueId, options);
		if (!local.ok) return local;
		let sources: { bytes: Uint8Array; mimeType: string; position?: number }[] = [local];
		if (video) {
			const frames = await extractVideoFrames(local);
			if (!frames.ok) return frames;
			sources = frames.frames;
		}
		const images: PreparedImage[] = [];
		for (const source of sources) {
			if (options.signal?.aborted) return { ok: false, outcome: "aborted" };
			// Buffer.slice() aliases its pool; Pi transfers a Uint8Array copy to its worker.
			const image = await (await processor)
				.prepare(Uint8Array.from(source.bytes), source.mimeType, MEDIA_IMAGE_RESIZE)
				.catch(() => undefined);
			if (!image) return { ok: false, outcome: "conversion_failed" };
			images.push({ image: { type: "image", data: image.data, mimeType: image.mimeType }, position: source.position });
		}
		return { ok: true, kind: video ? "video" : "static", images };
	});
}
