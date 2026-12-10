CREATE TABLE IF NOT EXISTS releases (
  revision INTEGER PRIMARY KEY AUTOINCREMENT,
  publish_key TEXT NOT NULL UNIQUE,
  remove_key TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('content','apk')),
  mode TEXT NOT NULL CHECK (mode IN ('silent','notice')),
  title TEXT NOT NULL,
  notes TEXT NOT NULL,
  min_version INTEGER NOT NULL CHECK (min_version > 0),
  max_version INTEGER NOT NULL CHECK (max_version >= min_version),
  commit_sha TEXT,
  apk_version INTEGER,
  apk_name TEXT,
  apk_url TEXT,
  apk_sha256 TEXT,
  apk_size INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  removed_at TEXT
);
CREATE TABLE IF NOT EXISTS release_files (
  revision INTEGER NOT NULL REFERENCES releases(revision),
  path TEXT NOT NULL,
  contents TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  PRIMARY KEY(revision,path)
);
CREATE INDEX IF NOT EXISTS release_compatible ON releases(kind, removed_at, min_version, max_version, revision);
CREATE TABLE IF NOT EXISTS built_apks (
  version_code INTEGER PRIMARY KEY,
  version_name TEXT NOT NULL,
  url TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  signer_sha256 TEXT NOT NULL,
  commit_sha TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS release_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  revision INTEGER NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('publish','remove')),
  actor TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
