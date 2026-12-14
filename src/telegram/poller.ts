import { setTimeout as delay } from "node:timers/promises";
import { type Database, getDaemonState, setDaemonState, transaction } from "../db/db.ts";
import { errorCategory, log } from "../observability/log.ts";
import { type BotApi, TelegramApiError } from "./api.ts";
import { type IngestResult, ingestUpdate } from "./ingest.ts";

const INS = "INSERT INTO pending_telegram_dispatch (update_id,kind,chat_id,message_id) VALUES (?,?,?,?)";
const SEL =
	"SELECT p.update_id updateId,p.kind,p.chat_id chatId,p.message_id messageId,r.json FROM pending_telegram_dispatch p JOIN raw_updates r USING (update_id) ORDER BY p.update_id LIMIT 1";
const DEL = "DELETE FROM pending_telegram_dispatch WHERE update_id = ?";
export type PendingDispatch = IngestResult & { updateId: number };

export class Poller {
	private readonly abort = new AbortController();
	constructor(
		private readonly db: Database,
		private readonly api: BotApi,
		private readonly groupChatId: number,
		private readonly onMessage: (result: PendingDispatch, update: unknown) => void | Promise<void>,
		private readonly onCallback?: (update: unknown) => Promise<void>,
	) {}
	private offset = () => Number(getDaemonState(this.db, "update_offset") ?? "0");
	stop = () => this.abort.abort();
	async run(): Promise<void> {
		const { signal } = this.abort;
		let backoff = 1000;
		let connected = false;
		while (!signal.aborted) {
			try {
				await this.deliverPending();
				if (signal.aborted) break;
				const updates = await this.api.getUpdates(this.offset(), 25, signal);
				if (!connected) {
					log.info("telegram_poller", "connected", { pid: process.pid });
					connected = true;
				}
				for (const update of updates) {
					if (signal.aborted) break;
					await this.receive(update);
				}
				backoff = 1000;
			} catch (err) {
				if (signal.aborted) break;
				const ae = err instanceof TelegramApiError ? err : null;
				if (ae && (ae.code === 401 || ae.code === 404)) {
					log.error("telegram_poller", "auth_failed", { telegram_code: ae.code, fatal: true });
					throw err;
				}
				const fixed = ae?.retryAfter ? ae.retryAfter * 1000 : ae?.code === 409 ? 30_000 : 0;
				const retryMs = fixed || backoff;
				const ev = ae?.code === 409 ? "poll_conflict" : "poll_failed";
				if (!ae?.retryAfter) log.error("telegram_poller", ev, { category: errorCategory(err), retry_ms: retryMs });
				await delay(retryMs, undefined, { signal }).catch(() => {});
				if (!fixed) backoff = Math.min(backoff * 2, 60_000);
			}
		}
	}
	private async receive(update: unknown): Promise<void> {
		const { update_id: id, callback_query: cb } = update as { update_id: number; callback_query?: unknown };
		if (cb && id >= this.offset()) await this.onCallback?.(update);
		transaction(this.db, () => {
			const r = ingestUpdate(this.db, update, this.groupChatId);
			if (r.kind === "inserted" || r.kind === "edited") this.db.prepare(INS).run(id, r.kind, r.chatId!, r.messageId!);
			setDaemonState(this.db, "update_offset", String(id + 1));
		});
		await this.deliverPending();
	}
	private async deliverPending(): Promise<void> {
		const sel = this.db.prepare(SEL);
		const del = this.db.prepare(DEL);
		while (!this.abort.signal.aborted) {
			const row = sel.get() as unknown as (PendingDispatch & { json: string }) | undefined;
			if (!row) return;
			const { json, ...result } = row;
			await this.onMessage(result, JSON.parse(json));
			del.run(result.updateId);
		}
	}
}
