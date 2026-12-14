import {
	createAgentSessionServices,
	getAgentDir,
	type ModelRuntime,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { type AppConfig, MIN_COMPACTION_RESERVE } from "../config.ts";
import { createDecider, type Decider } from "./decider.ts";

export type PiModelDefaults = ReturnType<typeof loadPiModelDefaults>;

/** Read Pi's merged global/project defaults without copying or exposing credential data. */
export function loadPiModelDefaults(projectRoot: string, agentDir = getAgentDir()) {
	const settings = SettingsManager.create(projectRoot, agentDir);
	const loadErrors = settings.drainErrors();
	if (loadErrors.length > 0) {
		throw new Error(
			`Pi settings unavailable (${[...new Set(loadErrors.map((error) => error.scope))].join(",")}). Fix Pi settings, then restart.`,
		);
	}
	return { provider: settings.getDefaultProvider(), model: settings.getDefaultModel() };
}

/** The subset of Pi's ModelRuntime the daemon reads; Pi always provides all three. */
export type ConfigurableModelRuntime = Pick<ModelRuntime, "getModel" | "hasConfiguredAuth" | "getProviderAuthStatus">;

export type PiModelConfigurationCategory =
	| "runtime_unavailable"
	| "unknown_provider"
	| "unknown_model"
	| "unauthenticated_provider"
	| "unsupported_reasoning_effort"
	| "image_input_unsupported"
	| "context_window_too_small"
	| "compaction_window_too_small";

export interface PiModelSelection {
	provider: string;
	model: string;
	thinkingLevel?: ModelThinkingLevel;
	purpose?: string;
}

export class PiModelConfigurationError extends Error {
	readonly category: PiModelConfigurationCategory;
	constructor(category: PiModelConfigurationCategory, provider: string, model: string, purpose?: string) {
		super(
			`Pi model configuration invalid (${category}): ${provider}/${model}${purpose ? ` (${purpose})` : ""}. Check Pi /login and /model, then restart.`,
		);
		this.name = "PiModelConfigurationError";
		this.category = category;
	}
}

/** Pi owns catalog/auth; startup rejects unsupported configuration before polling Telegram. */
export function assertBotModelConfigured(bot: PiModelSelection, runtime: ConfigurableModelRuntime): void {
	const model = runtime.getModel(bot.provider, bot.model);
	const fail = (category: PiModelConfigurationCategory): never => {
		throw new PiModelConfigurationError(category, bot.provider, bot.model, bot.purpose);
	};
	if (!model) fail("unknown_model");
	if (bot.thinkingLevel != null && !getSupportedThinkingLevels(model!).includes(bot.thinkingLevel)) {
		fail("unsupported_reasoning_effort");
	}
	if (!runtime.hasConfiguredAuth(bot.provider)) fail("unauthenticated_provider");
}

export function chatModelIssue(runtime: ConfigurableModelRuntime, provider: string, id: string, hybrid: boolean) {
	const model = runtime.getModel(provider, id);
	if (!model) return "unknown_model";
	if (!runtime.hasConfiguredAuth(provider)) return "unauthenticated_provider";
	if (model.contextWindow <= MIN_COMPACTION_RESERVE) return "context_window_too_small";
	if (hybrid && !model.input.includes("image")) return "image_input_unsupported";
	return null;
}

/**
 * Single preflight shared by the daemon, check-config, and configure: validates the chat model,
 * compaction model, decider classifier, and semantic embedding provider against Pi's catalog/auth.
 */
export function preflightBotModels(config: AppConfig, runtime: ModelRuntime): { decider: Decider | null } {
	const { bot } = config;
	const issue = chatModelIssue(runtime, bot.provider, bot.model, config.media.mode === "hybrid");
	if (issue) throw new PiModelConfigurationError(issue, bot.provider, bot.model, "bot");
	if (!getSupportedThinkingLevels(runtime.getModel(bot.provider, bot.model)!).includes(bot.reasoningEffort))
		throw new PiModelConfigurationError("unsupported_reasoning_effort", bot.provider, bot.model, "bot");
	if (bot.compactionModel) {
		assertBotModelConfigured({ ...bot.compactionModel, purpose: "compaction" }, runtime);
		const summary = runtime.getModel(bot.compactionModel.provider, bot.compactionModel.model)!;
		if (summary.contextWindow <= bot.compactionThreshold)
			throw new PiModelConfigurationError(
				"compaction_window_too_small",
				bot.compactionModel.provider,
				bot.compactionModel.model,
				"compaction",
			);
	}
	if (config.semantic) {
		const { provider, model } = config.semantic;
		const definition = runtime.getProvider(provider);
		if (!definition?.baseUrl) throw new PiModelConfigurationError("unknown_provider", provider, model, "semantic");
		if (!runtime.hasConfiguredAuth(provider))
			throw new PiModelConfigurationError("unauthenticated_provider", provider, model, "semantic");
	}
	const decider = bot.decider ? createDecider(runtime, bot.decider, bot.name) : null;
	return { decider };
}

/**
 * Build the daemon's shared model runtime through Pi's resource loader so user-installed
 * provider extensions participate in the same catalog/auth/cost contract as interactive Pi.
 * Project extensions stay excluded: bot sessions own a fixed cache-visible extension set.
 */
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
		resourceLoaderOptions: {
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		},
	});
	return services.modelRuntime;
}

/** Create exactly one Pi-owned runtime and preflight every configured model before Telegram starts. */
export async function createSharedModelRuntime(
	bots: readonly PiModelSelection[],
	create: () => Promise<ModelRuntime> = () => createInstalledPiModelRuntime(),
	extraProviders: readonly string[] = [],
): Promise<ModelRuntime> {
	let runtime: ModelRuntime;
	try {
		runtime = await create();
		const registered = new Set(runtime.getRegisteredProviderIds());
		const selectedExtensionProviders = [...new Set([...bots.map((bot) => bot.provider), ...extraProviders])].filter(
			(provider) => registered.has(provider),
		);
		if (selectedExtensionProviders.length > 0) {
			await runtime.refresh({ providers: selectedExtensionProviders });
		}
	} catch {
		// Provider extensions can throw credential-bearing text; expose only the fixed category.
		throw new PiModelConfigurationError("runtime_unavailable", "<startup>", "<startup>");
	}
	for (const bot of bots) assertBotModelConfigured(bot, runtime);
	return runtime;
}

/** Refresh a separate catalog. Pi mutates even on malformed models.json or provider errors. */
export async function refreshCatalog(
	runtime: ModelRuntime,
	signal: AbortSignal,
	providers = runtime
		.getProviders()
		.map((p) => p.id)
		.filter((id) => runtime.hasConfiguredAuth(id)),
) {
	signal.throwIfAborted();
	const result = await runtime.refresh({ providers, force: true, signal });
	signal.throwIfAborted();
	if (result.aborted || result.errors.size || runtime.getError()) throw new Error("model_refresh_failed");
}

export type PiAuthSource = "stored" | "environment" | "configured";

/** Return only Pi's fixed non-sensitive auth source category. */
export function piAuthSource(runtime: ConfigurableModelRuntime, provider: string): PiAuthSource {
	const status = runtime.getProviderAuthStatus(provider);
	if (status?.configured && (status.source === "stored" || status.source === "environment")) return status.source;
	return "configured";
}

export type PiProviderFailureCategory =
	| PiModelConfigurationCategory
	| "oauth_refresh_failed"
	| "provider_auth_failed"
	| "provider_timeout"
	| "provider_aborted"
	| "provider_request_too_large"
	| "provider_request_failed";

/** Collapse untrusted provider/OAuth error text into a bounded non-secret category. */
export function classifyPiProviderFailure(error: unknown): PiProviderFailureCategory {
	if (error instanceof PiModelConfigurationError) return error.category;
	if (error instanceof DOMException) {
		if (error.name === "TimeoutError") return "provider_timeout";
		if (error.name === "AbortError") return "provider_aborted";
	}
	const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
	if (/oauth|refresh/i.test(text)) return "oauth_refresh_failed";
	if (/\bauth\b|unauthori[sz]ed|forbidden|\b401\b|\b403\b/i.test(text)) return "provider_auth_failed";
	if (/timeout|timed out/i.test(text)) return "provider_timeout";
	if (/abort/i.test(text)) return "provider_aborted";
	if (/request_too_large/i.test(text)) return "provider_request_too_large";
	return "provider_request_failed";
}
