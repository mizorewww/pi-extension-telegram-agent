// Decider prefers native Pi classifiers, falls back to chat models with strict JSON parsing, bounded media, and startup validation.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { Api, AssistantMessage, ClassifierApi, ClassifierModel, Context, Model } from "@earendil-works/pi-ai";
import { createDecider, parseDeciderProbability } from "../src/agent/decider.ts";
import { PiModelConfigurationError } from "../src/agent/model-runtime.ts";
import { setLogSink } from "../src/observability/log.ts";

const baseUsage = {
	input: 120,
	output: 8,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 128,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function mockClassifier(input: ("text" | "image")[]): ClassifierModel<ClassifierApi> {
	return {
		id: "fixture-classifier",
		name: "Fixture Classifier",
		api: "pi-decision",
		provider: "openrouter",
		baseUrl: "https://example.invalid",
		input,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 32_768,
	} as ClassifierModel<ClassifierApi>;
}

function mockChatModel(input: ("text" | "image")[]): Model<Api> {
	return {
		id: "fixture-chat",
		name: "Fixture Chat",
		api: "openai-completions",
		provider: "openai",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 65_536,
		maxTokens: 4096,
	} as Model<Api>;
}

function mockAssistant(text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "openai",
		model: "fixture-chat",
		usage: baseUsage,
		stopReason,
		timestamp: 0,
	};
}

test("native classifier takes precedence over chat model fallback", async () => {
	const classifier = mockClassifier(["text"]);
	const chat = mockChatModel(["text", "image"]);
	let classifyCalls = 0;
	let completeCalls = 0;
	const decider = createDecider(
		{
			getModelOfType: ((type: string) => (type === "classifier" ? classifier : undefined)) as any,
			getModel: () => chat,
			hasConfiguredAuth: () => true,
			classify: async () => {
				classifyCalls++;
				return {
					api: "pi-decision",
					provider: "openrouter",
					model: classifier.id,
					answers: { reply: { type: "bool", probability: 0.64 } },
					stopReason: "stop",
					timestamp: 0,
				};
			},
			completeSimple: async () => {
				completeCalls++;
				return mockAssistant('{"p":0.1}');
			},
		},
		{ provider: "openrouter", model: "fixture-classifier", threshold: 0.18, examplesPath: null },
		"Mochi",
	);

	assert.equal(decider.seesImages, false);
	assert.equal(await decider.decide({ earlier: "", recent: "hello", media: [] }), 0.64);
	assert.equal(classifyCalls, 1);
	assert.equal(completeCalls, 0);
});

test("chat model fallback forwards up to 4 images, logs usage, and requires complete JSON + stop", async () => {
	const chat = mockChatModel(["text", "image"]);
	const seenContexts: Context[] = [];
	const logs: string[] = [];
	const restoreLog = setLogSink((line) => logs.push(line));
	const responses = [
		mockAssistant('{"p": 0.72}'),
		mockAssistant('```json\n{"p": 0.42}\n```'),
		mockAssistant('{"p": 0.5}', "length"),
		mockAssistant('{"p": 0.5}', "error"),
		mockAssistant("I think 0.8 sounds right"),
		mockAssistant('{"p": 0.'),
	];
	try {
		const decider = createDecider(
			{
				getModelOfType: (() => undefined) as any,
				getModel: () => chat,
				hasConfiguredAuth: () => true,
				classify: async () => {
					throw new Error("classifier path should not run");
				},
				completeSimple: async (_model, context, options) => {
					seenContexts.push(context);
					assert.equal(options?.cacheRetention, "none");
					assert.equal(options?.maxTokens, 32);
					assert.equal(options?.temperature, 0);
					assert.ok(options?.signal instanceof AbortSignal);
					const next = responses.shift();
					if (!next) throw new Error("network failure");
					return next;
				},
			},
			{ provider: "openai", model: "fixture-chat", threshold: 0.18, examplesPath: null },
			"Mochi",
		);

		assert.equal(decider.seesImages, true);
		const slice = {
			earlier: "[10:00] #1 Alice: hi",
			recent: "[10:01] #2 Bob: check these",
			media: [1, 2, 3, 4, 5].map((i) => ({
				messageId: i,
				kind: "photo",
				images: [{ mimeType: "image/jpeg", bytes: new Uint8Array([i, i + 1]) }],
			})),
		};
		assert.equal(await decider.decide(slice), 0.72);
		const userContent = seenContexts[0]!.messages[0]!.content;
		assert.ok(Array.isArray(userContent));
		const imageParts = userContent.filter((part) => part.type === "image");
		assert.equal(imageParts.length, 4);
		assert.equal(imageParts[0]!.data, Buffer.from([1, 2]).toString("base64"));

		// Markdown-fenced single JSON object succeeds.
		assert.equal(await decider.decide({ earlier: "", recent: "x", media: [] }), 0.42);
		// Non-stop reasons (including truncated length), prose, truncated JSON, and network errors all degrade to null.
		assert.equal(await decider.decide({ earlier: "", recent: "x", media: [] }), null);
		assert.equal(await decider.decide({ earlier: "", recent: "x", media: [] }), null);
		assert.equal(await decider.decide({ earlier: "", recent: "x", media: [] }), null);
		assert.equal(await decider.decide({ earlier: "", recent: "x", media: [] }), null);
		assert.equal(await decider.decide({ earlier: "", recent: "x", media: [] }), null);

		// Usage was logged for every returned response before parsing/rejection (6 responses total).
		const usageLogs = logs
			.map((line) => JSON.parse(line) as { component: string; event: string; fields?: Record<string, unknown> })
			.filter((entry) => entry.component === "decider" && entry.event === "response");
		assert.equal(usageLogs.length, 6);
		assert.equal(usageLogs[0]!.fields?.input_tokens, 120);
		assert.equal(usageLogs[0]!.fields?.output_tokens, 8);
	} finally {
		restoreLog();
	}

	// Direct strict parser boundary checks.
	assert.equal(parseDeciderProbability('{"p": 0}'), 0);
	assert.equal(parseDeciderProbability('{"p": 1}'), 1);
	assert.equal(parseDeciderProbability('```\n{"p": 0.35}\n```'), 0.35);
	assert.equal(parseDeciderProbability("0.9"), null);
	assert.equal(parseDeciderProbability('Sure: {"p": 0.8}'), null);
	assert.equal(parseDeciderProbability('{"p": 0.8'), null);
	assert.equal(parseDeciderProbability('{"p": 1.5}'), null);
	assert.equal(parseDeciderProbability('{"p": -0.2}'), null);
	assert.equal(parseDeciderProbability('{"probability": 0.5}'), null);
});

test("unknown or unauthenticated decider model fails at startup", () => {
	const baseRuntime = {
		getModelOfType: (() => undefined) as any,
		getModel: () => undefined,
		hasConfiguredAuth: () => true,
		classify: async () => {
			throw new Error("unused");
		},
		completeSimple: async () => {
			throw new Error("unused");
		},
	};
	assert.throws(
		() =>
			createDecider(
				baseRuntime,
				{ provider: "openai", model: "missing", threshold: 0.18, examplesPath: null },
				"Mochi",
			),
		(error: unknown) => error instanceof PiModelConfigurationError && error.category === "unknown_model",
	);
	assert.throws(
		() =>
			createDecider(
				{ ...baseRuntime, getModel: () => mockChatModel(["text"]), hasConfiguredAuth: () => false },
				{ provider: "openai", model: "fixture-chat", threshold: 0.18, examplesPath: null },
				"Mochi",
			),
		(error: unknown) => error instanceof PiModelConfigurationError && error.category === "unauthenticated_provider",
	);
});
