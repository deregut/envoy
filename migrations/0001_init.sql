-- Initial schema.
-- Base tables follow the original design (users, conversations) and are extended
-- with identities, roles, quotas/usage, settings, translations and memories.

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  platform      TEXT NOT NULL,                 -- platform of first contact
  platform_id   TEXT NOT NULL,                 -- id on that platform
  display_name  TEXT,
  language      TEXT,                          -- explicit preference; NULL = auto (platform hint -> DEFAULT_LANGUAGE)
  role          TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user', 'guest')),
  daily_request_quota INTEGER,                 -- NULL = role default
  daily_token_quota   INTEGER,                 -- NULL = role default
  blocked       INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_users_created ON users (created_at);

-- Every platform account maps to exactly one user (cross-platform linking).
CREATE TABLE IF NOT EXISTS identities (
  platform     TEXT NOT NULL,
  platform_id  TEXT NOT NULL,
  user_id      TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  username     TEXT,
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (platform, platform_id)
);
CREATE INDEX IF NOT EXISTS idx_identities_user ON identities (user_id);

-- Messages (one row per message, per the original `conversations` design).
CREATE TABLE IF NOT EXISTS conversations (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  chat_key    TEXT NOT NULL,                   -- platform:chat id — context scope
  platform    TEXT NOT NULL,
  role        TEXT NOT NULL CHECK (role IN ('system', 'user', 'assistant', 'tool')),
  content     TEXT NOT NULL,                   -- may be AES-GCM encrypted (prefix enc:v1:)
  tokens      INTEGER NOT NULL DEFAULT 0,
  archived    INTEGER NOT NULL DEFAULT 0,      -- set by /reset; excluded from context
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conv_chat ON conversations (chat_key, archived, created_at);
CREATE INDEX IF NOT EXISTS idx_conv_user ON conversations (user_id, created_at);

CREATE TABLE IF NOT EXISTS usage (
  user_id     TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  day         TEXT NOT NULL,                   -- YYYY-MM-DD (UTC)
  platform    TEXT NOT NULL,
  requests    INTEGER NOT NULL DEFAULT 0,
  tokens_in   INTEGER NOT NULL DEFAULT 0,
  tokens_out  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day, platform)
);
CREATE INDEX IF NOT EXISTS idx_usage_day ON usage (day);

-- Runtime configuration editable from the dashboard (overrides [vars]).
CREATE TABLE IF NOT EXISTS settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,                   -- JSON; secrets stored AES-GCM encrypted
  encrypted   INTEGER NOT NULL DEFAULT 0,
  updated_at  INTEGER NOT NULL
);

-- Translation packs uploaded/edited from the dashboard. Overrides or adds to
-- the bundled locales/*.json files, key by key.
CREATE TABLE IF NOT EXISTS translations (
  lang_code   TEXT PRIMARY KEY,
  meta        TEXT NOT NULL,                   -- JSON: { code, name, nativeName, dir }
  messages    TEXT NOT NULL,                   -- JSON: { "key": "text" }
  updated_at  INTEGER NOT NULL
);

-- Long-term memory (facts and summaries).
CREATE TABLE IF NOT EXISTS memories (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('fact', 'summary')),
  content     TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memories_user ON memories (user_id, created_at);

-- One-time codes for cross-platform account linking.
CREATE TABLE IF NOT EXISTS link_codes (
  code        TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  expires_at  INTEGER NOT NULL
);

-- Files received from platforms and persisted to R2/S3.
CREATE TABLE IF NOT EXISTS files (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  storage_key  TEXT NOT NULL,
  name         TEXT,
  content_type TEXT,
  size         INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_files_user ON files (user_id);
