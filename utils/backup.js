// Daily backups that the app makes and checks itself, plus a monthly
// practice restore. Netlify runs a scheduled function every 10 minutes
// (netlify/functions/backup.js); each run works for up to ~20 seconds
// and saves its place in the backups table, so a backup of any size
// finishes over several runs without hitting Netlify's 30-second limit.
//
// Backup, step by step:
//   discover  read the list of tables and columns from the database, so
//             new tables are included without anyone remembering
//   dump      every row of every table, a page at a time in primary-key
//             order, as gzip-compressed JSON lines, into the private
//             "backups" storage bucket
//   verify    download every file again and compare its SHA-256 and row
//             count with what was saved
//   finish    save and re-check manifest.json, mark the run passed (only
//             if every check matched) or failed, apply the keep rules,
//             report to the Command Center
//
// Practice restore: loads the newest passed backup into empty practice
// tables (schema backup_restore_check in Postgres, TEMP tables in SQLite)
// built from the column types saved in the backup, compares every row
// with the files, then drops them. It never writes to the real tables.
const zlib = require('zlib');
const crypto = require('crypto');
const db = require('../db');
const fmt = require('./format');
const backupStore = require('./backup-store');
const bcc = require('./bcc-report');

const BACKUP_HOUR = 3; // company time; the first run after this starts the day's backup
const ROWS_PER_PAGE = 1000;
const ROWS_PER_PAGE_WITH_FILES = 25; // tables holding uploaded files
// Each file is small enough that saving, checking or practice-loading it
// takes a few seconds, well inside Netlify's limits (10 s for a button
// press, 30 s for a scheduled run). Photos make rows big, so the size
// cap, not the row count, decides how many go in a file.
const MAX_PAGE_BYTES = 4 * 1024 * 1024;
const MAX_ERRORS = 3; // a step failing this many times in a row fails the run
const MAX_INTERRUPTIONS = 3; // a step cut off by the time limit this many times fails the run
const GIVE_UP_HOURS = 20;
const KEEP_DAILY_DAYS = 30;
const KEEP_MONTHLY_DAYS = 365;
const PRACTICE_SCHEMA = 'backup_restore_check';

// Left out of every backup, with the reason shown to the owner.
const SKIP_TABLES = {
  password_resets: 'password-reset links (temporary sign-in codes)',
  form_submissions: 'one-time codes that stop a form being saved twice (kept 2 days)',
  backups: 'the backup history itself',
};
const SKIP_COLUMNS = {
  'members.password_hash': 'sign-in passwords (stored scrambled); after a restore everyone sets a new password',
  'members.mfa_secret': 'two-step sign-in codes',
  'estimates.public_token': 'the private links customers use to open estimates',
  'invoices.public_token': 'the private links customers use to open invoices',
};
// Any future column that looks like a key or secret is left out too.
const SECRET_COLUMN = /(password_hash|secret|token|token_hash|api_?key|private_key)$/i;

const q = (name) => `"${String(name).replace(/"/g, '""')}"`;
const isPg = () => db.driver === 'postgres';
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// ------------------------------------------------------------ rows <-> text
function encode(v) {
  if (Buffer.isBuffer(v)) return { $b64: v.toString('base64') };
  if (v instanceof Uint8Array) return { $b64: Buffer.from(v).toString('base64') };
  if (v instanceof Date) return { $date: v.toISOString() };
  if (typeof v === 'bigint') return v.toString();
  return v === undefined ? null : v;
}
function decode(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    if (typeof v.$b64 === 'string') return Buffer.from(v.$b64, 'base64');
    if (typeof v.$date === 'string') return v.$date;
  }
  return v;
}
const lineOf = (row, columns) => JSON.stringify(columns.map((c) => encode(row[c])));

// ------------------------------------------------------------- discovery
async function listTables() {
  if (isPg()) return (await db.prepare("SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename").all()).map((r) => r.name);
  return (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()).map((r) => r.name);
}

// Postgres: every table's columns and primary key in two queries (one
// per table took ~200 round trips to the database, too slow for a step).
async function describeAllPg() {
  const cols = await db
    .prepare("SELECT table_name AS t, column_name AS name, CASE WHEN data_type IN ('USER-DEFINED', 'ARRAY') THEN udt_name ELSE data_type END AS type FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, ordinal_position")
    .all();
  const pks = await db
    .prepare("SELECT c.relname AS t, a.attname AS name FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey) WHERE n.nspname = 'public' AND i.indisprimary ORDER BY c.relname, array_position(i.indkey::int2[], a.attnum)")
    .all();
  const out = new Map();
  const of = (t) => out.get(t) || out.set(t, { columns: [], pk: [] }).get(t);
  for (const c of cols) of(c.t).columns.push({ name: c.name, type: c.type });
  for (const p of pks) of(p.t).pk.push(p.name);
  return out;
}

async function describe(table) {
  if (isPg()) {
    const cols = await db
      .prepare("SELECT column_name AS name, CASE WHEN data_type IN ('USER-DEFINED', 'ARRAY') THEN udt_name ELSE data_type END AS type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ? ORDER BY ordinal_position")
      .all(table);
    const pk = await db
      .prepare("SELECT a.attname AS name FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey) WHERE i.indrelid = ('public.' || quote_ident(?))::regclass AND i.indisprimary ORDER BY array_position(i.indkey::int2[], a.attnum)")
      .all(table);
    return { columns: cols.map((c) => ({ name: c.name, type: c.type })), pk: pk.map((p) => p.name) };
  }
  const info = await db.prepare(`PRAGMA table_info(${q(table)})`).all();
  return {
    columns: info.map((c) => ({ name: c.name, type: c.type || '' })),
    pk: info.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name),
  };
}

// Which tables and columns are saved, and what is left out.
async function plan() {
  const tables = [];
  const leftOut = [];
  const all = isPg() ? await describeAllPg() : null;
  for (const name of await listTables()) {
    if (SKIP_TABLES[name]) {
      leftOut.push({ what: name, why: SKIP_TABLES[name] });
      continue;
    }
    const { columns, pk } = all ? all.get(name) || { columns: [], pk: [] } : await describe(name);
    const kept = [];
    for (const c of columns) {
      const key = `${name}.${c.name}`;
      const secret = SKIP_COLUMNS[key] || (SECRET_COLUMN.test(c.name) && !pk.includes(c.name) ? 'looks like a saved key or secret' : null);
      if (secret) leftOut.push({ what: key, why: secret });
      else kept.push(c);
    }
    const files = kept.some((c) => /^(blob|bytea)$/i.test(c.type));
    tables.push({ name, columns: kept.map((c) => c.name), types: kept.map((c) => c.type), pk, files });
  }
  return { tables, leftOut };
}

function leftOutSummary() {
  return [
    ...Object.entries(SKIP_TABLES).map(([what, why]) => ({ what, why })),
    ...Object.entries(SKIP_COLUMNS).map(([what, why]) => ({ what, why })),
    { what: 'any new column whose name ends in password_hash, secret, token, api_key or private_key', why: 'looks like a saved key or secret' },
    { what: 'Supabase account sign-ins (auth schema)', why: 'this app does not use them; staff sign-ins are the members table above' },
  ];
}

// ------------------------------------------------------------- job rows
const now = () => fmt.nowText();

async function get(id) {
  return db.prepare('SELECT * FROM backups WHERE id = ?').get(id);
}
async function activeJob() {
  return db.prepare("SELECT * FROM backups WHERE status IN ('running', 'checking') ORDER BY id LIMIT 1").get();
}
async function newestPassed() {
  return db.prepare("SELECT * FROM backups WHERE kind = 'backup' AND status = 'passed' AND deleted_at IS NULL ORDER BY id DESC LIMIT 1").get();
}

async function create(kind, startedBy, extra = {}) {
  const today = fmt.today();
  const r = await db
    .prepare('INSERT INTO backups (kind, status, backup_date, started_by, source_backup_id, started_at, state) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(kind, 'running', today, startedBy, extra.sourceId || null, now(), JSON.stringify({ ...(extra.state || { phase: 'discover' }), startedMs: Date.now() }));
  const id = Number(r.lastInsertRowid);
  if (kind === 'backup') await db.prepare('UPDATE backups SET folder = ? WHERE id = ?').run(`${today}_${id}`, id);
  return get(id);
}

async function startBackup(startedBy = 'manual') {
  const busy = await activeJob();
  if (busy) return { job: busy, started: false };
  return { job: await create('backup', startedBy), started: true };
}

async function startRestoreCheck(startedBy = 'manual') {
  const busy = await activeJob();
  if (busy) return { job: busy, started: false };
  const source = await newestPassed();
  if (!source) throw new Error('There is no finished, checked backup to practise with yet.');
  return { job: await create('restore_check', startedBy, { sourceId: source.id, state: { phase: 'load', ti: 0, fi: 0, loaded: 0, made: false, bad: {} } }), started: true };
}

// One worker at a time per run (a scheduled run and a button press can't
// both work on it): a short lease is claimed with a conditional update.
async function claim(id, ms) {
  const t = Date.now();
  const r = await db.prepare('UPDATE backups SET lease_until = ? WHERE id = ? AND (lease_until IS NULL OR lease_until < ?)').run(t + ms, id, t);
  return r.changes === 1;
}
async function release(id) {
  await db.prepare('UPDATE backups SET lease_until = NULL WHERE id = ?').run(id);
}
async function save(id, state, fields = {}) {
  const sets = ['state = ?'];
  const vals = [JSON.stringify(state)];
  for (const [k, v] of Object.entries(fields)) {
    sets.push(`${k} = ?`);
    vals.push(v);
  }
  await db.prepare(`UPDATE backups SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
}

// ------------------------------------------------------------- backup
const filePath = (folder, table, page) => `${folder}/tables/${table}/${String(page).padStart(5, '0')}.ndjson.gz`;

async function readPage(t, st) {
  const cols = t.columns.map(q).join(', ');
  const limit = t.files ? ROWS_PER_PAGE_WITH_FILES : ROWS_PER_PAGE;
  if (t.pk.length) {
    const order = t.pk.map(q).join(', ');
    const where = st.cursor ? `WHERE (${order}) > (${t.pk.map(() => '?').join(', ')})` : '';
    return db.prepare(`SELECT ${cols} FROM ${q(t.name)} ${where} ORDER BY ${order} LIMIT ${limit}`).all(...(st.cursor || []));
  }
  // No primary key (none today): stable order over every saved column.
  return db.prepare(`SELECT ${cols} FROM ${q(t.name)} ORDER BY ${t.columns.map(q).join(', ')} LIMIT ${limit} OFFSET ${st.offset | 0}`).all();
}

async function stepBackup(job, st, store) {
  if (st.phase === 'discover') {
    const bucket = await store.ensureBucket();
    const { tables, leftOut } = await plan();
    Object.assign(st, { phase: 'dump', tables, leftOut, ti: 0, cursor: null, offset: 0, page: 0, files: [], tableRows: {}, vi: 0, bad: {}, notes: [] });
    if (bucket.madePrivate) st.notes.push('The backups bucket was public; it has been switched back to private.');
    await save(job.id, st, { table_count: tables.length });
    return;
  }

  if (st.phase === 'dump') {
    const t = st.tables[st.ti];
    if (!t) {
      st.phase = 'verify';
      await save(job.id, st, { status: 'checking', finished_at: now() });
      return;
    }
    const rows = await readPage(t, st);
    const lines = [];
    let size = 0;
    for (const row of rows) {
      const line = lineOf(row, t.columns);
      if (lines.length && size + line.length > MAX_PAGE_BYTES) break; // rest goes in the next file
      lines.push(line);
      size += line.length + 1;
    }
    const kept = rows.slice(0, lines.length);
    const isEmptyTable = st.page === 0 && !kept.length;
    if (kept.length || isEmptyTable) {
      // An empty table still gets one (empty) file, so it is checked too.
      const gz = zlib.gzipSync(Buffer.from(lines.length ? lines.join('\n') + '\n' : '', 'utf8'), { level: 9 });
      st.page += 1;
      const p = filePath(job.folder, t.name, st.page);
      await store.put(p, gz, 'application/gzip');
      st.files.push({ t: st.ti, path: p, rows: kept.length, sha256: sha256(gz), bytes: gz.length });
      st.tableRows[t.name] = (st.tableRows[t.name] || 0) + kept.length;
    }
    const done = kept.length < (t.files ? ROWS_PER_PAGE_WITH_FILES : ROWS_PER_PAGE) && kept.length === rows.length;
    if (done) Object.assign(st, { ti: st.ti + 1, cursor: null, offset: 0, page: 0 });
    else if (t.pk.length) st.cursor = t.pk.map((c) => kept[kept.length - 1][c]);
    else st.offset = (st.offset | 0) + kept.length;
    const totals = st.files.reduce((a, f) => [a[0] + f.rows, a[1] + f.bytes], [0, 0]);
    await save(job.id, st, { row_count: totals[0], bytes: totals[1] });
    return;
  }

  if (st.phase === 'verify') {
    const f = st.files[st.vi];
    if (!f) {
      st.phase = 'finish';
      await save(job.id, st);
      return;
    }
    const table = st.tables[f.t].name;
    const problem = await checkFile(store, f);
    if (problem) st.bad[table] = problem;
    st.vi += 1;
    await save(job.id, st);
    return;
  }

  if (st.phase === 'finish') {
    const manifest = {
      format: 1,
      app: 'HVAC Management',
      version: require('../package.json').version || '1.0.0',
      database: db.driver,
      backup_id: job.id,
      folder: job.folder,
      created: job.started_at,
      note: 'Each file is gzip-compressed JSON lines: one row per line, values in the order of "columns". Uploaded files appear as {"$b64": "..."} (base64).',
      left_out: st.leftOut,
      tables: st.tables.map((t, i) => ({
        name: t.name,
        columns: t.columns,
        types: t.types,
        primary_key: t.pk,
        rows: st.tableRows[t.name] || 0,
        files: st.files.filter((f) => f.t === i).map((f) => ({ path: f.path, rows: f.rows, sha256: f.sha256, bytes: f.bytes })),
      })),
    };
    const raw = Buffer.from(JSON.stringify(manifest, null, 1), 'utf8');
    const mPath = `${job.folder}/manifest.json`;
    await store.put(mPath, raw, 'application/json');
    const back = await store.get(mPath).catch(() => null);
    const manifestOk = Boolean(back && sha256(back) === sha256(raw));
    st.manifest = { path: mPath, sha256: sha256(raw), bytes: raw.length };
    // A table counts as passed only if each of its files was read back
    // and matched. Tables never reached count as failed.
    const failedTables = st.tables.filter((t) => st.bad[t.name]).map((t) => t.name);
    const failures = failedTables.map((n) => `${n}: ${st.bad[n]}`);
    if (!manifestOk) failures.push('manifest.json: read-back did not match');
    const passed = st.tables.length - failedTables.length;
    const failed = failedTables.length + (manifestOk ? 0 : 1);
    const totals = st.files.reduce((a, f) => [a[0] + f.rows, a[1] + f.bytes], [0, raw.length]);
    st.phase = 'done';
    await save(job.id, compact(st), {
      status: failed ? 'failed' : 'passed',
      checked_at: now(),
      tables_passed: passed,
      tables_failed: failed,
      row_count: totals[0] - 0,
      bytes: totals[1],
      table_rows: JSON.stringify(st.tableRows),
      failures: failures.length ? JSON.stringify(failures) : null,
      error: failed ? 'Some files did not match when read back.' : null,
    });
    await afterRun(await get(job.id));
  }
}

async function checkFile(store, f) {
  let buf;
  try {
    buf = await store.get(f.path);
  } catch (err) {
    return 'file missing or unreadable';
  }
  if (sha256(buf) !== f.sha256) return 'checksum did not match';
  let text;
  try {
    text = zlib.gunzipSync(buf).toString('utf8');
  } catch (err) {
    return 'file could not be uncompressed';
  }
  const lines = text ? text.replace(/\n$/, '').split('\n') : [];
  if (lines.length !== f.rows) return 'row count did not match';
  try {
    lines.forEach((l) => JSON.parse(l));
  } catch (err) {
    return 'file contents unreadable';
  }
  return null;
}

// Keep only what's needed after a run: file names (for the keep rules
// and downloads) and the left-out list.
function compact(st) {
  return { phase: st.phase, startedMs: st.startedMs, files: (st.files || []).map((f) => ({ t: f.t, path: f.path, rows: f.rows, sha256: f.sha256, bytes: f.bytes })), manifest: st.manifest, leftOut: st.leftOut, notes: st.notes, tables: st.tables ? st.tables.map((t) => t.name) : [] };
}

// ----------------------------------------------------- practice restore
function practiceName(table) {
  return isPg() ? `${q(PRACTICE_SCHEMA)}.${q(table)}` : `temp.${q('restore_check_' + table)}`;
}

async function makePracticeTable(t) {
  const name = practiceName(t.name);
  if (isPg()) await db.prepare(`CREATE SCHEMA IF NOT EXISTS ${q(PRACTICE_SCHEMA)}`).run();
  await db.prepare(`DROP TABLE IF EXISTS ${name}`).run();
  const cols = t.columns.map((c, i) => `${q(c)} ${isPg() ? t.types[i] || 'text' : t.types[i] || ''}`.trim());
  const pk = (t.primary_key || []).filter((c) => t.columns.includes(c));
  if (pk.length) cols.push(`PRIMARY KEY (${pk.map(q).join(', ')})`);
  await db.prepare(`CREATE ${isPg() ? '' : 'TEMP '}TABLE ${isPg() ? name : q('restore_check_' + t.name)} (${cols.join(', ')})`).run();
}

async function dropPractice(table) {
  await db.prepare(`DROP TABLE IF EXISTS ${practiceName(table)}`).run();
}

async function stepRestore(job, st, store) {
  if (!st.manifest) {
    const source = await get(job.source_backup_id);
    if (!source || source.deleted_at) throw new Error('The backup to practise with is gone.');
    const sst = JSON.parse(source.state || '{}');
    const raw = await store.get(`${source.folder}/manifest.json`);
    if (sst.manifest && sha256(raw) !== sst.manifest.sha256) throw new Error('manifest.json did not match its checksum');
    const m = JSON.parse(raw.toString('utf8'));
    st.manifest = { folder: source.folder, tables: m.tables };
    await save(job.id, st, { table_count: m.tables.length, folder: source.folder });
    return;
  }
  const tables = st.manifest.tables;
  const t = tables[st.ti];
  if (!t) {
    if (isPg()) await db.prepare(`DROP SCHEMA IF EXISTS ${q(PRACTICE_SCHEMA)} CASCADE`).run();
    const failedTables = Object.keys(st.bad);
    const failures = failedTables.map((n) => `${n}: ${st.bad[n]}`);
    const rows = tables.reduce((a, x) => a + (x.rows || 0), 0);
    st.phase = 'done';
    await save(job.id, { phase: 'done', bad: st.bad }, {
      status: failedTables.length ? 'failed' : 'passed',
      finished_at: now(),
      checked_at: now(),
      tables_passed: tables.length - failedTables.length,
      tables_failed: failedTables.length,
      row_count: rows,
      failures: failures.length ? JSON.stringify(failures) : null,
      error: failedTables.length ? 'Some tables did not match after loading.' : null,
    });
    await afterRun(await get(job.id));
    return;
  }

  const nextTable = async (problem) => {
    if (problem) st.bad[t.name] = problem;
    await dropPractice(t.name).catch(() => {});
    Object.assign(st, { ti: st.ti + 1, fi: 0, loaded: 0, made: false });
    await save(job.id, st);
  };

  // A restart mid-table (new server instance) starts that table again.
  if (!st.made || !(await practiceExists(t.name))) {
    await makePracticeTable(t);
    Object.assign(st, { made: true, fi: 0, loaded: 0 });
  }
  const f = t.files[st.fi];
  if (!f) {
    const n = await db.prepare(`SELECT COUNT(*) AS n FROM ${practiceName(t.name)}`).get();
    return nextTable(Number(n.n) === (t.rows || 0) ? null : 'row count did not match after loading');
  }

  let buf;
  try {
    buf = await store.get(f.path);
  } catch (err) {
    return nextTable('file missing or unreadable');
  }
  if (sha256(buf) !== f.sha256) return nextTable('checksum did not match');
  const text = zlib.gunzipSync(buf).toString('utf8');
  const lines = text ? text.replace(/\n$/, '').split('\n') : [];
  if (lines.length !== f.rows) return nextTable('row count did not match');

  // Load this file into the practice table...
  const name = practiceName(t.name);
  const per = Math.max(1, Math.floor(10000 / t.columns.length));
  for (let i = 0; i < lines.length; i += per) {
    const chunk = lines.slice(i, i + per).map((l) => JSON.parse(l).map(decode));
    const ph = chunk.map(() => `(${t.columns.map(() => '?').join(', ')})`).join(', ');
    await db.prepare(`INSERT INTO ${name} (${t.columns.map(q).join(', ')}) VALUES ${ph}${isPg() ? ' RETURNING 1' : ''}`).run(...chunk.flat());
  }
  // ...then read it back and compare every row with the file.
  const order = (t.primary_key && t.primary_key.length ? t.primary_key : t.columns).map(q).join(', ');
  const back = await db.prepare(`SELECT ${t.columns.map(q).join(', ')} FROM ${name} ORDER BY ${order} LIMIT ${lines.length} OFFSET ${st.loaded}`).all();
  const mismatch = back.length !== lines.length || back.some((row, i) => lineOf(row, t.columns) !== lines[i]);
  if (mismatch) return nextTable('rows did not match after loading');
  st.loaded += lines.length;
  st.fi += 1;
  await save(job.id, st);
}

async function practiceExists(table) {
  if (isPg()) {
    const r = await db.prepare('SELECT 1 AS ok FROM pg_tables WHERE schemaname = ? AND tablename = ?').get(PRACTICE_SCHEMA, table);
    return Boolean(r);
  }
  const r = await db.prepare("SELECT 1 AS ok FROM sqlite_temp_master WHERE type = 'table' AND name = ?").get('restore_check_' + table);
  return Boolean(r);
}

// ------------------------------------------------------- after each run
async function afterRun(job) {
  if (job.kind === 'backup' && job.status === 'passed') {
    try {
      await applyKeepRules();
    } catch (err) {
      console.warn('Backup keep rules:', err.message);
    }
  }
  const failures = job.failures ? JSON.parse(job.failures) : [];
  await report(job);
  if (job.status === 'failed') {
    try {
      await require('./automation').notifyPermission(['system.admin'], 'system_error', {
        title: job.kind === 'backup' ? 'Last night\'s backup failed' : 'The practice restore failed',
        body: (failures.slice(0, 3).join('; ') || job.error || 'See Admin -> Backups.').slice(0, 300),
        linkUrl: '/admin/backups',
      });
    } catch (err) {
      console.warn('Backup alert:', err.message);
    }
  }
}

// Sends this run's real, recorded result to the Command Center and saves
// the exact status code and answer next to the run.
async function report(job) {
  const failures = job.failures ? JSON.parse(job.failures) : [];
  const result = await bcc.send({ name: job.kind === 'backup' ? 'Daily backup' : 'Practice restore', passed: job.tables_passed, failed: job.tables_failed, failures });
  await db
    .prepare('UPDATE backups SET report_status = ?, report_code = ?, report_answer = ?, report_at = ? WHERE id = ?')
    .run(result.message, result.status || null, result.answer || null, now(), job.id);
  return result;
}

// "Send report again": only for the newest backup that passed, and only
// its own recorded result (tables checked and matched) is sent.
async function resendNewest(id) {
  const newest = await newestPassed();
  if (!newest || newest.id !== Number(id)) throw new Error('Only the newest backup that passed can be sent again.');
  return report(newest);
}

async function fail(job, st, message, publicReason) {
  const tables = (st.tables || (st.manifest && st.manifest.tables) || []).length;
  const passedSoFar = 0; // nothing counts as passed unless it was checked; a stopped run hasn't been
  await save(job.id, job.kind === 'backup' ? compact(st) : { phase: 'stopped' }, {
    status: 'failed',
    finished_at: job.finished_at || now(),
    checked_at: now(),
    tables_passed: passedSoFar,
    tables_failed: Math.max(1, tables - passedSoFar),
    error: String(message).slice(0, 1000),
    failures: JSON.stringify([`stopped early: ${publicReason}`]),
  });
  if (job.kind === 'restore_check' && isPg()) await db.prepare(`DROP SCHEMA IF EXISTS ${q(PRACTICE_SCHEMA)} CASCADE`).run().catch(() => {});
  if (job.kind === 'restore_check' && !isPg()) for (const t of (st.manifest && st.manifest.tables) || []) await dropPractice(t.name).catch(() => {});
  await afterRun(await get(job.id));
}

// A short, safe reason for the Command Center (no rows, names or keys).
function publicReason(err) {
  const m = String((err && err.message) || err);
  if (/not set up/i.test(m)) return 'backup storage is not set up';
  if (/storage answered 40[13]/i.test(m)) return 'backup storage refused the key';
  if (/storage answered/i.test(m)) return 'backup storage error';
  if (/timeout|fetch failed|ECONN|ENOTFOUND|aborted/i.test(m)) return 'could not reach backup storage';
  if (/gone|no finished/i.test(m)) return 'no backup to practise with';
  return 'unexpected error (see Admin -> Backups)';
}

// ---------------------------------------------------------- keep rules
// Keep: the newest backup that passed (always), every backup from the
// last 30 days, and the first passed backup of each month for a year.
function chooseToDelete(rows, today) {
  const newest = rows.filter((r) => r.status === 'passed').sort((a, b) => b.id - a.id)[0];
  const dailyFrom = fmt.addDays(today, -(KEEP_DAILY_DAYS - 1));
  const monthlyFrom = fmt.addDays(today, -KEEP_MONTHLY_DAYS);
  const firstOfMonth = new Set();
  const seen = new Set();
  for (const r of rows.filter((x) => x.status === 'passed').sort((a, b) => (a.backup_date === b.backup_date ? a.id - b.id : a.backup_date < b.backup_date ? -1 : 1))) {
    const month = r.backup_date.slice(0, 7);
    if (!seen.has(month)) {
      seen.add(month);
      firstOfMonth.add(r.id);
    }
  }
  return rows.filter((r) => {
    if (newest && r.id === newest.id) return false;
    if (r.backup_date >= dailyFrom) return false;
    if (firstOfMonth.has(r.id) && r.backup_date >= monthlyFrom) return false;
    return true;
  });
}

async function applyKeepRules() {
  const rows = await db.prepare("SELECT id, status, backup_date, folder, state FROM backups WHERE kind = 'backup' AND status IN ('passed', 'failed') AND deleted_at IS NULL").all();
  const doomed = chooseToDelete(rows, fmt.today());
  if (!doomed.length) return 0;
  const store = backupStore.store();
  for (const r of doomed) {
    const st = JSON.parse(r.state || '{}');
    const paths = [...(st.files || []).map((f) => f.path), `${r.folder}/manifest.json`];
    await store.remove(paths);
    await db.prepare("UPDATE backups SET deleted_at = ?, state = '{}' WHERE id = ?").run(now(), r.id);
  }
  return doomed.length;
}

// ----------------------------------------------------------------- tick
// Works on one run until the time is up. Returns 'done' (finished or
// failed), 'more' (time ran out; the next run continues) or 'retry' (a
// step failed; the next scheduled run tries it again).
async function work(job, deadline, maxSteps = Infinity) {
  let steps = 0;
  let store;
  try {
    store = backupStore.store();
  } catch (err) {
    await fail(job, JSON.parse(job.state || '{}'), err.message, publicReason(err));
    return 'done';
  }
  while (Date.now() < deadline && steps++ < maxSteps) {
    job = await get(job.id);
    if (!['running', 'checking'].includes(job.status)) return 'done';
    const st = JSON.parse(job.state || '{}');
    if (st.startedMs && Date.now() - st.startedMs > GIVE_UP_HOURS * 3600e3) {
      await fail(job, st, `Did not finish within ${GIVE_UP_HOURS} hours.`, 'did not finish in time');
      return 'done';
    }
    // Where this step starts. It's saved before the step runs; if the
    // next run finds the same position still marked, Netlify stopped the
    // step part-way. A practice restore then starts that table again from
    // a fresh practice table, and a step cut off three times fails the run
    // instead of trying forever.
    const pos = JSON.stringify([st.phase, st.ti, st.fi, st.vi, st.page, st.cursor, st.offset, st.loaded, Boolean(st.manifest)]);
    if (st.inFlight === pos) {
      st.interruptions = (st.interruptions || 0) + 1;
      if (st.interruptions >= MAX_INTERRUPTIONS) {
        await fail(job, st, 'A step kept running out of time and was stopped part-way.', 'a step kept running out of time');
        return 'done';
      }
      if (job.kind === 'restore_check') Object.assign(st, { made: false, fi: 0, loaded: 0 });
    } else {
      st.interruptions = 0;
    }
    st.inFlight = JSON.stringify([st.phase, st.ti, st.fi, st.vi, st.page, st.cursor, st.offset, st.loaded, Boolean(st.manifest)]);
    await save(job.id, st);
    const hadErrors = st.errors;
    try {
      if (job.kind === 'backup') await stepBackup(job, st, store);
      else await stepRestore(job, st, store);
    } catch (err) {
      st.errors = (st.errors || 0) + 1;
      st.lastError = String(err.message).slice(0, 500);
      delete st.inFlight; // a reported error, not a cut-off step
      console.warn(`Backup ${job.id} step failed (${st.errors}/${MAX_ERRORS}):`, err.message);
      if (st.errors >= MAX_ERRORS) {
        await fail(job, st, err.message, publicReason(err));
        return 'done';
      }
      await save(job.id, st, { error: `Retrying after: ${st.lastError}` });
      return 'retry';
    }
    if (hadErrors) {
      // The step worked this time: clear the retry count.
      const fresh = await get(job.id);
      if (['running', 'checking'].includes(fresh.status)) {
        const fst = JSON.parse(fresh.state || '{}');
        delete fst.errors;
        delete fst.lastError;
        await save(job.id, fst, { error: null });
      }
    }
  }
  return 'more';
}

// Starts the day's backup after 3 a.m. company time, and the month's
// practice restore once a passed backup exists that month.
async function maybeStart() {
  const nowText = fmt.nowText();
  const today = nowText.slice(0, 10);
  const hour = parseInt(nowText.slice(11, 13), 10);
  const todays = await db.prepare("SELECT id FROM backups WHERE kind = 'backup' AND backup_date = ? LIMIT 1").get(today);
  if (!todays && hour >= BACKUP_HOUR) return (await startBackup('schedule')).job;
  const month = today.slice(0, 7);
  const drill = await db.prepare("SELECT id FROM backups WHERE kind = 'restore_check' AND backup_date LIKE ? LIMIT 1").get(`${month}-%`);
  const source = await newestPassed();
  if (!drill && source && source.backup_date.startsWith(month)) return (await startRestoreCheck('schedule')).job;
  return null;
}

// Practice tables live only while a practice restore runs. If any are
// still there when none is running (a run stopped part-way), remove them.
// They are copies made for the check, never the real tables.
async function removeLeftoverPractice() {
  if (!isPg()) return false;
  const running = await db.prepare("SELECT 1 AS x FROM backups WHERE kind = 'restore_check' AND status IN ('running', 'checking') LIMIT 1").get();
  if (running) return false;
  const left = await db.prepare('SELECT 1 AS x FROM pg_namespace WHERE nspname = ?').get(PRACTICE_SCHEMA);
  if (!left) return false;
  await db.prepare(`DROP SCHEMA IF EXISTS ${q(PRACTICE_SCHEMA)} CASCADE`).run();
  console.warn('Removed practice-restore tables left behind by an earlier run.');
  return true;
}

// One scheduled run: keep working until the time budget is used.
// maxSteps limits the work to that many steps (used by the tests to stop
// a run part-way).
async function tick({ budgetMs = 20000, autoStart = true, maxSteps = Infinity } = {}) {
  await require('./settings').applyTimezone(true);
  const deadline = Date.now() + budgetMs;
  await removeLeftoverPractice();
  for (let guard = 0; guard < 5 && Date.now() < deadline - 500; guard++) {
    let job = await activeJob();
    if (!job && autoStart) job = await maybeStart();
    if (!job) break;
    if (!(await claim(job.id, budgetMs + 60000))) break; // another run is on it
    let outcome;
    try {
      outcome = await work(job, deadline, maxSteps);
    } finally {
      await release(job.id);
    }
    if (outcome !== 'done' || maxSteps !== Infinity) break;
  }
  const active = await activeJob();
  return { active: active ? { id: active.id, kind: active.kind, status: active.status } : null };
}

// ---------------------------------------------------------- owner page
async function history(limit = 60) {
  return db.prepare(`SELECT id, kind, status, backup_date, started_by, source_backup_id, folder, started_at, finished_at, checked_at, table_count, row_count, bytes, tables_passed, tables_failed, error, failures, report_status, report_code, report_answer, report_at, deleted_at FROM backups ORDER BY id DESC LIMIT ${Math.min(limit | 0 || 60, 500)}`).all();
}

async function storageUsed() {
  const r = await db.prepare("SELECT COALESCE(SUM(bytes), 0) AS bytes, COUNT(*) AS copies FROM backups WHERE kind = 'backup' AND deleted_at IS NULL AND status IN ('passed', 'failed')").get();
  return { bytes: Number(r.bytes), copies: Number(r.copies) };
}

// Download links for the newest passed backup (valid 15 minutes).
async function downloadList() {
  const b = await newestPassed();
  if (!b) return null;
  const st = JSON.parse(b.state || '{}');
  const files = [...(st.files || []), st.manifest].filter(Boolean);
  const links = await backupStore.store().signedUrls(files.map((f) => f.path), 900);
  const byPath = new Map(links.map((l) => [l.path, l.url]));
  return {
    id: b.id,
    date: b.backup_date,
    folder: b.folder,
    files: files.map((f) => ({ name: f.path.slice(b.folder.length + 1), url: byPath.get(f.path), sha256: f.sha256, bytes: f.bytes })),
  };
}

module.exports = {
  tick,
  startBackup,
  startRestoreCheck,
  history,
  storageUsed,
  downloadList,
  leftOutSummary,
  chooseToDelete,
  applyKeepRules,
  plan,
  checkFile,
  removeLeftoverPractice,
  resendNewest,
  _internal: { encode, decode, lineOf, PRACTICE_SCHEMA },
};
