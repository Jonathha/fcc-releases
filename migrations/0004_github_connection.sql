CREATE TABLE IF NOT EXISTS github_connection (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  app_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  key_iv TEXT NOT NULL,
  encrypted_key TEXT NOT NULL,
  verified_at INTEGER
);
CREATE TABLE IF NOT EXISTS github_connection_pending (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  state_hash TEXT NOT NULL,
  admin_email TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
