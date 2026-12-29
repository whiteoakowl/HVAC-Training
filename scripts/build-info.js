// Runs during the Netlify build: records which commit, branch and deploy
// context this build is, so the owner's Backups page can show exactly
// what is live. Holds no settings or keys.
const fs = require('fs');
const path = require('path');
const info = {
  commit: (process.env.COMMIT_REF || '').slice(0, 7) || null,
  branch: process.env.BRANCH || process.env.HEAD || null,
  context: process.env.CONTEXT || null,
  deploy_id: process.env.DEPLOY_ID || null,
  built_at: new Date().toISOString(),
};
fs.writeFileSync(path.join(__dirname, '..', 'build-info.json'), JSON.stringify(info, null, 1));
console.log('build-info:', info);
