// Ordered OneBot v11 component send planner and delivery executor with strict no_retry semantics.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { degradedSendResult, type SendDegradedDetails, type SendParams, successfulSendResult } from "../agent/tools.ts";
import { groupMessage } from "../db/message-events.ts";
import { fileIdFor } from "../media/local-cache.ts";
import { log } from "../observability/log.ts";
import type { MediaSource, PreparedFiles, SendToolResult, TransportSendContext } from "../transport/types.ts";
import { persistSentOneBotMessage, resolveRawMessage } from "./normalize.ts";
import type { Segment } from "./protocol.ts";
import { OneBotAckUnknownError, OneBotActionError, OneBotPreWriteError } from "./ws-client.ts";

export const ONEBOT_PHOTO_MAX_BYTES = 8 * 1024 * 1024;
export const ONEBOT_DOCUMENT_MAX_BYTES = 20 * 1024 * 1024;
const LONG_TEXT_LIMIT = 4000;
const MAX_IMAGES_PER_BUBBLE = 4;
const STALE_STAGE_MAX_AGE_MS = 60 * 60 * 1000;

/** Standard QQ system emoji IDs for set_msg_emoji_like. */
export const ONEBOT_REACTIONS: Readonly<Record<string, string>> = {
	"👍": "76",
	赞: "76",
	"❤": "66",
	"❤️": "66",
	爱心: "66",
	"😂": "182",
	笑哭: "182",
	捂脸: "264",
	吃瓜: "271",
	doge: "179",
	喵喵: "307",
	比心: "319",
	问号脸: "268",
	牛啊: "299",
};

export const ONEBOT_REACTION_SET: ReadonlySet<string> = new Set(Object.keys(ONEBOT_REACTIONS));

type MediaKind = "image" | "video" | "record" | "document";
type Component = { kind: "text" | "sticker"; segment: Segment } | { kind: MediaKind; name: string; bytes: Uint8Array };

export type OneBotSendOperation =
	| { kind: Exclude<Component["kind"], "document">; segments: Segment[] }
	| { kind: "document"; file: { name: string; bytes: Uint8Array } };

export interface OneBotSendPlan {
	operations: OneBotSendOperation[];
	replyToArchiveId: number | null;
	replyRawId: string | null;
	reactionEmojiId: string | null;
}

export interface OneBotSendClient {
	call<T = unknown>(action: string, params?: Record<string, unknown>): Promise<T>;
	sendGroupMsg(groupId: string, message: Segment[]): Promise<unknown>;
}

export interface OneBotSendDeps {
	client: OneBotSendClient;
	media: MediaSource;
	botId: string;
	botName: string;
	groupId: string;
	outboundDir: string;
	/** Local-path upload_group_file requires a bridge that can read outboundDir. Default: true. */
	canStageLocalUpload?: boolean;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export function pruneStaleStagedUploads(outboundDir: string, nowMs = Date.now()): void {
	if (!existsSync(outboundDir)) return;
	for (const name of readdirSync(outboundDir)) {
		const path = join(outboundDir, name);
		try {
			const stat = statSync(path);
			if (stat.isFile() && nowMs - stat.mtimeMs > STALE_STAGE_MAX_AGE_MS) {
				rmSync(path, { force: true });
			}
		} catch {
			/* ignore concurrent cleanup */
		}
	}
}

function supportsQuote(kind: Component["kind"]): boolean {
	return kind === "text" || kind === "sticker" || kind === "image";
}

export function bubbleGapMs(op: OneBotSendOperation): number {
	if (op.kind === "document") return 300;
	const chars = op.segments.reduce((n, seg) => n + (seg.type === "text" ? String(seg.data.text ?? "").length : 4), 0);
	return Math.min(1800, 350 + chars * 45);
}

function toBase64Segment(
	kind: "image" | "video" | "record",
	bytes: Uint8Array,
	extra: Record<string, unknown> = {},
): Segment {
	return {
		type: kind,
		data: {
			file: `base64://${Buffer.from(bytes).toString("base64")}`,
			...extra,
		},
	};
}

function resolveMentions(ctx: TransportSendContext, botId: string, mentions?: readonly string[]): Segment[] {
	if (!mentions?.length) return [];
	const resolved: string[] = [];
	const seen = new Set<string>();
	for (const raw of mentions) {
		const token = raw.trim().replace(/^@+/, "");
		if (!token) continue;
		if (/^(?:all|全体|全体成员)$/i.test(token)) {
			throw new Error("OneBot mentions cannot target all members");
		}
		if (token === botId) continue;
		let targetId: string | undefined;
		if (/^u\d+$/i.test(token)) {
			const alias = ctx.db
				.prepare("SELECT user_id FROM aliases WHERE chat_id = ? AND alias = ?")
				.get(ctx.chatId, token.toLowerCase()) as { user_id: number } | undefined;
			if (alias?.user_id != null) targetId = String(alias.user_id);
		} else if (/^\d{5,16}$/.test(token)) {
			const known =
				ctx.db.prepare("SELECT 1 FROM onebot_message_map WHERE raw_sender_id = ? LIMIT 1").get(token) ??
				ctx.db
					.prepare("SELECT 1 FROM messages WHERE chat_id = ? AND sender_id = ? LIMIT 1")
					.get(ctx.chatId, Number(token)) ??
				ctx.db
					.prepare("SELECT 1 FROM aliases WHERE chat_id = ? AND user_id = ? LIMIT 1")
					.get(ctx.chatId, Number(token));
			if (known) targetId = token;
		}
		if (!targetId) throw new Error(`unknown mention target: ${raw}`);
		if (targetId === botId || seen.has(targetId)) continue;
		seen.add(targetId);
		resolved.push(targetId);
		if (resolved.length >= 5) break;
	}
	return resolved.map((qq) => ({ type: "at", data: { qq } }));
}

export async function buildOneBotSendPlan(
	params: SendParams,
	preparedFiles: PreparedFiles,
	ctx: TransportSendContext,
	deps: Pick<OneBotSendDeps, "media" | "botId" | "canStageLocalUpload">,
): Promise<OneBotSendPlan> {
	if (params.message && params.rich) throw new Error("use either message or rich, not both");
	const text = params.message ?? params.rich ?? "";
	const hasFiles = preparedFiles.photos.length + preparedFiles.documents.length > 0;
	if (!text && !params.sticker && !hasFiles && !params.reaction) {
		throw new Error("send requires at least one of message, sticker, files or reaction");
	}
	if (params.reaction != null && params.reply_to == null) {
		throw new Error("reaction requires reply_to: the reaction lands on the replied message");
	}

	let reactionEmojiId: string | null = null;
	if (params.reaction != null) {
		const mapped = Object.hasOwn(ONEBOT_REACTIONS, params.reaction) ? ONEBOT_REACTIONS[params.reaction] : undefined;
		if (!mapped) {
			if (!text && !params.sticker && !hasFiles) {
				throw new Error(
					`invalid OneBot reaction: ${params.reaction} (choose one of ${Object.keys(ONEBOT_REACTIONS).join(" ")})`,
				);
			}
			log.warn("agent_send", "reaction_dropped", {
				category: "invalid_reaction_emoji",
				trigger_message_id: ctx.triggerMessageId,
			});
		} else {
			reactionEmojiId = mapped;
		}
	}

	let replyRawId: string | null = null;
	if (params.reply_to != null) {
		if (!groupMessage(ctx.db, ctx.chatId, params.reply_to)) {
			throw new Error(`reply_to #${params.reply_to} is not a message of this group; use a real #id`);
		}
		const mapped = resolveRawMessage(ctx.db, params.reply_to);
		if (!mapped || !/^-?\d+$/.test(mapped.rawMessageId)) {
			throw new Error(`reply_to #${params.reply_to} cannot be quoted on OneBot`);
		}
		replyRawId = mapped.rawMessageId;
	}

	const mentionSegments = resolveMentions(ctx, deps.botId, params.mentions);
	const components: Component[] = [];

	if (text) {
		if (text.length > LONG_TEXT_LIMIT) {
			if (replyRawId) {
				components.push({ kind: "text", segment: { type: "text", data: { text: "完整回复见附件 reply.md：" } } });
			}
			components.push({ kind: "document", name: "reply.md", bytes: new TextEncoder().encode(text) });
		} else {
			components.push({ kind: "text", segment: { type: "text", data: { text } } });
		}
	}

	if (params.sticker) {
		const row = ctx.db.prepare("SELECT file_unique_id FROM media WHERE short_id = ?").get(params.sticker) as
			| { file_unique_id: string }
			| undefined;
		if (!row) {
			throw new Error(`unknown sticker id: ${params.sticker} (use a short_id from the Sticker 目录)`);
		}
		const fileId = fileIdFor(ctx.db, row.file_unique_id);
		if (!fileId) {
			throw new Error(`sticker ${params.sticker} has no downloadable media reference`);
		}
		const downloaded = await deps.media.download(
			{ fileId, fileUniqueId: row.file_unique_id, maxBytes: ONEBOT_PHOTO_MAX_BYTES },
			ctx.signal,
		);
		if (downloaded.bytes.byteLength > ONEBOT_PHOTO_MAX_BYTES) {
			throw new Error("OneBot sticker exceeds 8 MiB limit");
		}
		components.push({
			kind: "sticker",
			segment: toBase64Segment("image", downloaded.bytes, { sub_type: 1, summary: "[动画表情]" }),
		});
	}

	for (const photo of preparedFiles.photos) {
		components.push({ kind: "image", name: photo.name, bytes: photo.bytes });
	}
	for (const doc of preparedFiles.documents) {
		const forcedDocument = doc.as === "document";
		const kind: MediaKind = forcedDocument
			? "document"
			: /\.gif$/i.test(doc.name) && doc.bytes.byteLength <= ONEBOT_PHOTO_MAX_BYTES
				? "image"
				: /\.(mp4|webm)$/i.test(doc.name)
					? "video"
					: /\.(ogg|mp3|wav|m4a)$/i.test(doc.name)
						? "record"
						: "document";
		components.push({ kind, name: doc.name, bytes: doc.bytes });
	}

	if (deps.canStageLocalUpload === false && components.some((part) => part.kind === "document")) {
		throw new Error("OneBot document upload requires a local OneBot bridge with shared filesystem access");
	}
	if (replyRawId && components[0] && !supportsQuote(components[0].kind)) {
		throw new Error("OneBot reply_to requires a text, sticker, or photo as the first bubble");
	}

	const operations: OneBotSendOperation[] = [];
	for (const part of components) {
		if ("segment" in part) {
			operations.push({ kind: part.kind, segments: [part.segment] });
			continue;
		}
		if (part.kind === "document") {
			operations.push({ kind: "document", file: { name: part.name, bytes: part.bytes } });
			continue;
		}
		const segment = toBase64Segment(part.kind, part.bytes);
		const last = operations.at(-1);
		if (
			part.kind === "image" &&
			last &&
			(last.kind === "text" || last.kind === "image") &&
			last.segments.filter((seg) => seg.type === "image").length < MAX_IMAGES_PER_BUBBLE
		) {
			last.segments.push(segment);
		} else {
			operations.push({ kind: part.kind, segments: [segment] });
		}
	}

	if (mentionSegments.length > 0) {
		const first = operations[0];
		if (first?.kind === "text") {
			const textSeg = first.segments[0];
			if (textSeg?.type === "text") {
				const body = String(textSeg.data.text ?? "");
				if (body && !/^\s/.test(body)) textSeg.data.text = ` ${body}`;
			}
			first.segments = [...mentionSegments, ...first.segments];
		} else if (first?.kind === "image") {
			first.segments = [...mentionSegments, ...first.segments];
		} else {
			operations.unshift({ kind: "text", segments: mentionSegments });
		}
	}

	if (replyRawId && operations[0] && operations[0].kind !== "document") {
		operations[0].segments = [{ type: "reply", data: { id: replyRawId } }, ...operations[0].segments];
	}

	return {
		operations,
		replyToArchiveId: params.reply_to ?? null,
		replyRawId,
		reactionEmojiId,
	};
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0) return Promise.resolve();
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason);
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		timer.unref();
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason);
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function isDeterministicRejection(error: unknown, signal?: AbortSignal): boolean {
	if (error instanceof OneBotPreWriteError || error instanceof OneBotActionError) return true;
	if (signal?.aborted && error === signal.reason) return true;
	return false;
}

function summarizeOperationText(op: OneBotSendOperation): string | null {
	if (op.kind === "document") return `[文件 ${op.file.name}]`;
	const text = op.segments
		.flatMap((seg) =>
			seg.type === "text" ? [String(seg.data.text ?? "")] : seg.type === "at" ? [`@${String(seg.data.qq)}`] : [],
		)
		.join("")
		.trim();
	return text || (op.kind === "sticker" ? "[sticker]" : op.kind === "image" ? "[图片]" : null);
}

export async function executeOneBotSend(
	params: SendParams,
	preparedFiles: PreparedFiles,
	ctx: TransportSendContext,
	deps: OneBotSendDeps,
): Promise<SendToolResult> {
	const plan = await buildOneBotSendPlan(params, preparedFiles, ctx, deps);
	const sleep = deps.sleep ?? defaultSleep;
	const sent: number[] = [];
	let active: SendDegradedDetails["failed_component"] = "message";

	log.info("agent_send", "started", {
		platform: "onebot",
		operations: plan.operations.length,
		has_reaction: plan.reactionEmojiId != null,
		has_reply: plan.replyToArchiveId != null,
		trigger_message_id: ctx.triggerMessageId,
	});

	try {
		for (const [index, op] of plan.operations.entries()) {
			active = op.kind === "text" ? "message" : op.kind === "sticker" ? "sticker" : "file";
			if (index > 0) await sleep(bubbleGapMs(op), ctx.signal);
			ctx.signal?.throwIfAborted();
			let rawMessageId: string;
			if (op.kind === "document") {
				pruneStaleStagedUploads(deps.outboundDir);
				mkdirSync(deps.outboundDir, { recursive: true, mode: 0o700 });
				const fileName = basename(op.file.name);
				const stagedPath = join(deps.outboundDir, `${randomUUID()}-${fileName}`);
				writeFileSync(stagedPath, op.file.bytes, { mode: 0o600 });
				let receipt: { file_id?: unknown; message_id?: unknown } | null;
				try {
					receipt = (await deps.client.call<{ file_id?: unknown; message_id?: unknown }>("upload_group_file", {
						group_id: deps.groupId,
						file: stagedPath,
						name: fileName,
					})) as { file_id?: unknown; message_id?: unknown } | null;
					rmSync(stagedPath, { force: true });
				} catch (error) {
					if (isDeterministicRejection(error, ctx.signal)) {
						rmSync(stagedPath, { force: true });
					}
					throw error;
				}
				rawMessageId =
					receipt?.message_id != null
						? String(receipt.message_id)
						: `upload:${receipt?.file_id != null ? String(receipt.file_id) : randomUUID()}`;
			} else {
				const receipt = (await deps.client.sendGroupMsg(deps.groupId, op.segments)) as { message_id?: unknown } | null;
				if (receipt?.message_id == null) throw new OneBotAckUnknownError("missing OneBot message_id receipt");
				rawMessageId = String(receipt.message_id);
			}
			const archiveId = persistSentOneBotMessage(ctx.db, {
				chatId: ctx.chatId,
				botId: deps.botId,
				botName: deps.botName,
				rawMessageId,
				text: summarizeOperationText(op),
				replyToArchiveId: index === 0 ? plan.replyToArchiveId : null,
			});
			sent.push(archiveId);
		}

		if (plan.reactionEmojiId && plan.replyRawId) {
			active = "reaction";
			ctx.signal?.throwIfAborted();
			try {
				await deps.client.call("set_msg_emoji_like", {
					message_id: plan.replyRawId,
					emoji_id: plan.reactionEmojiId,
					set: true,
				});
			} catch (error) {
				if (sent.length === 0) throw error;
				log.warn("agent_send", "reaction_failed", {
					category: error instanceof OneBotActionError ? "onebot_rejected" : "onebot_uncertain",
					target_message_id: plan.replyToArchiveId,
					trigger_message_id: ctx.triggerMessageId,
				});
			}
		}

		log.info("agent_send", "committed", {
			platform: "onebot",
			sent_count: sent.length,
			trigger_message_id: ctx.triggerMessageId,
		});
		return successfulSendResult(sent);
	} catch (error) {
		const rejected = isDeterministicRejection(error, ctx.signal);
		if (sent.length === 0 && rejected) throw error;
		const category =
			error instanceof OneBotAckUnknownError
				? "onebot_ack_unknown"
				: error instanceof OneBotActionError
					? "onebot_action_rejected"
					: error instanceof OneBotPreWriteError
						? "onebot_pre_write"
						: "onebot_delivery_uncertain";
		log.warn("agent_send", "degraded", {
			platform: "onebot",
			outcome: sent.length > 0 ? "partial" : "unknown",
			component: active,
			category,
			sent_count: sent.length,
			trigger_message_id: ctx.triggerMessageId,
		});
		return degradedSendResult({
			sent,
			outcome: sent.length > 0 ? "partial" : "unknown",
			failed_component: active,
			failed_outcome: rejected ? "rejected" : "unknown",
			stage: "transport_create",
			category,
		});
	}
}
