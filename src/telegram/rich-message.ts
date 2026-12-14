// Deterministic, bounded RichMessage source storage and plain-text projection.
// Telegram owns rich presentation; Pi/provider only consume the projection.

const MAX_CHARS = 32_768;
const MAX_BLOCKS = 500;
const MAX_NODES = 4096;
const MAX_DEPTH = 16;
const MAX_LABEL_CHARS = 64;
const MAX_RAW_BYTES = 256 * 1024;
const TRUNCATED = "[rich message truncated]";
export const RICH_MESSAGE_UNAVAILABLE = "[rich message unavailable]";

const TEXT_BLOCKS = new Set(["paragraph", "heading", "pre", "footer", "thinking"]);
const MEDIA_BLOCKS = new Set(["animation", "audio", "photo", "video", "voice_note", "map"]);
const UNKNOWN_FIELDS = [
	"text",
	"expression",
	"summary",
	"title",
	"description",
	"alternative_text",
	"caption",
	"credit",
	"label",
	"content",
	"children",
	"blocks",
	"items",
	"cells",
] as const;

export interface RichProjection {
	text: string;
	truncated: boolean;
	nodes: number;
	blocks: number;
}

export interface NormalizedRichMessage extends RichProjection {
	source: string;
	rawBytes: number | null;
	rawTruncated: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function takeCodePoints(value: string, limit: number): { text: string; count: number; complete: boolean } {
	if (limit <= 0) return { text: "", count: 0, complete: value.length === 0 };
	const maxUnits = (limit + 2) * 2;
	const normalized = (value.length > maxUnits ? value.slice(0, maxUnits) : value).replace(/\r\n?/g, "\n");
	let count = 0;
	let end = 0;
	for (const ch of normalized) {
		if (count >= limit) return { text: normalized.slice(0, end), count, complete: false };
		end += ch.length;
		count++;
	}
	return { text: normalized, count, complete: true };
}

/** Project a Telegram RichMessage into stable plain text without exposing metadata. */
function projectRichMessage(value: unknown): RichProjection {
	let nodes = 0;
	let blocks = 0;
	let truncated = false;

	const enter = (depth: number, isBlock = false): boolean => {
		if (depth > MAX_DEPTH) {
			truncated = true;
			return false;
		}
		nodes++;
		if (nodes > MAX_NODES) {
			truncated = true;
			return false;
		}
		if (isBlock) {
			blocks++;
			if (blocks > MAX_BLOCKS) {
				truncated = true;
				return false;
			}
		}
		return true;
	};

	const clip = (text: string, limit = MAX_CHARS): string => {
		const res = takeCodePoints(text, limit);
		if (!res.complete) truncated = true;
		return res.text;
	};

	const join = <T>(items: readonly T[], sep: string, render: (item: T) => string): string => {
		let out = "";
		let len = 0;
		for (const item of items) {
			if (truncated) break;
			const part = render(item);
			if (!part) continue;
			const taken = takeCodePoints(out ? `${sep}${part}` : part, MAX_CHARS - len);
			out += taken.text;
			len += taken.count;
			if (!taken.complete) {
				truncated = true;
				break;
			}
		}
		return out;
	};

	const pair = (sep: string, first: string, second: () => string): string => {
		const right = truncated ? "" : second();
		return first && right ? clip(`${first}${sep}${right}`) : clip(first || right);
	};

	const walkUnknown = (node: Record<string, unknown>, depth: number, sep: string): string =>
		join(UNKNOWN_FIELDS, sep, (key) => {
			if (!Object.hasOwn(node, key)) return "";
			const mode = key === "caption" ? "caption" : key === "blocks" ? "blocks" : "inline";
			return walk(node[key], mode, depth + 1);
		});

	const walk = (node: unknown, mode: "inline" | "block" | "blocks" | "caption", depth: number): string => {
		if (typeof node === "string") return clip(node);
		if (Array.isArray(node)) {
			if (!enter(depth)) return "";
			const nextMode = mode === "blocks" ? "block" : "inline";
			return join(node, mode === "blocks" ? "\n" : "", (item) => walk(item, nextMode, depth + 1));
		}
		if (!isRecord(node) || !enter(depth, mode === "block" || mode === "blocks")) return "";

		const d = depth + 1;
		if (mode === "caption") return pair(" — ", walk(node.text, "inline", d), () => walk(node.credit, "inline", d));
		if (mode === "inline") {
			if (Object.hasOwn(node, "text")) return walk(node.text, "inline", d);
			if (typeof node.expression === "string") return clip(node.expression);
			if (typeof node.alternative_text === "string") return clip(node.alternative_text);
			return walkUnknown(node, d, "");
		}

		const type = typeof node.type === "string" ? node.type : "";
		if (TEXT_BLOCKS.has(type)) return walk(node.text, "inline", d);
		if (MEDIA_BLOCKS.has(type)) return walk(node.caption, "caption", d) || `[${type}]`;
		if (type === "divider") return "---";
		if (type === "anchor") return "";
		if (type === "mathematical_expression") return typeof node.expression === "string" ? clip(node.expression) : "";
		if (type === "collage" || type === "slideshow") {
			return pair("\n", walk(node.blocks, "blocks", d), () => walk(node.caption, "caption", d));
		}
		if (type === "details") {
			return pair("\n", walk(node.summary, "inline", d), () => walk(node.blocks, "blocks", d));
		}
		if (type === "blockquote" || type === "pullquote") {
			const quote = type === "blockquote" ? walk(node.blocks, "blocks", d) : walk(node.text, "inline", d);
			const prefix = quote ? `> ${quote.replaceAll("\n", "\n> ")}` : "";
			return pair("\n", prefix, () => {
				const credit = walk(node.credit, "inline", d);
				return credit ? `— ${credit}` : "";
			});
		}
		if (type === "list") {
			if (!Array.isArray(node.items)) return "";
			return join(node.items, "\n", (item) => {
				if (!isRecord(item) || !enter(d)) return "";
				const body = walk(item.blocks, "blocks", d + 1);
				const rawLabel = typeof item.label === "string" ? item.label.trim() : "";
				const label = clip(rawLabel || "-", MAX_LABEL_CHARS);
				const check = item.has_checkbox === true ? (item.is_checked === true ? "[x] " : "[ ] ") : "";
				const prefix = `${label} ${check}`;
				return body ? clip(prefix + body.replaceAll("\n", "\n  ")) : prefix.trimEnd();
			});
		}
		if (type === "table") {
			return pair("\n", walk(node.caption, "inline", d), () => {
				if (!Array.isArray(node.cells) || !enter(d)) return "";
				return join(node.cells, "\n", (row) => {
					if (!Array.isArray(row) || !enter(d + 1)) return "";
					return join(row, " | ", (cell) => {
						if (!isRecord(cell) || !enter(d + 2)) return "";
						return walk(cell.text, "inline", d + 3)
							.replace(/\n+/g, " ")
							.trim();
					});
				});
			});
		}
		return walkUnknown(node, d, "\n");
	};

	let text = "";
	if (isRecord(value) && enter(0)) {
		text = Array.isArray(value.blocks) ? walk(value.blocks, "blocks", 1) : walkUnknown(value, 1, "\n");
	}
	text = text.replace(/^\n+|\n+$/g, "");
	if (!text && !truncated) text = RICH_MESSAGE_UNAVAILABLE;
	if (truncated) {
		const sep = text ? "\n" : "";
		text = `${takeCodePoints(text, MAX_CHARS - sep.length - TRUNCATED.length).text}${sep}${TRUNCATED}`;
	}
	return { text, truncated, nodes, blocks };
}

/** Preserve the source when bounded; otherwise store a small valid-JSON diagnostic. */
export function normalizeRichMessage(value: unknown): NormalizedRichMessage {
	const projection = projectRichMessage(value);
	try {
		const serialized = JSON.stringify(value);
		if (serialized === undefined) throw new TypeError("rich message is not serializable");
		const rawBytes = Buffer.byteLength(serialized, "utf8");
		if (rawBytes > MAX_RAW_BYTES) {
			const source = JSON.stringify({ truncated: true, reason: "raw_bytes", raw_bytes: rawBytes });
			return { ...projection, source, rawBytes, rawTruncated: true };
		}
		return { ...projection, source: serialized, rawBytes, rawTruncated: false };
	} catch {
		const source = JSON.stringify({ truncated: true, reason: "unserializable" });
		return { ...projection, source, rawBytes: null, rawTruncated: true };
	}
}
