// Semantic recall over the group archive: closed conversation windows embedded via the configured
// Pi provider's OpenAI-compatible `/embeddings` endpoint and ranked by streaming SQLite vectors.

import { createHash } from "node:crypto";
import { setImmediate, setTimeout as sleep } from "node:timers/promises";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { truncateWellFormed } from "../agent/serialize.ts";
import type { SemanticConfig } from "../config.ts";
import { type Database, transaction } from "../db/db.ts";
import { errorCategory, log } from "../observability/log.ts";
import { type MessageQuery, MessageQueryError, queryMessages } from "./messages.ts";

const WINDOW_GAP_SEC = 30 * 60;
const WINDOW_MAX_CHARS = 800;
const WINDOW_MAX_MESSAGES = 40;
const LINE_MAX_CHARS = 500;
const BATCH_SIZE = 100;
const SCAN_PAGE = 1_000;
const FILTER_PAGE = 2_000;
const INDEX_INTERVAL_MS = 5 * 60_000;
const DEFAULT_RETRY_MS = 60_000;
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const SEMANTIC_MATCHES = 10;
const SEMANTIC_ONLY = new Set(["semantic", "limit"]);

class SemanticError extends Error {
	constructor(
		readonly category: string,
		readonly retryAfterMs?: number,
	) {
		super(`semantic search unavailable (${category}); retry later or use text_contains`);
		this.name = "SemanticError";
	}
}

export function semanticIndexKey(config: SemanticConfig): string {
	const suffix = config.queryPrefix
		? `:${createHash("sha256").update(config.queryPrefix).digest("hex").slice(0, 12)}`
		: "";
	return `${config.provider}/${config.model}:${config.dimensions}${suffix}`;
}

function parseRetryAfterMs(header: string | null): number | undefined {
	if (!header) return undefined;
	const sec = Number.parseFloat(header);
	if (Number.isFinite(sec) && sec >= 0) return Math.min(Math.ceil(sec * 1000), INDEX_INTERVAL_MS);
	const delta = Date.parse(header) - Date.now();
	return Number.isFinite(delta) && delta > 0 ? Math.min(Math.ceil(delta), INDEX_INTERVAL_MS) : undefined;
}

function normalize(v: Float32Array): Float32Array {
	let sum = 0;
	for (const x of v) sum += x * x;
	const norm = Math.sqrt(sum) || 1;
	for (let i = 0; i < v.length; i++) v[i]! /= norm;
	return v;
}

async function readJsonBounded(res: Response): Promise<unknown> {
	const declared = Number(res.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
		await res.body?.cancel();
		throw new SemanticError("invalid_response");
	}
	if (!res.body) return res.json();
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > MAX_RESPONSE_BYTES) {
				await reader.cancel();
				throw new SemanticError("invalid_response");
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function formatLine(row: ReturnType<typeof queryMessages>["rows"][number]): string | null {
	const parts: string[] = [];
	if (row.media) {
		const desc = row.media.description?.replace(/\s+/g, " ").trim();
		parts.push(desc ? `[${row.media.kind}: ${desc}]` : `[${row.media.kind}]`);
	}
	const body = row.text?.replace(/\s+/g, " ").trim();
	if (body) parts.push(body);
	if (parts.length === 0) return null;
	const name = row.sender.name ?? (row.sender.username ? `@${row.sender.username}` : String(row.sender.id ?? "?"));
	return truncateWellFormed(`${name}: ${parts.join(" ")}`, LINE_MAX_CHARS);
}

async function collectWindows(
	db: Database,
	chatId: number,
	afterId: number,
	now: number,
	max: number,
	signal: AbortSignal,
): Promise<{ firstId: number; lastId: number; text: string }[]> {
	const out: { firstId: number; lastId: number; text: string }[] = [];
	let open: {
		firstId: number;
		lastId: number;
		lastDate: number;
		count: number;
		chars: number;
		lines: string[];
	} | null = null;
	const close = () => {
		if (open && open.lines.length > 0)
			out.push({ firstId: open.firstId, lastId: open.lastId, text: open.lines.join("\n") });
		open = null;
	};
	let cursor = afterId;
	while (!signal.aborted) {
		const page = queryMessages(db, chatId, { after_id: cursor, order: "asc", limit: SCAN_PAGE });
		for (const row of page.rows) {
			const line = formatLine(row);
			if (
				open &&
				(row.ts - open.lastDate > WINDOW_GAP_SEC ||
					open.count >= WINDOW_MAX_MESSAGES ||
					open.chars + (line?.length ?? 0) > WINDOW_MAX_CHARS)
			) {
				close();
				if (out.length >= max) return out;
			}
			open ??= { firstId: row.id, lastId: row.id, lastDate: row.ts, count: 0, chars: 0, lines: [] };
			open.lastId = row.id;
			open.lastDate = row.ts;
			open.count++;
			if (line) {
				open.lines.push(line);
				open.chars += line.length + 1;
			}
		}
		if (page.next_after_id === null) break;
		cursor = page.next_after_id;
		await setImmediate();
	}
	if (signal.aborted) return [];
	if (open && now - open.lastDate > WINDOW_GAP_SEC) close();
	return out;
}

export class SemanticIndex {
	private timer: ReturnType<typeof setInterval> | null = null;
	private running: Promise<void> | null = null;
	private readonly stopper = new AbortController();
	private readonly indexKey: string;

	constructor(
		private readonly db: Database,
		private readonly chatId: number,
		private readonly config: SemanticConfig,
		private readonly getRuntime: () => ModelRuntime,
	) {
		this.indexKey = semanticIndexKey(config);
	}

	start(): void {
		if (this.timer || this.stopper.signal.aborted) return;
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
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
		this.stopper.abort();
		await this.running;
	}

	indexedThrough(): number | null {
		const row = this.db
			.prepare(
				"SELECT MAX(last_id) AS last_id FROM message_chunks WHERE chat_id = ? AND model = ? AND length(embedding) = ?",
			)
			.get(this.chatId, this.indexKey, this.config.dimensions * 4) as { last_id: number | null } | undefined;
		return row?.last_id ?? null;
	}

	async search(
		query: string,
		limit: number,
		candidate: ((firstId: number, lastId: number) => boolean) | null,
		signal?: AbortSignal,
	): Promise<{ firstId: number; lastId: number; score: number }[]> {
		signal?.throwIfAborted();
		const [q] = await this.embed([query], "query", signal);
		const dims = this.config.dimensions;
		const expectedBytes = dims * 4;
		const iter = this.db
			.prepare(
				"SELECT first_id, last_id, embedding FROM message_chunks WHERE chat_id = ? AND model = ? AND length(embedding) = ? ORDER BY first_id",
			)
			.iterate(this.chatId, this.indexKey, expectedBytes) as IterableIterator<{
			first_id: number;
			last_id: number;
			embedding: Uint8Array;
		}>;
		const top: { firstId: number; lastId: number; score: number }[] = [];
		let seen = 0;
		for (const row of iter) {
			if ((++seen & 511) === 0) {
				await setImmediate();
				signal?.throwIfAborted();
			}
			if (candidate && !candidate(row.first_id, row.last_id)) continue;
			const emb = row.embedding;
			const v =
				emb.byteOffset % 4 === 0
					? new Float32Array(emb.buffer, emb.byteOffset, dims)
					: new Float32Array(emb.slice().buffer, 0, dims);
			let score = 0;
			for (let d = 0; d < dims; d++) score += q![d]! * v[d]!;
			if (top.length < limit || (limit > 0 && score > top.at(-1)!.score)) {
				let i = top.length;
				while (i > 0 && top[i - 1]!.score < score) i--;
				top.splice(i, 0, { firstId: row.first_id, lastId: row.last_id, score });
				if (top.length > limit) top.pop();
			}
		}
		return top;
	}

	private async resolveEndpoint(signal?: AbortSignal): Promise<{ url: string; headers: Record<string, string> }> {
		signal?.throwIfAborted();
		const runtime = this.getRuntime();
		const provider = runtime.getProvider(this.config.provider);
		let resolved: Awaited<ReturnType<ModelRuntime["getAuth"]>>;
		try {
			resolved = await runtime.getAuth(this.config.provider, signal ? { signal } : undefined);
		} catch (error) {
			if (signal?.aborted) throw error;
			throw new SemanticError("auth_unavailable");
		}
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
		if (apiKey && !headers.authorization) headers.authorization = `Bearer ${apiKey}`;
		headers["content-type"] = "application/json";
		return { url: `${baseUrl}/embeddings`, headers };
	}

	private async embed(texts: string[], task: "document" | "query", signal?: AbortSignal): Promise<Float32Array[]> {
		signal?.throwIfAborted();
		const { url, headers } = await this.resolveEndpoint(signal);
		const prefix = task === "query" ? this.config.queryPrefix : "";
		const input = texts.map((text) => (prefix + text).toWellFormed());
		const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
		let res: Response;
		try {
			res = await fetch(url, {
				method: "POST",
				headers,
				body: JSON.stringify({
					model: this.config.model,
					input,
					dimensions: this.config.dimensions,
					encoding_format: "float",
				}),
				redirect: "error",
				signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
			});
		} catch (error) {
			if (signal?.aborted) throw error;
			throw new SemanticError(timeout.aborted ? "timeout" : "network");
		}
		if (res.status === 429) {
			await res.body?.cancel();
			throw new SemanticError("http_429", parseRetryAfterMs(res.headers.get("retry-after")));
		}
		if (!res.ok) {
			await res.body?.cancel();
			const code =
				res.status === 400
					? "http_400"
					: res.status === 401
						? "http_401"
						: res.status === 403
							? "http_403"
							: res.status >= 500
								? "http_5xx"
								: "http_4xx";
			throw new SemanticError(code);
		}
		let body: unknown;
		try {
			body = await readJsonBounded(res);
		} catch (error) {
			if (signal?.aborted) throw error;
			if (error instanceof SemanticError) throw error;
			throw new SemanticError(timeout.aborted ? "timeout" : "invalid_response");
		}
		const dims = this.config.dimensions;
		const data = (body as { data?: { index?: unknown; embedding?: unknown }[] } | null)?.data;
		if (!Array.isArray(data) || data.length !== texts.length) throw new SemanticError("invalid_response");
		const vectors: Float32Array[] = new Array(texts.length);
		for (const item of data) {
			// Proto3-backed endpoints such as Gemini omit the default index 0.
			const { index = 0, embedding } = item ?? {};
			if (
				typeof index !== "number" ||
				!Number.isInteger(index) ||
				index < 0 ||
				index >= texts.length ||
				vectors[index] ||
				!Array.isArray(embedding) ||
				embedding.length < dims ||
				!embedding.every(Number.isFinite)
			) {
				throw new SemanticError("invalid_response");
			}
			const v = Float32Array.from(embedding.slice(0, dims));
			if (!v.every(Number.isFinite)) throw new SemanticError("invalid_response");
			vectors[index] = normalize(v);
		}
		return vectors;
	}

	private async indexPending(): Promise<void> {
		const upsert = this.db.prepare(
			"INSERT INTO message_chunks (chat_id, first_id, last_id, model, embedding) VALUES (?, ?, ?, ?, ?) " +
				"ON CONFLICT(chat_id, first_id) DO UPDATE SET " +
				"last_id = excluded.last_id, model = excluded.model, embedding = excluded.embedding",
		);
		let total = 0;
		try {
			while (!this.stopper.signal.aborted) {
				const now = Math.floor(Date.now() / 1000);
				const afterId = this.indexedThrough() ?? 0;
				const windows = await collectWindows(this.db, this.chatId, afterId, now, BATCH_SIZE, this.stopper.signal);
				if (windows.length === 0) break;
				let vectors: Float32Array[];
				try {
					vectors = await this.embed(
						windows.map((w) => w.text),
						"document",
						this.stopper.signal,
					);
				} catch (error) {
					if (!(error instanceof SemanticError && error.category === "http_429")) throw error;
					const wait = error.retryAfterMs ?? DEFAULT_RETRY_MS;
					log.info("semantic_index", "rate_limited", { retry_ms: wait });
					await sleep(wait, undefined, { signal: this.stopper.signal });
					continue;
				}
				transaction(this.db, () => {
					for (const [i, w] of windows.entries()) {
						const v = vectors[i]!;
						upsert.run(
							this.chatId,
							w.firstId,
							w.lastId,
							this.indexKey,
							new Uint8Array(v.buffer, v.byteOffset, v.byteLength),
						);
					}
				});
				total += windows.length;
				if (windows.length < BATCH_SIZE || (this.indexedThrough() ?? 0) <= afterId) break;
				await setImmediate();
			}
		} finally {
			if (total > 0) log.info("semantic_index", "windows_indexed", { windows: total });
		}
	}
}

async function collectFilteredIds(
	db: Database,
	chatId: number,
	filter: MessageQuery,
	through: number | null,
	signal?: AbortSignal,
): Promise<number[]> {
	if (through === null) {
		queryMessages(db, chatId, { ...filter, order: "asc", limit: 1 });
		return [];
	}
	const beforeId = filter.before_id !== undefined ? Math.min(filter.before_id, through + 1) : through + 1;
	const ids: number[] = [];
	let afterId = filter.after_id;
	while (true) {
		signal?.throwIfAborted();
		const page = queryMessages(db, chatId, {
			...filter,
			after_id: afterId,
			before_id: beforeId,
			order: "asc",
			limit: FILTER_PAGE,
		});
		for (const row of page.rows) ids.push(row.id);
		if (page.next_after_id === null) break;
		afterId = page.next_after_id;
		await setImmediate();
	}
	return ids;
}

function hasIdInRange(ids: number[], first: number, last: number): boolean {
	let lo = 0;
	let hi = ids.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (ids[mid]! < first) lo = mid + 1;
		else hi = mid;
	}
	return lo < ids.length && ids[lo]! <= last;
}

export async function semanticMessages(
	db: Database,
	chatId: number,
	index: SemanticIndex,
	query: MessageQuery & { semantic: string },
	signal?: AbortSignal,
) {
	signal?.throwIfAborted();
	if (query.order !== undefined)
		throw new MessageQueryError("semantic: order is not supported; results are ranked by meaning");
	const text = query.semantic.trim();
	if (!text) throw new MessageQueryError("semantic: expected a non-empty query");
	const limit = query.limit ?? 100;
	let candidate: ((firstId: number, lastId: number) => boolean) | null = null;
	if (Object.entries(query).some(([k, v]) => v !== undefined && !SEMANTIC_ONLY.has(k))) {
		const { semantic: _s, limit: _l, order: _o, ...filter } = query;
		const through = index.indexedThrough();
		const ids = await collectFilteredIds(db, chatId, filter, through, signal);
		if (through !== null && ids.length === 0)
			return { rows: [], next_before_id: null, next_after_id: null, matches: [] };
		candidate = (first, last) => hasIdInRange(ids, first, last);
	}
	const ranked = await index.search(text, SEMANTIC_MATCHES, candidate, signal);
	const rows: ReturnType<typeof queryMessages>["rows"] = [];
	const matches: { first_id: number; last_id: number; score: number; in_rows: boolean }[] = [];
	for (const m of ranked) {
		const range = { after_id: m.firstId - 1, before_id: m.lastId + 1, order: "asc" as const };
		const rem = limit - rows.length;
		const page = queryMessages(db, chatId, { ...range, limit: rows.length === 0 ? limit : Math.max(rem, 1) });
		const inRows = rows.length === 0 || (rem > 0 ? page.next_after_id === null : page.rows.length === 0);
		if (inRows && rem > 0) rows.push(...page.rows);
		matches.push({ first_id: m.firstId, last_id: m.lastId, score: Math.round(m.score * 1000) / 1000, in_rows: inRows });
	}
	return { rows, next_before_id: null, next_after_id: null, matches };
}
