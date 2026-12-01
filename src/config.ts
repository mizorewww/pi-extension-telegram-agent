// The only configuration source: trusted `telegram.config.ts` in TG_CONFIG_DIR plus `.env`
// (`key: value`) for Telegram and TinyFish secrets. All model/classifier/embedding credentials stay in Pi's auth store.
// Validation collects every error and throws one ConfigError listing them all.

import { readFileSync, existsSync, statSync } from "node:fs";
import { join, resolve, isAbsolute } from "node:path";
import { homedir } from "node:os";
import { createJiti } from "jiti";
import {
	arr,
	bool,
	compile,
	int,
	num,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	union,
	unsafe,
} from "@earendil-works/pi-schema";
import type { ModelThinkingLevel as ThinkingLevel } from "@earendil-works/pi-ai";
import type { BoxConfig } from "./sandbox/box.ts";
import type { TasksConfig } from "./tasks/manager.ts";
import { loadPiModelDefaults, type PiModelDefaults } from "./agent/model-runtime.ts";
import { DEFAULT_DECIDER_THRESHOLD } from "./agent/decider.ts";
import { validateOneBotWsUrl } from "./onebot/ws-client.ts";
import type { TransportPlatform } from "./transport/types.ts";

/** Pi keeps this much room for the next response; compaction_threshold must leave it free. */
export const MIN_COMPACTION_RESERVE = 16_384;
export const DEFAULT_BOX_IMAGE = "tg-box:5";
export const DEFAULT_SEMANTIC_DIMENSIONS = 768;

type CacheRetention = "none" | "short" | "long";
/** "off": placeholders only; "hybrid": the chat model describes each new medium once as text. */
export type MediaMode = "off" | "hybrid";

const text = str({ pattern: "\\S" });
const positive = num({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const reasoning = oneOf(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const modelRef = str({ pattern: "^[^/\\s]+/\\S+$" });
const workflowsSchema = unsafe<Record<string, string>>({
	type: "object",
	propertyNames: str({ pattern: "^[a-z][a-z0-9_-]{0,31}$" }),
	additionalProperties: text,
	minProperties: 1,
});
export const configSchema = obj({
	transport: opt(oneOf(["telegram", "onebot"])),
	group_peer_id: opt(union([str(), num()])),
	name: opt(str()),
	token_env: opt(text),
	onebot: opt(
		obj({
			ws_url: text,
			bot_id: union([str({ pattern: "^\\d+$" }), int({ minimum: 1 })]),
			group_id: union([str({ pattern: "^\\d+$" }), int({ minimum: 1 })]),
			access_token_env: opt(text),
			allow_remote: opt(bool()),
			sticker_dir: opt(text),
		}),
	),
	persona_path: text,
	timezone: opt(text),
	provider: opt(text),
	model: opt(text),
	reasoning_effort: opt(reasoning),
	cache_retention: opt(oneOf(["none", "short", "long"])),
	compaction_threshold: opt(positive),
	compaction_keep_recent: opt(positive),
	compaction_model: opt(modelRef),
	cooldown_ms: opt(num({ minimum: 0 })),
	provider_timeout_ms: opt(num({ minimum: 1000, maximum: 3_600_000 })),
	provider_retries: opt(int({ minimum: 0, maximum: 5 })),
	decider: opt(
		obj({
			model: modelRef,
			threshold: opt(num({ minimum: 0, maximum: 1 })),
			examples_path: opt(text),
		}),
	),
	semantic: opt(
		obj({
			model: modelRef,
			dimensions: opt(int({ minimum: 64, maximum: 4096 })),
			query_prefix: opt(str()),
		}),
	),
	tools: opt(
		obj({
			send: opt(bool()),
			search: opt(bool()),
			codemode: opt(bool()),
			sandbox: opt(bool()),
			tasks: opt(bool()),
		}),
	),
	sticker_sets: opt(arr(text)),
	context_window: opt(int({ minimum: MIN_COMPACTION_RESERVE * 2, maximum: 10_000_000 })),
	media: opt(
		obj({
			mode: opt(oneOf(["off", "hybrid"])),
			max_per_turn: opt(int({ minimum: 0, maximum: 16 })),
			concurrency: opt(int({ minimum: 1, maximum: 16 })),
		}),
	),
	sandbox: opt(
		obj({
			name: opt(str({ pattern: "^[a-z0-9][a-z0-9_-]{0,47}$" })),
			image: opt(text),
			docker_host: opt(text),
			memory: opt(text),
			cpus: opt(num({ minimum: 0.1, maximum: 64 })),
			pids: opt(int({ minimum: 16, maximum: 65_536 })),
			network: opt(bool()),
		}),
	),
	tasks: opt(
		obj({
			workflows: workflowsSchema,
			max_running: opt(int({ minimum: 1, maximum: 8 })),
			timeout_minutes: opt(num({ minimum: 1, maximum: 1440 })),
		}),
	),
	raw_update_retention_days: opt(num({ minimum: 1, maximum: 3650 })),
	message_event_retention_days: opt(num({ minimum: 1, maximum: 3650 })),
	telegram_admins: opt(arr(int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }), { uniqueItems: true })),
});
const configValidator = compile(configSchema);
export type TelegramConfigInput = Static<typeof configSchema>;
export type TelegramAdmin = number;

/** A Pi classifier model that decides whether an unaddressed message deserves a reply. */
export interface DeciderConfig {
	provider: string;
	model: string;
	threshold: number;
	/** Deployment-specific labelled examples (markdown), appended to the decider instructions. */
	examplesPath: string | null;
}

/** OpenAI-compatible `/embeddings` model served through a configured Pi provider. */
export interface SemanticConfig {
	provider: string;
	model: string;
	dimensions: number;
	queryPrefix: string;
}

export interface BotConfig {
	name: string;
	token: string;
	personaPath: string;
	/** Quiet time after a turn before unaddressed messages are judged again. */
	cooldownMs: number;
	/** Null: every unaddressed human message gets a turn. */
	decider: DeciderConfig | null;
	provider: string;
	model: string;
	reasoningEffort: ThinkingLevel;
	compactionThreshold: number;
	compactionKeepRecent: number;
	/** Writes compaction summaries instead of the chat model; null: the chat model does. */
	compactionModel: { provider: string; model: string } | null;
	cacheRetention: CacheRetention;
	providerTimeoutMs: number;
	providerRetries: number;
	tools: { send: boolean; search: boolean; codemode: boolean; sandbox: boolean; tasks: boolean };
	stickerSets: string[];
}

export interface RetentionConfig {
	rawUpdateDays: number;
	messageEventDays: number;
}

export interface OneBotConfig {
	wsUrl: string;
	botId: string;
	groupId: string;
	accessToken: string;
	allowRemote: boolean;
	stickerDir: string | null;
}

export interface AppConfig {
	transport: TransportPlatform;
	configDir: string;
	dataDir: string;
	dbPath: string;
	timezone: string;
	groupPeerId: number;
	/** Telegram: `-100<groupPeerId>`; OneBot: numeric group_id. */
	groupChatId: number;
	bot: BotConfig;
	onebot: OneBotConfig | null;
	semantic: SemanticConfig | null;
	tinyfishApiKey: string;
	contextWindow: number;
	media: { mode: MediaMode; maxPerTurn: number; concurrency: number };
	/** Work box settings; null when the deployment has no sandbox section. */
	sandbox: BoxConfig | null;
	/** Background task workflows; null when the deployment has no tasks section. */
	tasks: TasksConfig | null;
	retention: RetentionConfig;
	/** Deny-by-default allowlist for mutating Telegram control commands. */
	telegramAdmins: TelegramAdmin[];
}

export class ConfigError extends Error {
	constructor(public readonly errors: string[]) {
		super(`invalid configuration:\n${errors.join("\n")}`);
		this.name = "ConfigError";
	}
}

export function parseEnvFile(path: string): Record<string, string> {
	const out: Record<string, string> = {};
	if (!existsSync(path)) return out;
	for (const line of readFileSync(path, "utf8").split("\n")) {
		const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/);
		if (m) out[m[1]!] = m[2]!.trim();
	}
	return out;
}

/**
 * Accept a bare positive peer id, its negative form, or the `-100…` chat id. The prefix is only
 * stripped when enough digits remain to be a real peer id. NaN when not a positive integer.
 */
export function normalizePeerId(raw: string | number): number {
	let digits = String(raw).trim().replace(/^-/, "");
	if (digits.startsWith("100") && digits.length > 11) digits = digits.slice(3);
	const n = Number(digits);
	return Number.isInteger(n) && n > 0 ? n : NaN;
}

function resolvePath(rootDir: string, p: string): string {
	if (isAbsolute(p)) return resolve(p);
	if (p.startsWith("~/")) return join(homedir(), p.slice(2));
	return resolve(rootDir, p);
}

function validTimeZone(zone: string): boolean {
	try {
		new Intl.DateTimeFormat(undefined, { timeZone: zone });
		return true;
	} catch {
		return false;
	}
}

function splitModelRef(ref: string): { provider: string; model: string } {
	const slash = ref.indexOf("/");
	return { provider: ref.slice(0, slash), model: ref.slice(slash + 1) };
}

const configJiti = createJiti(import.meta.url, { interopDefault: false, moduleCache: false });

export function configDirectory(): string {
	return resolve(process.env.TG_CONFIG_DIR || "/etc/pi-telegram-agent");
}

export function stateDirectory(): string {
	return resolve(process.env.TG_STATE_DIR || "/var/lib/pi-telegram-agent");
}

export function defaultConfigPath(rootDir = configDirectory()): string {
	return join(rootDir, "telegram.config.ts");
}

export function loadConfigSource(path: string): TelegramConfigInput {
	if (!existsSync(path)) {
		throw new ConfigError([
			`[config] missing configuration: ${path}`,
			"[config] copy telegram.config.example.ts to telegram.config.ts and fill it in",
		]);
	}
	let loaded: unknown;
	try {
		loaded = configJiti.evalModule(readFileSync(path, "utf8"), { filename: path, async: false });
	} catch (error) {
		throw new ConfigError([
			`[config] ${path}: unable to load trusted TypeScript: ${error instanceof Error ? error.message : String(error)}`,
		]);
	}
	const source = loaded && typeof loaded === "object" && "default" in loaded ? loaded.default : loaded;
	if (!configValidator.check(source))
		throw new ConfigError(configValidator.errors(source).map((error) => `[config] ${error.path}: ${error.message}`));
	return source as TelegramConfigInput;
}

/** Shape and range checks that need no Pi state; secrets are only checked for presence. */
function validate(
	rootDir: string,
	raw: TelegramConfigInput,
	env: Record<string, string | undefined>,
	identityOnly: boolean,
): string[] {
	const errors: string[] = [];
	const transport = raw.transport ?? "telegram";
	if (transport === "telegram") {
		if (!raw.token_env) errors.push("[config] token_env: required for telegram transport");
		else if (!identityOnly && !env[raw.token_env]) errors.push(`[config] token_env: missing env key ${raw.token_env}`);
	} else if (!raw.onebot) {
		errors.push("[config] onebot: required when transport is 'onebot'");
	} else {
		try {
			validateOneBotWsUrl(raw.onebot.ws_url, raw.onebot.allow_remote === true);
		} catch (error) {
			errors.push(`[config] onebot.ws_url: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (!identityOnly && raw.onebot.access_token_env && !env[raw.onebot.access_token_env]) {
			errors.push(`[config] onebot.access_token_env: missing env key ${raw.onebot.access_token_env}`);
		}
		if (raw.onebot.sticker_dir) {
			const dir = resolvePath(rootDir, raw.onebot.sticker_dir);
			if (!existsSync(dir) || !statSync(dir).isDirectory()) {
				errors.push("[config] onebot.sticker_dir: must be an existing directory");
			}
		}
	}
	if (raw.timezone !== undefined && !validTimeZone(raw.timezone.trim()))
		errors.push("[config] timezone: must be a valid IANA time zone (e.g. Asia/Singapore or UTC)");
	const persona = resolvePath(rootDir, raw.persona_path);
	if (!existsSync(persona) || !statSync(persona).isFile())
		errors.push("[config] persona_path: persona must be a readable file");
	if (raw.decider?.examples_path) {
		const examples = resolvePath(rootDir, raw.decider.examples_path);
		if (!existsSync(examples) || !statSync(examples).isFile())
			errors.push("[config] decider.examples_path: must be a readable file");
	}
	if (raw.semantic && !raw.tools?.codemode) errors.push("[config] semantic: needs tools.codemode (tg_messages)");
	if (raw.tools?.sandbox && !raw.sandbox) errors.push("[config] tools.sandbox: needs sandbox configuration");
	if (raw.tools?.tasks && (!raw.tools.sandbox || !raw.tasks))
		errors.push("[config] tools.tasks: needs sandbox and tasks configuration");
	if (raw.tasks) {
		if (!raw.sandbox) errors.push("[config] tasks require sandbox configuration");
		for (const [name, dir] of Object.entries(raw.tasks.workflows))
			if (!existsSync(join(resolvePath(rootDir, dir), "AGENTS.md")))
				errors.push(`[config] workflow ${name}: directory must contain AGENTS.md`);
	}
	return errors;
}

export interface LoadConfigOptions {
	/** Explicit runtime data directory for embedders; independent of the configuration directory. */
	stateDir?: string;
	/** Explicit trusted local .ts source; config writes validate a temporary copy through it. */
	configPath?: string;
	/** Deterministic injection for tests/embedders; production reads merged Pi settings. */
	piModelDefaults?: PiModelDefaults;
	/**
	 * Offline diagnostics: never consult Pi settings or require secrets. Model fields the file
	 * omits stay empty and tokens are blank.
	 */
	identityOnly?: boolean;
}

export function loadConfig(rootDir = configDirectory(), options: LoadConfigOptions = {}): AppConfig {
	rootDir = resolve(rootDir);
	const identityOnly = options.identityOnly === true;
	const env = identityOnly ? {} : { ...parseEnvFile(join(rootDir, ".env")), ...process.env };
	const raw = loadConfigSource(options.configPath ?? defaultConfigPath(rootDir));
	const errors = validate(rootDir, raw, env, identityOnly);
	if (errors.length > 0) throw new ConfigError(errors);

	const trim = (value?: string) => value?.trim();
	const defaultTz = process.env.TZ?.trim();
	const timezone =
		trim(raw.timezone) ||
		(defaultTz && validTimeZone(defaultTz) ? defaultTz : null) ||
		Intl.DateTimeFormat().resolvedOptions().timeZone ||
		"UTC";
	const needsPiDefaults = !identityOnly && (trim(raw.provider) == null || trim(raw.model) == null);
	const pi =
		options.piModelDefaults ??
		(needsPiDefaults ? loadPiModelDefaults(rootDir) : { provider: undefined, model: undefined });
	const provider = trim(raw.provider) ?? pi.provider ?? "";
	// A provider switch without a model must not inherit Pi's model for another provider.
	const model = trim(raw.model) ?? (trim(raw.provider) && trim(raw.provider) !== pi.provider ? "" : (pi.model ?? ""));
	if (!identityOnly && !provider) errors.push("[config] provider: select one in config or Pi /model");
	if (!identityOnly && !model)
		errors.push(`[config] provider "${provider}" has no model; select both in config or Pi /model`);

	const transport: TransportPlatform = raw.transport ?? "telegram";
	const contextWindow = raw.context_window ?? 65_536;
	const maxThreshold = contextWindow - MIN_COMPACTION_RESERVE;
	const media = raw.media ?? {};
	const mediaMode = media.mode ?? "off";
	const onebot: OneBotConfig | null =
		transport === "onebot" && raw.onebot
			? {
					wsUrl: raw.onebot.ws_url.trim(),
					botId: String(raw.onebot.bot_id),
					groupId: String(raw.onebot.group_id),
					accessToken: identityOnly || !raw.onebot.access_token_env ? "" : (env[raw.onebot.access_token_env] ?? ""),
					allowRemote: raw.onebot.allow_remote === true,
					stickerDir: raw.onebot.sticker_dir ? resolvePath(rootDir, raw.onebot.sticker_dir) : null,
				}
			: null;
	const groupPeerId =
		transport === "onebot" && onebot ? Number(onebot.groupId) : normalizePeerId(String(raw.group_peer_id ?? ""));
	if (!Number.isFinite(groupPeerId)) {
		errors.push(
			transport === "onebot"
				? "[config] onebot.group_id: required positive integer"
				: "[config] group_peer_id: required (bare positive peer id)",
		);
	}
	const compactionThreshold = raw.compaction_threshold ?? Math.floor(contextWindow / 2);
	if (compactionThreshold > maxThreshold)
		errors.push(
			`[config] compaction_threshold ${compactionThreshold}: effective trigger is capped at ${maxThreshold} (context_window ${contextWindow} minus ${MIN_COMPACTION_RESERVE} reserve); use a value <= ${maxThreshold}`,
		);
	const tools = raw.tools ?? {};
	const stickerSets =
		raw.sticker_sets && raw.sticker_sets.length > 0 ? [...raw.sticker_sets] : onebot?.stickerDir ? ["local"] : [];
	const bot: BotConfig = {
		name: trim(raw.name) || "bot",
		token: identityOnly || !raw.token_env ? "" : (env[raw.token_env] ?? ""),
		personaPath: resolvePath(rootDir, raw.persona_path),
		cooldownMs: raw.cooldown_ms ?? 2000,
		decider: raw.decider
			? {
					...splitModelRef(raw.decider.model),
					threshold: raw.decider.threshold ?? DEFAULT_DECIDER_THRESHOLD,
					examplesPath: raw.decider.examples_path ? resolvePath(rootDir, raw.decider.examples_path) : null,
				}
			: null,
		provider,
		model,
		reasoningEffort: raw.reasoning_effort ?? "off",
		compactionThreshold,
		compactionKeepRecent: raw.compaction_keep_recent ?? 20_000,
		compactionModel: raw.compaction_model ? splitModelRef(raw.compaction_model) : null,
		cacheRetention: raw.cache_retention ?? "short",
		providerTimeoutMs: raw.provider_timeout_ms ?? 300_000,
		providerRetries: raw.provider_retries ?? 2,
		tools: {
			send: tools.send !== false,
			search: tools.search === true,
			codemode: tools.codemode === true,
			sandbox: tools.sandbox === true,
			tasks: tools.tasks === true,
		},
		stickerSets,
	};
	const semantic: SemanticConfig | null = raw.semantic
		? {
				...splitModelRef(raw.semantic.model),
				dimensions: raw.semantic.dimensions ?? DEFAULT_SEMANTIC_DIMENSIONS,
				queryPrefix: raw.semantic.query_prefix ?? "",
			}
		: null;
	const tinyfishApiKey = env.tiny_fish_api_key ?? "";
	if (!identityOnly && !tinyfishApiKey && bot.tools.search)
		errors.push('[config] tools.search: needs "tiny_fish_api_key" in .env');
	if (errors.length > 0) throw new ConfigError(errors);

	const dataDir = resolve(options.stateDir ?? stateDirectory());
	return {
		transport,
		configDir: rootDir,
		dataDir,
		dbPath: join(dataDir, "agent.db"),
		timezone,
		groupPeerId,
		groupChatId: transport === "onebot" ? groupPeerId : Number(`-100${groupPeerId}`),
		bot,
		onebot,
		semantic,
		tinyfishApiKey,
		contextWindow,
		media: {
			mode: mediaMode,
			maxPerTurn: media.max_per_turn ?? 2,
			concurrency: media.concurrency ?? 2,
		},
		sandbox: raw.sandbox === undefined ? null : sandboxConfig(raw.sandbox, timezone),
		tasks: raw.tasks === undefined ? null : tasksConfig(rootDir, raw.tasks),
		retention: {
			rawUpdateDays: raw.raw_update_retention_days ?? 30,
			messageEventDays: raw.message_event_retention_days ?? 365,
		},
		telegramAdmins: raw.telegram_admins ?? [],
	};
}

function sandboxConfig(raw: NonNullable<TelegramConfigInput["sandbox"]>, timezone: string): BoxConfig {
	return {
		name: raw.name ?? "tg-box",
		image: raw.image ?? DEFAULT_BOX_IMAGE,
		dockerHost: raw.docker_host ?? "unix:///run/tgbox/docker.sock",
		memory: raw.memory ?? "1g",
		cpus: raw.cpus ?? 2,
		pids: raw.pids ?? 256,
		network: raw.network ?? true,
		timezone,
	};
}

function tasksConfig(rootDir: string, raw: NonNullable<TelegramConfigInput["tasks"]>): TasksConfig {
	return {
		workflows: Object.fromEntries(
			Object.entries(raw.workflows).map(([name, dir]) => [name, resolvePath(rootDir, dir)]),
		),
		maxRunning: raw.max_running ?? 2,
		timeoutMs: (raw.timeout_minutes ?? 45) * 60_000,
	};
}
