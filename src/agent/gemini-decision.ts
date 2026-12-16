// Pi 1.10 has no Gemini Decisions API; this adds Google's decision models to Pi's own `google`
// provider, so they use its auth and Pi's `classify()` like any other classifier.
import type {
	ClassifierApi,
	ClassifierContext,
	ClassifierModel,
	ClassifierOptions,
	ClassifierResult,
	Provider,
} from "@earendil-works/pi-ai";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";

const API = "gemini-decisions";
const BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const MODELS: ClassifierModel<ClassifierApi>[] = [1, 2].map((n) => ({
	type: "classifier",
	id: `gemini-decision-${n}`,
	name: `Gemini Decision ${n}`,
	api: API,
	provider: "google",
	baseUrl: BASE_URL,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 262_144,
}));

export function googleWithDecisions(): Provider {
	const base = googleProvider() as Provider;
	return Object.assign(Object.create(base) as Provider, {
		getAllModels: () => [...(base.getAllModels?.() ?? base.getModels()), ...MODELS],
		classify,
	});
}

async function classify(
	model: ClassifierModel<ClassifierApi>,
	context: ClassifierContext,
	options?: ClassifierOptions,
): Promise<ClassifierResult> {
	const out: ClassifierResult = {
		api: model.api,
		provider: model.provider,
		model: model.id,
		answers: {},
		stopReason: "stop",
		timestamp: Date.now(),
	};
	try {
		const questions = Object.entries(context.questions).map(([id, q]) => {
			if (q.type !== "bool") throw new Error(`Gemini Decisions supports bool questions only: ${id}`);
			const criteria = { true_description: q.criteria.true, false_description: q.criteria.false };
			return [id, { type: "noul", instructions: q.instructions, criteria }] as const;
		});
		if (!options?.apiKey) throw new Error("Gemini Decisions needs a google API key");
		const res = await (options.fetch ?? fetch)(`${model.baseUrl.replace(/\/+$/, "")}/decisions`, {
			method: "POST",
			headers: { ...options.headers, "content-type": "application/json", "x-goog-api-key": options.apiKey },
			body: JSON.stringify({
				model: model.id,
				input: [
					{ type: "text", text: JSON.stringify({ state: context.state }) },
					...(context.images ?? []).map((i) => ({ type: "image", mime_type: i.mimeType, data: i.data })),
				],
				questions: Object.fromEntries(questions),
			}),
			redirect: "error",
			...(options.signal ? { signal: options.signal } : {}),
		});
		if (!res.ok) {
			await res.body?.cancel();
			throw new Error(`Gemini Decisions error (${res.status})`);
		}
		const body = (await res.json()) as { answers?: Record<string, { noul?: unknown }> };
		for (const [id] of questions) {
			const p = body.answers?.[id]?.noul;
			if (typeof p !== "number" || !(p >= 0 && p <= 1))
				throw new Error(`Gemini Decisions returned no answer for ${id}`);
			out.answers[id] = { type: "bool", probability: p };
		}
	} catch (err) {
		out.answers = {};
		out.stopReason = options?.signal?.aborted ? "aborted" : "error";
		out.errorMessage = err instanceof Error ? err.message : String(err);
	}
	return out;
}
