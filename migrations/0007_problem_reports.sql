CREATE TABLE IF NOT EXISTS problem_reports(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  brt_day TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  manufacturer TEXT NOT NULL,
  model TEXT NOT NULL,
  android_version TEXT NOT NULL,
  android_sdk INTEGER NOT NULL,
  app_version TEXT NOT NULL,
  app_code INTEGER NOT NULL,
  app_hash TEXT NOT NULL,
  message TEXT NOT NULL,
  message_graphemes INTEGER NOT NULL,
  error_logs TEXT NOT NULL,
  error_lines INTEGER NOT NULL,
  error_chars INTEGER NOT NULL,
  screen_logs TEXT NOT NULL,
  screen_lines INTEGER NOT NULL,
  screen_chars INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_problem_reports_request ON problem_reports(device_id, request_id);
CREATE INDEX IF NOT EXISTS idx_problem_reports_device_day ON problem_reports(device_id, brt_day);
CREATE INDEX IF NOT EXISTS idx_problem_reports_recent ON problem_reports(received_at DESC, id DESC);
