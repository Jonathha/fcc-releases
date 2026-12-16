CREATE TABLE IF NOT EXISTS site_deploy_request (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  nonce TEXT NOT NULL,
  target TEXT NOT NULL,
  base_build TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('waiting', 'sent', 'failed')),
  requested_at INTEGER NOT NULL
);
