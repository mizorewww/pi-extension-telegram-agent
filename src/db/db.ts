import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync as Database } from "node:sqlite";
import type { MessageRow } from "../agent/serialize.ts";

export { DatabaseSync as Database } from "node:sqlite";
const MSG =
	"SELECT m.* FROM messages m WHERE m.chat_id=? AND NOT EXISTS (SELECT 1 FROM telegram_control_messages c WHERE c.chat_id=m.chat_id AND c.message_id=m.message_id)";
const hasCol = (db: Database, t: string, c: string) =>
	(db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).some((r) => r.name === c);
export function transaction<T>(db: Database, fn: () => T): T {
	db.exec("BEGIN IMMEDIATE");
	try {
		const res = fn();
		db.exec("COMMIT");
		return res;
	} catch (err) {
		db.exec("ROLLBACK");
		throw err;
	}
}
export function openDb(dbPath: string): Database {
	if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
	const db = new Database(dbPath, { timeout: 5_000 });
	db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA wal_autocheckpoint=1000;");
	if (hasCol(db, "raw_updates", "bot_id")) throw new Error("obsolete v1.0 multi-bot archive");
	db.exec(`PRAGMA foreign_keys=ON;\n${readFileSync(join(import.meta.dirname, "schema.sql"), "utf8")}`);
	if (!hasCol(db, "messages", "reply_snapshot")) throw new Error("obsolete Telegram archive schema");
	return db;
}
export const getDaemonState = (db: Database, k: string): string | null =>
	(db.prepare("SELECT value FROM daemon_state WHERE key=?").get(k) as { value: string } | undefined)?.value ?? null;
export const setDaemonState = (db: Database, k: string, v: string): void => {
	db.prepare("INSERT INTO daemon_state VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(k, v);
};
export const groupMessage = (db: Database, chatId: number, id: number): MessageRow | null =>
	(db.prepare(`${MSG} AND m.message_id=?`).get(chatId, id) as unknown as MessageRow | undefined) ?? null;
export function recentGroupMessages(db: Database, chatId: number, lim: number, before = 2 ** 53 - 1): MessageRow[] {
	if (lim <= 0) return [];
	const rows = db.prepare(`${MSG} AND m.message_id<=? ORDER BY m.message_id DESC LIMIT ?`).all(chatId, before, lim);
	return (rows as unknown as MessageRow[]).reverse();
}
