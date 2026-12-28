// Error alerts: every server error is saved to error_events (shown under
// Admin -> Errors) and, at most once an hour for the same message, people
// who can manage settings get an in-app notification.
const db = require('../db');

async function report(err, req) {
  try {
    const message = String((err && err.message) || err).slice(0, 500);
    await db
      .prepare('INSERT INTO error_events (method, path, message, stack, member_id) VALUES (?, ?, ?, ?, ?)')
      .run(req ? req.method : null, req ? String(req.path).slice(0, 300) : null, message, String((err && err.stack) || '').slice(0, 4000), req && req.member ? req.member.id : null);
    const seen = await db.prepare("SELECT COUNT(*) AS n FROM error_events WHERE message = ? AND created_at > ?").get(message, require('./format').nowText(new Date(Date.now() - 3600e3)));
    if (seen && Number(seen.n) <= 1) {
      await require('./automation').notifyPermission(['settings.manage'], 'system_error', {
        title: 'Something went wrong on the site',
        body: `${req ? `${req.method} ${req.path}: ` : ''}${message}`.slice(0, 300),
        linkUrl: '/admin/errors',
      });
    }
  } catch (e) {
    console.error('Could not record error:', e.message);
  }
}

async function recent(limit = 200) {
  return db.prepare(`SELECT e.*, m.name AS "memberName" FROM error_events e LEFT JOIN members m ON m.id = e.member_id ORDER BY e.id DESC LIMIT ${Math.min(parseInt(limit, 10) || 200, 1000)}`).all();
}

module.exports = { report, recent };
