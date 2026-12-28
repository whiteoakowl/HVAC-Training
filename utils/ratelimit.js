// Rate limits kept in the database (rate_limit_hits), so they hold across
// every serverless instance instead of one process's memory.
const db = require('../db');

// The visitor's network address. On Netlify the edge sets
// x-nf-client-connection-ip itself (a visitor can't fake it); elsewhere
// Express's req.ip (trust proxy is on) is used.
function clientIp(req) {
  const nf = req.headers && req.headers['x-nf-client-connection-ip'];
  return String(nf || req.ip || 'unknown').slice(0, 64);
}

// How many hits this key has in the last windowSeconds.
async function count(bucket, key, windowSeconds) {
  const since = Date.now() - windowSeconds * 1000;
  const row = await db.prepare('SELECT COUNT(*) AS n FROM rate_limit_hits WHERE bucket = ? AND client_key = ? AND hit_at > ?').get(bucket, key, since);
  return row ? Number(row.n) : 0;
}

async function record(bucket, key) {
  await db.prepare('INSERT INTO rate_limit_hits (bucket, client_key, hit_at) VALUES (?, ?, ?)').run(bucket, key, Date.now());
  // Housekeeping: now and then, drop hits older than a day.
  if (Math.random() < 0.02) await db.prepare('DELETE FROM rate_limit_hits WHERE hit_at < ?').run(Date.now() - 86400000);
}

// Records a hit and returns false when the key is already at `max` hits
// within the window (the hit is not recorded then).
async function allow(bucket, key, { max, windowSeconds }) {
  if ((await count(bucket, key, windowSeconds)) >= max) return false;
  await record(bucket, key);
  return true;
}

module.exports = { clientIp, count, record, allow };
