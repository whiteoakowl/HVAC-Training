// Cache-busting URLs for the files in public/ ("/css/styles.css?v=<hash>").
// The hash comes from the file's contents, so it changes exactly when the
// file does: browsers can keep a copy for a long time, yet pick up a new
// version on the first page load after a deploy.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const cache = new Map();

function assetUrl(p) {
  if (!cache.has(p)) {
    let url = p;
    try {
      const hash = crypto.createHash('sha1').update(fs.readFileSync(path.join(PUBLIC_DIR, p))).digest('hex').slice(0, 10);
      url = `${p}?v=${hash}`;
    } catch (err) {
      // File not bundled with this server - fall back to the plain URL.
    }
    cache.set(p, url);
  }
  return cache.get(p);
}

module.exports = { assetUrl };
