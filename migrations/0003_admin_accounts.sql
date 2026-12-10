CREATE TABLE IF NOT EXISTS admin_accounts (
  email TEXT PRIMARY KEY COLLATE NOCASE,
  password_verifier TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1))
);
