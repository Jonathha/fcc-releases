CREATE INDEX IF NOT EXISTS idx_problem_reports_recent ON problem_reports(received_at DESC, id DESC);
