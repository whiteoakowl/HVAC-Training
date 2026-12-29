// Reports each backup and practice restore to the Business Command
// Center as one signed request from the server. Only counts and table
// names are sent - never rows, names, email addresses or keys.
//
// Settings (Netlify environment variables, secret):
//   BCC_QUALITY_KEY_ID   sent as X-BCC-Key
//   BCC_QUALITY_SECRET   HMAC-SHA256 key, used exactly as written
// BCC_QUALITY_URL can point elsewhere (tests); the default is the real one.
const crypto = require('crypto');

const DEFAULT_URL = 'https://business-dashboard-2.netlify.app/api/v1/quality/report';
const PATH = '/api/v1/quality/report';

function version() {
  try {
    const v = require('../package.json').version;
    return typeof v === 'string' && v ? v : '1.0.0';
  } catch (err) {
    return '1.0.0';
  }
}

// Where reports go (shown on the owner's Backups page; not secret).
function target() {
  return process.env.BCC_QUALITY_URL || DEFAULT_URL;
}

const NAMES = ['BCC_QUALITY_KEY_ID', 'BCC_QUALITY_SECRET'];

// Whether this running server can read each setting (true/false only;
// the values are never shown or logged).
function readable() {
  return Object.fromEntries(NAMES.map((n) => [n, Boolean(setting(n))]));
}

// Settings are read with spaces and line breaks trimmed from both ends
// (a common copy-and-paste slip that would change the signature).
function setting(name) {
  return (process.env[name] || '').trim();
}

function configured() {
  return Object.values(readable()).every(Boolean);
}

// Settings with a space or line break at the start or end (a common
// copy-and-paste slip). The secret is used exactly as written, so this
// would change the signature; the owner is told, never the value.
function untidy() {
  return NAMES.filter((n) => process.env[n] && process.env[n] !== process.env[n].trim());
}

// Copy-and-paste slips that are kept (the value is used as written) but
// almost always mean the wrong value: a leading "=", the setting's own
// name pasted in, or quotation marks around the value. Only the name of
// the setting and the kind of slip are reported, never the value.
function suspicious() {
  const out = [];
  for (const n of NAMES) {
    const v = setting(n);
    if (!v) continue;
    if (v.startsWith('=')) out.push({ name: n, why: 'starts with "="' });
    else if (v.toUpperCase().includes(n)) out.push({ name: n, why: 'contains its own name' });
    else if (/^["'`].*["'`]$/.test(v)) out.push({ name: n, why: 'is wrapped in quotation marks' });
  }
  return out;
}

// The exact body: these fields in this order, nothing else. "failures"
// only when something failed: up to 25 short reasons.
function body({ name, passed, failed, failures = [] }) {
  const out = { version: version(), category: 'backup', name, passed: Math.max(0, passed | 0), failed: Math.max(0, failed | 0), skipped: 0 };
  const list = failures.filter(Boolean).map((f) => String(f).slice(0, 200)).slice(0, 25);
  if (out.failed > 0 && list.length) out.failures = list;
  return JSON.stringify(out);
}

function sign(secret, timestamp, nonce, rawBody) {
  const bodyHash = crypto.createHash('sha256').update(Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8')).digest('hex');
  const text = ['v1', 'POST', PATH, timestamp, nonce, bodyHash].join('\n');
  return 'v1=' + crypto.createHmac('sha256', secret).update(text, 'utf8').digest('hex');
}

// Sends the report, trying up to three times. Never throws: the result
// says what happened, and a failed send never fails the backup itself.
async function send(report, { attempts = 3, waitMs = 1500 } = {}) {
  if (!configured()) {
    const missing = Object.entries(readable()).filter(([, ok]) => !ok).map(([n]) => n);
    const message = `not sent: this server cannot read ${missing.join(' and ')}`;
    console.warn(`Command Center report ${message}`);
    return { ok: false, status: null, answer: null, attempts: 0, message };
  }
  const url = target();
  // The exact text that is signed is the exact text that is sent.
  const raw = body(report);
  const bytes = Buffer.from(raw, 'utf8');
  let last = '';
  let lastStatus = null;
  let lastAnswer = null;
  for (let i = 1; i <= attempts; i++) {
    // Fresh timestamp, nonce and signature on every attempt.
    const timestamp = String(Date.now());
    const nonce = crypto.randomBytes(24).toString('base64url');
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-BCC-Key': setting('BCC_QUALITY_KEY_ID'),
          'X-BCC-Timestamp': timestamp,
          'X-BCC-Nonce': nonce,
          'X-BCC-Signature': sign(setting('BCC_QUALITY_SECRET'), timestamp, nonce, bytes),
        },
        body: bytes,
        signal: AbortSignal.timeout(8000),
      });
      // The Command Center's answer is recorded word for word (shortened),
      // so the owner can see exactly what it said.
      const answer = (await res.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 300);
      const said = `${res.status}${answer ? ` - answer: ${answer}` : ' - no answer text'}`;
      lastStatus = res.status;
      lastAnswer = answer || '(no answer text)';
      if (res.status === 202) return { ok: true, status: 202, answer: lastAnswer, attempts: i, message: `accepted: ${said}` };
      last = res.status === 401 ? `401: key, signature or clock is wrong - answer: ${answer || 'none'}` : `answered ${said}`;
    } catch (err) {
      last = `could not connect: ${err.message}`;
      lastStatus = null;
      lastAnswer = last;
    }
    if (i < attempts) await new Promise((r) => setTimeout(r, waitMs * i));
  }
  const message = `not accepted after ${attempts} tries (${last})`;
  console.warn(`Command Center report ${message}`);
  return { ok: false, status: lastStatus, answer: lastAnswer, attempts, message };
}

// The Command Center's published example, signed by this server's own
// code: proves the live code (not just the tests) signs correctly.
const EXAMPLE = {
  secret: 'qs_example_not_a_real_secret',
  timestamp: '1798500000000',
  nonce: 'abcdefghijklmnop1234',
  body: '{"version":"1.0.0","category":"backup","name":"Daily backup","passed":42,"failed":0,"skipped":0}',
  signature: 'v1=ebd4049b9817931599e470b79606fa43af9b7fbd88cb2339c6ef96447fef24cb',
};
function selfTest() {
  return body({ name: 'Daily backup', passed: 42, failed: 0 }) === EXAMPLE.body && sign(EXAMPLE.secret, EXAMPLE.timestamp, EXAMPLE.nonce, Buffer.from(EXAMPLE.body, 'utf8')) === EXAMPLE.signature;
}

// Compares a value the owner pastes on the Backups page with the setting
// this server is using: answers only match / no match. Neither value is
// shown, stored or logged. Compared as SHA-256 digests in constant time.
function matches(name, pasted) {
  if (!NAMES.includes(name)) return false;
  const a = crypto.createHash('sha256').update(setting(name)).digest();
  const b = crypto.createHash('sha256').update(String(pasted || '').trim()).digest();
  return Boolean(setting(name)) && crypto.timingSafeEqual(a, b);
}

module.exports = { send, body, sign, configured, readable, untidy, suspicious, setting, target, selfTest, matches, PATH };
