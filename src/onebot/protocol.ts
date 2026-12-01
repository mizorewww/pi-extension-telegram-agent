// OneBot v11 message segment parsing, projection, and event normalization.

export interface Segment {
	type: string;
	data: Record<string, unknown>;
}

export interface OneBotEvent {
	botId: string;
	groupId: string;
	rawMessageId: string;
	rawSenderId: string;
	displayName: string;
	nickname?: string;
	card?: string;
	timestampSec: number;
	text: string;
	segments: Segment[];
	replyToRawId: string | null;
	mentionIds: string[];
	isPoke: boolean;
	isBot: boolean;
}

const CQ_TAG_RE = /\[CQ:([a-zA-Z0-9._-]+)((?:,[^\]]*)?)\]/g;

function unescapeCqText(value: string): string {
	return value.replace(/&#91;/g, "[").replace(/&#93;/g, "]").replace(/&amp;/g, "&");
}

function unescapeCqValue(value: string): string {
	return value.replace(/&#44;/g, ",").replace(/&#91;/g, "[").replace(/&#93;/g, "]").replace(/&amp;/g, "&");
}

function parseCqString(raw: string): Segment[] {
	const segments: Segment[] = [];
	let cursor = 0;
	for (const match of raw.matchAll(CQ_TAG_RE)) {
		const index = match.index ?? 0;
		if (index > cursor) {
			const text = unescapeCqText(raw.slice(cursor, index));
			if (text) segments.push({ type: "text", data: { text } });
		}
		const type = match[1]!;
		const paramPart = match[2] ?? "";
		const data: Record<string, unknown> = {};
		if (paramPart.startsWith(",")) {
			for (const entry of paramPart.slice(1).split(",")) {
				if (!entry) continue;
				const eq = entry.indexOf("=");
				if (eq <= 0) continue;
				const key = entry.slice(0, eq).trim();
				if (key) data[key] = unescapeCqValue(entry.slice(eq + 1));
			}
		}
		segments.push({ type, data });
		cursor = index + match[0].length;
	}
	if (cursor < raw.length) {
		const text = unescapeCqText(raw.slice(cursor));
		if (text) segments.push({ type: "text", data: { text } });
	}
	return segments;
}

export function parseOneBotSegments(value: unknown): Segment[] {
	if (typeof value === "string") return parseCqString(value);
	return Array.isArray(value)
		? value.filter(
				(seg): seg is Segment =>
					Boolean(seg) &&
					typeof seg.type === "string" &&
					Boolean(seg.data) &&
					typeof seg.data === "object" &&
					!Array.isArray(seg.data),
			)
		: [];
}

function segmentText(seg: Segment): string {
	if (seg.type === "text") return String(seg.data.text ?? "");
	if (seg.type === "face") return `[QQ表情#${String(seg.data.id ?? "?").slice(0, 20)}]`;
	if (seg.type === "forward") return "[合并转发，可用 read_forward 查看]";
	return "";
}

/** Ordered content markers take precedence over prose in bounded archive and forward views. */
export function projectOneBotSegments(segments: readonly Segment[], limit: number, fallbackText = ""): string {
	if (limit <= 0) return "";
	const markers: string[] = [];
	let prose = "";
	let extra = 0;
	for (const seg of segments) {
		let marker: string;
		switch (seg.type) {
			case "text":
				prose += segmentText(seg).slice(0, limit - prose.length);
				continue;
			case "face":
				marker = segmentText(seg);
				break;
			case "mface":
				marker = `[表情包${seg.data.summary ? ` ${String(seg.data.summary).slice(0, 24)}` : ""}]`;
				break;
			case "forward":
			case "node":
				marker = "[合并转发]";
				break;
			case "image":
				marker = "[图片]";
				break;
			case "file": {
				const rawName = seg.data.file_name ?? seg.data.name ?? seg.data.file;
				const name =
					typeof rawName === "string" && !rawName.includes("://") ? rawName.split(/[\\/]/).at(-1)?.slice(0, 48) : "";
				marker = name ? `[文件 ${name}]` : "[文件]";
				break;
			}
			case "record":
				marker = "[语音]";
				break;
			case "video":
				marker = "[视频]";
				break;
			case "at":
				if (!/^(?:\d+|all)$/.test(String(seg.data.qq ?? ""))) continue;
				marker = `[@${String(seg.data.qq)}]`;
				break;
			default:
				continue;
		}
		if (markers.length < 12) markers.push(marker);
		else extra++;
	}
	if (extra) markers.push(`[另有${extra}项]`);
	if (!prose && fallbackText && fallbackText !== segments.map(segmentText).join("")) {
		prose = fallbackText.slice(0, limit);
	}
	return [markers.join(""), prose].filter(Boolean).join(" ").slice(0, limit);
}

/** Validate a `get_msg` response for a reply parent inside the same group. */
export function extractQuotedEvent(current: OneBotEvent, parent: Record<string, unknown>): OneBotEvent | null {
	if (!current.replyToRawId || String(parent.message_id ?? "") !== current.replyToRawId) return null;
	if (parent.message_type != null && parent.message_type !== "group") return null;
	if (parent.self_id != null && String(parent.self_id) !== current.botId) return null;
	if (String(parent.group_id ?? "") !== current.groupId) return null;
	const sender = parent.sender as Record<string, unknown> | undefined;
	const rawSenderId = String(sender?.user_id ?? parent.user_id ?? "");
	const ts = Number(parent.time);
	if (
		!/^\d+$/.test(rawSenderId) ||
		(!Array.isArray(parent.message) && typeof parent.message !== "string") ||
		!Number.isFinite(ts)
	)
		return null;
	const nickname = typeof sender?.nickname === "string" ? sender.nickname : undefined;
	const card = typeof sender?.card === "string" ? sender.card : undefined;
	const segments = parseOneBotSegments(parent.message);
	const mentionIds = segments
		.filter((seg) => seg.type === "at" && /^(?:\d+|all)$/.test(String(seg.data.qq ?? "")))
		.map((seg) => String(seg.data.qq));
	return {
		botId: current.botId,
		groupId: current.groupId,
		rawMessageId: current.replyToRawId,
		rawSenderId,
		displayName: card || nickname || rawSenderId,
		nickname,
		card,
		timestampSec: Math.floor(ts),
		text: segments.map(segmentText).join(""),
		segments,
		replyToRawId: segments.find((seg) => seg.type === "reply")?.data.id?.toString() ?? null,
		mentionIds,
		isPoke: false,
		isBot: rawSenderId === current.botId,
	};
}

/** Normalize an inbound OneBot v11 group message or group poke targeting the bot. */
export function normalizeOneBotEvent(raw: Record<string, unknown>, botId: string, groupId: string): OneBotEvent | null {
	if (
		String(raw.self_id ?? "") === botId &&
		raw.post_type === "notice" &&
		raw.notice_type === "notify" &&
		raw.sub_type === "poke" &&
		String(raw.target_id ?? "") === botId &&
		String(raw.group_id ?? "") === groupId
	) {
		const rawSenderId = String(raw.user_id ?? "");
		const ts = Number(raw.time ?? Math.floor(Date.now() / 1000));
		if (!/^\d+$/.test(rawSenderId) || rawSenderId === botId || !Number.isFinite(ts)) return null;
		const sender = raw.sender as Record<string, unknown> | undefined;
		const card = typeof sender?.card === "string" ? sender.card : undefined;
		const nickname = typeof sender?.nickname === "string" ? sender.nickname : undefined;
		return {
			botId,
			groupId,
			rawMessageId: `poke:${Math.floor(ts)}:${rawSenderId}:${groupId}`,
			rawSenderId,
			displayName: card || nickname || rawSenderId,
			nickname,
			card,
			timestampSec: Math.floor(ts),
			text: "[戳了戳你]",
			segments: [{ type: "text", data: { text: "[戳了戳你]" } }],
			replyToRawId: null,
			mentionIds: [botId],
			isPoke: true,
			isBot: false,
		};
	}

	if (String(raw.self_id ?? "") !== botId || raw.post_type !== "message" || raw.message_type !== "group") {
		return null;
	}
	if (String(raw.group_id ?? "") !== groupId) return null;
	const rawSenderId = String(raw.user_id ?? "");
	if (!/^\d+$/.test(rawSenderId) || rawSenderId === botId) return null;
	if (raw.message_id == null || (!Array.isArray(raw.message) && typeof raw.message !== "string")) return null;
	const ts = Number(raw.time);
	if (!Number.isFinite(ts)) return null;
	const segments = parseOneBotSegments(raw.message);
	const text = segments.map(segmentText).join("");
	const sender = raw.sender as Record<string, unknown> | undefined;
	const card = typeof sender?.card === "string" ? sender.card : undefined;
	const nickname = typeof sender?.nickname === "string" ? sender.nickname : undefined;
	const replySeg = segments.find((seg) => seg.type === "reply");
	const mentionIds = segments
		.filter((seg) => seg.type === "at" && /^(?:\d+|all)$/.test(String(seg.data.qq ?? "")))
		.map((seg) => String(seg.data.qq));
	return {
		botId,
		groupId,
		rawMessageId: String(raw.message_id),
		rawSenderId,
		displayName: card || nickname || rawSenderId,
		nickname,
		card,
		timestampSec: Math.floor(ts),
		text,
		segments,
		replyToRawId: replySeg?.data.id != null ? String(replySeg.data.id) : null,
		mentionIds,
		isPoke: false,
		isBot: false,
	};
}
