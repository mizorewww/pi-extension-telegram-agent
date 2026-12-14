import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { CacheRetentionSchema, ModelThinkingLevelSchema } from "@earendil-works/pi-ai/providers/model-schema";
import { DEFAULT_COMPACTION_POLICY } from "@earendil-works/pi-durable";
import * as s from "@earendil-works/pi-schema";
import { createJiti } from "jiti";
import { DEFAULT_DECIDER_THRESHOLD } from "./agent/decider.ts";
import { loadPiModelDefaults } from "./agent/model-runtime.ts";
import type { BoxConfig } from "./sandbox/box.ts";

export const MIN_COMPACTION_RESERVE = DEFAULT_COMPACTION_POLICY.reserveTokens;
export const DEFAULT_BOX_IMAGE = "tg-box:5";
export const DEFAULT_SEMANTIC_DIMENSIONS = 768;
export const CONFIG_DEFAULTS = {
	context_window: 65_536,
	reasoning_effort: "off",
	cache_retention: "short",
	compaction_keep_recent: DEFAULT_COMPACTION_POLICY.keepRecentTokens,
	cooldown_ms: 2000,
	provider_timeout_ms: 300_000,
	provider_retries: 2,
	raw_update_retention_days: 30,
	message_event_retention_days: 365,
} as const;

export interface RetentionConfig {
	rawUpdateDays: number;
	messageEventDays: number;
}

export type MediaMode = "off" | "hybrid";

export interface SemanticConfig {
	provider: string;
	model: string;
	dimensions: number;
	queryPrefix: string;
}

export interface TasksConfig {
	workflows: Record<string, string>;
	maxRunning: number;
	timeoutMs: number;
}

const text = s.str({ pattern: "\\S" });
const optText = s.opt(text);
const flag = s.opt(s.bool());
const pos = s.opt(s.num({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }));
const ref = s.str({ pattern: "^[^/\\s]+/\\S+$" });
const range = (minimum: number, maximum: number) => s.opt(s.int({ minimum, maximum }));
const workflowsSchema = s.unsafe<Record<string, string>>({
	type: "object",
	propertyNames: s.str({ pattern: "^[a-z][a-z0-9_-]{0,31}$" }),
	additionalProperties: text,
	minProperties: 1,
});

export const configSchema = s.obj({
	group_peer_id: s.union([s.str(), s.num()]),
	name: s.opt(s.str()),
	token_env: text,
	persona_path: text,
	timezone: optText,
	provider: optText,
	model: optText,
	reasoning_effort: s.opt(ModelThinkingLevelSchema),
	cache_retention: s.opt(CacheRetentionSchema),
	compaction_threshold: pos,
	compaction_keep_recent: pos,
	compaction_model: s.opt(ref),
	cooldown_ms: s.opt(s.num({ minimum: 0 })),
	provider_timeout_ms: s.opt(s.num({ minimum: 1000, maximum: 3_600_000 })),
	provider_retries: range(0, 5),
	decider: s.opt(s.obj({ model: ref, threshold: s.opt(s.num({ minimum: 0, maximum: 1 })), examples_path: optText })),
	semantic: s.opt(s.obj({ model: ref, dimensions: range(64, 4096), query_prefix: s.opt(s.str()) })),
	tools: s.opt(s.obj({ send: flag, search: flag, codemode: flag, sandbox: flag, tasks: flag })),
	sticker_sets: s.opt(s.arr(text)),
	context_window: range(MIN_COMPACTION_RESERVE * 2, 10_000_000),
	media: s.opt(
		s.obj({
			mode: s.opt(s.oneOf(["off", "hybrid"])),
			max_per_turn: range(0, 16),
			concurrency: range(1, 16),
		}),
	),
	sandbox: s.opt(
		s.obj({
			name: s.opt(s.str({ pattern: "^[a-z0-9][a-z0-9_-]{0,47}$" })),
			image: optText,
			docker_host: optText,
			memory: optText,
			cpus: s.opt(s.num({ minimum: 0.1, maximum: 64 })),
			pids: range(16, 65_536),
			network: flag,
		}),
	),
	tasks: s.opt(
		s.obj({
			workflows: workflowsSchema,
			max_running: range(1, 8),
			timeout_minutes: s.opt(s.num({ minimum: 1, maximum: 1440 })),
		}),
	),
	raw_update_retention_days: s.opt(s.num({ minimum: 1, maximum: 3650 })),
	message_event_retention_days: s.opt(s.num({ minimum: 1, maximum: 3650 })),
	telegram_admins: s.opt(s.arr(s.int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }), { uniqueItems: true })),
});
const configValidator = s.compile(configSchema);
const configJiti = createJiti(import.meta.url, { interopDefault: false, moduleCache: false });

export type TelegramConfigInput = s.Static<typeof configSchema>;

export interface LoadConfigOptions {
	stateDir?: string;
	configPath?: string;
	piModelDefaults?: ReturnType<typeof loadPiModelDefaults>;
	identityOnly?: boolean;
}

export class ConfigError extends Error {
	constructor(public readonly errors: string[]) {
		super(`invalid configuration:\n${errors.join("\n")}`);
		this.name = "ConfigError";
	}
}

export const configDirectory = (): string => resolve(process.env.TG_CONFIG_DIR || "/etc/pi-telegram-agent");
export const stateDirectory = (): string => resolve(process.env.TG_STATE_DIR || "/var/lib/pi-telegram-agent");
export const defaultConfigPath = (rootDir = configDirectory()): string => join(rootDir, "telegram.config.ts");

export function parseEnvFile(path: string): Record<string, string> {
	const out: Record<string, string> = {};
	if (!existsSync(path)) return out;
	for (const line of readFileSync(path, "utf8").split("\n")) {
		const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/);
		if (m) out[m[1]!] = m[2]!.trim();
	}
	return out;
}

export function normalizePeerId(raw: string | number): number {
	let digits = String(raw).trim().replace(/^-/, "");
	if (digits.startsWith("100") && digits.length > 11) digits = digits.slice(3);
	const n = Number(digits);
	return Number.isInteger(n) && n > 0 ? n : Number.NaN;
}

function fail(msg: string): never {
	throw new ConfigError([`[config] ${msg}`]);
}

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const resolvePath = (rootDir: string, p: string): string =>
	isAbsolute(p) ? resolve(p) : p.startsWith("~/") ? join(homedir(), p.slice(2)) : resolve(rootDir, p);
const isFile = (p: string): boolean => existsSync(p) && statSync(p).isFile();
const splitRef = (r: string) => ({ provider: r.slice(0, r.indexOf("/")), model: r.slice(r.indexOf("/") + 1) });
const validTz = (zone: string): boolean => {
	try {
		return Boolean(new Intl.DateTimeFormat(undefined, { timeZone: zone }));
	} catch {
		return false;
	}
};

export function loadConfigSource(path: string): TelegramConfigInput {
	if (!existsSync(path)) fail(`missing configuration: ${path}`);
	let loaded: unknown;
	try {
		loaded = configJiti.evalModule(readFileSync(path, "utf8"), { filename: path, async: false });
	} catch (e) {
		fail(`${path}: unable to load trusted TypeScript: ${e instanceof Error ? e.message : String(e)}`);
	}
	const source = loaded && typeof loaded === "object" && "default" in loaded ? loaded.default : loaded;
	if (isObj(source) && isObj(source.tools)) delete source.tools.semantic;
	const res = configValidator.validate(source);
	if (!res.ok) throw new ConfigError(res.errors.map((e) => `[config] ${e.path}: ${e.message}`));
	return res.value;
}

export function loadConfig(rootDir = configDirectory(), options: LoadConfigOptions = {}) {
	const configDir = resolve(rootDir);
	const idOnly = options.identityOnly === true;
	const env: Record<string, string | undefined> = idOnly ? {} : parseEnvFile(join(configDir, ".env"));
	if (!idOnly) Object.assign(env, process.env);
	const raw = { ...CONFIG_DEFAULTS, ...loadConfigSource(options.configPath ?? defaultConfigPath(configDir)) };

	const errors: string[] = [];
	if (!idOnly && !env[raw.token_env]) errors.push(`[config] token_env: missing env key ${raw.token_env}`);
	if (raw.timezone !== undefined && !validTz(raw.timezone.trim()))
		errors.push("[config] timezone: must be a valid IANA time zone (e.g. Asia/Singapore or UTC)");
	const personaPath = resolvePath(configDir, raw.persona_path);
	if (!isFile(personaPath)) errors.push("[config] persona_path: persona must be a readable file");
	const examplesPath = raw.decider?.examples_path ? resolvePath(configDir, raw.decider.examples_path) : null;
	if (examplesPath && !isFile(examplesPath)) errors.push("[config] decider.examples_path: must be a readable file");
	if (raw.semantic && !raw.tools?.codemode) errors.push("[config] semantic: needs tools.codemode (tg_messages)");
	if (raw.tools?.sandbox && !raw.sandbox) errors.push("[config] tools.sandbox: needs sandbox configuration");
	if (raw.tools?.tasks && (!raw.tools.sandbox || !raw.tasks))
		errors.push("[config] tools.tasks: needs sandbox and tasks configuration");
	let resolvedWorkflows: Record<string, string> | null = null;
	if (raw.tasks) {
		if (!raw.sandbox) errors.push("[config] tasks require sandbox configuration");
		resolvedWorkflows = {};
		for (const [name, dir] of Object.entries(raw.tasks.workflows)) {
			const wfDir = resolvePath(configDir, dir);
			const agentsPath = join(wfDir, "AGENTS.md");
			if (!isFile(agentsPath)) errors.push(`[config] workflow ${name}: directory must contain AGENTS.md`);
			resolvedWorkflows[name] = wfDir;
		}
	}
	if (errors.length > 0) throw new ConfigError(errors);

	const envTz = process.env.TZ?.trim();
	const fallbackTz = envTz && validTz(envTz) ? envTz : Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
	const timezone = raw.timezone?.trim() || fallbackTz;
	const [rp, rm] = [raw.provider?.trim(), raw.model?.trim()];
	const pi = options.piModelDefaults ?? (!idOnly && (!rp || !rm) ? loadPiModelDefaults(configDir) : undefined);
	const provider = rp || pi?.provider || "";
	const model = rm || (rp && rp !== pi?.provider ? "" : (pi?.model ?? ""));
	if (!idOnly && !provider) errors.push("[config] provider: select one in config or Pi /model");
	if (!idOnly && !model)
		errors.push(`[config] provider "${provider}" has no model; select both in config or Pi /model`);
	const groupPeerId = normalizePeerId(raw.group_peer_id);
	if (!Number.isFinite(groupPeerId)) errors.push("[config] group_peer_id: required (bare positive peer id)");
	const maxThreshold = raw.context_window - MIN_COMPACTION_RESERVE;
	const compactionThreshold = raw.compaction_threshold ?? Math.floor(raw.context_window / 2);
	if (compactionThreshold > maxThreshold)
		errors.push(
			`[config] compaction_threshold ${compactionThreshold}: effective trigger is capped at ${maxThreshold} (context_window ${raw.context_window} minus ${MIN_COMPACTION_RESERVE} reserve); use a value <= ${maxThreshold}`,
		);
	const tinyfishApiKey = env.tiny_fish_api_key ?? "";
	if (!idOnly && !tinyfishApiKey && raw.tools?.search === true)
		errors.push('[config] tools.search: needs "tiny_fish_api_key" in .env');
	if (errors.length > 0) throw new ConfigError(errors);

	const dataDir = resolve(options.stateDir ?? stateDirectory());
	const [d, t, sb] = [raw.decider, raw.tools, raw.sandbox];
	const sandbox: BoxConfig | null = sb
		? {
				name: sb.name ?? "tg-box",
				image: sb.image ?? DEFAULT_BOX_IMAGE,
				dockerHost: sb.docker_host ?? "unix:///run/tgbox/docker.sock",
				memory: sb.memory ?? "1g",
				cpus: sb.cpus ?? 2,
				pids: sb.pids ?? 256,
				network: sb.network ?? true,
				timezone,
			}
		: null;
	const semantic: SemanticConfig | null = raw.semantic
		? {
				...splitRef(raw.semantic.model),
				dimensions: raw.semantic.dimensions ?? DEFAULT_SEMANTIC_DIMENSIONS,
				queryPrefix: raw.semantic.query_prefix ?? "",
			}
		: null;
	const tasks: TasksConfig | null = raw.tasks
		? {
				workflows: resolvedWorkflows!,
				maxRunning: raw.tasks.max_running ?? 2,
				timeoutMs: (raw.tasks.timeout_minutes ?? 45) * 60_000,
			}
		: null;
	const mediaMode: MediaMode = raw.media?.mode ?? "off";
	return {
		configDir,
		dataDir,
		dbPath: join(dataDir, "agent.db"),
		timezone,
		groupPeerId,
		groupChatId: Number(`-100${groupPeerId}`),
		bot: {
			name: raw.name?.trim() || "bot",
			token: env[raw.token_env] ?? "",
			personaPath,
			cooldownMs: raw.cooldown_ms,
			decider: d ? { ...splitRef(d.model), threshold: d.threshold ?? DEFAULT_DECIDER_THRESHOLD, examplesPath } : null,
			provider,
			model,
			reasoningEffort: raw.reasoning_effort,
			compactionThreshold,
			compactionKeepRecent: raw.compaction_keep_recent,
			compactionModel: raw.compaction_model ? splitRef(raw.compaction_model) : null,
			cacheRetention: raw.cache_retention,
			providerTimeoutMs: raw.provider_timeout_ms,
			providerRetries: raw.provider_retries,
			tools: {
				send: t?.send !== false,
				search: !!t?.search,
				codemode: !!t?.codemode,
				sandbox: !!t?.sandbox,
				tasks: !!t?.tasks,
			},
			stickerSets: [...(raw.sticker_sets ?? [])],
		},
		semantic,
		tinyfishApiKey,
		contextWindow: raw.context_window,
		media: {
			mode: mediaMode,
			maxPerTurn: raw.media?.max_per_turn ?? 2,
			concurrency: raw.media?.concurrency ?? 2,
		},
		sandbox,
		tasks,
		retention: {
			rawUpdateDays: raw.raw_update_retention_days,
			messageEventDays: raw.message_event_retention_days,
		},
		telegramAdmins: raw.telegram_admins ?? [],
	};
}

export type AppConfig = ReturnType<typeof loadConfig>;
export type BotConfig = AppConfig["bot"];
