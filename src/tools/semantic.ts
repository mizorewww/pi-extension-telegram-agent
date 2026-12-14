// Semantic recall over the group archive. Consecutive messages are cut into closed conversation
// windows (deterministic, no LLM), embedded once through the configured Pi provider's OpenAI-compatible
// `/embeddings` endpoint, and ranked in memory by cosine similarity. Only window text leaves the host;
// logs carry counts and categories, never content.

import { setImmediate, setTimeout as sleep } from "node:timers/promises";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { SemanticConfig } from "../config.ts";
import { createHash } from "node:crypto";
import { transaction, type Database } from "../db/db.ts";
import { errorCategory, log } from "../observability/log.ts";

/** A window closes after this much silence; open windows are not indexed yet. */
export const WINDOW_GAP_SEC = 30 * 60;
// Measured on the production archive: 800-char windows (~20 messages) ranked better than 1500 or 3000.
const WINDOW_MAX_CHARS = 800;
const WINDOW_MAX_MESSAGES = 40;
const LINE_MAX_CHARS = 500;
const BATCH_SIZE = 100;
const DEFAULT_RETRY_MS = 60_000;
const SCAN_PAGE = 2_000;
const INDEX_INTERVAL_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 60_000;

export type SemanticFailureCategory =
	| "timeout"
	| "network"
	| "auth_unavailable"
	| "http_400"
	| "http_401"
	| "http_403"
	| "http_429"
	| "http_4xx"
	| "http_5xx"
	| "invalid_response";

export class SemanticError extends Error {
	constructor(
		readonly category: SemanticFailureCategory,
		/** Server-requested wait on 429. */
		readonly retryAfterMs?: number,
	) {
		// Surfaces as the tool error the model reads; it carries no request content.
		super(`semantic search unavailable (${category}); retry later or use text_contains`);
		this.name = "SemanticError";
	}
}

export interface ConversationWindow {
	firstId: number;
	lastId: number;
	text: string;
}

export interface SemanticMatch {
	firstId: number;
	lastId: number;
	score: number;
}

export interface EmbeddingEndpoint {
	url: string;
	apiKey?: string;
	headers?: Record<string, string>;
}

/** Slice at a UTF-16 code-unit limit without splitting surrogate pairs or leaving lone surrogates. */
export function truncateWellFormed(value: string, maxUnits: number): string {
	if (value.length <= maxUnits) return value.toWellFormed();
	let end = maxUnits;
	if (end > 0) {
		const code = value.charCodeAt(end - 1);
		if (code >= 0xd800 && code <= 0xdbff) end--;
	}
	return value.slice(0, end).toWellFormed();
}

export function semanticIndexKey(config: SemanticConfig): string {
	const suffix = config.queryPrefix
		? `:${createHash("sha256").update(config.queryPrefix).digest("hex").slice(0, 12)}`
		: "";
	return `${config.provider}/${config.model}:${config.dimensions}${suffix}`;
}

export async function resolveEmbeddingEndpoint(
	runtime: Pick<ModelRuntime, "getProvider" | "getAuth">,
	providerId: string,
): Promise<EmbeddingEndpoint> {
	const provider = runtime.getProvider(providerId);
	const resolved = await runtime.getAuth(providerId);
	const baseUrl = (resolved?.auth.baseUrl ?? provider?.baseUrl ?? "").replace(/\/+$/, "");
	if (!baseUrl) throw new SemanticError("auth_unavailable");
	const headers: Record<string, string> = {};
	for (const source of [provider?.headers, resolved?.auth.headers]) {
		if (!source) continue;
		for (const [key, value] of Object.entries(source)) {
			if (value == null) delete headers[key.toLowerCase()];
			else headers[key.toLowerCase()] = value;
		}
	}
	const apiKey = resolved?.auth.apiKey;
	if (!apiKey && !headers.authorization) throw new SemanticError("auth_unavailable");
	return { url: `${baseUrl}/embeddings`, apiKey, headers };
}

interface ScanRow {
	message_id: number;
	date: number;
	display_name: string | null;
	username: string | null;
	sender_id: number | null;
	text: string | null;
	media_kind: string | null;
	vision: string | null;
}

function line(row: ScanRow): string | null {
	const parts: string[] = [];
	const body = row.text?.replace(/\s+/g, " ").trim();
	if (row.media_kind) {
		let description: string | null = null;
		if (row.vision) {
			const parsed = JSON.parse(row.vision) as { text?: unknown };
			description = typeof parsed.text === "string" ? parsed.text.replace(/\s+/g, " ").trim() : null;
		}
		parts.push(description ? `[${row.media_kind}: ${description}]` : `[${row.media_kind}]`);
	}
	if (body) parts.push(body);
	if (parts.length === 0) return null;
	const name = row.display_name ?? (row.username ? `@${row.username}` : String(row.sender_id ?? "?"));
	return truncateWellFormed(`${name}: ${parts.join(" ")}`, LINE_MAX_CHARS);
}

interface OpenWindow {
	firstId: number;
	lastId: number;
	lastDate: number;
	count: number;
	chars: number;
	lines: string[];
}

/**
 * Closed windows after `afterId`, in id order. A window ends at a silence longer than
 * WINDOW_GAP_SEC or at the size caps; the trailing window stays open until `now` passes its gap.
 */
export function closedWindows(
	db: Database,
	chatId: number,
	afterId: number,
	now: number,
	max: number,
): ConversationWindow[] {
	const select = db.prepare(
		`SELECT m.message_id, m.date, m.display_name, m.username, m.sender_id, COALESCE(m.text, m.caption) AS text,
		        json_extract(m.media, '$.kind') AS media_kind, md.vision
		 FROM messages m
		 LEFT JOIN telegram_control_messages c ON c.chat_id = m.chat_id AND c.message_id = m.message_id
		 LEFT JOIN media md ON m.media IS NOT NULL
		      AND md.file_unique_id = CAST(json_extract(m.media, '$.file_unique_id') AS TEXT)
		 WHERE m.chat_id = ? AND m.message_id > ? AND c.message_id IS NULL
		 ORDER BY m.message_id LIMIT ?`,
	);
	const out: ConversationWindow[] = [];
	let open: OpenWindow | null = null;
	// Windows without any text (e.g. only service messages) carry nothing to embed.
	const close = (window: OpenWindow) => {
		if (window.lines.length > 0)
			out.push({ firstId: window.firstId, lastId: window.lastId, text: window.lines.join("\n") });
	};
	let cursor = afterId;
	while (true) {
		const rows = select.all(chatId, cursor, SCAN_PAGE) as unknown as ScanRow[];
		for (const row of rows) {
			const text = line(row);
			if (
				open &&
				(row.date - open.lastDate > WINDOW_GAP_SEC ||
					open.count >= WINDOW_MAX_MESSAGES ||
					open.chars + (text?.length ?? 0) > WINDOW_MAX_CHARS)
			) {
				close(open);
				open = null;
				if (out.length >= max) return out;
			}
			open ??= { firstId: row.message_id, lastId: row.message_id, lastDate: row.date, count: 0, chars: 0, lines: [] };
			open.lastId = row.message_id;
			open.lastDate = row.date;
			open.count++;
			if (text) {
				open.lines.push(text);
				open.chars += text.length + 1;
			}
		}
		if (rows.length < SCAN_PAGE) break;
		cursor = rows.at(-1)!.message_id;
	}
	if (open && now - open.lastDate > WINDOW_GAP_SEC) close(open);
	return out;
}

export async function embedTexts(
	endpoint: EmbeddingEndpoint,
	config: Pick<SemanticConfig, "model" | "dimensions" | "queryPrefix">,
	texts: string[],
	task: "document" | "query",
	signal?: AbortSignal,
): Promise<Float32Array[]> {
	const prefix = task === "query" ? config.queryPrefix : "";
	const input = texts.map((text) => (prefix + text).toWellFormed());
	const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	const headers: Record<string, string> = {
		...endpoint.headers,
		"content-type": "application/json",
		...(endpoint.apiKey && !endpoint.headers?.authorization ? { authorization: `Bearer ${endpoint.apiKey}` } : {}),
	};
	let response: Response;
	try {
		response = await fetch(endpoint.url, {
			method: "POST",
			headers,
			body: JSON.stringify({
				model: config.model,
				input,
				dimensions: config.dimensions,
				encoding_format: "float",
			}),
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
	} catch (error) {
		if (signal?.aborted) throw error;
		throw new SemanticError(timeout.aborted ? "timeout" : "network");
	}
	if (response.status === 429) {
		await response.body?.cancel();
		const seconds = Number.parseFloat(response.headers.get("retry-after") ?? "");
		throw new SemanticError("http_429", Number.isFinite(seconds) ? Math.ceil(seconds * 1000) : undefined);
	}
	if (!response.ok) {
		await response.body?.cancel();
		const code: SemanticFailureCategory =
			response.status === 400
				? "http_400"
				: response.status === 401
					? "http_401"
					: response.status === 403
						? "http_403"
						: response.status >= 500
							? "http_5xx"
							: "http_4xx";
		throw new SemanticError(code);
	}
	const body = (await response.json().catch(() => null)) as {
		data?: { index?: unknown; embedding?: unknown }[];
	} | null;
	const dims = config.dimensions;
	if (!Array.isArray(body?.data) || body.data.length !== texts.length) throw new SemanticError("invalid_response");
	const vectors: Float32Array[] = new Array(texts.length);
	for (const item of body.data) {
		const { index, embedding } = item ?? {};
		if (
			typeof index !== "number" ||
			!Number.isInteger(index) ||
			index < 0 ||
			index >= texts.length ||
			vectors[index] ||
			!Array.isArray(embedding) ||
			embedding.length < dims ||
			!embedding.every(Number.isFinite)
		)
			throw new SemanticError("invalid_response");
		const vector = Float32Array.from(embedding.slice(0, dims));
		if (!vector.every(Number.isFinite)) throw new SemanticError("invalid_response");
		vectors[index] = normalize(vector);
	}
	// Exactly N distinct integer indices in [0,N) cover every slot.
	return vectors;
}

function normalize(v: Float32Array): Float32Array {
	let sum = 0;
	for (const x of v) sum += x * x;
	const norm = Math.sqrt(sum) || 1;
	for (let i = 0; i < v.length; i++) v[i]! /= norm;
	return v;
}

/** In-memory copy of the window index; the indexer appends, queries scan it. */
export class SemanticIndex {
	private firstIds: number[] = [];
	private lastIds: number[] = [];
	// Grows by doubling so a full backfill does not copy the matrix once per batch.
	private vectors = new Float32Array(0);
	private loaded = false;
	private timer: NodeJS.Timeout | null = null;
	private running: Promise<void> | null = null;
	private readonly stopper = new AbortController();
	private readonly indexKey: string;

	constructor(
		private readonly db: Database,
		private readonly chatId: number,
		private readonly config: SemanticConfig,
		/** Resolved per request so rotated credentials or updated provider config in Pi apply immediately. */
		private readonly endpoint: () => Promise<EmbeddingEndpoint>,
	) {
		this.indexKey = semanticIndexKey(config);
	}

	start(): void {
		const tick = () => {
			this.running ??= this.indexPending()
				.catch((error: unknown) => {
					if (this.stopper.signal.aborted) return;
					log.warn("semantic_index", "index_failed", {
						category: error instanceof SemanticError ? error.category : errorCategory(error),
					});
				})
				.finally(() => {
					this.running = null;
				});
		};
		tick();
		this.timer = setInterval(tick, INDEX_INTERVAL_MS);
		this.timer.unref();
	}

	async stop(): Promise<void> {
		if (this.timer) clearInterval(this.timer);
		this.stopper.abort();
		await this.running;
	}

	/** Windows ranked by similarity; `candidate` restricts them to ranges holding matching messages. */
	async search(
		query: string,
		limit: number,
		candidate: ((firstId: number, lastId: number) => boolean) | null,
		signal?: AbortSignal,
	): Promise<SemanticMatch[]> {
		const [q] = await embedTexts(await this.endpoint(), this.config, [query], "query", signal);
		this.load();
		const dims = this.config.dimensions;
		const scored: SemanticMatch[] = [];
		for (let i = 0; i < this.firstIds.length; i++) {
			if (candidate && !candidate(this.firstIds[i]!, this.lastIds[i]!)) continue;
			let dot = 0;
			const base = i * dims;
			for (let d = 0; d < dims; d++) dot += q![d]! * this.vectors[base + d]!;
			scored.push({ firstId: this.firstIds[i]!, lastId: this.lastIds[i]!, score: dot });
		}
		return scored.sort((a, b) => b.score - a.score).slice(0, limit);
	}

	/** Newest message id the index covers; later messages are still in an open window. */
	indexedThrough(): number | null {
		this.load();
		return this.lastIds.at(-1) ?? null;
	}

	private load(): void {
		if (this.loaded) return;
		const dims = this.config.dimensions;
		const expectedBytes = dims * 4;
		// Any change to provider, model, dimensions or query prefix invalidates incomparable vectors.
		this.db
			.prepare("DELETE FROM message_chunks WHERE chat_id = ? AND (model != ? OR length(embedding) != ?)")
			.run(this.chatId, this.indexKey, expectedBytes);
		const { count } = this.db
			.prepare("SELECT COUNT(*) AS count FROM message_chunks WHERE chat_id = ?")
			.get(this.chatId) as { count: number };
		const vectors = new Float32Array(count * dims);
		const firstIds: number[] = [];
		const lastIds: number[] = [];
		const iter = this.db
			.prepare("SELECT first_id, last_id, embedding FROM message_chunks WHERE chat_id = ? ORDER BY first_id")
			.iterate(this.chatId) as IterableIterator<{ first_id: number; last_id: number; embedding: Uint8Array }>;
		let offset = 0;
		for (const row of iter) {
			if (row.embedding.byteLength !== expectedBytes) continue;
			const view = new Float32Array(row.embedding.buffer, row.embedding.byteOffset, dims);
			vectors.set(view, offset);
			firstIds.push(row.first_id);
			lastIds.push(row.last_id);
			offset += dims;
		}
		this.vectors = vectors;
		this.firstIds = firstIds;
		this.lastIds = lastIds;
		this.loaded = true;
	}

	private append(rows: { firstId: number; lastId: number; vector: Float32Array }[]): void {
		const dims = this.config.dimensions;
		const used = this.firstIds.length * dims;
		const needed = used + rows.length * dims;
		if (needed > this.vectors.length) {
			const next = new Float32Array(Math.max(needed, this.vectors.length * 2));
			next.set(this.vectors.subarray(0, used));
			this.vectors = next;
		}
		rows.forEach((row, i) => {
			this.vectors.set(row.vector, used + i * dims);
			this.firstIds.push(row.firstId);
			this.lastIds.push(row.lastId);
		});
	}

	private async indexPending(): Promise<void> {
		this.load();
		const insert = this.db.prepare(
			"INSERT INTO message_chunks (chat_id, first_id, last_id, model, embedding) VALUES (?, ?, ?, ?, ?)",
		);
		let total = 0;
		try {
			while (!this.stopper.signal.aborted) {
				const now = Math.floor(Date.now() / 1000);
				const windows = closedWindows(this.db, this.chatId, this.indexedThrough() ?? 0, now, BATCH_SIZE);
				if (windows.length === 0) break;
				const texts = windows.map((w) => w.text);
				let vectors: Float32Array[];
				try {
					vectors = await embedTexts(await this.endpoint(), this.config, texts, "document", this.stopper.signal);
				} catch (error) {
					if (!(error instanceof SemanticError && error.category === "http_429")) throw error;
					const wait = error.retryAfterMs ?? DEFAULT_RETRY_MS;
					log.info("semantic_index", "rate_limited", { retry_ms: wait });
					await sleep(wait, undefined, { signal: this.stopper.signal });
					continue;
				}
				transaction(this.db, () => {
					for (const [i, w] of windows.entries())
						insert.run(this.chatId, w.firstId, w.lastId, this.indexKey, new Uint8Array(vectors[i]!.buffer));
				});
				this.append(windows.map((w, i) => ({ firstId: w.firstId, lastId: w.lastId, vector: vectors[i]! })));
				total += windows.length;
				await setImmediate();
			}
		} finally {
			if (total > 0)
				log.info("semantic_index", "windows_indexed", { windows: total, indexed_windows: this.firstIds.length });
		}
	}
}
