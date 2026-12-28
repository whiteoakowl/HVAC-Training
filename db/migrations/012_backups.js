// Self-made daily backups (utils/backup.js). One row per run: a daily
// backup or a monthly practice restore. Visitors and signed-in users get
// no access: in Supabase row level security is on with no policies, and
// the public API roles are refused outright; only the server reads it.
module.exports = {
  id: '012_backups',
  sql: `
CREATE TABLE IF NOT EXISTS backups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('backup','restore_check')),
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','checking','passed','failed')),
  backup_date TEXT NOT NULL,
  started_by TEXT NOT NULL DEFAULT 'schedule',
  source_backup_id INTEGER REFERENCES backups(id) ON DELETE SET NULL,
  folder TEXT,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT,
  checked_at TEXT,
  table_count INTEGER NOT NULL DEFAULT 0,
  row_count BIGINT NOT NULL DEFAULT 0,
  bytes BIGINT NOT NULL DEFAULT 0,
  tables_passed INTEGER NOT NULL DEFAULT 0,
  tables_failed INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  failures TEXT,
  table_rows TEXT,
  state TEXT,
  lease_until BIGINT,
  report_status TEXT,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_backups_kind_status ON backups (kind, status);
CREATE INDEX IF NOT EXISTS idx_backups_source_backup_id ON backups (source_backup_id);
`,
  postgres: `
ALTER TABLE backups ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.backups FROM %I', r);
    END IF;
  END LOOP;
END $$;
`,
};
