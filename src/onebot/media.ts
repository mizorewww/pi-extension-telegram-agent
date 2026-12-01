// OneBot media download (DNS-pinned SSRF-safe) and optional local sticker_dir catalog sync.
import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { basename, extname, join, sep } from "node:path";
import { type Database, transaction } from "../db/db.ts";
import { assignStickerShortId, STICKER_CATALOG_MAX } from "../media/sticker-catalog.ts";
import { isPublicIpAddress, parsePublicHttpUrl } from "../net/public-url.ts";
import { log } from "../observability/log.ts";
import type { DownloadedMedia, MediaSource, StickerSource } from "../transport/types.ts";

const STICKER_PREFIX = "sticker:";
const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 20_000;
const STICKER_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const EXT_TO_MIME: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".mp4": "video/mp4",
	".webm": "video/webm",
};

export interface ResolvedAddress {
	address: string;
	family: 4 | 6;
}

export interface DownloadPublicMediaDeps {
	lookup?: (hostname: string) => Promise<ResolvedAddress[]>;
	request?: typeof pinnedHttpRequest;
}

function inferExtensionFromBytes(bytes: Uint8Array): { ext: string; mime: string } | null {
	if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
		return { ext: ".png", mime: "image/png" };
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
		return { ext: ".jpg", mime: "image/jpeg" };
	if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38)
		return { ext: ".gif", mime: "image/gif" };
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
		return { ext: ".webp", mime: "image/webp" };
	return null;
}

async function resolvePublicAddresses(
	hostname: string,
	lookupFn: (hostname: string) => Promise<ResolvedAddress[]>,
): Promise<ResolvedAddress> {
	const literalIp = isIP(hostname);
	if (literalIp === 4 || literalIp === 6) {
		if (!isPublicIpAddress(hostname)) {
			throw Object.assign(new Error("blocked non-public IP address"), { outcome: "media_unavailable" });
		}
		return { address: hostname, family: literalIp };
	}
	let addresses: ResolvedAddress[];
	try {
		addresses = await lookupFn(hostname);
	} catch (error) {
		throw Object.assign(new Error("DNS lookup failed"), { cause: error, outcome: "telegram_download_failed" });
	}
	if (!addresses.length) {
		throw Object.assign(new Error("DNS lookup returned no addresses"), { outcome: "media_unavailable" });
	}
	for (const entry of addresses) {
		if (!isPublicIpAddress(entry.address)) {
			throw Object.assign(new Error("DNS resolved to a non-public IP address"), { outcome: "media_unavailable" });
		}
	}
	return addresses[0]!;
}

interface PinnedResponse {
	statusCode: number;
	location?: string;
	contentType?: string;
	bytes?: Uint8Array;
}

function pinnedHttpRequest(
	url: URL,
	pinned: ResolvedAddress,
	maxBytes: number,
	signal: AbortSignal,
): Promise<PinnedResponse> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(signal.reason);
			return;
		}
		const isHttps = url.protocol === "https:";
		const port = url.port ? Number(url.port) : isHttps ? 443 : 80;
		const path = `${url.pathname}${url.search}`;
		const options = {
			host: pinned.address,
			family: pinned.family,
			port,
			path,
			method: "GET",
			headers: {
				Host: url.host,
			},
			...(isHttps ? { servername: url.hostname } : {}),
		};
		let settled = false;
		const finish = (fn: () => void) => {
			if (settled) return;
			settled = true;
			signal.removeEventListener("abort", onAbort);
			fn();
		};
		const req = (isHttps ? https.request : http.request)(options, (res) => {
			const statusCode = res.statusCode ?? 0;
			if (statusCode >= 300 && statusCode < 400) {
				const location = typeof res.headers.location === "string" ? res.headers.location : undefined;
				res.destroy();
				finish(() => resolve({ statusCode, location }));
				return;
			}
			if (statusCode < 200 || statusCode >= 300) {
				res.destroy();
				finish(() =>
					reject(Object.assign(new Error(`media HTTP ${statusCode}`), { outcome: "telegram_download_failed" })),
				);
				return;
			}
			const declared = Number(res.headers["content-length"] ?? "0");
			if (Number.isFinite(declared) && declared > maxBytes) {
				res.destroy();
				req.destroy();
				finish(() => reject(Object.assign(new Error("media exceeds maxBytes"), { outcome: "download_oversize" })));
				return;
			}
			const chunks: Buffer[] = [];
			let total = 0;
			res.on("data", (chunk: Buffer) => {
				total += chunk.byteLength;
				if (total > maxBytes) {
					res.destroy();
					req.destroy();
					finish(() => reject(Object.assign(new Error("media exceeds maxBytes"), { outcome: "download_oversize" })));
					return;
				}
				chunks.push(chunk);
			});
			res.on("end", () => {
				const contentType = typeof res.headers["content-type"] === "string" ? res.headers["content-type"] : undefined;
				finish(() => resolve({ statusCode, contentType, bytes: new Uint8Array(Buffer.concat(chunks, total)) }));
			});
			res.on("error", (error) => {
				finish(() =>
					reject(Object.assign(new Error("media stream error"), { cause: error, outcome: "telegram_download_failed" })),
				);
			});
		});
		const onAbort = () => {
			req.destroy();
			finish(() => reject(signal.reason));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		req.on("error", (error) => {
			finish(() =>
				reject(Object.assign(new Error("media request failed"), { cause: error, outcome: "telegram_download_failed" })),
			);
		});
		req.end();
	});
}

async function defaultLookup(hostname: string): Promise<ResolvedAddress[]> {
	const results = await dnsLookup(hostname, { all: true, verbatim: true });
	return results.map((entry) => ({
		address: entry.address,
		family: entry.family === 6 ? 6 : 4,
	}));
}

export async function downloadPublicMedia(
	rawUrl: string,
	maxBytes: number,
	signal?: AbortSignal,
	deps: DownloadPublicMediaDeps = {},
): Promise<DownloadedMedia> {
	let current = parsePublicHttpUrl(rawUrl);
	if (!current) {
		throw Object.assign(new Error("blocked non-public media URL"), { outcome: "media_unavailable" });
	}
	const lookupFn = deps.lookup ?? defaultLookup;
	const requestFn = deps.request ?? pinnedHttpRequest;
	const timeoutSignal = signal
		? AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)])
		: AbortSignal.timeout(FETCH_TIMEOUT_MS);

	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		const parsedUrl = new URL(current.url);
		const pinned = await resolvePublicAddresses(current.hostname, lookupFn);
		const response = await requestFn(parsedUrl, pinned, maxBytes, timeoutSignal);
		if (response.statusCode >= 300 && response.statusCode < 400) {
			if (!response.location || hop === MAX_REDIRECTS) {
				throw Object.assign(new Error("media redirect limit exceeded"), { outcome: "telegram_download_failed" });
			}
			const nextUrl = new URL(response.location, current.url).toString();
			const validated = parsePublicHttpUrl(nextUrl);
			if (!validated) {
				throw Object.assign(new Error("blocked non-public media redirect"), { outcome: "media_unavailable" });
			}
			current = validated;
			continue;
		}
		const bytes = response.bytes ?? new Uint8Array(0);
		const urlExt = extname(parsedUrl.pathname).toLowerCase();
		const sniffed = inferExtensionFromBytes(bytes);
		const headerMime = response.contentType?.split(";")[0]?.trim().toLowerCase();
		const extension = sniffed?.ext ?? (/^\.[a-z0-9]{1,8}$/.test(urlExt) ? urlExt : undefined);
		const mime = sniffed?.mime ?? (headerMime?.includes("/") ? headerMime : undefined);
		return { bytes, ...(extension ? { extension } : {}), ...(mime ? { mime } : {}) };
	}
	throw Object.assign(new Error("media redirect limit exceeded"), { outcome: "telegram_download_failed" });
}

export function createOneBotMediaSource(
	options: { stickerDir?: string; downloadUrl?: typeof downloadPublicMedia } = {},
): MediaSource {
	const fetcher = options.downloadUrl ?? downloadPublicMedia;
	return {
		async download({ fileId, maxBytes }, signal) {
			if (fileId.startsWith(STICKER_PREFIX)) {
				if (!options.stickerDir) {
					throw Object.assign(new Error("sticker_dir is not configured"), { outcome: "media_unavailable" });
				}
				const fileName = fileId.slice(STICKER_PREFIX.length);
				if (!fileName || basename(fileName) !== fileName || fileName.includes("\0")) {
					throw Object.assign(new Error("invalid sticker file name"), { outcome: "media_unavailable" });
				}
				const root = realpathSync(options.stickerDir);
				const resolved = realpathSync(join(root, fileName));
				if (!resolved.startsWith(root + sep)) {
					throw Object.assign(new Error("sticker path escaped sticker_dir"), { outcome: "media_unavailable" });
				}
				const stat = statSync(resolved);
				if (!stat.isFile() || stat.size > maxBytes) {
					throw Object.assign(new Error("sticker exceeds size limit"), { outcome: "download_oversize" });
				}
				const bytes = new Uint8Array(readFileSync(resolved));
				const ext = extname(resolved).toLowerCase();
				return {
					bytes,
					extension: ext || undefined,
					mime: EXT_TO_MIME[ext] ?? inferExtensionFromBytes(bytes)?.mime,
				};
			}
			if (/^https?:\/\//i.test(fileId)) {
				return await fetcher(fileId, maxBytes, signal);
			}
			throw Object.assign(new Error("OneBot media source unavailable"), { outcome: "media_unavailable" });
		},
	};
}

function loadStickerLabels(dir: string): Record<string, string> {
	for (const candidate of ["labels.json", "manifest.json"]) {
		const path = join(dir, candidate);
		if (!existsSync(path)) continue;
		try {
			const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
			const labels: Record<string, string> = {};
			for (const [key, value] of Object.entries(parsed)) {
				if (typeof value === "string" && value.trim()) labels[key] = value.trim().slice(0, 60);
			}
			return labels;
		} catch {
			return {};
		}
	}
	return {};
}

export function createOneBotStickerSource(options: { stickerDir?: string } = {}): StickerSource {
	return {
		async syncCatalog(db: Database, sets: readonly string[]) {
			const dir = options.stickerDir;
			if (!dir || !existsSync(dir)) return;
			const setName = sets[0] ?? "local";
			const labels = loadStickerLabels(dir);
			const files = readdirSync(dir)
				.filter((name) => STICKER_EXTS.has(extname(name).toLowerCase()))
				.sort()
				.slice(0, STICKER_CATALOG_MAX);
			let synced = 0;
			transaction(db, () => {
				for (const name of files) {
					const fullPath = join(dir, name);
					try {
						const stat = statSync(fullPath);
						if (!stat.isFile() || stat.size === 0) continue;
					} catch {
						continue;
					}
					const ext = extname(name).toLowerCase();
					const stem = basename(name, ext).replace(/[_-]+/g, " ").trim().slice(0, 60);
					const label = labels[name] ?? labels[stem] ?? stem;
					const fileUniqueId = `ob_stk_${createHash("sha256").update(name).digest("hex").slice(0, 24)}`;
					const fileId = `${STICKER_PREFIX}${name}`;
					const mime = EXT_TO_MIME[ext] ?? "image/png";
					db.prepare(
						`INSERT INTO media (file_unique_id, kind, mime, sticker_set, sticker_emoji)
						 VALUES (?, 'sticker', ?, ?, ?)
						 ON CONFLICT(file_unique_id) DO UPDATE SET
						   mime = excluded.mime,
						   sticker_set = excluded.sticker_set,
						   sticker_emoji = COALESCE(excluded.sticker_emoji, media.sticker_emoji)`,
					).run(fileUniqueId, mime, setName, label || null);
					db.prepare("INSERT OR IGNORE INTO media_file_ids (file_id, file_unique_id) VALUES (?, ?)").run(
						fileId,
						fileUniqueId,
					);
					assignStickerShortId(db, fileUniqueId);
					synced++;
				}
			});
			log.info("sticker_catalog", "onebot_catalog_ready", { synced });
		},
	};
}
