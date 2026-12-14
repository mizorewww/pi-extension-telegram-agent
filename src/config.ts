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
export const CONFIG_DEFAULTS = {
	context_window: 65_536,
	reasoning_effort: "off",
	cache_retention: "short",
	compaction_keep_recent: DEFAULT_COMPACTION_POLICY.keepRecentTokens,
	cooldown_ms: 2000,
	provider_timeout_ms: 300_000,
	provider_retries: 2,
	raw_update_retention_days: 30,
} as const;

const text = s.str({ pattern: "\\S" });
const optText = s.opt(text);
const flag = s.opt(s.bool());
const pos = s.opt(s.num({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }));
const ref = s.str({ pattern: "^[^/\\s]+/\\S+$" });
const range = (minimum: number, maximum: number) => s.opt(s.int({ minimum, maximum }));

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
	tools: s.opt(s.obj({ send: flag, search: flag, codemode: flag, sandbox: flag })),
	sticker_sets: s.opt(s.arr(text)),
	context_window: range(MIN_COMPACTION_RESERVE * 2, 10_000_000),
	media: s.opt(s.obj({ mode: s.opt(s.oneOf(["off", "hybrid"])), max_per_turn: range(0, 16) })),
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
	raw_update_retention_days: s.opt(s.num({ minimum: 1, maximum: 3650 })),
	telegram_admins: s.opt(s.arr(s.int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }), { uniqueItems: true })),
});
const configValidator = s.compile(configSchema);
const configJiti = createJiti(import.meta.url, { interopDefault: false, moduleCache: false });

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
const splitRef = (r: string) => ({ provider: r.slice(0, r.indexOf("/")), model: r.slice(r.indexOf("/") + 1) });
const validTz = (zone: string): boolean => {
	try {
		return Boolean(new Intl.DateTimeFormat(undefined, { timeZone: zone }));
	} catch {
		return false;
	}
};

export function loadConfigSource(path: string): s.Static<typeof configSchema> {
	if (!existsSync(path)) fail(`missing configuration: ${path}`);
	let loaded: unknown;
	try {
		loaded = configJiti.evalModule(readFileSync(path, "utf8"), { filename: path, async: false });
	} catch (e) {
		fail(`${path}: unable to load trusted TypeScript: ${e instanceof Error ? e.message : String(e)}`);
	}
	const source = loaded && typeof loaded === "object" && "default" in loaded ? loaded.default : loaded;
	if (isObj(source)) {
		delete source.message_event_retention_days;
		delete source.semantic;
		delete source.tasks;
		if (isObj(source.tools)) {
			delete source.tools.semantic;
			delete source.tools.tasks;
		}
		if (isObj(source.media)) delete source.media.concurrency;
	}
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
	if (!idOnly && !env[raw.token_env]) fail(`token_env: missing env key ${raw.token_env}`);
	if (raw.timezone !== undefined && !validTz(raw.timezone.trim())) fail("timezone: invalid IANA time zone");
	const file = (p: string, msg: string) => {
		const f = isAbsolute(p) ? resolve(p) : p.startsWith("~/") ? join(homedir(), p.slice(2)) : resolve(configDir, p);
		return existsSync(f) && statSync(f).isFile() ? f : fail(msg);
	};
	const personaPath = file(raw.persona_path, "persona_path: persona must be a readable file");
	const examplesPath = raw.decider?.examples_path
		? file(raw.decider.examples_path, "decider.examples_path: must be a readable file")
		: null;
	if (raw.tools?.sandbox && !raw.sandbox) fail("tools.sandbox: needs sandbox configuration");
	const envTz = process.env.TZ?.trim();
	const fallbackTz = envTz && validTz(envTz) ? envTz : Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
	const timezone = raw.timezone?.trim() || fallbackTz;
	const [rp, rm] = [raw.provider?.trim(), raw.model?.trim()];
	const pi = options.piModelDefaults ?? (!idOnly && (!rp || !rm) ? loadPiModelDefaults(configDir) : undefined);
	const provider = rp || pi?.provider || "";
	const model = rm || (rp && rp !== pi?.provider ? "" : (pi?.model ?? ""));
	if (!idOnly && !provider) fail("provider: select one in config or Pi /model");
	if (!idOnly && !model) fail(`provider "${provider}" has no model; select both in config or Pi /model`);
	const groupPeerId = normalizePeerId(raw.group_peer_id);
	if (!Number.isFinite(groupPeerId)) fail("group_peer_id: required (bare positive peer id)");
	const maxThreshold = raw.context_window - MIN_COMPACTION_RESERVE;
	const compactionThreshold = raw.compaction_threshold ?? Math.floor(raw.context_window / 2);
	if (compactionThreshold > maxThreshold) fail(`compaction_threshold exceeds max ${maxThreshold}`);
	const tinyfishApiKey = env.tiny_fish_api_key ?? "";
	if (!idOnly && !tinyfishApiKey && raw.tools?.search === true) fail('tools.search: needs "tiny_fish_api_key" in .env');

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
			tools: { send: t?.send !== false, search: !!t?.search, codemode: !!t?.codemode, sandbox: !!t?.sandbox },
			stickerSets: [...(raw.sticker_sets ?? [])],
		},
		tinyfishApiKey,
		contextWindow: raw.context_window,
		media: { mode: raw.media?.mode ?? "off", maxPerTurn: raw.media?.max_per_turn ?? 2 },
		sandbox,
		retention: { rawUpdateDays: raw.raw_update_retention_days },
		telegramAdmins: raw.telegram_admins ?? [],
	};
}

export type AppConfig = ReturnType<typeof loadConfig>;
export type BotConfig = AppConfig["bot"];
