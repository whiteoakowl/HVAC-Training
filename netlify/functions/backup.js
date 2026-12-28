// Netlify Scheduled Function: every 10 minutes (netlify.toml). Starts the
// day's backup after 3 a.m. company time and the month's practice
// restore, and continues any run in progress. Each run stops after ~20
// seconds (Netlify allows scheduled functions 30) and the next one picks
// up where it stopped. When there's nothing to do it returns at once.
const db = require('../../db');
const backup = require('../../utils/backup');

exports.handler = async () => {
  await db.ready;
  const result = await backup.tick({ budgetMs: 20000 });
  return { statusCode: 200, body: JSON.stringify(result) };
};
