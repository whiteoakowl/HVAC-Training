// The Command Center's exact status code and answer for each backup's
// report, and when it was sent (shown next to each run).
module.exports = {
  id: '013_backup_report_result',
  sql: `
ALTER TABLE backups ADD COLUMN report_code INTEGER;
ALTER TABLE backups ADD COLUMN report_answer TEXT;
ALTER TABLE backups ADD COLUMN report_at TEXT;
`,
};
