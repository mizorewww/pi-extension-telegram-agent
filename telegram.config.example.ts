// /etc/pi-telegram-agent/telegram.config.ts (or TG_CONFIG_DIR). Secrets live beside it in .env (`key: value`);
// all LLM, classifier, and embedding credentials live in Pi's auth store. Restart the daemon to apply changes;
// the admin group command `/model` writes back into this file. Unknown or misspelled
// fields are rejected at startup.
// Relative persona and workflow paths are relative to this configuration directory.
// No imports from the installed program are needed; startup validates every field.
export default {
	// ===== Required =====

	// Target Telegram supergroup id. Bare, negative, and -100-prefixed forms are accepted.
	group_peer_id: 1234567890,
	// Display name in the group; also the trigger word when addressed by name.
	name: "Mochi",
	// .env key holding the bot token.
	token_env: "telegram_bot_token",
	// Persona file. Copy a public template to an ignored local file before personalizing.
	persona_path: "personas/template.en.md",
	// IANA time zone for timestamps, cron schedules, and the work box; defaults to host time zone or UTC.
	// timezone: "UTC",

	// ===== Joining in =====
	// Mentions, replies and the name from a human always get a reply. Every other message (other
	// bots included) is judged by a Pi classifier model; without a decider every human message gets a turn.
	// Classifiers with image input (e.g. openrouter/google/gemini-decision-1) also inspect recent media.
	// examples_path is an optional markdown file of labelled examples (kept out of git; see README).
	// decider: { model: "openrouter/google/gemini-decision-1", threshold: 0.18 },

	// ===== Semantic archive recall (needs tools.codemode and Pi auth for the provider) =====
	// Any OpenAI-compatible /embeddings model served by a configured Pi provider.
	// semantic: {
	// 	model: "openrouter/qwen/qwen3-embedding-8b",
	// 	dimensions: 768,
	// 	query_prefix: "Instruct: Given a description of something said in a group chat, retrieve the chat snippets where it was discussed\nQuery:",
	// },

	// ===== Models (omit provider/model to inherit Pi's /login + /model defaults) =====

	provider: "openai",
	model: "gpt-6.2-sol",
	// Thinking level. Defaults to off; must be a level the model supports (see Pi /model),
	// otherwise startup fails instead of silently using another level.
	reasoning_effort: "off",
	// Provider prompt cache retention: none / short / long.
	cache_retention: "short",

	// ===== Context (every field has a default; shown for visibility) =====

	// Most context the main model uses (also clamps the Pi catalog value).
	context_window: 65_536,
	// Summarize once the context passes this many tokens. Defaults to half of context_window
	// and may be at most context_window - 16_384.
	compaction_threshold: 32_768,
	// Recent tokens kept verbatim after a summary (about 1-2 turns at 20K).
	compaction_keep_recent: 20_000,
	// provider/model that writes the summaries; defaults to the chat model. Needs Pi auth, and a
	// context window larger than compaction_threshold.
	// compaction_model: "openai/gpt-6.2-sol",
	// Summary prompt style: "default" (Pi built-in) or "chat" (group-chat companion summary).
	// compaction_style: "default",
	// Start background compaction this many tokens below compaction_threshold (0 disables it).
	// compaction_background_tokens: 0,
	// Quiet time after a turn before unaddressed messages are judged again.
	cooldown_ms: 2_000,
	// Per-attempt provider timeout and extra retries (backoff 10s/20s/40s ...).
	provider_timeout_ms: 300_000,
	provider_retries: 2,

	// ===== Work box for tools.sandbox (host setup: README.md) =====
	// sandbox: { name: "tg-box", image: "tg-box:5", docker_host: "unix:///run/tgbox/docker.sock", memory: "1g", cpus: 2, pids: 256, network: true },

	// Each workflow directory contains AGENTS.md instructions for a native Pi child conversation.
	// tasks: { workflows: { search: "~/pi-tasks/search" }, max_running: 2, timeout_minutes: 45 },

	// ===== Media: how images and videos reach a model =====
	// "off" (default): media are text placeholders such as [photo].
	// "hybrid" (recommended): the chat model, which must accept image input, describes each new
	//   image / video once as text. With tools.sandbox the bot can look closer itself: tg_download puts
	//   the file in /work and Pi's read shows it the image.
	// Voice, audio, files and TGS animated stickers stay placeholders. Videos need ffmpeg.
	media: {
		mode: "off",
		max_per_turn: 2, // new media described per turn (default 2)
		concurrency: 2, // parallel vision calls or downloads / frame extractions
	},

	// ===== Retention in days =====
	raw_update_retention_days: 30, // raw Telegram updates
	message_event_retention_days: 365, // message events

	// Numeric Telegram user ids allowed to use /model, /new, /compact, /task cancel and /box.
	// Empty denies those commands to everyone.
	telegram_admins: [],

	// Sticker sets baked into the system prompt; the bot sends them by short id.
	sticker_sets: [],
	tools: {
		send: true,
		search: false, // needs tiny_fish_api_key in .env
		codemode: false, // Pi-native JavaScript scripts that can call the other tools; off by default
		sandbox: false, // native Pi file/shell tools in a Linux work box (needs sandbox section)
		tasks: false, // native Pi background tasks using the work box (needs sandbox and tasks)
	},
};
