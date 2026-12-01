// Outbound send hygiene invariant: leaked XML tool markup never reaches Telegram, code blocks stay intact, and rescued reply_to IDs must exist in this group.

import assert from "node:assert/strict";
import { test } from "node:test";
import { executeAgentSend, sanitizeOutboundParams, stripLeakedToolMarkup } from "../src/agent/send.ts";
import { openDb } from "../src/db/db.ts";
import { type LogRecord, setLogSink } from "../src/observability/log.ts";
import type { BotApi } from "../src/telegram/api.ts";

test("stripLeakedToolMarkup strips XML tool-call bleed while preserving fenced and inline code blocks", () => {
	const bled = stripLeakedToolMarkup("Looks good\nreply_to</arg_key><arg_value>4201</arg_value>");
	assert.equal(bled.text, "Looks good");
	assert.equal(bled.leakedReplyTo, 4201);
	assert.equal(bled.stripped, true);

	const paramTag = stripLeakedToolMarkup(
		'Hello <parameter name="reply_to">77</parameter><tool_call>{"name":"send"}</tool_call>',
	);
	assert.equal(paramTag.text, "Hello");
	assert.equal(paramTag.leakedReplyTo, 77);
	assert.equal(paramTag.stripped, true);

	const argPair = stripLeakedToolMarkup("Done <arg_key>reaction</arg_key><arg_value>🔥</arg_value>");
	assert.equal(argPair.text, "Done");
	assert.equal(argPair.leakedReplyTo, null);
	assert.equal(argPair.stripped, true);

	const codeDiscussion =
		"Inline `<tool_call><arg_key>reply_to</arg_key><arg_value>12</arg_value></tool_call>` stays.\n" +
		'```xml\n<tool_call>\n  <parameter name="reply_to">99</parameter>\n  <!-- $& $$ -->\n</tool_call>\n```';
	const preserved = stripLeakedToolMarkup(codeDiscussion);
	assert.equal(preserved.text, codeDiscussion);
	assert.equal(preserved.leakedReplyTo, null);
	assert.equal(preserved.stripped, false);

	// Longer closing fence closes a shorter opening fence, and trailing spaces inside code survive cleanup.
	const longerFenceWithBleed =
		"```txt\nkeep trailing spaces   \n<tool_call>inside</tool_call>\n````\nreply_to</arg_key><arg_value>88</arg_value>";
	const longerResult = stripLeakedToolMarkup(longerFenceWithBleed);
	assert.equal(longerResult.text, "```txt\nkeep trailing spaces   \n<tool_call>inside</tool_call>\n````");
	assert.equal(longerResult.leakedReplyTo, 88);
	assert.equal(longerResult.stripped, true);
});

test("sanitizeOutboundParams rescues only validated reply_to IDs across message and rich", () => {
	const existing = new Set([101]);
	const rescued = sanitizeOutboundParams(
		{ message: "See you soon\nreply_to</arg_key><arg_value>101</arg_value>" },
		(id) => existing.has(id),
	);
	assert.equal(rescued.params.message, "See you soon");
	assert.equal(rescued.params.reply_to, 101);
	assert.equal(rescued.rescuedReplyTo, 101);
	assert.equal(rescued.stripped, true);

	const unknown = sanitizeOutboundParams({ rich: '## Summary\n<parameter name="reply_to">999</parameter>' }, (id) =>
		existing.has(id),
	);
	assert.equal(unknown.params.rich, "## Summary");
	assert.equal(unknown.params.reply_to, undefined);
	assert.equal(unknown.rescuedReplyTo, null);
	assert.equal(unknown.stripped, true);

	// Explicit reply_to is never overwritten by a leaked tag.
	const explicit = sanitizeOutboundParams(
		{ message: "Hi <arg_key>reply_to</arg_key><arg_value>101</arg_value>", reply_to: 55 },
		(id) => existing.has(id),
	);
	assert.equal(explicit.params.reply_to, 55);
	assert.equal(explicit.rescuedReplyTo, null);
});

test("executeAgentSend sanitizes leaked markup in preflight and rescues only real group messages", async () => {
	const db = openDb(":memory:");
	const chatId = -1001234567890;
	db.prepare("INSERT INTO messages (chat_id, message_id, date, text) VALUES (?, ?, ?, ?)").run(
		chatId,
		500,
		1_700_000_000,
		"original message",
	);

	const sentCalls: { text: string; replyTo: number | undefined }[] = [];
	const mockApi = {
		sendMessageWithHtml: async (_chatId: number, html: string, replyTo?: number) => {
			sentCalls.push({ text: html, replyTo });
			return { message_id: 600 + sentCalls.length, chat: { id: chatId }, date: 1_700_000_010, text: html };
		},
		sendMessage: async (_chatId: number, text: string, replyTo?: number) => {
			sentCalls.push({ text, replyTo });
			return { message_id: 600 + sentCalls.length, chat: { id: chatId }, date: 1_700_000_010, text };
		},
	} as unknown as BotApi;

	const logged: LogRecord[] = [];
	const restoreLog = setLogSink((line) => logged.push(JSON.parse(line) as LogRecord));
	try {
		// Real message #500 is rescued; markup is stripped and only a boolean flag is logged (no text or raw ID).
		await executeAgentSend(
			{ message: "secret-body-text\nreply_to</arg_key><arg_value>500</arg_value>" },
			{ db, api: mockApi, chatId, allowedReactions: null, box: null, triggerMessageId: 500 },
		);
		assert.deepEqual(sentCalls[0], { text: "secret-body-text", replyTo: 500 });
		const warn = logged.find((e) => e.component === "agent_send" && e.event === "sanitized_tool_markup");
		assert.ok(warn);
		assert.equal(warn.fields?.rescued_reply_to, true);
		assert.ok(!JSON.stringify(warn).includes("secret-body-text"));

		// A text-rescued reply_to must not satisfy reaction's requirement for an explicit structured reply_to.
		await assert.rejects(
			executeAgentSend(
				{ message: "react attempt\nreply_to</arg_key><arg_value>500</arg_value>", reaction: "👍" },
				{ db, api: mockApi, chatId, allowedReactions: null, box: null, triggerMessageId: 500 },
			),
			/reaction requires reply_to/,
		);

		// Nonexistent #999 is stripped and NOT rescued.
		await executeAgentSend(
			{ message: "still works<arg_key>reply_to</arg_key><arg_value>999</arg_value>" },
			{ db, api: mockApi, chatId, allowedReactions: null, box: null, triggerMessageId: 500 },
		);
		assert.deepEqual(sentCalls[1], { text: "still works", replyTo: undefined });

		// Markup-only payload is rejected instead of sending empty text.
		await assert.rejects(
			executeAgentSend(
				{ message: "<tool_call>junk</tool_call>" },
				{ db, api: mockApi, chatId, allowedReactions: null, box: null, triggerMessageId: 500 },
			),
			/send requires at least one/,
		);
	} finally {
		restoreLog();
		db.close();
	}
});
