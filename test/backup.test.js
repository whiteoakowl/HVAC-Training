// Daily backups and practice restores, against a pretend Supabase Storage
// and a pretend Command Center that checks the signature exactly as the
// real one does. Runs on SQLite, and on Postgres with TEST_DATABASE_URL.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const zlib = require('zlib');
const crypto = require('crypto');
const { start, Client } = require('./helpers');

const KEY = 'test-service-role-key';
const BCC_KEY = 'bcc-test-key-id';
const BCC_SECRET = 'bcc test secret, used exactly as written';

// ------------------------------------------------ pretend Supabase Storage
function storageServer() {
  const buckets = new Map();
  const objects = new Map();
  const tokens = new Map();
  const state = { buckets, objects, damage: null, refusedWithoutKey: 0 };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://x');
    const p = decodeURIComponent(url.pathname);
    const send = (status, data, type = 'application/json') => {
      res.writeHead(status, { 'content-type': type });
      res.end(Buffer.isBuffer(data) ? data : JSON.stringify(data));
    };
    // Signed links work without the key, for their own file only.
    let m = p.match(/^\/storage\/v1\/object\/sign\/backups\/(.+)$/);
    if (req.method === 'GET' && m) {
      if (tokens.get(url.searchParams.get('token')) !== m[1] || !objects.has(m[1])) return send(400, { error: 'invalid signature' });
      return send(200, objects.get(m[1]), 'application/octet-stream');
    }
    // Public links: refused, the bucket is private.
    m = p.match(/^\/storage\/v1\/object\/public\/backups\/(.+)$/);
    if (m) return send(buckets.get('backups') && buckets.get('backups').public ? 200 : 400, buckets.get('backups') && buckets.get('backups').public ? objects.get(m[1]) || {} : { error: 'Bucket not found' });
    // Everything else needs the secret key.
    if (req.headers.apikey !== KEY || (req.headers.authorization && req.headers.authorization !== `Bearer ${KEY}`)) {
      state.refusedWithoutKey++;
      return send(401, { error: 'Invalid key' });
    }
    if (req.method === 'GET' && p === '/storage/v1/bucket/backups') return buckets.has('backups') ? send(200, buckets.get('backups')) : send(400, { error: 'Bucket not found' });
    if (req.method === 'POST' && p === '/storage/v1/bucket') {
      const b = JSON.parse(body);
      if (buckets.has(b.id)) return send(409, { error: 'exists' });
      buckets.set(b.id, { id: b.id, public: Boolean(b.public) });
      return send(200, { name: b.id });
    }
    if (req.method === 'PUT' && p === '/storage/v1/bucket/backups') {
      buckets.get('backups').public = Boolean(JSON.parse(body).public);
      return send(200, { message: 'updated' });
    }
    if (req.method === 'POST' && p === '/storage/v1/object/sign/backups') {
      const { paths } = JSON.parse(body);
      return send(200, paths.map((path) => {
        const t = crypto.randomBytes(8).toString('hex');
        tokens.set(t, path);
        return { path, signedURL: `/object/sign/backups/${encodeURI(path)}?token=${t}`, error: null };
      }));
    }
    if (req.method === 'DELETE' && p === '/storage/v1/object/backups') {
      for (const x of JSON.parse(body).prefixes) objects.delete(x);
      return send(200, []);
    }
    m = p.match(/^\/storage\/v1\/object\/backups\/(.+)$/);
    if (m && !buckets.has('backups')) return send(400, { error: 'Bucket not found' });
    if (m && req.method === 'POST') {
      // Simulated damage in storage: the saved copy differs from what was sent.
      let saved = body;
      if (state.damage && state.damage.test(m[1])) {
        saved = Buffer.from(body);
        saved[saved.length - 1] ^= 0xff;
        state.damage = null;
      }
      objects.set(m[1], saved);
      return send(200, { Key: `backups/${m[1]}` });
    }
    if (m && req.method === 'GET') return objects.has(m[1]) ? send(200, objects.get(m[1]), 'application/octet-stream') : send(400, { error: 'not_found' });
    send(404, { error: 'unknown route' });
  });
  return { server, state };
}

// ------------------------------------------------ pretend Command Center
function bccServer() {
  const got = [];
  const state = { got, answer: 202 };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    const h = req.headers;
    const bodyHash = crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
    const text = ['v1', 'POST', '/api/v1/quality/report', h['x-bcc-timestamp'], h['x-bcc-nonce'], bodyHash].join('\n');
    const expected = 'v1=' + crypto.createHmac('sha256', BCC_SECRET).update(text, 'utf8').digest('hex');
    const valid =
      req.method === 'POST' &&
      req.url === '/api/v1/quality/report' &&
      h['content-type'] === 'application/json' &&
      h['x-bcc-key'] === BCC_KEY &&
      /^\d{13}$/.test(h['x-bcc-timestamp'] || '') &&
      Math.abs(Date.now() - Number(h['x-bcc-timestamp'])) < 300000 &&
      /^[A-Za-z0-9_-]{16,64}$/.test(h['x-bcc-nonce'] || '') &&
      h['x-bcc-signature'] === expected &&
      !got.some((g) => g.nonce === h['x-bcc-nonce']);
    got.push({ raw, body: JSON.parse(raw), valid, nonce: h['x-bcc-nonce'], hashOfReceived: bodyHash, hashSigned: valid ? bodyHash : null });
    const status = valid ? state.answer : 401;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(status === 202 ? JSON.stringify({ status: 'accepted', id: `rep_${got.length}` }) : JSON.stringify({ error: status === 401 ? 'invalid signature' : 'server error' }));
  });
  return { server, state };
}

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${server.address().port}`)));

let ctx;
let db;
let storage;
let bcc;
let backup;
test.before(async () => {
  ctx = await start({ demo: true });
  db = ctx.db;
  storage = storageServer();
  bcc = bccServer();
  process.env.SUPABASE_URL = await listen(storage.server);
  process.env.SUPABASE_SERVICE_ROLE_KEY = KEY;
  process.env.BCC_QUALITY_URL = (await listen(bcc.server)) + '/api/v1/quality/report';
  process.env.BCC_QUALITY_KEY_ID = BCC_KEY;
  process.env.BCC_QUALITY_SECRET = BCC_SECRET;
  backup = require('../utils/backup');
  // An uploaded picture, so files in the database are covered too.
  await db.prepare('INSERT INTO site_media (file_name, mime_type, file_size, content) VALUES (?, ?, ?, ?)').run('logo.png', 'image/png', 6, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]));
});
test.after(async () => {
  storage.server.close();
  bcc.server.close();
  await ctx.stop();
});

async function runUntilDone() {
  for (let i = 0; i < 400; i++) {
    const r = await backup.tick({ budgetMs: 4000, autoStart: false });
    if (!r.active) return db.prepare('SELECT * FROM backups ORDER BY id DESC LIMIT 1').get();
  }
  throw new Error('backup never finished');
}

const unzip = (p) => zlib.gunzipSync(storage.state.objects.get(p)).toString('utf8');

test('a good backup saves every table, checks every file and reports it', async () => {
  const before = bcc.state.got.length;
  await backup.startBackup('manual');
  const run = await runUntilDone();
  assert.strictEqual(run.status, 'passed', run.error || run.failures);
  assert.strictEqual(run.tables_failed, 0);
  assert.ok(run.table_count >= 100, `tables: ${run.table_count}`);
  assert.strictEqual(run.tables_passed, run.table_count);
  assert.ok(run.checked_at && run.finished_at);
  assert.deepStrictEqual(storage.state.buckets.get('backups'), { id: 'backups', public: false }, 'bucket created private');

  // Every table in the database is in the manifest, except those left out.
  const manifest = JSON.parse(storage.state.objects.get(`${run.folder}/manifest.json`));
  const names = manifest.tables.map((t) => t.name);
  const all = db.driver === 'postgres'
    ? (await db.prepare("SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public'").all()).map((r) => r.name)
    : (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()).map((r) => r.name);
  assert.deepStrictEqual(all.filter((n) => !names.includes(n)).sort(), ['backups', 'form_submissions', 'password_resets'].filter((n) => all.includes(n)).sort());
  for (const t of manifest.tables) {
    const n = (await db.prepare(`SELECT COUNT(*) AS n FROM "${t.name}"`).get()).n;
    if (t.name !== 'rate_limit_hits' && t.name !== 'audit_log') assert.strictEqual(t.rows, Number(n), `${t.name} row count`);
    assert.ok(t.files.length >= 1, `${t.name} has a file`);
  }

  // Secrets are left out; uploaded files are in.
  const members = manifest.tables.find((t) => t.name === 'members');
  assert.ok(!members.columns.includes('password_hash') && !members.columns.includes('mfa_secret'));
  const everything = manifest.tables.flatMap((t) => t.files.map((f) => unzip(f.path))).join('\n');
  const hash = (await db.prepare("SELECT password_hash FROM members WHERE email = 'admin@hvactraining.test'").get()).password_hash;
  assert.ok(!everything.includes(hash), 'no password hashes in the backup');
  const tok = await db.prepare('SELECT public_token FROM invoices WHERE public_token IS NOT NULL LIMIT 1').get();
  if (tok) assert.ok(!everything.includes(tok.public_token), 'no customer link tokens');
  const media = manifest.tables.find((t) => t.name === 'site_media');
  assert.match(unzip(media.files[0].path), /"\$b64":"iVBORwD\/"/, 'uploaded file saved');

  // One signed report, exactly the agreed body.
  const sent = bcc.state.got.slice(before);
  assert.strictEqual(sent.length, 1);
  assert.ok(sent[0].valid, 'signature, key, timestamp and nonce accepted');
  assert.strictEqual(sent[0].raw, JSON.stringify({ version: '1.0.0', category: 'backup', name: 'Daily backup', passed: run.table_count, failed: 0, skipped: 0 }));
  const rec = await db.prepare('SELECT report_status, report_code, report_answer, report_at FROM backups WHERE id = ?').get(run.id);
  assert.strictEqual(rec.report_code, 202);
  assert.strictEqual(rec.report_answer, `{"status":"accepted","id":"rep_${bcc.state.got.length}"}`);
  assert.ok(rec.report_at);
  assert.strictEqual(sent[0].hashOfReceived, sent[0].hashSigned, 'the text signed is the text received');
});

test('a practice restore loads every row into practice tables and leaves real data alone', async () => {
  const counts = async () => {
    const out = {};
    for (const t of ['members', 'jobs', 'invoices', 'customers', 'site_media']) out[t] = Number((await db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get()).n);
    out.firstMember = JSON.stringify(await db.prepare('SELECT * FROM members ORDER BY id LIMIT 1').get());
    return out;
  };
  const before = await counts();
  const sent = bcc.state.got.length;
  await backup.startRestoreCheck('manual');
  const run = await runUntilDone();
  assert.strictEqual(run.kind, 'restore_check');
  assert.strictEqual(run.status, 'passed', run.error || run.failures);
  assert.ok(run.tables_passed >= 100);
  assert.strictEqual(run.tables_failed, 0);
  assert.deepStrictEqual(await counts(), before, 'real tables untouched');
  if (db.driver === 'postgres') assert.ok(!(await db.prepare("SELECT 1 AS x FROM pg_namespace WHERE nspname = 'backup_restore_check'").get()), 'practice tables removed');
  else assert.strictEqual(Number((await db.prepare("SELECT COUNT(*) AS n FROM sqlite_temp_master WHERE type = 'table'").get()).n), 0, 'practice tables removed');
  const r = bcc.state.got.slice(sent);
  assert.strictEqual(r.length, 1);
  assert.ok(r[0].valid);
  assert.deepStrictEqual(r[0].body, { version: '1.0.0', category: 'backup', name: 'Practice restore', passed: run.tables_passed, failed: 0, skipped: 0 });
});

test('a damaged file is noticed and the backup is marked failed', async () => {
  const sent = bcc.state.got.length;
  storage.state.damage = /\/tables\/jobs\/00001\.ndjson\.gz$/;
  await backup.startBackup('manual');
  const run = await runUntilDone();
  assert.strictEqual(run.status, 'failed');
  assert.strictEqual(run.tables_failed, 1);
  assert.strictEqual(run.tables_passed, run.table_count - 1);
  assert.deepStrictEqual(JSON.parse(run.failures), ['jobs: checksum did not match']);
  const r = bcc.state.got.slice(sent);
  assert.strictEqual(r.length, 1);
  assert.ok(r[0].valid);
  assert.deepStrictEqual(r[0].body, { version: '1.0.0', category: 'backup', name: 'Daily backup', passed: run.table_count - 1, failed: 1, skipped: 0, failures: ['jobs: checksum did not match'] });
  // The newest good backup is still the earlier one.
  const list = await backup.downloadList();
  assert.notStrictEqual(list.id, run.id);
  const alert = await db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE type_key = 'system_error' AND title LIKE '%backup failed%'").get();
  assert.ok(Number(alert.n) > 0, 'the owner is told');
});

test('a practice restore notices a damaged file too', async () => {
  const good = (await backup.downloadList()).files.find((f) => /tables\/customers\//.test(f.name));
  const fullPath = `${(await backup.downloadList()).folder}/${good.name}`;
  const original = storage.state.objects.get(fullPath);
  const bad = Buffer.from(original);
  bad[bad.length - 1] ^= 0xff;
  storage.state.objects.set(fullPath, bad);
  await backup.startRestoreCheck('manual');
  const run = await runUntilDone();
  storage.state.objects.set(fullPath, original);
  assert.strictEqual(run.status, 'failed');
  assert.deepStrictEqual(JSON.parse(run.failures), ['customers: checksum did not match']);
});

test('only the owner can see or download backups; storage refuses anyone without the key', async () => {
  const visitor = new Client(ctx.base);
  for (const url of ['/admin/backups', '/admin/backups/latest.json']) assert.match((await visitor.get(url)).url, /\/login/, `${url} needs sign-in`);
  const gm = new Client(ctx.base);
  await gm.login('gm@hvacdemo.test');
  assert.strictEqual((await gm.get('/admin/backups')).status, 403);
  assert.strictEqual((await gm.get('/admin/backups/latest.json')).status, 403);
  assert.strictEqual((await gm.post('/admin/backups/start', {})).status, 403);
  assert.strictEqual((await gm.post('/admin/backups/restore-check', {})).status, 403);

  const owner = new Client(ctx.base);
  await owner.login('admin@hvactraining.test');
  const page = await owner.get('/admin/backups');
  assert.strictEqual(page.status, 200);
  assert.match(page.text, /Download newest backup/);
  assert.match(page.text, /password_hash/, 'left-out list shown');
  assert.match(page.text, /BCC_QUALITY_KEY_ID <strong>yes<\/strong>, BCC_QUALITY_SECRET <strong>yes<\/strong>/, 'each setting shown as readable');
  assert.match(page.text, /Results are sent to: <strong>http:\/\/127\.0\.0\.1:\d+\/api\/v1\/quality\/report<\/strong>/, 'report address shown');
  assert.ok(!page.text.includes(KEY), 'key never in the page');
  assert.match(page.headers.get('content-security-policy'), new RegExp(`connect-src 'self' ${process.env.SUPABASE_URL.replace(/[.]/g, '\\.')}`));
  const list = JSON.parse((await owner.get('/admin/backups/latest.json')).text);
  assert.ok(list.files.length > 100);
  assert.ok(!JSON.stringify(list).includes(KEY), 'key never sent to the browser');
  const f = list.files.find((x) => x.name === 'manifest.json');
  const got = Buffer.from(await (await fetch(f.url)).arrayBuffer());
  assert.strictEqual(crypto.createHash('sha256').update(got).digest('hex'), f.sha256, 'signed link downloads the checked file');

  // Straight to storage without the key, or as a public file: refused.
  const direct = await fetch(`${process.env.SUPABASE_URL}/storage/v1/object/backups/${list.folder}/manifest.json`);
  assert.strictEqual(direct.status, 401);
  const pub = await fetch(`${process.env.SUPABASE_URL}/storage/v1/object/public/backups/${list.folder}/manifest.json`);
  assert.strictEqual(pub.status, 400);
  const anonKey = await fetch(`${process.env.SUPABASE_URL}/storage/v1/object/backups/${list.folder}/manifest.json`, { headers: { apikey: 'a-public-anon-key' } });
  assert.strictEqual(anonKey.status, 401);
});

test('a bucket made public by mistake is switched back to private', async () => {
  storage.state.buckets.get('backups').public = true;
  await backup.startBackup('manual');
  const run = await runUntilDone();
  assert.strictEqual(run.status, 'passed');
  assert.strictEqual(storage.state.buckets.get('backups').public, false);
});

test('if the Command Center cannot be reached it tries three times and the backup still counts', async () => {
  bcc.state.answer = 500;
  const sent = bcc.state.got.length;
  await backup.startBackup('manual');
  const run = await runUntilDone();
  bcc.state.answer = 202;
  assert.strictEqual(run.status, 'passed');
  assert.strictEqual(bcc.state.got.length - sent, 3);
  assert.ok(bcc.state.got.slice(sent).every((g) => g.valid), 'each try freshly signed');
  assert.match((await db.prepare('SELECT report_status FROM backups WHERE id = ?').get(run.id)).report_status, /not accepted after 3 tries/);
});

test('a wrong secret gets 401 from the Command Center and is recorded', async () => {
  process.env.BCC_QUALITY_SECRET = 'wrong secret';
  const res = await require('../utils/bcc-report').send({ name: 'Daily backup', passed: 1, failed: 0 }, { waitMs: 10 });
  process.env.BCC_QUALITY_SECRET = BCC_SECRET;
  assert.strictEqual(res.ok, false);
  assert.match(res.message, /401: key, signature or clock is wrong - answer: \{"error":"invalid signature"\}/);
});

test('without storage settings the backup fails loudly and says why', async () => {
  const keep = process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'not-the-key';
  const sent = bcc.state.got.length;
  await backup.startBackup('manual');
  const run = await runUntilDone();
  process.env.SUPABASE_SERVICE_ROLE_KEY = keep;
  assert.strictEqual(run.status, 'failed');
  assert.ok(run.tables_failed >= 1, 'a stopped run reports at least one failure');
  assert.strictEqual(run.tables_passed, 0, 'nothing unchecked counts as passed');
  assert.deepStrictEqual(JSON.parse(run.failures), ['stopped early: backup storage refused the key']);
  const r = bcc.state.got.slice(sent)[0];
  assert.strictEqual(r.body.failed >= 1 && r.body.passed === 0, true);
});

test('keep rules: 30 days of dailies, first of each month for a year, never the newest good one', () => {
  const fmt = require('../utils/format');
  const today = '2026-12-28';
  const rows = [];
  for (let i = 0; i < 420; i++) rows.push({ id: 1000 - i, status: i % 50 === 20 ? 'failed' : 'passed', backup_date: fmt.addDays(today, -i) });
  const doomed = new Set(backup.chooseToDelete(rows, today).map((r) => r.backup_date));
  const kept = rows.filter((r) => !doomed.has(r.backup_date)).map((r) => r.backup_date);
  for (let i = 0; i < 30; i++) assert.ok(kept.includes(fmt.addDays(today, -i)), `day -${i} kept`);
  assert.ok(!kept.includes(fmt.addDays(today, -30)), 'day 31 removed');
  for (const m of ['2026-01-01', '2026-02-01', '2026-06-01', '2026-11-01']) assert.ok(kept.includes(m), `${m} kept`);
  assert.ok(!kept.includes('2025-11-01'), 'over a year old removed');
  assert.strictEqual(kept.length, 30 + 11);
  // Only old backups, the newest passed one is still kept.
  const old = [{ id: 1, status: 'passed', backup_date: '2025-01-05' }, { id: 2, status: 'failed', backup_date: '2025-02-05' }];
  assert.deepStrictEqual(backup.chooseToDelete(old, today).map((r) => r.id), [2]);
});

test('the Supabase address works with or without /rest/v1 on the end', async () => {
  const plain = process.env.SUPABASE_URL;
  process.env.SUPABASE_URL = `${plain}/rest/v1/`;
  try {
    const store = require('../utils/backup-store').store();
    await store.put('address-check/ok.txt', Buffer.from('ok'));
    assert.strictEqual((await store.get('address-check/ok.txt')).toString(), 'ok');
    assert.strictEqual(require('../utils/backup-store').publicOrigin(), plain);
  } finally {
    process.env.SUPABASE_URL = plain;
  }
});

test('practice tables have primary keys, and leftovers are removed when no restore is running', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  await db.prepare('CREATE SCHEMA IF NOT EXISTS backup_restore_check').run();
  await db.prepare('CREATE TABLE IF NOT EXISTS backup_restore_check.site_media (id integer)').run();
  await backup.tick({ budgetMs: 1000, autoStart: false });
  assert.ok(!(await db.prepare("SELECT 1 AS x FROM pg_namespace WHERE nspname = 'backup_restore_check'").get()), 'leftover removed');
  // During a run, the practice table carries the real primary key.
  const fn = require('../utils/backup');
  await fn.startRestoreCheck('manual');
  let seenPk = false;
  for (let i = 0; i < 400; i++) {
    const r = await fn.tick({ budgetMs: 4000, autoStart: false, maxSteps: 1 });
    const pk = await db.prepare("SELECT COUNT(*) AS n FROM pg_tables t WHERE schemaname = 'backup_restore_check' AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = ('backup_restore_check.' || quote_ident(t.tablename))::regclass AND c.contype = 'p')").get();
    assert.strictEqual(Number(pk.n), 0, 'no practice table without a primary key');
    if ((await db.prepare("SELECT COUNT(*) AS n FROM pg_tables WHERE schemaname = 'backup_restore_check'").get()).n > 0) seenPk = true;
    if (!r.active) break;
  }
  assert.ok(seenPk, 'practice tables were checked mid-run');
  assert.strictEqual((await db.prepare('SELECT status FROM backups ORDER BY id DESC LIMIT 1').get()).status, 'passed');
});

test('a step stopped part-way by the time limit is redone cleanly, and gives up after three', async () => {
  const fn = require('../utils/backup');
  await fn.startRestoreCheck('manual');
  for (let i = 0; i < 5; i++) await fn.tick({ budgetMs: 4000, autoStart: false, maxSteps: 1 });
  // Pretend Netlify stopped the last run mid-step: the step marker is
  // still set at the current position, and the practice table may hold
  // part of a file.
  const job = await db.prepare("SELECT * FROM backups WHERE status IN ('running', 'checking') ORDER BY id DESC LIMIT 1").get();
  const st = JSON.parse(job.state);
  st.inFlight = JSON.stringify([st.phase, st.ti, st.fi, st.vi, st.page, st.cursor, st.offset, st.loaded, Boolean(st.manifest)]);
  await db.prepare('UPDATE backups SET state = ? WHERE id = ?').run(JSON.stringify(st), job.id);
  let r;
  for (let i = 0; i < 400; i++) {
    r = await fn.tick({ budgetMs: 4000, autoStart: false });
    if (!r.active) break;
  }
  assert.strictEqual((await db.prepare('SELECT status FROM backups WHERE id = ?').get(job.id)).status, 'passed', 'redone and passed');

  // Cut off at the same place three times in a row: fails, and says why.
  await fn.startRestoreCheck('manual');
  const j2 = await db.prepare("SELECT * FROM backups WHERE status = 'running' ORDER BY id DESC LIMIT 1").get();
  for (let i = 0; i < 3; i++) {
    const s2 = JSON.parse((await db.prepare('SELECT state FROM backups WHERE id = ?').get(j2.id)).state);
    s2.inFlight = JSON.stringify([s2.phase, s2.ti, s2.fi, s2.vi, s2.page, s2.cursor, s2.offset, s2.loaded, Boolean(s2.manifest)]);
    s2.interruptions = i;
    await db.prepare('UPDATE backups SET state = ? WHERE id = ?').run(JSON.stringify(s2), j2.id);
    if (i === 2) await fn.tick({ budgetMs: 4000, autoStart: false, maxSteps: 1 });
  }
  const done = await db.prepare('SELECT status, failures FROM backups WHERE id = ?').get(j2.id);
  assert.strictEqual(done.status, 'failed');
  assert.deepStrictEqual(JSON.parse(done.failures), ['stopped early: a step kept running out of time']);
});

test('a missing setting is named and recorded, never skipped silently', async () => {
  const keep = process.env.BCC_QUALITY_SECRET;
  delete process.env.BCC_QUALITY_SECRET;
  try {
    await backup.startBackup('manual');
    const run = await runUntilDone();
    assert.strictEqual(run.status, 'passed');
    assert.strictEqual((await db.prepare('SELECT report_status FROM backups WHERE id = ?').get(run.id)).report_status, 'not sent: this server cannot read BCC_QUALITY_SECRET');
    const owner = new Client(ctx.base);
    await owner.login('admin@hvactraining.test');
    assert.match((await owner.get('/admin/backups')).text, /BCC_QUALITY_SECRET <strong>no<\/strong>/);
  } finally {
    process.env.BCC_QUALITY_SECRET = keep;
  }
});

test('settings are trimmed: a stray space or line break still signs correctly (value never shown)', async () => {
  const keepS = process.env.BCC_QUALITY_SECRET;
  const keepK = process.env.BCC_QUALITY_KEY_ID;
  process.env.BCC_QUALITY_SECRET = ` ${keepS}\r\n`;
  process.env.BCC_QUALITY_KEY_ID = `${keepK} `;
  try {
    const res = await require('../utils/bcc-report').send({ name: 'Daily backup', passed: 1, failed: 0 }, { waitMs: 10 });
    assert.strictEqual(res.status, 202, res.message);
    const owner = new Client(ctx.base);
    await owner.login('admin@hvactraining.test');
    const page = (await owner.get('/admin/backups')).text;
    assert.match(page, /<strong>BCC_QUALITY_SECRET<\/strong> has a space or line break/);
    assert.ok(!page.includes(keepS) && !page.includes(keepK), 'values not shown');
  } finally {
    process.env.BCC_QUALITY_SECRET = keepS;
    process.env.BCC_QUALITY_KEY_ID = keepK;
  }
});

test('signing matches the Command Center example exactly', () => {
  const r = require('../utils/bcc-report');
  const body = '{"version":"1.0.0","category":"backup","name":"Daily backup","passed":42,"failed":0,"skipped":0}';
  assert.strictEqual(r.body({ name: 'Daily backup', passed: 42, failed: 0 }), body);
  assert.strictEqual(crypto.createHash('sha256').update(body, 'utf8').digest('hex'), '8a6a1c0840e8c74f2301bc040a67b5215c750ab97365d0bd28ec27f690f4ec0c');
  const want = 'v1=ebd4049b9817931599e470b79606fa43af9b7fbd88cb2339c6ef96447fef24cb';
  assert.strictEqual(r.sign('qs_example_not_a_real_secret', '1798500000000', 'abcdefghijklmnop1234', body), want);
  assert.strictEqual(r.sign('qs_example_not_a_real_secret', '1798500000000', 'abcdefghijklmnop1234', Buffer.from(body, 'utf8')), want);
});

test('"Send report again" sends only the newest passed backup\'s own result', async () => {
  const newest = await db.prepare("SELECT * FROM backups WHERE kind = 'backup' AND status = 'passed' AND deleted_at IS NULL ORDER BY id DESC LIMIT 1").get();
  const older = await db.prepare("SELECT id FROM backups WHERE kind = 'backup' AND id < ? ORDER BY id DESC LIMIT 1").get(newest.id);
  const gm = new Client(ctx.base);
  await gm.login('gm@hvacdemo.test');
  assert.strictEqual((await gm.post(`/admin/backups/${newest.id}/resend`, {})).status, 403);
  const owner = new Client(ctx.base);
  await owner.login('admin@hvactraining.test');
  assert.match((await owner.get('/admin/backups')).text, new RegExp(`action="/admin/backups/${newest.id}/resend"`));
  const before = bcc.state.got.length;
  const r = await owner.post(`/admin/backups/${newest.id}/resend`, {});
  assert.match(decodeURIComponent(r.url), /Command Center answered: 202 - \{"status":"accepted"/);
  const sent = bcc.state.got.slice(before);
  assert.strictEqual(sent.length, 1);
  assert.ok(sent[0].valid);
  const expected = { version: '1.0.0', category: 'backup', name: 'Daily backup', passed: newest.tables_passed, failed: newest.tables_failed, skipped: 0 };
  assert.strictEqual(sent[0].raw, JSON.stringify(expected));
  assert.strictEqual((await db.prepare('SELECT report_code FROM backups WHERE id = ?').get(newest.id)).report_code, 202);
  if (older) {
    const n = bcc.state.got.length;
    const x = await owner.post(`/admin/backups/${older.id}/resend`, {});
    assert.match(decodeURIComponent(x.url), /Only the newest backup that passed/);
    assert.strictEqual(bcc.state.got.length, n, 'nothing sent for an older backup');
  }
  const page = (await owner.get('/admin/backups')).text;
  assert.match(page, /Status <strong>202<\/strong> \(accepted\)<br \/>Answer: \{&#34;status&#34;:&#34;accepted&#34;/);
});

test('"Back up now" saves the run and answers at once; the open page then drives it to the end', async () => {
  const owner = new Client(ctx.base);
  await owner.login('admin@hvactraining.test');
  const t0 = Date.now();
  const r = await owner.post('/admin/backups/start', {});
  assert.ok(Date.now() - t0 < 3000, 'answered quickly');
  const id = Number(decodeURIComponent(r.url).match(/Backup #(\d+) started and saved/)[1]);
  const row = await db.prepare('SELECT status, state FROM backups WHERE id = ?').get(id);
  assert.strictEqual(row.status, 'running', 'saved before answering');
  assert.match(r.text, /id="backup-progress" data-active="\d+"/);
  for (let i = 0; i < 400; i++) {
    const j = JSON.parse((await owner.request('POST', '/admin/backups/continue.json')).text);
    if (!j.active) break;
  }
  assert.strictEqual((await db.prepare('SELECT status FROM backups WHERE id = ?').get(id)).status, 'passed');
  const visitor = new Client(ctx.base);
  assert.match((await visitor.request('POST', '/admin/backups/continue.json')).url, /\/login/);
});

test('connection check: live version, signing self-test, and match / no match for pasted values', async () => {
  const fs = require('fs');
  const path = require('path');
  const owner = new Client(ctx.base);
  await owner.login('admin@hvactraining.test');
  let page = (await owner.get('/admin/backups')).text;
  assert.match(page, /Signing self-test on this server \(the Command Center's published example\): <strong>matches<\/strong>/);

  // During a Netlify build the real build-info.json exists: keep it and
  // put it back exactly as it was.
  const info = path.join(__dirname, '..', 'build-info.json');
  const real = fs.existsSync(info) ? fs.readFileSync(info) : null;
  try {
    if (real) fs.unlinkSync(info);
    page = (await owner.get('/admin/backups')).text;
    assert.match(page, /not a Netlify build/);
    fs.writeFileSync(info, JSON.stringify({ commit: 'abc1234', branch: 'some-branch', context: 'branch-deploy' }));
    page = (await owner.get('/admin/backups')).text;
    assert.match(page, /abc1234 from some-branch, deploy context branch-deploy/);
    assert.match(page, /this is not the production context/);
  } finally {
    if (real) fs.writeFileSync(info, real);
    else if (fs.existsSync(info)) fs.unlinkSync(info);
  }

  const right = await owner.post('/admin/backups/check-settings', { key_id: ` ${BCC_KEY} `, secret: BCC_SECRET });
  assert.match(decodeURIComponent(right.url), /BCC_QUALITY_KEY_ID: MATCHES \| BCC_QUALITY_SECRET: MATCHES/);
  const wrong = await owner.post('/admin/backups/check-settings', { key_id: 'an-old-key', secret: 'an old secret' });
  assert.match(decodeURIComponent(wrong.url), /BCC_QUALITY_KEY_ID: DOES NOT MATCH \| BCC_QUALITY_SECRET: DOES NOT MATCH/);
  for (const r of [right, wrong]) {
    assert.ok(!r.url.includes(encodeURIComponent(BCC_SECRET)) && !r.text.includes(BCC_SECRET) && !r.text.includes('an old secret'), 'values never echoed');
  }
  const audit = JSON.stringify(await db.prepare("SELECT details FROM audit_log WHERE action = 'backup.check_settings'").all());
  assert.ok(!audit.includes(BCC_SECRET) && !audit.includes('an old secret'), 'values never logged');
  const gm = new Client(ctx.base);
  await gm.login('gm@hvacdemo.test');
  assert.strictEqual((await gm.post('/admin/backups/check-settings', { key_id: BCC_KEY })).status, 403);
});

test('a setting that starts with "=" (or holds its own name or quotes) is flagged, value never shown', async () => {
  const keepS = process.env.BCC_QUALITY_SECRET;
  const keepK = process.env.BCC_QUALITY_KEY_ID;
  const owner = new Client(ctx.base);
  await owner.login('admin@hvactraining.test');
  try {
    process.env.BCC_QUALITY_SECRET = '=' + keepS;
    process.env.BCC_QUALITY_KEY_ID = 'BCC_QUALITY_KEY_ID=' + keepK;
    let page = (await owner.get('/admin/backups')).text;
    assert.match(page, /<strong>BCC_QUALITY_SECRET<\/strong> starts with &#34;=&#34;/);
    assert.match(page, /<strong>BCC_QUALITY_KEY_ID<\/strong> contains its own name/);
    assert.ok(!page.includes(keepS) && !page.includes(keepK), 'values not shown');
    const r = await require('../utils/bcc-report').send({ name: 'Daily backup', passed: 1, failed: 0 }, { waitMs: 10 });
    assert.strictEqual(r.status, 401, 'a stray "=" really does cause 401');
    process.env.BCC_QUALITY_SECRET = `"${keepS}"`;
    process.env.BCC_QUALITY_KEY_ID = keepK;
    page = (await owner.get('/admin/backups')).text;
    assert.match(page, /<strong>BCC_QUALITY_SECRET<\/strong> is wrapped in quotation marks/);
  } finally {
    process.env.BCC_QUALITY_SECRET = keepS;
    process.env.BCC_QUALITY_KEY_ID = keepK;
  }
  const page = (await owner.get('/admin/backups')).text;
  assert.doesNotMatch(page, /copy-and-paste slip/, 'no warning when the values are clean');
});
