// Administration: role permission matrix, company settings, audit log,
// automation history and the outbound message log.
const express = require('express');
const router = express.Router();
const { requireAuth, requirePermission } = require('../middleware/auth');
const permissions = require('../utils/permissions');
const settings = require('../utils/settings');
const audit = require('../utils/audit');
const automation = require('../utils/automation');
const messaging = require('../utils/messaging');
const fmt = require('../utils/format');
const { flash, action, asArray } = require('../utils/http');

router.use(requireAuth);

router.get('/roles', requirePermission('roles.manage'), async (req, res) => {
  const roles = await permissions.listRoles();
  const perms = await permissions.listPermissions();
  const grants = {};
  for (const r of roles) grants[r.key] = await permissions.permissionsForRole(r.key);
  const modules = [...new Set(perms.map((p) => p.module))];
  res.render('admin-roles', { title: 'Role Permissions', roles, perms, grants, modules });
});

router.post('/roles/:key', requirePermission('roles.manage'), action(async (req, res) => {
  const role = await permissions.getRole(req.params.key);
  if (!role) throw new Error('Role not found.');
  if (role.key === 'admin') throw new Error('The Owner role always has full access and cannot be edited.');
  let keys = asArray(req.body.permissions);
  // Only an owner can hand out owner-level powers.
  if (!req.can('system.admin')) keys = keys.filter((k) => !['system.admin', 'roles.manage'].includes(k));
  if (role.key === req.member.role && !keys.includes('roles.manage') && !req.can('system.admin')) throw new Error("You can't remove role management from your own role.");
  const before = [...(await permissions.permissionsForRole(role.key))];
  await permissions.setRolePermissions(role.key, keys);
  await audit.log(req, 'role.permissions', 'role', role.key, { added: keys.filter((k) => !before.includes(k)), removed: before.filter((k) => !keys.includes(k)) });
  flash(res, `/admin/roles#role-${role.key}`, 'notice', `Saved permissions for ${role.name}.`);
}, '/admin/roles'));

const SETTING_FIELDS = [
  ['company_timezone', 'timezone'], ['company_name', 'text'], ['company_phone', 'text'], ['company_email', 'text'], ['company_address', 'text'],
  ['labor_rate_cents', 'money'], ['default_tax_rate_bp', 'percent'], ['invoice_terms_days', 'int'], ['invoice_footer', 'text'], ['invoice_payment_instructions', 'text'],
  ['overtime_weekly_hours', 'int'], ['pto_hours_per_day', 'int'], ['estimate_valid_days', 'int'], ['estimate_terms', 'text'], ['estimate_warranty', 'text'], ['maintenance_job_lead_days', 'int'], ['gps_clock_enabled', 'bool'], ['allow_registration', 'bool'], ['meeting_video_domain', 'domain'],
  ...Object.keys(automation.RULES).map((k) => [k, 'bool']),
];

router.get('/settings', requirePermission('settings.manage'), async (req, res) => {
  res.render('admin-settings', {
    title: 'Company Settings', s: await settings.all(), rules: automation.RULES,
    integrations: { email: messaging.emailConfigured(), sms: messaging.smsConfigured(), sessionSecret: Boolean(process.env.SESSION_SECRET), database: Boolean(require('../db/config').postgresUrl) },
  });
});

router.post('/settings', requirePermission('settings.manage'), action(async (req, res) => {
  const changed = [];
  for (const [key, type] of SETTING_FIELDS) {
    let v = req.body[key];
    if (type === 'bool') v = v === '1' ? '1' : '0';
    else if (type === 'money') {
      const c = fmt.toCents(v);
      if (c === null || c < 0) throw new Error('Labor rate must be a positive amount.');
      v = String(c);
    } else if (type === 'percent') {
      const n = fmt.toNumber(v);
      if (n === null || n < 0 || n > 50) throw new Error('Tax rate must be between 0 and 50%.');
      v = String(Math.round(n * 100));
    } else if (type === 'int') {
      const n = parseInt(v, 10);
      if (!Number.isFinite(n) || n < 0 || n > 365) throw new Error('Whole numbers only (0-365).');
      v = String(n);
    } else if (type === 'timezone') {
      v = String(v || '').trim();
      if (!fmt.validTimezone(v)) throw new Error('Timezone must be an IANA name such as America/Chicago.');
    } else if (type === 'domain') {
      v = String(v || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '') || 'meet.jit.si';
      if (!require('../utils/meetings').validDomain(v)) throw new Error('Video meeting server must be a host name such as meet.jit.si.');
    } else v = fmt.clean(v, 2000) || '';
    if ((await settings.get(key, null)) !== v) changed.push(key);
    await settings.set(key, v);
  }
  await audit.log(req, 'settings.update', 'settings', null, { changed });
  if (changed.includes('company_timezone')) await settings.applyTimezone(true);
  flash(res, '/admin/settings', 'notice', 'Settings saved.');
}, '/admin/settings'));

router.get('/audit', requirePermission('audit.view'), async (req, res) => {
  res.render('admin-audit', {
    title: 'Audit & Automation', rows: await audit.list({ entityType: req.query.entity || null, entityId: req.query.id || null, limit: 500 }),
    runs: await automation.history(200), messages: await messaging.list(200), entity: req.query.entity || '', id: req.query.id || '',
  });
});

router.get('/errors', requirePermission('settings.manage'), async (req, res) => {
  res.render('admin-errors', { title: 'Errors', rows: await require('../utils/errors').recent(200) });
});

// ------------------------------------------------------------ backups
// Owner only (system.admin). Shows the run history, starts a backup or a
// practice restore by hand, and hands out short-lived download links for
// the newest checked backup. The storage key never leaves the server.
const backup = require('../utils/backup');
const backupStore = require('../utils/backup-store');
const OWNER = requirePermission('system.admin');
const WEB_BUDGET_MS = 4000; // Netlify cuts page requests off at 10 seconds; leave room for one step

function buildInfo() {
  try {
    return JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '..', 'build-info.json'), 'utf8'));
  } catch (err) {
    return null;
  }
}

router.get('/backups', OWNER, async (req, res) => {
  const origin = backupStore.publicOrigin();
  if (origin) res.set('Content-Security-Policy', res.get('Content-Security-Policy').replace("connect-src 'self'", `connect-src 'self' ${origin}`));
  const rows = await backup.history(60);
  res.render('admin-backups', {
    title: 'Backups',
    rows,
    used: await backup.storageUsed(),
    leftOut: backup.leftOutSummary(),
    storageReady: backupStore.configured() || !require('../utils/paths').IS_SERVERLESS,
    reportReady: require('../utils/bcc-report').configured(),
    reportTarget: require('../utils/bcc-report').target(),
    reportSettings: require('../utils/bcc-report').readable(),
    reportUntidy: require('../utils/bcc-report').untidy(),
    reportSuspicious: require('../utils/bcc-report').suspicious(),
    signingOk: require('../utils/bcc-report').selfTest(),
    build: buildInfo(),
    compare: req.query.compare ? String(req.query.compare).slice(0, 200) : null,
    active: rows.find((r) => ['running', 'checking'].includes(r.status)) || null,
    newest: rows.find((r) => r.kind === 'backup' && r.status === 'passed' && !r.deleted_at) || null,
  });
});

// Starting only saves the new run and answers straight away; the work
// happens in short steps afterwards (this page asks for one every few
// seconds while it is open, and the scheduled job every 10 minutes).
// Doing work here risked passing Netlify's 10-second limit, which cut the
// page off before it could answer.
router.post('/backups/start', OWNER, action(async (req, res) => {
  const { job, started } = await backup.startBackup('manual');
  await audit.log(req, 'backup.start', 'backup', job.id, { started });
  flash(res, '/admin/backups', 'notice', started ? `Backup #${job.id} started and saved. It runs in short steps; keep this page open to watch it, or come back later.` : 'A backup or practice restore is already running.');
}, '/admin/backups'));

router.post('/backups/restore-check', OWNER, action(async (req, res) => {
  const { job, started } = await backup.startRestoreCheck('manual');
  await audit.log(req, 'backup.restore_check', 'backup', job.id, { started });
  flash(res, '/admin/backups', 'notice', started ? `Practice restore #${job.id} started and saved. It only uses practice tables; your real data is not touched.` : 'A backup or practice restore is already running.');
}, '/admin/backups'));

router.post('/backups/continue', OWNER, action(async (req, res) => {
  await backup.tick({ budgetMs: WEB_BUDGET_MS, autoStart: false });
  flash(res, '/admin/backups', 'notice', 'Worked on it for a few seconds.');
}, '/admin/backups'));

// "Is the live server using the values in my Command Center?" The owner
// pastes them into this form; the answer is only match / no match. The
// pasted values are not stored, logged or echoed back.
router.post('/backups/check-settings', OWNER, async (req, res) => {
  const bcc = require('../utils/bcc-report');
  const out = [];
  for (const [field, name] of [['key_id', 'BCC_QUALITY_KEY_ID'], ['secret', 'BCC_QUALITY_SECRET']]) {
    if (typeof req.body[field] === 'string' && req.body[field].trim()) out.push(`${name}: ${bcc.matches(name, req.body[field]) ? 'MATCHES' : 'DOES NOT MATCH'}`);
  }
  await audit.log(req, 'backup.check_settings', 'backup', null, { checked: out.map((o) => o.split(':')[0]) });
  res.redirect(303, `/admin/backups?compare=${encodeURIComponent(out.join(' | ') || 'Nothing was pasted.')}#settings-check`);
});

// One short step of the run in progress, asked for by the open Backups
// page every few seconds. Answers with where the run is.
router.post('/backups/continue.json', OWNER, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const r = await backup.tick({ budgetMs: WEB_BUDGET_MS, autoStart: false });
    res.json(r);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not continue just now; the scheduled job will.' });
  }
});

// Send the newest passed backup's own recorded result to the Command
// Center again (no new backup is made, nothing else is sent).
router.post('/backups/:id/resend', OWNER, action(async (req, res) => {
  const r = await backup.resendNewest(req.params.id);
  await audit.log(req, 'backup.report_resend', 'backup', Number(req.params.id), { status: r.status });
  flash(res, '/admin/backups', r.ok ? 'notice' : 'error', `Command Center answered: ${r.status || 'no answer'}${r.answer ? ` - ${r.answer}` : ''}`);
}, '/admin/backups'));

router.get('/backups/latest.json', OWNER, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const list = await backup.downloadList();
    if (!list) return res.status(404).json({ error: 'There is no checked backup yet.' });
    await audit.log(req, 'backup.download', 'backup', list.id, {});
    res.json(list);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not make the download links. Try again in a minute.' });
  }
});

// Local development only (no Supabase): serves a backup file to the owner.
router.get('/backups/local-file', OWNER, async (req, res) => {
  if (backupStore.configured()) return res.status(404).end();
  try {
    const store = backupStore.store();
    res.set('Cache-Control', 'no-store');
    res.type('application/octet-stream').send(await store.get(String(req.query.path || '')));
  } catch (err) {
    res.status(404).end();
  }
});

router.post('/run-daily', requirePermission('audit.view'), requirePermission('settings.manage'), action(async (req, res) => {
  const r = await require('../utils/scheduler').runDaily({ force: true, origin: `manual by ${req.member.name}` });
  await audit.log(req, 'automation.daily_run', null, null, r.results);
  flash(res, '/admin/audit', 'notice', 'Daily automations ran: ' + Object.entries(r.results).map(([k, v]) => `${k.replace('automation_', '')}: ${v === null ? 'off' : v}`).join(' | '));
}, '/admin/audit'));

// Service checklist / inspection form templates.
router.get('/checklists', requirePermission('checklists.manage'), async (req, res) => {
  const db = require('../db');
  res.render('admin-checklists', { title: 'Checklists & Inspection Forms', rows: await db.prepare('SELECT * FROM checklist_templates ORDER BY active DESC, name').all() });
});

router.post('/checklists', requirePermission('checklists.manage'), action(async (req, res) => {
  const db = require('../db');
  const name = fmt.clean(req.body.name, 100);
  const items = String(req.body.items || '').split('\n').map((x) => x.trim()).filter(Boolean).slice(0, 80).join('\n');
  if (!name || !items) throw new Error('Name and at least one item are required.');
  const id = parseInt(req.body.id, 10);
  const dup = await db.prepare('SELECT id FROM checklist_templates WHERE LOWER(name) = LOWER(?) AND id <> ?').get(name, id || 0);
  if (dup) throw new Error('A checklist with that name exists.');
  if (id) await db.prepare('UPDATE checklist_templates SET name = ?, items = ?, active = ? WHERE id = ?').run(name, items, req.body.active === '0' ? 0 : 1, id);
  else await db.prepare('INSERT INTO checklist_templates (name, items) VALUES (?, ?)').run(name, items);
  await audit.log(req, 'checklist.save', 'checklist_template', id || null, { name });
  flash(res, '/admin/checklists', 'notice', 'Saved.');
}, '/admin/checklists'));

module.exports = router;
