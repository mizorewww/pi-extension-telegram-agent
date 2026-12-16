import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import {
	createAgentSessionServices,
	getAgentDir,
	type ModelRuntime,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { type AppConfig, MIN_COMPACTION_RESERVE } from "../config.ts";
import { createDecider, type Decider } from "./decider.ts";
import { googleWithDecisions } from "./gemini-decision.ts";

export type PiModelDefaults = ReturnType<typeof loadPiModelDefaults>;
type Category =
	| "runtime_unavailable"
	| "unknown_provider"
	| "unknown_model"
	| "unauthenticated_provider"
	| "unsupported_reasoning_effort"
	| "image_input_unsupported"
	| "context_window_too_small"
	| "compaction_window_too_small";

export function loadPiModelDefaults(projectRoot: string, agentDir = getAgentDir()) {
	const settings = SettingsManager.create(projectRoot, agentDir);
	const errors = settings.drainErrors();
	if (errors.length > 0) {
		throw new Error(
			`Pi settings unavailable (${[...new Set(errors.map((e) => e.scope))].join(",")}). Fix Pi settings, then restart.`,
		);
	}
	return { provider: settings.getDefaultProvider(), model: settings.getDefaultModel() };
}

export class PiModelConfigurationError extends Error {
	readonly category: Category;
	constructor(category: Category, provider: string, model: string, purpose?: string) {
		super(
			`Pi model configuration invalid (${category}): ${provider}/${model}${purpose ? ` (${purpose})` : ""}. Check Pi /login and /model, then restart.`,
		);
		this.name = "PiModelConfigurationError";
		this.category = category;
	}
}

export function chatModelIssue(
	runtime: Pick<ModelRuntime, "getModel" | "hasConfiguredAuth">,
	provider: string,
	id: string,
	hybrid: boolean,
): Category | null {
	const model = runtime.getModel(provider, id);
	if (!model) return "unknown_model";
	if (!runtime.hasConfiguredAuth(provider)) return "unauthenticated_provider";
	if (model.contextWindow <= MIN_COMPACTION_RESERVE) return "context_window_too_small";
	if (hybrid && !model.input.includes("image")) return "image_input_unsupported";
	return null;
}

export function preflightBotModels(config: AppConfig, runtime: ModelRuntime): { decider: Decider | null } {
	const { bot } = config;
	const fail = (category: Category, provider: string, model: string, purpose: string): never => {
		throw new PiModelConfigurationError(category, provider, model, purpose);
	};
	const issue = chatModelIssue(runtime, bot.provider, bot.model, config.media.mode === "hybrid");
	if (issue) fail(issue, bot.provider, bot.model, "bot");
	if (!getSupportedThinkingLevels(runtime.getModel(bot.provider, bot.model)!).includes(bot.reasoningEffort))
		fail("unsupported_reasoning_effort", bot.provider, bot.model, "bot");
	if (bot.compactionModel) {
		const { provider, model } = bot.compactionModel;
		const summary = runtime.getModel(provider, model);
		if (!summary) fail("unknown_model", provider, model, "compaction");
		if (!runtime.hasConfiguredAuth(provider)) fail("unauthenticated_provider", provider, model, "compaction");
		if (summary!.contextWindow <= bot.compactionThreshold)
			fail("compaction_window_too_small", provider, model, "compaction");
	}
	return { decider: bot.decider ? createDecider(runtime, bot.decider, bot.name) : null };
}

export async function createInstalledPiModelRuntime(
	options: { cwd?: string; agentDir?: string } = {},
): Promise<ModelRuntime> {
	const cwd = options.cwd ?? process.cwd();
	const agentDir = options.agentDir ?? getAgentDir();
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
	const services = await createAgentSessionServices({
		cwd,
		agentDir,
		settingsManager,
		resourceLoaderOptions: { noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true },
	});
	services.modelRuntime.registerNativeProvider(googleWithDecisions());
	return services.modelRuntime;
}

export async function refreshCatalog(
	runtime: ModelRuntime,
	signal: AbortSignal,
	providers = runtime
		.getProviders()
		.map((p) => p.id)
		.filter((id) => runtime.hasConfiguredAuth(id)),
): Promise<void> {
	signal.throwIfAborted();
	const result = await runtime.refresh({ providers, force: true, signal });
	signal.throwIfAborted();
	if (result.aborted || result.errors.size || runtime.getError()) throw new Error("model_refresh_failed");
}
