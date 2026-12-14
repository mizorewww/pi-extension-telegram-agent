import { execFile } from "node:child_process";
import { accessSync, constants, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, extname, join } from "node:path";
import { promisify } from "node:util";
import { awaitWithContext, BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { clampThinkingLevel, contentText, type ImageContent, type TextContent } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import type { BotConfig } from "../config.ts";
import type { Database } from "../db/db.ts";
import { errorCategory, log } from "../observability/log.ts";

export const MEDIA_MAX_BYTES = 20 * 1024 * 1024;
export const MEDIA_IMAGE_RESIZE = { maxWidth: 1024, maxHeight: 1024, maxBytes: 200_000 } as const;
export const VISION_TIMEOUT_MS = 90_000;
export const VISION_MAX_OUTPUT_TOKENS = 256;
export const VIDEO_FRAME_MAX = 3;

const [DOWNLOAD_TIMEOUT_MS, FFMPEG_TIMEOUT_MS, MAX_BG_PENDING, RECENT_MAX, RECENT_TTL_MS] = [
	30_000, 30_000, 64, 8, 60_000,
];
const PROMPTS = {
	photo:
		"你在帮一个群聊 bot 理解图片。简短描述：实际可见内容、重要文字/OCR（尤其是界面和报错）、人物或物体、对聊天可能有用的信息、不确定的地方。2-3 句话以内，用中文，直接给描述不要客套。",
	sticker:
		'你在帮一个群聊 bot 理解一张 sticker（聊天表情贴图）。把它理解为一种聊天表达，输出短描述：communicative intent（想表达什么）、emotion、intensity、gesture/画面要点、可见文字。一两句话，用中文，例如"得意的赞同，smug/amused，中等强度"。直接给描述不要客套。',
	video:
		"你在帮一个群聊 bot 理解一段视频。下面是按时间顺序抽取的代表帧。综合描述动作或变化、人物与物体、重要文字/OCR、对聊天有用的信息和不确定处。2-3 句话以内，用中文，直接给描述不要客套；不要把单帧猜测说成确定的完整情节。",
	videoSticker:
		"你在帮一个群聊 bot 理解一个 video sticker。下面是按时间顺序抽取的代表帧。把它理解为聊天表达，概括动作变化、communicative intent、emotion、intensity、gesture/画面要点和可见文字。一两句话，用中文，直接给描述不要客套。",
} as const;
const MIMES: Record<string, string> = {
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
};
const SUPPORTED_MIMES = new Set(Object.values(MIMES));

export interface MediaRef {
	kind?: string;
	mime?: string | null;
	file_unique_id?: string;
	file_id?: string;
	file_size?: number;
}
export interface PreparedMediaImage {
	image: ImageContent;
	position?: number;
}
export type VisionKind = "photo" | "sticker" | "video";
export interface VisionRecord {
	model: string;
	kind: VisionKind;
	text: string | null;
	outcome: string;
	at: number;
}
export type PrepareMediaResult =
	| { ok: true; kind: "static" | "video"; images: PreparedMediaImage[] }
	| { ok: false; outcome: string };
export interface MediaDownloadApi {
	getFile(fileId: string, signal?: AbortSignal): Promise<{ file_path?: string }>;
	downloadFile(filePath: string, signal?: AbortSignal): Promise<Uint8Array>;
}
export type VisionModelRuntime = Pick<ModelRuntime, "getModel" | "completeSimple">;
export type VisionMediaConfig = { mode: "off" | "hybrid"; maxPerTurn: number; concurrency?: number };
type PrepareOk = Extract<PrepareMediaResult, { ok: true }>;

const exec = promisify(execFile);
let sharedImages: ReturnType<typeof createNodePiImages> | undefined;
const getImages = () => {
	sharedImages ??= createNodePiImages();
	return sharedImages;
};

export const parseMedia = (raw: string | null | undefined): MediaRef | null => {
	try {
		return raw ? (JSON.parse(raw) as MediaRef) : null;
	} catch {
		return null;
	}
};
export const readVisionText = (raw: string | null | undefined): string => {
	try {
		return raw ? ((JSON.parse(raw) as { text?: string | null }).text ?? "").trim() : "";
	} catch {
		return "";
	}
};
export const isVideoMedia = (kind: string | undefined, mime?: string | null): boolean =>
	kind === "video" ||
	kind === "video_note" ||
	kind === "animation" ||
	(kind === "document" && Boolean(mime?.startsWith("video/"))) ||
	(kind === "sticker" && mime === "video/webm");
export const isStaticImageMedia = (kind: string | undefined, mime?: string | null): boolean =>
	kind === "photo" || (kind === "sticker" && mime !== "application/x-tgsticker" && mime !== "video/webm");
export const isVisionMedia = (kind: string | undefined, mime?: string | null): boolean =>
	isStaticImageMedia(kind, mime) || isVideoMedia(kind, mime);

const which = (cmd: string) =>
	(process.env.PATH ?? "/usr/bin:/bin")
		.split(delimiter)
		.map((d) => join(d, cmd))
		.find((p) => {
			try {
				accessSync(p, constants.X_OK);
				return true;
			} catch {
				return false;
			}
		});
export const inspectVideoTranscoder = (): boolean => Boolean(which("ffmpeg") && which("ffprobe"));
export const sampleVideoFrameFractions = (count = VIDEO_FRAME_MAX): number[] =>
	count <= 0 ? [] : count === 1 ? [0.5] : count === 2 ? [1 / 3, 2 / 3] : [0.2, 0.5, 0.8];

function sniffVideoFormat(b: Uint8Array) {
	if (b.byteLength < 12) return null;
	const h = Buffer.from(b.buffer, b.byteOffset, 12).toString("latin1");
	if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "matroska";
	if (/^(ftyp|moov|mdat|wide|free|skip)$/.test(h.slice(4, 8))) return "mov";
	if (h.startsWith("RIFF") && h.slice(8, 12) === "AVI ") return "avi";
	if (h.startsWith("GIF87a") || h.startsWith("GIF89a")) return "gif";
	if (h.startsWith("OggS")) return "ogg";
	return h.startsWith("FLV\x01") ? "flv" : null;
}

const parseHms = (v: unknown) => {
	const m = typeof v === "string" ? /^(\d+):(\d+):(\d+(?:\.\d+)?)$/.exec(v.trim()) : null;
	return m ? +m[1]! * 3600 + +m[2]! * 60 + +m[3]! : Number.NaN;
};
const runCmd = async (cmd: string, args: string[], signal?: AbortSignal) =>
	(
		await exec(cmd, args, {
			timeout: FFMPEG_TIMEOUT_MS,
			killSignal: "SIGKILL",
			maxBuffer: 1 << 20,
			encoding: "utf8",
			signal,
		})
	).stdout;

export async function extractVideoFrames(
	bytes: Uint8Array,
	signal?: AbortSignal,
): Promise<
	| { ok: true; frames: { bytes: Uint8Array; mimeType: "image/jpeg"; position: number }[] }
	| { ok: false; outcome: string }
> {
	if (signal?.aborted) return { ok: false, outcome: "aborted" };
	if (!bytes.byteLength) return { ok: false, outcome: "empty_file" };
	if (bytes.byteLength > MEDIA_MAX_BYTES) return { ok: false, outcome: "download_oversize" };
	const [ffmpeg, ffprobe] = [which("ffmpeg"), which("ffprobe")];
	if (!ffmpeg || !ffprobe) return { ok: false, outcome: "video_transcoder_unavailable" };
	const fmt = sniffVideoFormat(bytes);
	if (!fmt) return { ok: false, outcome: "unsupported_format" };
	const sandbox = ["-protocol_whitelist", "file", "-f", fmt, ...(fmt === "mov" ? ["-enable_drefs", "0"] : [])];
	const dir = mkdtempSync(join(tmpdir(), "pi-tg-video-"));
	try {
		const source = join(dir, "source.bin");
		writeFileSync(source, bytes, { mode: 0o600 });
		let dur = 0;
		try {
			const args = [
				..."-v error".split(" "),
				...sandbox,
				..."-select_streams v:0 -show_entries format=duration:stream=duration:stream_tags=duration -of json".split(" "),
				source,
			];
			const p = JSON.parse(await runCmd(ffprobe, args, signal)) as {
				format?: { duration?: string };
				streams?: { duration?: string; tags?: Record<string, string> }[];
			};
			const tags = p.streams?.[0]?.tags;
			dur =
				[Number(p.streams?.[0]?.duration), Number(p.format?.duration), parseHms(tags?.DURATION ?? tags?.duration)].find(
					(n) => Number.isFinite(n) && n > 0,
				) ?? 0;
			if (!dur && fmt !== "gif") return { ok: false, outcome: "video_probe_failed" };
		} catch {
			return { ok: false, outcome: signal?.aborted ? "aborted" : "video_probe_failed" };
		}
		const fractions = dur ? sampleVideoFrameFractions(dur < 1 ? 1 : dur < 3 ? 2 : VIDEO_FRAME_MAX) : [0.5];
		const frames: { bytes: Uint8Array; mimeType: "image/jpeg"; position: number }[] = [];
		for (const [i, position] of fractions.entries()) {
			if (signal?.aborted) return { ok: false, outcome: "aborted" };
			const out = join(dir, `frame-${i}.jpg`);
			try {
				const args = [
					..."-nostdin -hide_banner -loglevel error".split(" "),
					...sandbox,
					"-ss",
					(dur * position).toFixed(3),
					"-i",
					source,
					..."-map 0:v:0 -frames:v 1 -vf scale=1024:1024:force_original_aspect_ratio=decrease -q:v 3 -y".split(" "),
					out,
				];
				await runCmd(ffmpeg, args, signal);
				const fb = readFileSync(out);
				if (!fb.byteLength || fb.byteLength > MEDIA_MAX_BYTES) return { ok: false, outcome: "video_no_frames" };
				frames.push({ bytes: fb, mimeType: "image/jpeg", position });
			} catch {
				return { ok: false, outcome: signal?.aborted ? "aborted" : "video_frame_extraction_failed" };
			}
		}
		return frames.length ? { ok: true, frames } : { ok: false, outcome: "video_no_frames" };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function dedupe<T>(map: Map<string, Promise<T>>, key: string, work: () => Promise<T>): Promise<T> {
	let p = map.get(key);
	if (!p) {
		p = work().finally(() => {
			if (map.get(key) === p) map.delete(key);
		});
		map.set(key, p);
	}
	return p;
}

async function raceTimeout<T>(promise: Promise<T>, waitMs?: number): Promise<T | null> {
	if (waitMs == null) return promise;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<null>((r) => {
				timer = setTimeout(() => r(null), waitMs);
				timer.unref();
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

function createPool(limit: number) {
	let active = 0;
	const queue: Array<() => void> = [];
	const drain = () => {
		while (active < limit && queue.length) queue.shift()!();
	};
	return <T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
		if (signal?.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
		return new Promise<T>((resolve, reject) => {
			const onAbort = () => {
				const i = queue.indexOf(run);
				if (i >= 0) {
					queue.splice(i, 1);
					reject(new DOMException("Aborted", "AbortError"));
				}
			};
			const run = () => {
				signal?.removeEventListener("abort", onAbort);
				if (signal?.aborted) {
					reject(new DOMException("Aborted", "AbortError"));
					drain();
					return;
				}
				active++;
				void fn()
					.then(resolve, reject)
					.finally(() => {
						active--;
						drain();
					});
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			queue.push(run);
			drain();
		});
	};
}

const resolveMime = (remotePath: string, kind: string, dbMime?: string | null) => {
	const ext = extname(remotePath).slice(1).toLowerCase();
	return ext
		? (MIMES[ext] ?? null)
		: dbMime && SUPPORTED_MIMES.has(dbMime)
			? dbMime
			: kind === "photo"
				? "image/jpeg"
				: null;
};

export class VisionService {
	readonly videoTranscoder: boolean;
	private readonly ac = new AbortController();
	private readonly visionPool: ReturnType<typeof createPool>;
	private readonly ffmpegPool: ReturnType<typeof createPool>;
	private readonly inFlightPrepare = new Map<string, Promise<PrepareMediaResult>>();
	private readonly inFlightVision = new Map<string, Promise<string | null>>();
	private readonly recentPrepared = new Map<string, { at: number; res: PrepareOk }>();
	private readonly hybrid: boolean;

	constructor(
		private readonly db: Database,
		private readonly api: MediaDownloadApi,
		private readonly getModels: () => VisionModelRuntime,
		private readonly getBot: () => Pick<BotConfig, "provider" | "model">,
		media: VisionMediaConfig,
		options: { videoTranscoder?: boolean } = {},
	) {
		this.hybrid = media.mode === "hybrid";
		const n = Math.max(1, Math.min(16, Math.trunc(media.concurrency ?? 2)));
		this.visionPool = createPool(n);
		this.ffmpegPool = createPool(n);
		this.videoTranscoder = options.videoTranscoder ?? inspectVideoTranscoder();
	}

	warnIfNoVideoTranscoder(): void {
		if (this.hybrid && !this.videoTranscoder) log.warn("media", "video_transcoder_unavailable");
	}
	private mediaRow(id: string) {
		return this.db.prepare("SELECT kind, mime, vision FROM media WHERE file_unique_id = ?").get(id) as
			| { kind: string; mime: string | null; vision: string | null }
			| undefined;
	}
	private fileIdFor(id: string, fallback?: string): string | null {
		const r = this.db
			.prepare("SELECT file_id FROM media_file_ids WHERE file_unique_id = ? ORDER BY rowid DESC LIMIT 1")
			.get(id) as { file_id: string } | undefined;
		return r?.file_id ?? fallback ?? null;
	}
	private getRecent(key: string): PrepareOk | null {
		const hit = this.recentPrepared.get(key);
		if (!hit) return null;
		if (Date.now() - hit.at <= RECENT_TTL_MS) return hit.res;
		this.recentPrepared.delete(key);
		return null;
	}
	peekPrepared(ref: MediaRef): PrepareOk | null {
		const key = ref.file_unique_id ?? ref.file_id ?? "";
		return key ? this.getRecent(key) : null;
	}
	prepareImages(ref: MediaRef, waitMs?: number): Promise<PrepareMediaResult | null> {
		if (this.ac.signal.aborted) return Promise.resolve({ ok: false, outcome: "aborted" });
		const key = ref.file_unique_id ?? ref.file_id ?? "";
		if (!key) return Promise.resolve({ ok: false, outcome: "media_unavailable" });
		const cached = this.getRecent(key);
		if (cached) return Promise.resolve(cached);
		return raceTimeout(
			dedupe(this.inFlightPrepare, key, () => this.prepareUncached(ref, key)),
			waitMs,
		);
	}

	private async prepareUncached(ref: MediaRef, key: string): Promise<PrepareMediaResult> {
		if (this.ac.signal.aborted) return { ok: false, outcome: "aborted" };
		const row = ref.file_unique_id ? this.mediaRow(ref.file_unique_id) : undefined;
		const [kind, mime] = [row?.kind ?? ref.kind, row?.mime ?? ref.mime];
		if (!kind || !isVisionMedia(kind, mime)) return { ok: false, outcome: "media_unavailable" };
		const video = isVideoMedia(kind, mime);
		if (video && !this.videoTranscoder) return { ok: false, outcome: "video_transcoder_unavailable" };
		if ((ref.file_size ?? 0) > MEDIA_MAX_BYTES) return { ok: false, outcome: "download_oversize" };
		const fileId = ref.file_unique_id ? this.fileIdFor(ref.file_unique_id, ref.file_id) : (ref.file_id ?? null);
		if (!fileId) return { ok: false, outcome: "file_id_unavailable" };
		const dlSignal = AbortSignal.any([this.ac.signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]);
		let remotePath: string | undefined;
		try {
			remotePath = (await this.api.getFile(fileId, dlSignal)).file_path;
		} catch {
			return { ok: false, outcome: this.ac.signal.aborted ? "aborted" : "telegram_file_unavailable" };
		}
		if (!remotePath) return { ok: false, outcome: "telegram_file_unavailable" };
		const mimeType = resolveMime(remotePath, kind, mime);
		if (!mimeType) return { ok: false, outcome: "unsupported_format" };
		let bytes: Uint8Array;
		try {
			bytes = await this.api.downloadFile(remotePath, dlSignal);
		} catch {
			return { ok: false, outcome: this.ac.signal.aborted ? "aborted" : "telegram_download_failed" };
		}
		if (this.ac.signal.aborted) return { ok: false, outcome: "aborted" };
		if (!bytes.byteLength) return { ok: false, outcome: "empty_file" };
		if (bytes.byteLength > MEDIA_MAX_BYTES) return { ok: false, outcome: "download_oversize" };
		let sources: { bytes: Uint8Array; mimeType: string; position?: number }[] = [{ bytes, mimeType }];
		if (video) {
			try {
				const res = await this.ffmpegPool(() => extractVideoFrames(bytes, this.ac.signal), this.ac.signal);
				if (!res.ok) return res;
				sources = res.frames;
			} catch {
				return { ok: false, outcome: "aborted" };
			}
		}
		const processor = await getImages();
		const images: PreparedMediaImage[] = [];
		for (const src of sources) {
			if (this.ac.signal.aborted) return { ok: false, outcome: "aborted" };
			const p = await processor
				.prepare(Uint8Array.from(src.bytes), src.mimeType, MEDIA_IMAGE_RESIZE)
				.catch(() => undefined);
			if (!p) return { ok: false, outcome: "conversion_failed" };
			images.push({ image: { type: "image", data: p.data, mimeType: p.mimeType }, position: src.position });
		}
		const result: PrepareOk = { ok: true, kind: video ? "video" : "static", images };
		if (!this.ac.signal.aborted) {
			this.recentPrepared.delete(key);
			this.recentPrepared.set(key, { at: Date.now(), res: result });
			while (this.recentPrepared.size > RECENT_MAX)
				this.recentPrepared.delete(this.recentPrepared.keys().next().value!);
		}
		return result;
	}

	private async describe(kind: VisionKind, images: readonly PreparedMediaImage[], videoSticker: boolean) {
		const bot = this.getBot();
		const modelId = `${bot.provider}/${bot.model}`;
		const models = this.getModels();
		const model = models.getModel(bot.provider, bot.model);
		if (!model || !model.input.includes("image"))
			return { text: null, outcome: "image_input_unsupported", model: modelId };
		const effort = clampThinkingLevel(model, "off");
		const prompt = PROMPTS[kind === "video" ? (videoSticker ? "videoSticker" : "video") : kind];
		const content: (ImageContent | TextContent)[] = [{ type: "text", text: prompt }];
		for (const [i, img] of images.entries()) {
			if (kind === "video")
				content.push({
					type: "text",
					text: `Frame ${i + 1}/${images.length} · ${Math.round((img.position ?? 0) * 100)}%`,
				});
			content.push(img.image);
		}
		const timeout = AbortSignal.timeout(VISION_TIMEOUT_MS);
		const signal = AbortSignal.any([this.ac.signal, timeout]);
		try {
			const msg = await awaitWithContext(
				models.completeSimple(
					model,
					{ messages: [{ role: "user", content, timestamp: Date.now() }] },
					{
						cacheRetention: "none",
						maxTokens: effort === "off" ? VISION_MAX_OUTPUT_TOKENS : Math.min(model.maxTokens, 1024),
						maxRetries: 0,
						reasoning: effort === "off" ? undefined : effort,
						timeoutMs: VISION_TIMEOUT_MS,
						signal,
					},
				),
				withAbortSignal(signal, BACKGROUND_CONTEXT),
			);
			if (msg.stopReason === "error" || msg.stopReason === "aborted") {
				if (!this.ac.signal.aborted)
					log.warn("media", "vision_failed", { category: timeout.aborted ? "timeout" : "error" });
				return {
					text: null,
					outcome: timeout.aborted ? "provider_timeout" : "provider_request_failed",
					model: modelId,
				};
			}
			const text = contentText(msg.content).trim() || null;
			return { text, outcome: text ? "ok" : "empty_response", model: modelId };
		} catch (err) {
			if (!this.ac.signal.aborted) log.warn("media", "vision_failed", { category: errorCategory(err) });
			const outcome = this.ac.signal.aborted
				? "provider_aborted"
				: timeout.aborted
					? "provider_timeout"
					: "provider_request_failed";
			return { text: null, outcome, model: modelId };
		}
	}

	ensureVision(ref: MediaRef, waitMs?: number): Promise<string | null> {
		if (!this.hybrid || this.ac.signal.aborted || !ref.file_unique_id) return Promise.resolve(null);
		const id = ref.file_unique_id;
		const work = dedupe(this.inFlightVision, id, async () => {
			if (this.ac.signal.aborted) return null;
			const row = this.mediaRow(id);
			const [mKind, mMime] = [row?.kind ?? ref.kind, row?.mime ?? ref.mime];
			if (!mKind || !isVisionMedia(mKind, mMime)) return null;
			if (row?.vision) return readVisionText(row.vision) || null;
			if (isVideoMedia(mKind, mMime) && !this.videoTranscoder) return null;
			const kind: VisionKind = isVideoMedia(mKind, mMime) ? "video" : mKind === "sticker" ? "sticker" : "photo";
			try {
				return await this.visionPool(async () => {
					if (this.ac.signal.aborted) return null;
					const latest = this.mediaRow(id);
					if (latest?.vision) return readVisionText(latest.vision) || null;
					const prep = await this.prepareImages(ref);
					if (this.ac.signal.aborted) return null;
					const bot = this.getBot();
					const res = prep?.ok
						? await this.describe(kind, prep.images, kind === "video" && mKind === "sticker")
						: {
								text: null,
								outcome: !prep || prep.outcome === "aborted" ? "media_download_aborted" : prep.outcome,
								model: `${bot.provider}/${bot.model}`,
							};
					if (!this.ac.signal.aborted && (res.text || res.outcome === "unsupported_format")) {
						const rec: VisionRecord = { model: res.model, kind, text: res.text, outcome: res.outcome, at: Date.now() };
						this.db
							.prepare(
								"INSERT INTO media (file_unique_id, kind, mime, vision) VALUES (?, ?, ?, ?) ON CONFLICT(file_unique_id) DO UPDATE SET vision = excluded.vision",
							)
							.run(id, mKind, mMime ?? null, JSON.stringify(rec));
					}
					return res.text;
				}, this.ac.signal);
			} catch {
				return null;
			}
		});
		return raceTimeout(work, waitMs);
	}

	enqueue(ref: MediaRef): void {
		const id = ref.file_unique_id;
		if (
			!this.hybrid ||
			this.ac.signal.aborted ||
			!id ||
			this.inFlightVision.has(id) ||
			this.inFlightVision.size >= MAX_BG_PENDING
		)
			return;
		const row = this.mediaRow(id);
		if (row?.vision) return;
		const [kind, mime] = [row?.kind ?? ref.kind, row?.mime ?? ref.mime];
		if (!kind || !isVisionMedia(kind, mime) || (isVideoMedia(kind, mime) && !this.videoTranscoder)) return;
		void this.ensureVision(ref).catch(() => {});
	}

	async stop(): Promise<void> {
		this.ac.abort();
		this.recentPrepared.clear();
		while (this.inFlightVision.size || this.inFlightPrepare.size) {
			await Promise.allSettled([...this.inFlightVision.values(), ...this.inFlightPrepare.values()]);
		}
	}
}
