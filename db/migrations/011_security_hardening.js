// Security hardening:
//  - self-registered accounts wait for a manager's approval
//  - a shared table for rate limits (sign-in, sign-up, website form) that
//    works across every serverless instance
//  - one-time form tokens so a double-tapped Save only runs once
//  - error log for the in-app error alerts
//  - session_version: changing a password signs out other devices
//  - a separate "Delete records" permission, granted to every role that
//    could delete before, so nobody loses an ability they had today
//  - foreign keys on seven linking columns that had none (Postgres only:
//    SQLite can't add a foreign key to an existing table without
//    rebuilding it). Added NOT VALID, so existing rows are left as they
//    are and only new or changed rows are checked.
const DELETERS = ['events.manage', 'documents.manage', 'training.manage', 'website.manage', 'announcements.manage', 'employees.manage', 'accounting.manage'];

module.exports = {
  id: '011_security_hardening',
  sql: `
ALTER TABLE members ADD COLUMN pending_approval INTEGER NOT NULL DEFAULT 0;
ALTER TABLE members ADD COLUMN session_version INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS rate_limit_hits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bucket TEXT NOT NULL,
  client_key TEXT NOT NULL,
  hit_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_limit_hits_lookup ON rate_limit_hits (bucket, client_key, hit_at);

CREATE TABLE IF NOT EXISTS form_submissions (
  token TEXT PRIMARY KEY,
  member_id INTEGER REFERENCES members(id) ON DELETE CASCADE,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_form_submissions_member_id ON form_submissions (member_id);
CREATE INDEX IF NOT EXISTS idx_form_submissions_created_at ON form_submissions (created_at);

CREATE TABLE IF NOT EXISTS error_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  method TEXT,
  path TEXT,
  message TEXT NOT NULL,
  stack TEXT,
  member_id INTEGER REFERENCES members(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_error_events_member_id ON error_events (member_id);

INSERT INTO permissions (key, label, module) VALUES ('records.delete', 'Permanently delete records (events, documents, files, courses, website pages and images, announcements, certifications, bank rules)', 'Administration') ON CONFLICT (key) DO NOTHING;
INSERT INTO role_permissions (role_key, permission_key) SELECT DISTINCT role_key, 'records.delete' FROM role_permissions WHERE permission_key IN (${DELETERS.map((p) => `'${p}'`).join(',')}) ON CONFLICT DO NOTHING;
`,
  postgres: `
ALTER TABLE invoices ADD CONSTRAINT invoices_agreement_id_fkey FOREIGN KEY (agreement_id) REFERENCES maintenance_agreements(id) ON DELETE SET NULL NOT VALID;
ALTER TABLE invoices ADD CONSTRAINT invoices_estimate_id_fkey FOREIGN KEY (estimate_id) REFERENCES estimates(id) ON DELETE SET NULL NOT VALID;
ALTER TABLE jobs ADD CONSTRAINT jobs_agreement_visit_id_fkey FOREIGN KEY (agreement_visit_id) REFERENCES agreement_visits(id) ON DELETE SET NULL NOT VALID;
ALTER TABLE jobs ADD CONSTRAINT jobs_estimate_id_fkey FOREIGN KEY (estimate_id) REFERENCES estimates(id) ON DELETE SET NULL NOT VALID;
ALTER TABLE journal_lines ADD CONSTRAINT journal_lines_reconciliation_id_fkey FOREIGN KEY (reconciliation_id) REFERENCES bank_reconciliations(id) ON DELETE SET NULL NOT VALID;
ALTER TABLE service_requests ADD CONSTRAINT service_requests_job_id_fkey FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE SET NULL NOT VALID;
ALTER TABLE training_assignments ADD CONSTRAINT training_assignments_current_lesson_id_fkey FOREIGN KEY (current_lesson_id) REFERENCES training_lessons(id) ON DELETE SET NULL NOT VALID;
CREATE INDEX IF NOT EXISTS idx_invoices_agreement_id ON invoices (agreement_id);
CREATE INDEX IF NOT EXISTS idx_invoices_estimate_id ON invoices (estimate_id);
CREATE INDEX IF NOT EXISTS idx_jobs_agreement_visit_id ON jobs (agreement_visit_id);
CREATE INDEX IF NOT EXISTS idx_jobs_estimate_id ON jobs (estimate_id);
CREATE INDEX IF NOT EXISTS idx_journal_lines_reconciliation_id ON journal_lines (reconciliation_id);
CREATE INDEX IF NOT EXISTS idx_service_requests_job_id ON service_requests (job_id);
CREATE INDEX IF NOT EXISTS idx_training_assignments_current_lesson_id ON training_assignments (current_lesson_id);
`,
};
