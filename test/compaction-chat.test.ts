// Chat compaction uses Pi Durable's native beforeCompact hook without leaking into default/child compaction, validates config bounds, and keeps background compaction non-blocking for ambient turns.

import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { Api, Context, Model, Models } from "@earendil-works/pi-ai";
import {
	CompactionEntry,
	CompactionTask,
	createRegistry,
	defineExtension,
	Harness,
	hook,
	MemoryStorage,
	type CompactionStatus,
	type ConversationId,
	type TaskId,
} from "@earendil-works/pi-durable";
import { ConfigError, loadConfig } from "../src/config.ts";
import { openDb } from "../src/db/db.ts";
import { buildChatCompactionContext, summarizeChatCompaction } from "../src/agent/compaction.ts";
import { guardModels } from "../src/agent/provider-guard.ts";
import { BotRuntime, hasForegroundCompaction } from "../src/agent/runtime.ts";
import type { BotApi } from "../src/telegram/api.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeFixtureConfig(extraFields: string): { root: string; stateDir: string } {
	const base = mkdtempSync(join(tmpdir(), "tg-compaction-"));
	roots.push(base);
	const root = join(base, "config");
	const stateDir = join(base, "state");
	mkdirSync(root);
	writeFileSync(join(root, "persona.md"), "fixture persona");
	writeFileSync(join(root, ".env"), "bot_token: fixture\n");
	writeFileSync(
		join(root, "telegram.config.ts"),
		`export default {
	group_peer_id: 1234567890,
	name: "Mochi",
	token_env: "bot_token",
	persona_path: "persona.md",
	provider: "openai",
	model: "fixture-chat",
	context_window: 65536,
	compaction_threshold: 32768,
	${extraFields}
};\n`,
	);
	return { root, stateDir };
}

function userTextOf(context: Context): string {
	const last = context.messages[context.messages.length - 1]!;
	if (typeof last.content === "string") return last.content;
	return last.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

test("beforeCompact hook rewrites only chat-mode root compaction while preserving transcript and summaryModel routing", async () => {
	const runScenario = async (style: "default" | "chat") => {
		const models = createModels();
		const faux = fauxProvider({
			models: [
				{ id: "chat-model", name: "Chat", contextWindow: 65_536, maxTokens: 4096 },
				{ id: "summary-model", name: "Summary", contextWindow: 65_536, maxTokens: 4096 },
			],
			tokensPerSecond: 100_000,
		});
		models.setProvider(faux.provider);
		faux.setResponses([
			fauxAssistantMessage("turn-1 reply"),
			fauxAssistantMessage("turn-2 reply"),
			fauxAssistantMessage("compacted summary text"),
		]);
		const recordedCalls: { modelId: string; context: Context }[] = [];
		const baseGuarded = guardModels(models, () => ({
			timeoutMs: 5_000,
			summaryModel: models.getModel(faux.provider.id, "summary-model"),
		}));
		const spyModels = new Proxy(baseGuarded, {
			get(target, prop) {
				if (prop === "completeSimple") {
					return (model: Model<Api>, context: Context, options?: Parameters<Models["completeSimple"]>[2]) => {
						recordedCalls.push({ modelId: model.id, context });
						return baseGuarded.completeSimple(model, context, options);
					};
				}
				const value = Reflect.get(target, prop, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});

		let rootConversationId: ConversationId | null = null;
		const registry = createRegistry();
		registry.install(
			defineExtension({
				name: "test-chat-compaction",
				hooks: [
					hook(CompactionTask, {
						beforeCompact: async (compaction, api, ctx) => {
							if (api.conversationId !== rootConversationId || style !== "chat") return undefined;
							return summarizeChatCompaction({
								compaction,
								api,
								ctx,
								modelRef: { provider: faux.provider.id, model: "chat-model" },
								botName: "Mochi",
								reserveTokens: 16_384,
							});
						},
					}),
				],
			}),
		);

		const harness = await Harness.open(
			new MemoryStorage(),
			{
				models: spyModels,
				registry,
				settings: () => ({
					compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 1, backgroundTokens: 0 },
				}),
			},
			BACKGROUND_CONTEXT,
		);
		try {
			const root = await harness.root(BACKGROUND_CONTEXT, {
				agent: { model: { provider: faux.provider.id, modelId: "chat-model" } },
			});
			rootConversationId = root.id;
			await (
				await root.submit(
					{
						type: "input",
						content:
							"<previous-summary>\nPrior anchor fact\n</previous-summary>\n[10:00:00] #10 Alice: lets meet Friday",
					},
					BACKGROUND_CONTEXT,
				)
			).wait(BACKGROUND_CONTEXT);
			await (await root.submit({ type: "input", content: "[10:05:00] #11 Bob: confirmed" }, BACKGROUND_CONTEXT)).wait(
				BACKGROUND_CONTEXT,
			);
			const compactTask = await root.compact("keep dates", BACKGROUND_CONTEXT);
			const settled = await harness.waitForTask(compactTask, BACKGROUND_CONTEXT);
			assert.equal(settled.state.outcome.status, "completed");
			const result = settled.state.outcome.result;
			if (result.submissionId) {
				await (await harness.submission(result.submissionId, BACKGROUND_CONTEXT))!.wait(BACKGROUND_CONTEXT);
			}
			const view = await root.context(BACKGROUND_CONTEXT);
			const compactionEntry = view.entries.find((entry) => entry.kind === CompactionEntry.kind);
			assert.ok(compactionEntry, "compaction summary entry must be committed");
			return { recordedCalls, compactionEntry };
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	};

	const defaultRun = await runScenario("default");
	const chatRun = await runScenario("chat");
	assert.equal(defaultRun.recordedCalls.length, 1);
	assert.equal(chatRun.recordedCalls.length, 1);

	const defaultUser = userTextOf(defaultRun.recordedCalls[0]!.context);
	const chatUser = userTextOf(chatRun.recordedCalls[0]!.context);
	assert.notEqual(chatUser, defaultUser);
	assert.ok(chatUser.includes("<conversation>"));
	assert.ok(chatUser.includes("</conversation>"));
	assert.ok(chatUser.includes("<previous-summary>\nPrior anchor fact\n</previous-summary>"));
	assert.ok(chatUser.includes("#10 Alice: lets meet Friday"));
	assert.ok(chatUser.includes("Additional focus: keep dates"));
	assert.ok(!chatUser.includes("## Goal"));
	assert.ok(!chatUser.includes("## Next Steps"));

	const built = buildChatCompactionContext(
		[
			{
				role: "user",
				content: [{ type: "text", text: "<summary>\nSaved history\n</summary>" }],
				timestamp: 0,
			},
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "private chain" },
					{ type: "text", text: "public answer" },
				],
				api: "openai-completions",
				provider: "openai",
				model: "m",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 0,
			},
		],
		"Mochi",
		undefined,
		0,
	);
	const builtText = userTextOf(built);
	assert.ok(builtText.includes("<summary>\nSaved history\n</summary>"));
	assert.ok(builtText.includes("public answer"));
	assert.ok(!builtText.includes("private chain"));
});

test("background compaction never blocks ambient routing gates", async () => {
	const taskId = 1 as TaskId<{ entryId?: never; submissionId?: never }>;
	const bg: CompactionStatus = { taskId, trigger: "threshold", blocking: false, attempt: 1 };
	const blocking: CompactionStatus = { taskId, trigger: "threshold", blocking: true, attempt: 1 };
	const manual: CompactionStatus = { taskId, trigger: "manual", blocking: false, attempt: 1 };
	assert.equal(hasForegroundCompaction(undefined), false);
	assert.equal(hasForegroundCompaction([bg]), false);
	assert.equal(hasForegroundCompaction([blocking]), true);
	assert.equal(hasForegroundCompaction([manual]), true);
	assert.equal(hasForegroundCompaction([bg, blocking]), true);

	// End-to-end BotRuntime invariant: an active background compaction keeps samplingState idle and admits ambient triggers.
	const { root, stateDir } = makeFixtureConfig(
		'provider: "faux",\n\tmodel: "chat-model",\n\tcontext_window: 32768,\n\tcompaction_threshold: 16384,\n\tcompaction_keep_recent: 1,\n\tcompaction_background_tokens: 16200,\n\tcooldown_ms: 0,\n\ttools: { send: false },',
	);
	const config = loadConfig(root, { stateDir });
	const db = openDb(":memory:");
	const models = createModels();
	const faux = fauxProvider({
		provider: "faux",
		models: [{ id: "chat-model", name: "Chat", contextWindow: 32_768, maxTokens: 4096 }],
		tokensPerSecond: 100_000,
	});
	models.setProvider(faux.provider);

	let compactionStarted!: () => void;
	const compactionStartedPromise = new Promise<void>((resolve) => {
		compactionStarted = resolve;
	});
	let releaseCompaction!: () => void;
	const compactionRelease = new Promise<void>((resolve) => {
		releaseCompaction = resolve;
	});

	const step = (reply: string) => async (_ctx: unknown, options?: { cacheRetention?: string }) => {
		if (options?.cacheRetention === "none") {
			compactionStarted();
			await compactionRelease;
			return fauxAssistantMessage("background summary");
		}
		return fauxAssistantMessage(reply);
	};
	faux.setResponses([step("turn-1 reply"), step("turn-2 reply"), step("ambient reply"), step("extra reply")]);

	const gatedModels = new Proxy(models, {
		get(target, prop) {
			if (prop === "hasConfiguredAuth") return () => true;
			const value = Reflect.get(target, prop, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});

	const api = {
		getChat: async () => ({}),
		sendChatAction: async () => {},
		getStickerSet: async () => ({ stickers: [] }),
	} as unknown as BotApi;

	const runtime = new BotRuntime(db, config.bot, config, gatedModels as any, {
		api,
		decider: null,
		videoTranscoder: false,
	});
	await runtime.init();
	try {
		const addMsg = (id: number, text: string) => {
			const date = 1754612345 + id;
			const payload = {
				chat_id: config.groupChatId,
				message_id: id,
				date,
				thread_id: null,
				sender_id: 100,
				display_name: "Alice",
				username: "alice",
				sender_tag: null,
				sender_chat: null,
				is_bot: 0,
				text,
				caption: null,
				entities: null,
				rich_message: null,
				reply_to_message_id: null,
				reply_to_sender_id: null,
				quote: null,
				forward_origin: null,
				edit_date: null,
				media: null,
			};
			db.prepare(
				`INSERT INTO messages (chat_id, message_id, date, sender_id, display_name, username, is_bot, text)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(config.groupChatId, id, date, 100, "Alice", "alice", 0, text);
			db.prepare(
				`INSERT INTO message_events (event_key, chat_id, message_id, revision, kind, event_date, payload_json)
				 VALUES (?, ?, ?, 0, 'message', ?, ?)`,
			).run(`msg:${id}`, config.groupChatId, id, date, JSON.stringify(payload));
		};

		addMsg(1, "first turn ".repeat(40));
		assert.equal(
			await runtime.trigger("direct", { chatId: config.groupChatId, messageId: 1, fromBot: false }),
			"started",
		);
		while ((await runtime.samplingState()) === "busy") await new Promise((r) => setTimeout(r, 10));

		addMsg(2, "second turn ".repeat(40));
		assert.equal(
			await runtime.trigger("direct", { chatId: config.groupChatId, messageId: 2, fromBot: false }),
			"started",
		);
		await Promise.race([
			compactionStartedPromise,
			new Promise((_, reject) => setTimeout(() => reject(new Error("background compaction did not start")), 5_000)),
		]);
		while ((await runtime.samplingState()) === "busy") await new Promise((r) => setTimeout(r, 10));

		// Background compaction is active (maintenance sees it), yet samplingState stays idle and ambient turn starts.
		assert.equal(await runtime.isBusyForMaintenance(), true);
		assert.equal(await runtime.samplingState(), "idle");
		addMsg(3, "ambient message during background compaction");
		assert.equal(
			await runtime.trigger("ambient", { chatId: config.groupChatId, messageId: 3, fromBot: false }),
			"started",
		);
	} finally {
		releaseCompaction();
		await runtime.stop();
		db.close();
	}
});

test("config validates compaction_style and compaction_background_tokens bounds", () => {
	const f0 = makeFixtureConfig("");
	const defaults = loadConfig(f0.root, { stateDir: f0.stateDir });
	assert.equal(defaults.bot.compactionStyle, "default");
	assert.equal(defaults.bot.compactionBackgroundTokens, 0);

	const f1 = makeFixtureConfig('compaction_style: "chat",\n\tcompaction_background_tokens: 4096,');
	const enabled = loadConfig(f1.root, { stateDir: f1.stateDir });
	assert.equal(enabled.bot.compactionStyle, "chat");
	assert.equal(enabled.bot.compactionBackgroundTokens, 4096);

	const f2 = makeFixtureConfig('compaction_style: "invalid",');
	assert.throws(() => loadConfig(f2.root, { stateDir: f2.stateDir }), ConfigError);

	const f3 = makeFixtureConfig("compaction_background_tokens: 32768,");
	assert.throws(() => loadConfig(f3.root, { stateDir: f3.stateDir }), ConfigError);
});
