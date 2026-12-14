import type { Database } from "../db/db.ts";
import { unlinkSync } from "node:fs";
import { resolveMediaSourcePath } from "./local-cache.ts";

export const MEDIA_PRUNE_BATCH_LIMIT = 256;
export interface MediaPruneResult {
	cursor: number;
	scanned: number;
	deleted: number;
	stale: number;
	failed: number;
}
/** Pi stores image bytes. Source files are disposable after seven days without a new message. */
export function pruneMediaCache(db: Database, mediaDir: string, now = Date.now(), after = 0): MediaPruneResult {
	const rows = db
		.prepare(`SELECT rowid,file_unique_id AS id, local_path AS path FROM media
		WHERE rowid>? AND local_path IS NOT NULL AND NOT EXISTS (
			SELECT 1 FROM messages WHERE messages.media IS NOT NULL -- lets the partial idx_messages_media_identity apply
			AND CAST(json_extract(messages.media, '$.file_unique_id') AS TEXT) = media.file_unique_id AND date > ?
		) ORDER BY rowid LIMIT ?`)
		.all(after, Math.floor(now / 1000) - 7 * 86400, MEDIA_PRUNE_BATCH_LIMIT) as {
		rowid: number;
		id: string;
		path: string;
	}[];
	const result: MediaPruneResult = {
		cursor: rows.at(-1)?.rowid ?? after,
		scanned: rows.length,
		deleted: 0,
		stale: 0,
		failed: 0,
	};
	const clearPath = db.prepare("UPDATE media SET local_path = NULL WHERE file_unique_id = ? AND local_path = ?");
	for (const row of rows) {
		const path = resolveMediaSourcePath(mediaDir, row.path);
		let removable = false;
		try {
			if (path) {
				unlinkSync(path);
				result.deleted++;
			} else {
				result.stale++;
			}
			removable = true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				result.stale++;
				removable = true;
			} else {
				result.failed++;
			}
		}
		if (removable) clearPath.run(row.id, row.path);
	}
	return result;
}
