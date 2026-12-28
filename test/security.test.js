// Sign-up approval, rate limits, delete permission, double-submit
// protection, session sign-out, error alerts, customer data access and
// the search/security basics (robots, sitemap, headers).
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { start, Client, flashOf } = require('./helpers');

let ctx;
let db;
test.before(async () => {
  ctx = await start({ demo: true });
  db = ctx.db;
  await db.prepare("UPDATE settings SET value = '1' WHERE key = 'allow_registration'").run();
});
test.after(async () => ctx.stop());

const once = () => crypto.randomBytes(16).toString('hex');

test('self-registered accounts wait for approval; bots are turned away', async () => {
  const v = new Client(ctx.base);
  const r = await v.post('/register', { name: 'Stranger', email: 'stranger@example.com', password: 'longenough1' });
  assert.match(r.url, /\/login\?notice=/);
  assert.ok(!v.cookies['hvac.sid'] || !(await v.get('/member-directory')).url.endsWith('/member-directory'), 'not signed in');
  const row = await db.prepare("SELECT id, active, pending_approval FROM members WHERE email = 'stranger@example.com'").get();
  assert.strictEqual(row.active, 0);
  assert.strictEqual(row.pending_approval, 1);
  const attempt = await new Client(ctx.base).post('/login', { email: 'stranger@example.com', password: 'longenough1' });
  assert.match(flashOf(attempt), /waiting for a manager/);
  const managers = await db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE type_key = 'account_request'").get();
  assert.ok(Number(managers.n) > 0, 'managers were notified');

  const owner = new Client(ctx.base);
  await owner.login('admin@hvactraining.test');
  assert.match((await owner.get('/portal/members')).text, /Waiting for approval/);
  await owner.post(`/portal/members/${row.id}/active`, { active: '1' });
  const s = new Client(ctx.base);
  await s.login('stranger@example.com', 'longenough1');
  assert.strictEqual((await s.get('/member-directory')).status, 200);

  await new Client(ctx.base).post('/register', { name: 'Bot', email: 'bot@example.com', password: 'longenough1', website: 'http://spam.example' });
  assert.ok(!(await db.prepare("SELECT id FROM members WHERE email = 'bot@example.com'").get()), 'honeypot sign-up not created');
});

test('deleting needs its own permission', async () => {
  const gm = new Client(ctx.base);
  await gm.login('gm@hvacdemo.test');
  const gmRole = (await db.prepare("SELECT role FROM members WHERE email = 'gm@hvacdemo.test'").get()).role;
  const ev = await db.prepare("INSERT INTO events (title, starts_at, created_by) VALUES ('Delete me', '2030-01-01 09:00:00', 1)").run();
  await db.prepare("DELETE FROM role_permissions WHERE role_key = ? AND permission_key = 'records.delete'").run(gmRole);
  require('../utils/permissions').invalidate();
  assert.strictEqual((await gm.post(`/events/${ev.lastInsertRowid}/delete`, {})).status, 403);
  assert.ok(await db.prepare('SELECT id FROM events WHERE id = ?').get(ev.lastInsertRowid), 'event still there');
  await db.prepare("INSERT INTO role_permissions (role_key, permission_key) VALUES (?, 'records.delete')").run(gmRole);
  require('../utils/permissions').invalidate();
  await gm.post(`/events/${ev.lastInsertRowid}/delete`, {});
  assert.ok(!(await db.prepare('SELECT id FROM events WHERE id = ?').get(ev.lastInsertRowid)), 'deleted with the permission');
});

test('a form sent twice with the same one-time code saves once', async () => {
  const gm = new Client(ctx.base);
  await gm.login('gm@hvacdemo.test');
  const code = once();
  const form = { title: 'Twice-tapped event', startsAt: '2031-02-03T09:00' };
  const opts = { headers: { referer: `${ctx.base}/events/manage` } };
  const [a, b] = await Promise.all([gm.post(`/events/new?_once=${code}`, form, opts), gm.post(`/events/new?_once=${code}`, form, opts)]);
  const n = await db.prepare("SELECT COUNT(*) AS n FROM events WHERE title = 'Twice-tapped event'").get();
  assert.strictEqual(Number(n.n), 1);
  assert.ok([a, b].some((r) => /already sent/.test(flashOf(r) || '')), 'second copy told it was already sent');
  await gm.post(`/events/new?_once=${once()}`, form);
  assert.strictEqual(Number((await db.prepare("SELECT COUNT(*) AS n FROM events WHERE title = 'Twice-tapped event'").get()).n), 2, 'a new code saves again');
});

test('deactivation and password changes end other sessions at once', async () => {
  const phone = new Client(ctx.base);
  const laptop = new Client(ctx.base);
  await phone.login('lead@hvacdemo.test');
  await laptop.login('lead@hvacdemo.test');
  await laptop.post('/account/password', { current: 'password123', password: 'a-new-password-1', confirm: 'a-new-password-1' });
  assert.match((await laptop.get('/notifications')).url, /\/notifications$/, 'the device that changed it stays signed in');
  assert.match((await phone.get('/notifications')).url, /\/login/, 'other device signed out');

  const tech = new Client(ctx.base);
  await tech.login('installer@hvacdemo.test');
  const id = (await db.prepare("SELECT id FROM members WHERE email = 'installer@hvacdemo.test'").get()).id;
  const owner = new Client(ctx.base);
  await owner.login('admin@hvactraining.test');
  await owner.post(`/portal/members/${id}/active`, { active: '0' });
  assert.match((await tech.get('/notifications')).url, /\/login/, 'deactivated person is out on the next request');
});

test('technicians see customer details only on their own jobs', async () => {
  const tech = new Client(ctx.base);
  await tech.login('tech@hvacdemo.test');
  const techId = (await db.prepare("SELECT id FROM members WHERE email = 'tech@hvacdemo.test'").get()).id;
  assert.strictEqual((await tech.get('/customers')).status, 403);
  const other = await db.prepare('SELECT j.id FROM jobs j WHERE NOT EXISTS (SELECT 1 FROM job_assignments a WHERE a.job_id = j.id AND a.member_id = ?) LIMIT 1').get(techId);
  if (other) assert.strictEqual((await tech.get(`/jobs/${other.id}`)).status, 403);
  const csr = new Client(ctx.base);
  await csr.login('csr@hvacdemo.test');
  for (const url of ['/payroll', '/accounting', '/accounting/banking']) assert.strictEqual((await csr.get(url)).status, 403, `CSR blocked from ${url}`);
});

test('server errors are logged and managers are alerted once', async () => {
  const errors = require('../utils/errors');
  const fake = { method: 'GET', path: '/boom', member: null };
  await errors.report(new Error('Test failure 123'), fake);
  await errors.report(new Error('Test failure 123'), fake);
  assert.strictEqual(Number((await db.prepare("SELECT COUNT(*) AS n FROM error_events WHERE message = 'Test failure 123'").get()).n), 2);
  assert.strictEqual(Number((await db.prepare("SELECT COUNT(DISTINCT member_id) AS people, COUNT(*) AS n FROM notifications WHERE type_key = 'system_error'").get()).people) > 0, true);
  const perPerson = await db.prepare("SELECT MAX(c) AS m FROM (SELECT COUNT(*) AS c FROM notifications WHERE type_key = 'system_error' GROUP BY member_id) x").get();
  assert.strictEqual(Number(perPerson.m), 1, 'one alert per person for a repeated error');
  const owner = new Client(ctx.base);
  await owner.login('admin@hvactraining.test');
  assert.match((await owner.get('/admin/errors')).text, /Test failure 123/);
});

test('search and security basics', async () => {
  const v = new Client(ctx.base);
  const robots = await v.get('/robots.txt');
  assert.match(robots.text, /Disallow: \/e\/[\s\S]*Sitemap: http/);
  assert.match((await v.get('/sitemap.xml')).text, /<urlset/);
  const login = await v.get('/login');
  assert.match(login.headers.get('content-security-policy'), /frame-ancestors 'self'/);
  assert.match(login.text, /<meta name="robots" content="noindex"/);
  assert.match(login.text, /<link rel="canonical" href="http:\/\/[^"]+\/login"/);
  assert.match(login.text, /<meta name="description"/);
  assert.match(login.text, /src="\/js\/forms\.js\?v=[0-9a-f]{10}"/);
});

test('website form: bots and floods are turned away', async () => {
  const send = (extra = {}) => new Client(ctx.base).post('/site/request', { return_to: '/request-service', name: 'Pat Flood', phone: '555-010-9999', description: 'No heat', ...extra });
  const before = Number((await db.prepare('SELECT COUNT(*) AS n FROM service_requests').get()).n);
  await send({ form_ts: String(Date.now()) });
  assert.strictEqual(Number((await db.prepare('SELECT COUNT(*) AS n FROM service_requests').get()).n), before, 'instant submit ignored');
  const results = [];
  for (let i = 0; i < 6; i++) results.push(new URL((await send({ phone: `555-010-10${i}0` })).url).searchParams.get('form_error') || 'sent');
  assert.match(results[5], /Too many requests/);
});

test('applied migrations are also recorded where Supabase looks', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const ours = await db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get();
  const supa = await db.prepare("SELECT COUNT(*) AS n FROM supabase_migrations.schema_migrations WHERE version ~ '^[0-9]+$' AND array_length(statements, 1) > 0").get();
  assert.ok(Number(ours.n) >= 11);
  assert.strictEqual(Number(supa.n), Number(ours.n));
});

test('the password-reset page can be found by search engines; sign-in stays out', async () => {
  const v = new Client(ctx.base);
  assert.doesNotMatch((await v.get('/forgot')).text, /name="robots" content="noindex"/);
  assert.match((await v.get('/login')).text, /name="robots" content="noindex"/);
});

// Last: it uses up this address's sign-in allowance.
test('sign-in attempts are limited per network address', async () => {
  const v = new Client(ctx.base);
  for (let i = 0; i < 20; i++) await v.post('/login', { email: `nobody${i}@example.com`, password: 'wrong' });
  const r = await new Client(ctx.base).post('/login', { email: 'office@hvacdemo.test', password: 'password123' });
  assert.match(flashOf(r), /Too many sign-in attempts from this network/);
});
