// Remembers when each member answered the "Get the app" welcome screen
// shown after their first sign-in, so it's offered once per account.
module.exports = {
  id: '009_app_install_offer',
  sql: `ALTER TABLE members ADD COLUMN app_offer_seen_at TEXT;`,
};
