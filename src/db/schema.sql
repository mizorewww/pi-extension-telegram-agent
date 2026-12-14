-- Telegram archive schema, applied idempotently at daemon start.
-- Legacy runtime tables are left untouched; new databases use Pi for runtime state.

PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS raw_updates (
	update_id INTEGER PRIMARY KEY,
	received_at INTEGER NOT NULL, -- unix seconds, local receipt time
	json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_raw_updates_received_at ON raw_updates(received_at);

-- Permanent control identities, independent of telemetry retention.
CREATE TABLE IF NOT EXISTS telegram_control_messages (
 chat_id INTEGER NOT NULL,
 message_id INTEGER NOT NULL,
 PRIMARY KEY (chat_id, message_id)
);

-- The one unacknowledged routing/control handoff, atomic with ingestion/offset.
CREATE TABLE IF NOT EXISTS pending_telegram_dispatch (
 update_id INTEGER PRIMARY KEY REFERENCES raw_updates(update_id),
 kind TEXT NOT NULL CHECK (kind IN ('inserted', 'edited', 'enriched')),
 chat_id INTEGER NOT NULL,
 message_id INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
	chat_id INTEGER NOT NULL,
	message_id INTEGER NOT NULL,
	date INTEGER NOT NULL, -- unix seconds, telegram send time
	thread_id INTEGER,
	sender_id INTEGER,
	display_name TEXT,
	username TEXT,
	sender_tag TEXT,
	sender_chat TEXT,
	is_bot INTEGER NOT NULL DEFAULT 0,
	text TEXT,
	caption TEXT,
	entities TEXT, -- JSON array, raw telegram entities
	rich_message TEXT, -- bounded JSON source; text contains deterministic plain projection
	reply_to_message_id INTEGER,
	reply_to_sender_id INTEGER, -- bounded snapshot from reply_to_message.from/sender_chat
	reply_snapshot TEXT, -- JSON: embedded parent display_name, username, text/caption projection, media
	quote TEXT, -- JSON, selected quote if any
	forward_origin TEXT, -- JSON
	edit_date INTEGER,
	media TEXT, -- JSON: {kind: photo|sticker|..., file_unique_id, file_id, ...}
	PRIMARY KEY (chat_id, message_id)
);

-- Match lifecycle's TEXT expression: JSON extraction alone has no TEXT affinity,
-- so SQLite cannot seek it when comparing with media.file_unique_id.
CREATE INDEX IF NOT EXISTS idx_messages_media_identity
 ON messages(CAST(json_extract(media, '$.file_unique_id') AS TEXT)) WHERE media IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_messages_chat_sender_id
 ON messages(chat_id, sender_id, message_id) WHERE sender_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_messages_chat_reply_to
 ON messages(chat_id, reply_to_message_id, message_id) WHERE reply_to_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_messages_chat_date
 ON messages(chat_id, date, message_id);

CREATE TABLE IF NOT EXISTS message_revisions (
	chat_id INTEGER NOT NULL,
	message_id INTEGER NOT NULL,
	edit_date INTEGER NOT NULL,
	text TEXT,
	caption TEXT,
	entities TEXT,
	rich_message TEXT,
	PRIMARY KEY (chat_id, message_id, edit_date)
);

-- Drop obsolete message_events subsystem on existing databases; keep canonical messages and dispatch handoff.
DROP TRIGGER IF EXISTS trg_messages_event_insert;
DROP TRIGGER IF EXISTS trg_messages_event_edit;
DROP TRIGGER IF EXISTS trg_messages_event_metadata;
DROP TABLE IF EXISTS message_events;

CREATE TABLE IF NOT EXISTS media (
	file_unique_id TEXT PRIMARY KEY,
	kind TEXT NOT NULL, -- photo | sticker | animation | video | document
	mime TEXT,
	local_path TEXT, -- cache-relative source filename; resolved inside configured data/media
	vision TEXT, -- JSON: {model, kind, text, at} — vision-mode description
	sticker_set TEXT,
	sticker_emoji TEXT,
	short_id TEXT UNIQUE -- s<N> catalog id shown to the model for sticker sending
);
CREATE INDEX IF NOT EXISTS idx_media_local_path ON media(file_unique_id) WHERE local_path IS NOT NULL;

-- The bot's telegram file_id -> our media identity (file_id is bot-specific)
CREATE TABLE IF NOT EXISTS media_file_ids (
	file_id TEXT PRIMARY KEY,
	file_unique_id TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_media_file_ids_unique ON media_file_ids(file_unique_id);

CREATE TABLE IF NOT EXISTS aliases (
	chat_id INTEGER NOT NULL,
	user_id INTEGER NOT NULL,
	alias TEXT NOT NULL,
	PRIMARY KEY (chat_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_aliases_chat_alias ON aliases(chat_id, alias);

-- daemon-wide singleton state (poll offset, bot identity, box reset time)
CREATE TABLE IF NOT EXISTS daemon_state (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);

-- Substring index over message text for tg_messages (trigram: CJK needs no word breaks; queries of
-- 3+ characters). External content: the rows live in messages and these triggers keep it in sync.
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
	text, caption, content = 'messages', content_rowid = 'rowid', tokenize = 'trigram case_sensitive 0'
);
CREATE TRIGGER IF NOT EXISTS messages_fts_insert AFTER INSERT ON messages BEGIN
	INSERT INTO messages_fts (rowid, text, caption) VALUES (new.rowid, new.text, new.caption);
END;
CREATE TRIGGER IF NOT EXISTS messages_fts_delete AFTER DELETE ON messages BEGIN
	INSERT INTO messages_fts (messages_fts, rowid, text, caption) VALUES ('delete', old.rowid, old.text, old.caption);
END;
CREATE TRIGGER IF NOT EXISTS messages_fts_update AFTER UPDATE OF text, caption ON messages BEGIN
	INSERT INTO messages_fts (messages_fts, rowid, text, caption) VALUES ('delete', old.rowid, old.text, old.caption);
	INSERT INTO messages_fts (rowid, text, caption) VALUES (new.rowid, new.text, new.caption);
END;

-- Semantic index for tg_messages: one embedding per closed conversation window (consecutive
-- messages split at long silences; see src/tools/semantic.ts). Messages are never deleted.
CREATE TABLE IF NOT EXISTS message_chunks (
	chat_id INTEGER NOT NULL,
	first_id INTEGER NOT NULL,
	last_id INTEGER NOT NULL,
	model TEXT NOT NULL,
	embedding BLOB NOT NULL, -- float32 little-endian, unit length
	PRIMARY KEY (chat_id, first_id)
);
