import { join } from "node:path";
import { createInstalledPiModelRuntime, preflightBotModels } from "../agent/model-runtime.ts";
import { MessageRouter } from "../agent/router.ts";
import { BotRuntime } from "../agent/runtime.ts";
import { loadConfig } from "../config.ts";
import { getDaemonState, groupMessage, openDb, setDaemonState } from "../db/db.ts";
import { applyRetention } from "../db/retention.ts";
import { errorCategory, log, useDaemonLog } from "../observability/log.ts";
import { BotApi } from "../telegram/api.ts";
import * as ctrl from "../telegram/control-command.ts";
import { type PendingDispatch, Poller } from "../telegram/poller.ts";

async function main(): Promise<void> {
	const config = loadConfig();
	if (process.env.TG_STATE_DIR) useDaemonLog(join(config.dataDir, "daemon.log"));
	process.env.TZ = config.timezone;
	const { bot, groupChatId: chat } = config;
	const models = await createInstalledPiModelRuntime({ cwd: config.configDir });
	const { decider } = preflightBotModels(config, models);
	const api = new BotApi(bot.token);
	const me = await api.getMe();
	const db = openDb(config.dbPath);
	const bound = getDaemonState(db, "group_chat_id");
	if (bound ? bound !== String(chat) : db.prepare("SELECT 1 FROM messages WHERE chat_id!=? LIMIT 1").get(chat))
		throw new Error(`state dir bound to another group (${bound ?? "archive"})`);
	setDaemonState(db, "group_chat_id", String(chat));
	if (getDaemonState(db, "bot_user_id") !== String(me.id)) {
		db.exec("DELETE FROM media_file_ids; DELETE FROM daemon_state WHERE key = 'update_offset';");
		setDaemonState(db, "bot_user_id", String(me.id));
	}
	setDaemonState(db, "bot_username", me.username);
	const runRetention = () => {
		try {
			const { rawUpdates } = applyRetention(db, config.retention);
			if (rawUpdates > 0) log.info("daemon", "retention_applied", { raw_updates: rawUpdates });
		} catch (e: unknown) {
			log.warn("daemon", "retention_failed", { category: errorCategory(e) });
		}
	};
	runRetention();
	const runtime = new BotRuntime(db, bot, config, models, { api, decider });
	await runtime.init();
	const router = new MessageRouter(db, { userId: me.id, username: me.username, name: bot.name }, runtime);
	const control = new ctrl.TelegramControlCommandService(db, bot, config.configDir, runtime, config.telegramAdmins);
	const coordinator = new ctrl.TelegramControlCoordinator(db, control, api);
	void ctrl.publishTelegramControlMenu(api);
	const onMsg = async (r: PendingDispatch, update: unknown) => {
		const row = r.chatId != null && r.messageId != null ? groupMessage(db, r.chatId, r.messageId) : null;
		if (!row) return;
		const cmd = ctrl.parseTelegramControlCommand(update, me.username);
		await (cmd ? coordinator.dispatch(cmd) : router.route(r, row));
	};
	const onCb = async (update: unknown) => {
		const cmd = ctrl.parseTelegramControlCallback(update, chat);
		if (cmd) await coordinator.dispatch(cmd);
	};
	const poller = new Poller(db, api, chat, onMsg, onCb);
	const retentionTimer = setInterval(runRetention, 3_600_000).unref();
	let hard: ReturnType<typeof setTimeout> | undefined;
	const stop = (signal: string) => {
		if (hard) return;
		log.info("daemon", "shutdown_started", { signal });
		hard = setTimeout(() => process.exit(1), 35_000).unref();
		poller.stop();
	};
	for (const s of ["SIGTERM", "SIGINT"] as const) process.on(s, () => stop(s));
	log.info("daemon", "ready", { pid: process.pid, group_peer_id: config.groupPeerId });
	let exitCode = 0;
	try {
		await poller.run();
	} catch {
		exitCode = 1;
		stop("poller_fatal");
	} finally {
		clearInterval(retentionTimer);
		await coordinator.drain();
		await runtime.stop().catch((e: unknown) => {
			log.warn("daemon", "runtime_stop_failed", { category: errorCategory(e) });
		});
		await runtime.catalog.settleCredentialWrites().catch(() => {});
		db.close();
		clearTimeout(hard);
	}
	process.exit(exitCode);
}

try {
	await main();
} catch {
	log.error("daemon", "startup_failed", { pid: process.pid });
	process.exit(1);
}
