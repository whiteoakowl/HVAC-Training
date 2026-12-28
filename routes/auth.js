const express = require('express');
const router = express.Router();
const db = require('../db');
const { findByEmail, verifyPassword, createMember } = require('../utils/auth');
const settings = require('../utils/settings');
const audit = require('../utils/audit');
const fmt = require('../utils/format');

const ratelimit = require('../utils/ratelimit');

const MAX_FAILED = 5;
// Failed sign-ins allowed from one network address, across all accounts.
const IP_FAILED_MAX = 20;
const IP_WINDOW_SECONDS = 15 * 60;
const LOCK_MINUTES = 15;

// Only same-site relative paths ("/x"), never "//evil.example" or
// "/\evil.example", which browsers treat as another host.
function safeNext(next) {
  return typeof next === 'string' && /^\/(?![/\\])/.test(next) ? next : null;
}

router.get('/login', async (req, res) => {
  if (req.member) return res.redirect(res.locals.homeHref);
  res.render('login', {
    title: 'Log In',
    error: req.query.error || null,
    next: safeNext(req.query.next) || '',
    allowRegistration: await settings.getBool('allow_registration'),
  });
});

router.post('/login', async (req, res) => {
  const next = safeNext(req.body.next);
  const fail = (msg) => res.redirect('/login?error=' + encodeURIComponent(msg) + (next ? '&next=' + encodeURIComponent(next) : ''));
  const ip = ratelimit.clientIp(req);
  if ((await ratelimit.count('login-failed', ip, IP_WINDOW_SECONDS)) >= IP_FAILED_MAX) {
    return fail('Too many sign-in attempts from this network. Please wait 15 minutes and try again.');
  }
  const member = await findByEmail(req.body.email);
  if (member && member.locked_until && member.locked_until > fmt.nowText()) {
    return fail(`Too many failed attempts. Try again after ${fmt.dt(member.locked_until)} or ask a manager to reset your password.`);
  }
  if (!member || !(await verifyPassword(member, req.body.password))) {
    await ratelimit.record('login-failed', ip);
    if (member) {
      const failed = (member.failed_logins || 0) + 1;
      const lock = failed >= MAX_FAILED ? fmt.nowText(new Date(Date.now() + LOCK_MINUTES * 60000)) : null;
      await db.prepare('UPDATE members SET failed_logins = ?, locked_until = ? WHERE id = ?').run(lock ? 0 : failed, lock, member.id);
      await audit.log(req, lock ? 'auth.locked' : 'auth.failed', 'member', member.id);
    }
    return fail('Invalid email or password.');
  }
  if (member.pending_approval) return fail('Your account is waiting for a manager to approve it. You will be able to sign in once it is approved.');
  if (!member.active) return fail('This account has been deactivated.');
  await db.prepare('UPDATE members SET failed_logins = 0, locked_until = NULL WHERE id = ?').run(member.id);
  if (member.mfa_enabled) {
    // Password was right; the session is not signed in until the code is.
    req.session.mfaPending = { id: member.id, next, at: Date.now(), tries: 0 };
    return res.redirect('/login/mfa');
  }
  await completeLogin(req, member);
  res.redirect(next || (member.must_change_password ? '/account?notice=' + encodeURIComponent('Please choose a new password.') : '/home'));
});

async function completeLogin(req, member) {
  req.session.mfaPending = null;
  req.session.memberId = member.id;
  // Matched against members.session_version on every request, so a
  // password change signs this session out.
  req.session.sv = member.session_version || 0;
  req.member = member;
  await db.prepare('UPDATE members SET last_login_at = now_text() WHERE id = ?').run(member.id);
  await audit.log(req, 'auth.login', 'member', member.id, member.mfa_enabled ? { mfa: true } : null);
}

function pending(req) {
  const p = req.session && req.session.mfaPending;
  return p && Date.now() - p.at < 5 * 60000 ? p : null;
}

router.get('/login/mfa', (req, res) => {
  if (!pending(req)) return res.redirect('/login');
  res.render('login-mfa', { title: 'Verification code', error: req.query.error || null });
});

router.post('/login/mfa', async (req, res) => {
  const p = pending(req);
  if (!p) return res.redirect('/login?error=' + encodeURIComponent('Your sign-in timed out. Please log in again.'));
  const member = await require('../utils/auth').findById(p.id);
  if (!member || !member.active) return res.redirect('/login');
  if (!require('../utils/mfa').verify(member.mfa_secret, req.body.code)) {
    p.tries += 1;
    req.session.mfaPending = p.tries >= 5 ? null : p;
    await audit.log({ ...req, member: { id: member.id } }, 'auth.mfa_failed', 'member', member.id);
    return res.redirect(p.tries >= 5 ? '/login?error=' + encodeURIComponent('Too many wrong codes. Log in again.') : '/login/mfa?error=' + encodeURIComponent('That code is not right. Try the current code.'));
  }
  await completeLogin(req, member);
  res.redirect(p.next || '/home');
});

// Self-registration (original feature) creates a 'student' (Trainee)
// account. It can be switched off in Company Settings, which a business
// running employee/customer data through this app usually should do.
router.get('/register', async (req, res) => {
  if (req.member) return res.redirect(res.locals.homeHref);
  if (!(await settings.getBool('allow_registration'))) return res.redirect('/login?error=' + encodeURIComponent('Self-registration is turned off. Ask a manager for an account.'));
  res.render('register', { title: 'Register', error: req.query.error || null });
});

router.post('/register', async (req, res) => {
  if (!(await settings.getBool('allow_registration'))) return res.redirect('/login');
  // Hidden "website" field: people leave it blank, bots fill it in.
  if (req.body.website) return res.redirect('/login?notice=' + encodeURIComponent('Thanks! A manager will review your request.'));
  if (!(await ratelimit.allow('register', ratelimit.clientIp(req), { max: 3, windowSeconds: 3600 }))) {
    return res.redirect('/register?error=' + encodeURIComponent('Too many sign-ups from this network. Please try again later.'));
  }
  const name = (req.body.name || '').trim();
  const email = (req.body.email || '').trim();
  const password = req.body.password || '';
  if (!name || !email || password.length < 8) {
    return res.redirect('/register?error=' + encodeURIComponent('Name, email, and a password of at least 8 characters are required.'));
  }
  if (await findByEmail(email)) {
    return res.redirect('/register?error=' + encodeURIComponent('An account with that email already exists.'));
  }
  // Every self-registration lands as 'student' - granting any other role
  // is done by a manager under Users & Roles, never by a signup form - and
  // stays switched off until a manager approves it, so a stranger who
  // signs up sees nothing (staff directory, chat, documents) until then.
  const id = await createMember({ name, email, password, role: 'student' });
  await db.prepare('UPDATE members SET active = 0, pending_approval = 1 WHERE id = ?').run(id);
  await audit.log({ ...req, member: { id } }, 'auth.register', 'member', id);
  await require('../utils/automation').notifyPermission(['users.manage'], 'account_request', {
    title: `New account request: ${name}`, body: `${email} asked for an account. Approve or remove it under Users.`, linkUrl: '/portal/members',
  });
  res.redirect('/login?notice=' + encodeURIComponent('Thanks! Your account request was sent. You can sign in once a manager approves it.'));
});

router.post('/logout', (req, res) => {
  req.session = null;
  res.redirect('/login');
});

module.exports = router;
module.exports.safeNext = safeNext;
