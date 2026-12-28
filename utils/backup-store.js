// Where backups are kept: a PRIVATE Supabase Storage bucket named
// "backups", reached only from server code with the secret key
// (SUPABASE_SERVICE_ROLE_KEY). The key is read here and nowhere else, and
// it is never sent to a browser: downloads use short-lived signed links.
//
// Without Supabase settings, a computer that isn't the live site (local
// development) keeps backups in a folder instead. On Netlify the settings
// are required, so a missing key fails the backup loudly rather than
// writing to a disk that disappears.
const fs = require('fs');
const path = require('path');
const { IS_SERVERLESS, DATA_DIR } = require('./paths');

const BUCKET = 'backups';

// SUPABASE_URL may be copied with a path on the end (Supabase's Data API
// page shows https://<project>.supabase.co/rest/v1): only the site part
// (scheme + host) is used.
function settings() {
  const raw = (process.env.SUPABASE_URL || '').trim();
  let url = '';
  try {
    url = raw ? new URL(raw).origin : '';
  } catch (err) {
    url = '';
  }
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  return { url, key };
}

function configured() {
  const { url, key } = settings();
  return Boolean(url && key);
}

// Browser-visible origin of the storage service (for the download page's
// Content-Security-Policy). Never includes the key.
function publicOrigin() {
  const { url } = settings();
  if (!url || !configured()) return null;
  try {
    return new URL(url).origin;
  } catch (err) {
    return null;
  }
}

function safePath(p) {
  if (typeof p !== 'string' || !/^[A-Za-z0-9._\-/]+$/.test(p) || p.includes('..') || p.startsWith('/')) throw new Error(`Bad backup file name: ${p}`);
  return p;
}

// ------------------------------------------------------------ Supabase
function supabase() {
  const { url, key } = settings();
  const base = `${url}/storage/v1`;
  // New-style secret keys (sb_secret_...) go in the apikey header only;
  // older service_role keys are JWTs and also go in Authorization.
  const auth = key.startsWith('sb_') ? { apikey: key } : { apikey: key, Authorization: `Bearer ${key}` };
  const objectUrl = (p) => `${base}/object/${BUCKET}/${safePath(p).split('/').map(encodeURIComponent).join('/')}`;

  async function call(method, u, { body, headers = {}, okStatuses = [] } = {}) {
    const res = await fetch(u, { method, headers: { ...auth, ...headers }, body, signal: AbortSignal.timeout(20000) });
    if (!res.ok && !okStatuses.includes(res.status)) {
      const text = (await res.text().catch(() => '')).slice(0, 200);
      const err = new Error(`Backup storage answered ${res.status} for ${method} ${u.replace(base, '')}: ${text}`);
      err.status = res.status;
      throw err;
    }
    return res;
  }

  return {
    kind: 'supabase',
    // Makes sure the bucket exists and is private. If someone made it
    // public, it is switched back to private and the caller is told.
    async ensureBucket() {
      const got = await call('GET', `${base}/bucket/${BUCKET}`, { okStatuses: [400, 404] });
      if (got.status === 400 || got.status === 404) {
        await call('POST', `${base}/bucket`, {
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: BUCKET, name: BUCKET, public: false }),
          okStatuses: [409],
        });
        return { created: true, madePrivate: false };
      }
      const info = await got.json();
      if (info.public) {
        await call('PUT', `${base}/bucket/${BUCKET}`, { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: BUCKET, name: BUCKET, public: false }) });
        return { created: false, madePrivate: true };
      }
      return { created: false, madePrivate: false };
    },
    async put(p, buf, contentType = 'application/octet-stream') {
      await call('POST', objectUrl(p), { body: buf, headers: { 'content-type': contentType, 'x-upsert': 'true', 'cache-control': 'no-store' } });
    },
    async get(p) {
      const res = await call('GET', objectUrl(p));
      return Buffer.from(await res.arrayBuffer());
    },
    async remove(paths) {
      for (let i = 0; i < paths.length; i += 500) {
        const batch = paths.slice(i, i + 500).map(safePath);
        await call('DELETE', `${base}/object/${BUCKET}`, { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prefixes: batch }) });
      }
    },
    // Links that work for a few minutes without the key, for the owner's
    // download. Only the link is shared, never the key.
    async signedUrls(paths, expiresIn = 900) {
      const res = await call('POST', `${base}/object/sign/${BUCKET}`, {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ expiresIn, paths: paths.map(safePath) }),
      });
      const rows = await res.json();
      return rows.map((r) => {
        if (r.error || !r.signedURL) throw new Error(`Could not make a download link for ${r.path}: ${r.error || 'no link'}`);
        return { path: r.path, url: r.signedURL.startsWith('http') ? r.signedURL : `${base}${r.signedURL.startsWith('/') ? '' : '/'}${r.signedURL}` };
      });
    },
  };
}

// --------------------------------------------------------- local folder
function local() {
  const root = path.join(DATA_DIR, 'backups');
  const full = (p) => path.join(root, safePath(p));
  return {
    kind: 'local',
    async ensureBucket() {
      fs.mkdirSync(root, { recursive: true });
      return { created: false, madePrivate: false };
    },
    async put(p, buf) {
      fs.mkdirSync(path.dirname(full(p)), { recursive: true });
      fs.writeFileSync(full(p), buf);
    },
    async get(p) {
      return fs.readFileSync(full(p));
    },
    async remove(paths) {
      for (const p of paths) fs.rmSync(full(p), { force: true });
    },
    async signedUrls(paths) {
      // Served by the owner-only route /admin/backups/local-file.
      return paths.map((p) => ({ path: p, url: `/admin/backups/local-file?path=${encodeURIComponent(safePath(p))}` }));
    },
    localPath: full,
  };
}

function store() {
  if (configured()) return supabase();
  if (IS_SERVERLESS) {
    throw new Error('Backup storage is not set up: add SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in Netlify (Site configuration -> Environment variables).');
  }
  return local();
}

module.exports = { store, configured, publicOrigin, BUCKET };
