// Daemon entry: long-running core. Owns SQLite, the poller and the bot runtime.
// The release installer runs this entry under the dedicated system service.

import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
	createInstalledPiModelRuntime,
	createSharedModelRuntime,
	piAuthSource,
	preflightBotModels,
} from "../agent/model-runtime.ts";
import { MessageRouter } from "../agent/router.ts";
import { BotRuntime } from "../agent/runtime.ts";
import type { MessageRow } from "../agent/serialize.ts";
import { loadConfig } from "../config.ts";
import { getDaemonState, openDb, setDaemonState, transaction } from "../db/db.ts";
import { applyRetention } from "../db/retention.ts";
import { pruneMediaCache } from "../media/lifecycle.ts";
import { inspectVideoTranscoder } from "../media/video-frames.ts";
import { createPiVisionExecutor } from "../media/vision.ts";
import { VisionScheduler } from "../media/vision-scheduler.ts";
import { errorCategory, log } from "../observability/log.ts";
import { selectBatchTrigger } from "../onebot/batch.ts";
import { createOneBotTransport, type OneBotTransport } from "../onebot/transport.ts";
import { BOX_RESET_CHECK_MS, runWeeklyBoxReset } from "../sandbox/schedule.ts";
import { resolveEmbeddingEndpoint, SemanticIndex } from "../tools/semantic.ts";
import { BotApi } from "../telegram/api.ts";
import {
	parseTelegramControlCallback,
	parseTelegramControlCommand,
	publishTelegramControlMenu,
	TelegramControlCommandService,
	TelegramControlCoordinator,
} from "../telegram/control-command.ts";
import type { IngestResult } from "../telegram/ingest.ts";
import { Poller } from "../telegram/poller.ts";
import { createTelegramTransport } from "../telegram/transport.ts";
import type { TransportAdapter } from "../transport/types.ts";

// systemd is the only supervisor and keeps a single copy of this process.
const config = loadConfig();
process.env.TZ = config.timezone;
const videoTranscoder = inspectVideoTranscoder();
// Frame sampling feeds video descriptions.
const mediaNeedsFrames = config.media.mode !== "off";
if (mediaNeedsFrames && !videoTranscoder) {
	log.warn("media_transcoder", "tools_unavailable", {
		category: "video_transcoder_unavailable",
		impact: "video_frame_sampling_disabled",
		action: "install_ffmpeg_and_restart",
		blocking: false,
	});
}
const { bot } = config;
const chatModel = { provider: bot.provider, model: bot.model, thinkingLevel: bot.reasoningEffort, purpose: "bot" };
const compactionModel = bot.compactionModel ? { ...bot.compactionModel, purpose: "compaction" } : null;
const extraProviders = [
	...(bot.decider ? [bot.decider.provider] : []),
	...(config.semantic ? [config.semantic.provider] : []),
];
const sharedModelRuntime = await createSharedModelRuntime(
	[chatModel, ...(compactionModel ? [compactionModel] : [])],
	() => createInstalledPiModelRuntime({ cwd: config.configDir }),
	extraProviders,
);
const { decider } = preflightBotModels(config, sharedModelRuntime);
const sharedVisionExecutor = config.media.mode === "hybrid" ? createPiVisionExecutor(sharedModelRuntime, bot) : null;
const visionScheduler = sharedVisionExecutor ? new VisionScheduler(config.media.concurrency) : null;
log.info("daemon", "bot_configured", {
	provider: bot.provider,
	model: bot.model,
	reasoning: bot.reasoningEffort,
	auth: piAuthSource(sharedModelRuntime, bot.provider),
	decider: bot.decider ? `${bot.decider.provider}/${bot.decider.model}` : null,
	compaction: compactionModel ? `${compactionModel.provider}/${compactionModel.model}` : null,
	semantic: config.semantic ? `${config.semantic.provider}/${config.semantic.model}` : null,
	timezone: config.timezone,
});
const db = openDb(config.dbPath);
const storedChatId = getDaemonState(db, "group_chat_id");
if (storedChatId == null) {
	const otherChat = db.prepare("SELECT chat_id FROM messages WHERE chat_id != ? LIMIT 1").get(config.groupChatId) as
		| { chat_id: number }
		| undefined;
	if (otherChat)
		throw new Error(
			`state directory already holds another group archive (${otherChat.chat_id}); use a dedicated TG_STATE_DIR`,
		);
	setDaemonState(db, "group_chat_id", String(config.groupChatId));
} else if (storedChatId !== String(config.groupChatId)) {
	throw new Error(
		`state directory is bound to group ${storedChatId}, not ${config.groupChatId}; use a dedicated TG_STATE_DIR`,
	);
}

let telegramApi: BotApi | null = null;
let onebotTransport: OneBotTransport | null = null;
let transport: TransportAdapter;
let identity: { userId: number; username: string; name: string };

if (config.transport === "onebot") {
	const ob = config.onebot!;
	onebotTransport = createOneBotTransport({
		db,
		chatId: config.groupChatId,
		botId: ob.botId,
		botName: bot.name,
		groupId: ob.groupId,
		wsUrl: ob.wsUrl,
		accessToken: ob.accessToken || undefined,
		allowRemote: ob.allowRemote,
		stickerDir: ob.stickerDir ?? undefined,
		dataDir: config.dataDir,
		canSend: bot.tools.send,
	});
	// Verify OneBot login identity BEFORE mutating media_file_ids or bot_user_id.
	const login = await onebotTransport.verifyLogin();
	transaction(db, () => {
		if (getDaemonState(db, "bot_user_id") !== login.userId) {
			db.exec("DELETE FROM media_file_ids;");
			setDaemonState(db, "bot_user_id", login.userId);
		}
	});
	transport = onebotTransport;
	identity = { userId: Number(login.userId), username: "", name: bot.name };
	log.info("daemon", "bot_identity_ready", { transport: "onebot", bot_id: login.userId });
} else {
	// The bot's identity recognizes its own messages and mentions; it also owns the archive's file_ids.
	telegramApi = new BotApi(bot.token);
	const me = await telegramApi.getMe();
	if (getDaemonState(db, "bot_user_id") !== String(me.id)) {
		// Another token: the previous bot's file_ids and update offset mean nothing to this one.
		db.exec("DELETE FROM media_file_ids; DELETE FROM daemon_state WHERE key = 'update_offset';");
		setDaemonState(db, "bot_user_id", String(me.id));
	}
	setDaemonState(db, "bot_username", me.username);
	identity = { userId: me.id, username: me.username, name: bot.name };
	log.info("daemon", "bot_identity_ready", { transport: "telegram", telegram_user_id: me.id, username: me.username });
	transport = createTelegramTransport(telegramApi, { chatId: config.groupChatId });
}

const mediaDir = join(config.dataDir, "media");
const semantic = config.semantic
	? new SemanticIndex(db, config.groupChatId, config.semantic, () =>
			resolveEmbeddingEndpoint(sharedModelRuntime, config.semantic!.provider),
		)
	: null;
const runtime = new BotRuntime(db, bot, config, sharedModelRuntime, {
	transport,
	decider,
	...(sharedVisionExecutor ? { visionExecutor: sharedVisionExecutor } : {}),
	...(visionScheduler ? { visionScheduler } : {}),
	...(semantic ? { semantic } : {}),
	videoTranscoder,
});
await runtime.init();
semantic?.start();

let maintenanceRunning: Promise<void> | null = null;
async function runRetentionMaintenance(): Promise<void> {
	const through = await runtime.admittedThrough();
	const now = Date.now();
	const totals = { rawUpdates: 0, messageEvents: 0 };
	while (!stopping) {
		const batch = applyRetention(db, config.retention, through, now);
		const media = pruneMediaCache(db, mediaDir, now);
		totals.rawUpdates += batch.rawUpdates;
		totals.messageEvents += batch.messageEvents;
		if (!batch.rawUpdates && !batch.messageEvents && !media.scanned) break;
		await setImmediate(); // Drain old backlog in bounded transactions without blocking live messages.
	}
	if (totals.rawUpdates || totals.messageEvents) log.info("daemon", "retention_pruned", totals);
	db.exec("PRAGMA optimize; PRAGMA wal_checkpoint(PASSIVE);");
}
const maintenance = () => {
	maintenanceRunning ??= runRetentionMaintenance()
		.catch(() => log.warn("daemon", "retention_failed", { category: "local_failure" }))
		.finally(() => {
			maintenanceRunning = null;
		});
};
const retentionTimer = setInterval(maintenance, 24 * 60 * 60 * 1000);
retentionTimer.unref();

const router = new MessageRouter(db, identity, runtime);

const telegramControlCoordinator = telegramApi
	? new TelegramControlCoordinator(
			db,
			new TelegramControlCommandService(db, bot, config.configDir, runtime, config.telegramAdmins, sharedModelRuntime),
			telegramApi,
		)
	: null;
if (telegramApi) void publishTelegramControlMenu(telegramApi);

const box = runtime.workBox
	? { busy: () => runtime.isBusyForMaintenance(), resetBox: (reason: "weekly") => runtime.resetBox(reason) }
	: null;
let boxResetRunning: Promise<void> | null = null;
const runBoxReset = () => {
	boxResetRunning ??= (box ? runWeeklyBoxReset(db, box) : Promise.resolve())
		.catch(() => log.warn("sandbox", "weekly_reset_failed", { category: "local_failure" }))
		.finally(() => {
			boxResetRunning = null;
		});
};
const boxResetTimer = setInterval(runBoxReset, BOX_RESET_CHECK_MS);
boxResetTimer.unref();

let poller: Poller | null = null;
let pollerRun: Promise<void> | null = null;
let stopOneBotLoop: (() => void) | null = null;

if (telegramApi && telegramControlCoordinator) {
	// Routing and control both run inside the poller's durable handoff: the pending dispatch is
	// only deleted after this handler returns, so a crash before claim/handle replays the update.
	const onMessage = async (result: IngestResult, update: unknown) => {
		log.info("telegram_ingest", "update_committed", {
			kind: result.kind,
			chat_id: result.chatId,
			message_id: result.messageId,
		});
		if (result.chatId == null || result.messageId == null) return;
		const row = db
			.prepare("SELECT * FROM messages WHERE chat_id = ? AND message_id = ?")
			.get(result.chatId, result.messageId) as unknown as MessageRow | null;
		if (!row) return;
		const command = parseTelegramControlCommand(update, identity.username);
		if (command) await telegramControlCoordinator.dispatch(command);
		else await router.route(result, row);
	};
	const onCallback = async (update: unknown) => {
		const command = parseTelegramControlCallback(update, config.groupChatId);
		if (command) await telegramControlCoordinator.dispatch(command);
	};
	poller = new Poller(db, telegramApi, config.groupChatId, onMessage, onCallback);
}

let stopping = false;
async function shutdown(signal: string, exitCode = 0) {
	if (stopping) return;
	stopping = true;
	log.info("daemon", "shutdown_started", { signal });
	// hard bound: a wedged provider request / SDK dispose must never leave the daemon
	// unkillable — SIGTERM always wins within STOP_HARD_TIMEOUT
	const hardTimer = setTimeout(() => {
		log.error("daemon", "shutdown_timeout", { timeout_ms: 35_000 });
		process.exit(1);
	}, 35_000);
	hardTimer.unref?.();
	poller?.stop();
	await onebotTransport?.stop().catch(() => {});
	stopOneBotLoop?.();
	clearInterval(retentionTimer);
	clearInterval(boxResetTimer);
	if (pollerRun) await Promise.allSettled([pollerRun]);
	if (telegramControlCoordinator) await telegramControlCoordinator.drain();
	await Promise.allSettled([maintenanceRunning, boxResetRunning, semantic?.stop()]);
	await runtime
		.stop()
		.catch((error: unknown) => log.warn("daemon", "runtime_stop_failed", { category: errorCategory(error) }));
	await sharedModelRuntime.settleCredentialWrites().catch(() => {});
	db.close();
	clearTimeout(hardTimer);
	process.exit(exitCode);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

maintenance();
runBoxReset();

log.info("daemon", "ready", { pid: process.pid, transport: config.transport, group_peer_id: config.groupPeerId });
if (poller) {
	// A fatal poller error (revoked token) must still run the graceful shutdown so in-flight turns settle.
	pollerRun = poller.run();
	await pollerRun.catch(() => shutdown("poller_fatal", 1));
} else if (onebotTransport) {
	await onebotTransport.start(async (items) => {
		const target = selectBatchTrigger(items, (item) => item.direct);
		if (!target) return;
		const row = db
			.prepare("SELECT * FROM messages WHERE chat_id = ? AND message_id = ?")
			.get(target.chatId, target.messageId) as unknown as MessageRow | null;
		if (!row) return;
		await router.route({ kind: "inserted" }, row);
	});
	await new Promise<void>((resolve) => {
		stopOneBotLoop = resolve;
	});
}
