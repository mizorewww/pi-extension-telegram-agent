// Guard OneBot v11 security boundaries, canonical archive mapping, no_retry delivery, and tool schemas.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { createRegistry } from "@earendil-works/pi-durable";
import { compile } from "@earendil-works/pi-schema";
import { directReason } from "../src/agent/router.ts";
import type { MessageRow } from "../src/agent/serialize.ts";
import { SEND_NO_RETRY_ACK, SEND_SUCCESS_ACK, sendToolDefinition } from "../src/agent/tools.ts";
import { openDb } from "../src/db/db.ts";
import { selectBatchTrigger } from "../src/onebot/batch.ts";
import { createOneBotExtension, POKE_TOOL_DEF, READ_FORWARD_TOOL_DEF } from "../src/onebot/extensions.ts";
import { downloadPublicMedia } from "../src/onebot/media.ts";
import {
	clearPendingOneBotDispatches,
	ingestOneBotEvent,
	listPendingOneBotDispatches,
	resolveArchiveId,
	resolveRawMessage,
} from "../src/onebot/normalize.ts";
import { normalizeOneBotEvent, parseOneBotSegments } from "../src/onebot/protocol.ts";
import { buildOneBotSendPlan, executeOneBotSend, ONEBOT_REACTION_SET } from "../src/onebot/send.ts";
import { buildOneBotProtocolAddendum } from "../src/onebot/transport.ts";
import { OneBotAckUnknownError, OneBotActionError, validateOneBotWsUrl } from "../src/onebot/ws-client.ts";

const CHAT_ID = 987654321;
const BOT_ID = "100001";
const GROUP_ID = "987654321";
const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("OneBot WebSocket URL guard enforces loopback, remote wss://, and no embedded credentials", () => {
	assert.equal(validateOneBotWsUrl("ws://127.0.0.1:3001").hostname, "127.0.0.1");
	assert.equal(validateOneBotWsUrl("ws://localhost:3001").hostname, "localhost");
	assert.equal(validateOneBotWsUrl("ws://[::1]:3001").hostname, "[::1]");
	assert.throws(() => validateOneBotWsUrl("ws://192.168.1.5:3001"), /loopback/i);
	assert.throws(() => validateOneBotWsUrl("wss://remote.example.com/ws"), /loopback/i);
	assert.throws(() => validateOneBotWsUrl("ws://remote.example.com/ws", true), /wss:\/\//i);
	assert.throws(() => validateOneBotWsUrl("ws://user:pass@127.0.0.1:3001"), /credentials/i);
	assert.throws(() => validateOneBotWsUrl("http://127.0.0.1:3001"), /ws:\/\//i);
	assert.equal(validateOneBotWsUrl("wss://remote.example.com/ws", true).hostname, "remote.example.com");
});

test("OneBot media download rejects DNS-rebound private IPs before opening a socket", async () => {
	let requested = false;
	await assert.rejects(
		() =>
			downloadPublicMedia("https://rebind.example.com/photo.png", 1024 * 1024, undefined, {
				lookup: async () => [{ address: "127.0.0.1", family: 4 }],
				request: async () => {
					requested = true;
					return { statusCode: 200, bytes: new Uint8Array([1, 2, 3]) };
				},
			}),
		/non-public IP/i,
	);
	assert.equal(requested, false);

	await assert.rejects(
		() =>
			downloadPublicMedia("https://mixed.example.com/photo.png", 1024 * 1024, undefined, {
				lookup: async () => [
					{ address: "93.184.216.34", family: 4 },
					{ address: "10.0.0.5", family: 4 },
				],
				request: async () => {
					requested = true;
					return { statusCode: 200, bytes: new Uint8Array([1, 2, 3]) };
				},
			}),
		/non-public IP/i,
	);
	assert.equal(requested, false);
});

test("OneBot parses both segment arrays and CQ-code strings and maps to archive + pending dispatch", () => {
	const db = openDb(":memory:");
	try {
		const cqSegments = parseOneBotSegments(
			"[CQ:reply,id=5000000001][CQ:at,qq=100001] a&amp;b &#91;x&#93;[CQ:image,url=https://img.example.com/a.png?k=1&#44;2]",
		);
		assert.equal(cqSegments.length, 4);
		assert.deepEqual(cqSegments[0], { type: "reply", data: { id: "5000000001" } });
		assert.deepEqual(cqSegments[1], { type: "at", data: { qq: "100001" } });
		assert.deepEqual(cqSegments[2], { type: "text", data: { text: " a&b [x]" } });
		assert.deepEqual(cqSegments[3], { type: "image", data: { url: "https://img.example.com/a.png?k=1,2" } });

		const ev1 = normalizeOneBotEvent(
			{
				self_id: Number(BOT_ID),
				post_type: "message",
				message_type: "group",
				group_id: Number(GROUP_ID),
				user_id: 200002,
				message_id: 5000000001,
				time: 1754612345,
				sender: { user_id: 200002, nickname: "Alice", card: "AliceCard" },
				message: `[CQ:at,qq=${BOT_ID}] check this[CQ:forward,id=fwd-abc]`,
			},
			BOT_ID,
			GROUP_ID,
		);
		assert.ok(ev1);
		const res1 = ingestOneBotEvent(db, ev1, CHAT_ID, null, { markPendingDispatch: true, direct: true });
		assert.equal(res1.kind, "inserted");
		assert.equal(res1.messageId, 1);
		assert.equal(resolveArchiveId(db, "5000000001"), 1);
		assert.deepEqual(resolveRawMessage(db, 1), { rawMessageId: "5000000001", rawSenderId: "200002" });
		assert.deepEqual(listPendingOneBotDispatches(db, CHAT_ID), [{ chatId: CHAT_ID, messageId: 1, direct: true }]);
		clearPendingOneBotDispatches(db, CHAT_ID, [1]);
		assert.deepEqual(listPendingOneBotDispatches(db, CHAT_ID), []);
		assert.equal(ingestOneBotEvent(db, ev1, CHAT_ID).kind, "duplicate");

		const row = db
			.prepare("SELECT * FROM messages WHERE chat_id = ? AND message_id = ?")
			.get(CHAT_ID, 1) as unknown as MessageRow;
		assert.equal(row.display_name, "AliceCard");
		assert.equal(directReason(db, row, { userId: Number(BOT_ID), username: "", name: "Helper" }), "mention");
		assert.deepEqual(JSON.parse(row.forward_origin!), { type: "onebot_forward", ids: ["fwd-abc"] });

		const poke = normalizeOneBotEvent(
			{
				self_id: Number(BOT_ID),
				post_type: "notice",
				notice_type: "notify",
				sub_type: "poke",
				group_id: Number(GROUP_ID),
				user_id: 200002,
				target_id: Number(BOT_ID),
				time: 1754612350,
			},
			BOT_ID,
			GROUP_ID,
		);
		assert.ok(poke?.isPoke);
		const pokeRes = ingestOneBotEvent(db, poke, CHAT_ID);
		assert.equal(pokeRes.kind, "inserted");
		const pokeRow = db
			.prepare("SELECT * FROM messages WHERE chat_id = ? AND message_id = ?")
			.get(CHAT_ID, pokeRes.messageId) as unknown as MessageRow;
		assert.equal(directReason(db, pokeRow, { userId: Number(BOT_ID), username: "", name: "Helper" }), "mention");
	} finally {
		db.close();
	}
});

test("OneBot batch trigger prefers directly addressed messages over trailing ambient chatter", () => {
	const batch = [
		{ id: 1, direct: false },
		{ id: 2, direct: true },
		{ id: 3, direct: false },
	];
	assert.equal(selectBatchTrigger(batch, (item) => item.direct)?.id, 2);
	assert.equal(
		selectBatchTrigger(
			[
				{ id: 1, direct: false },
				{ id: 2, direct: false },
			],
			(item) => item.direct,
		)?.id,
		2,
	);
});

test("OneBot send planner packs images, handles quoted long replies, guards uploads, and enforces no_retry", async () => {
	const db = openDb(":memory:");
	const outboundDir = mkdtempSync(join(tmpdir(), "onebot-send-"));
	dirs.push(outboundDir);
	try {
		const ev = normalizeOneBotEvent(
			{
				self_id: Number(BOT_ID),
				post_type: "message",
				message_type: "group",
				group_id: Number(GROUP_ID),
				user_id: 200002,
				message_id: 9001,
				time: 1754612345,
				sender: { user_id: 200002, nickname: "Alice" },
				message: [{ type: "text", data: { text: "hi" } }],
			},
			BOT_ID,
			GROUP_ID,
		)!;
		const { messageId } = ingestOneBotEvent(db, ev, CHAT_ID);
		const ctx = { db, chatId: CHAT_ID, box: null, triggerMessageId: messageId };
		const media = {
			download: async () => ({ bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), mime: "image/png", extension: ".png" }),
		};

		// 5 photos pack into 4 + 1 bubbles, with reply + mention on first bubble.
		const photos = Array.from({ length: 5 }, (_, i) => ({
			name: `p${i}.png`,
			bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, i]),
		}));
		const plan = await buildOneBotSendPlan(
			{ message: "hello", reply_to: messageId, mentions: ["200002"], reaction: "👍" },
			{ photos, documents: [] },
			ctx,
			{ media, botId: BOT_ID },
		);
		assert.equal(plan.operations.length, 2);
		assert.equal(plan.operations[0]!.kind, "text");
		assert.equal(plan.operations[0]!.segments[0]!.type, "reply");
		assert.equal(plan.operations[0]!.segments[1]!.type, "at");
		assert.equal(plan.operations[0]!.segments.filter((s) => s.type === "image").length, 4);
		assert.equal(plan.operations[1]!.kind, "image");
		assert.equal(plan.reactionEmojiId, "76");

		// Mentioning all members is rejected before any send.
		await assert.rejects(
			() =>
				buildOneBotSendPlan({ message: "hi", mentions: ["all"] }, { photos: [], documents: [] }, ctx, {
					media,
					botId: BOT_ID,
				}),
			/all/i,
		);

		// Long quoted text (>4000 chars + reply_to) adds a quoted lead bubble before reply.md.
		const quotedLongPlan = await buildOneBotSendPlan(
			{ message: "x".repeat(4001), reply_to: messageId },
			{ photos: [], documents: [] },
			ctx,
			{ media, botId: BOT_ID },
		);
		assert.equal(quotedLongPlan.operations.length, 2);
		assert.equal(quotedLongPlan.operations[0]!.kind, "text");
		assert.equal(quotedLongPlan.operations[0]!.segments[0]!.type, "reply");
		assert.equal(quotedLongPlan.operations[1]!.kind, "document");
		if (quotedLongPlan.operations[1]!.kind === "document") {
			assert.equal(quotedLongPlan.operations[1]!.file.name, "reply.md");
		}

		// Remote bridge refuses local-path document upload deterministically upfront.
		await assert.rejects(
			() =>
				buildOneBotSendPlan({ message: "x".repeat(4001) }, { photos: [], documents: [] }, ctx, {
					media,
					botId: BOT_ID,
					canStageLocalUpload: false,
				}),
			/local OneBot bridge/i,
		);

		// Deterministic OneBotActionError before any send throws (retryable).
		await assert.rejects(
			() =>
				executeOneBotSend({ message: "retryable" }, { photos: [], documents: [] }, ctx, {
					client: {
						call: async () => {
							throw new OneBotActionError(1200, false);
						},
						sendGroupMsg: async () => {
							throw new OneBotActionError(1200, false);
						},
					},
					media,
					botId: BOT_ID,
					botName: "Bot",
					groupId: GROUP_ID,
					outboundDir,
					sleep: async () => {},
				}),
			OneBotActionError,
		);

		// Uncertain acknowledgement MUST return no_retry with outcome: unknown.
		const uncertain = await executeOneBotSend({ message: "uncertain" }, { photos: [], documents: [] }, ctx, {
			client: {
				call: async () => {
					throw new OneBotAckUnknownError();
				},
				sendGroupMsg: async () => {
					throw new OneBotAckUnknownError();
				},
			},
			media,
			botId: BOT_ID,
			botName: "Bot",
			groupId: GROUP_ID,
			outboundDir,
			sleep: async () => {},
		});
		assert.equal(uncertain.output[0]!.text, SEND_NO_RETRY_ACK);
		assert.equal("outcome" in uncertain.details && uncertain.details.outcome, "unknown");

		// Happy path persists sent message into archive + onebot_message_map.
		const ok = await executeOneBotSend({ message: "delivered" }, { photos: [], documents: [] }, ctx, {
			client: {
				call: async <T>() => ({}) as T,
				sendGroupMsg: async () => ({ message_id: 9999 }),
			},
			media,
			botId: BOT_ID,
			botName: "Bot",
			groupId: GROUP_ID,
			outboundDir,
			sleep: async () => {},
		});
		assert.equal(ok.output[0]!.text, SEND_SUCCESS_ACK);
		assert.equal(ok.details.sent.length, 1);
		assert.equal(resolveRawMessage(db, ok.details.sent[0]!)?.rawMessageId, "9999");
	} finally {
		db.close();
	}
});

test("OneBot tool schemas validate, observer mode omits poke, and send omits rich when markdown is false", () => {
	const db = openDb(":memory:");
	try {
		const readForward = compile(READ_FORWARD_TOOL_DEF.parameters);
		assert.equal(readForward.check({ message_id: 10 }), true);
		assert.equal(readForward.check({ message_id: 10, bundle: 2 }), true);
		assert.equal(readForward.check({ message_id: 0 }), false);

		const poke = compile(POKE_TOOL_DEF.parameters);
		assert.equal(poke.check({ message_id: 5 }), true);
		assert.equal(poke.check({ user_id: "123456" }), true);
		assert.equal(poke.check({ user_id: "not-a-qq" }), false);

		const client = { call: async <T>() => ({}) as T };
		const activeReg = createRegistry();
		activeReg.install(
			createOneBotExtension({ db, chatId: CHAT_ID, botId: BOT_ID, groupId: GROUP_ID, canSend: true, client }),
		);
		assert.deepEqual(
			activeReg
				.snapshot()
				.tools()
				.map(({ tool }) => tool.name),
			["read_forward", "poke"],
		);

		const observerReg = createRegistry();
		observerReg.install(
			createOneBotExtension({ db, chatId: CHAT_ID, botId: BOT_ID, groupId: GROUP_ID, canSend: false, client }),
		);
		assert.deepEqual(
			observerReg
				.snapshot()
				.tools()
				.map(({ tool }) => tool.name),
			["read_forward"],
		);
		assert.equal(buildOneBotProtocolAddendum(false).includes("poke"), false);
		assert.equal(buildOneBotProtocolAddendum(true).includes("poke"), true);

		const onebotSend = sendToolDefinition({
			files: true,
			capabilities: {
				markdown: false,
				richMarkdown: false,
				mentions: true,
				maxDocumentBytes: 20 * 1024 * 1024,
				sendMessageDescription: "OneBot send",
			},
		});
		const props = (onebotSend.parameters as { properties?: Record<string, unknown> }).properties ?? {};
		assert.equal("rich" in props, false);
		assert.equal("mentions" in props, true);
		assert.equal("files" in props, true);
		assert.ok(ONEBOT_REACTION_SET.has("👍"));
	} finally {
		db.close();
	}
});
