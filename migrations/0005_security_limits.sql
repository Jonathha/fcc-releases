-- One shared window for the only administrative account.
CREATE TABLE IF NOT EXISTS admin_login_window (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  minute INTEGER NOT NULL,
  attempts INTEGER NOT NULL CHECK (attempts BETWEEN 1 AND 60)
);
-- Existing sessions must not return after an account is disabled.
CREATE TRIGGER IF NOT EXISTS admin_account_revoke_sessions
AFTER UPDATE OF enabled, password_verifier, email ON admin_accounts
WHEN OLD.enabled <> NEW.enabled OR OLD.password_verifier <> NEW.password_verifier OR OLD.email <> NEW.email
BEGIN
  DELETE FROM admin_sessions;
END;
CREATE TRIGGER IF NOT EXISTS admin_account_delete_sessions
AFTER DELETE ON admin_accounts
BEGIN
  DELETE FROM admin_sessions;
END;
CREATE TRIGGER IF NOT EXISTS admin_account_insert_sessions
AFTER INSERT ON admin_accounts
BEGIN
  DELETE FROM admin_sessions;
END;
