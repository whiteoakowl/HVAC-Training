// Public company website built with the website builder (/website).
//   /                  home page (once published; otherwise the staff login)
//   /<page-slug>       any other published page
//   /media/:id         images from the media library
//   POST /site/request service request form -> Service Requests
// Mounted after every business route, so app URLs always win; page
// addresses that would collide are refused by the builder.
const express = require('express');
const router = express.Router();
const site = require('../utils/site');
const serviceRequests = require('../utils/serviceRequests');
const audit = require('../utils/audit');
const ratelimit = require('../utils/ratelimit');

async function renderPage(req, res, page, blocks, { preview = false } = {}) {
  const t = await site.theme();
  res.render('site/page', {
    layout: false, page, blocks, t, nav: await site.nav(), preview, fill: (s) => site.fill(s, t), BLOCKS: site.BLOCKS,
    sent: req.query.sent === '1', formError: typeof req.query.form_error === 'string' ? req.query.form_error.slice(0, 200) : null,
    requestType: ['service', 'estimate', 'maintenance', 'emergency'].includes(req.query.type) ? req.query.type : null, path: req.path,
  });
}

router.get('/', async (req, res, next) => {
  const home = await site.getPublishedBySlug('home');
  if (!home) return res.redirect(req.member ? res.locals.homeHref : '/login');
  await renderPage(req, res, home, JSON.parse(home.published_json));
  void next;
});

router.get('/media/:id', async (req, res) => {
  const m = await site.getMedia(req.params.id);
  if (!m) return res.status(404).end();
  res.set('Cache-Control', 'public, max-age=86400');
  res.set('X-Content-Type-Options', 'nosniff');
  res.type(m.mime_type).send(Buffer.from(m.content));
});


router.post('/site/request', async (req, res) => {
  const back = site.cleanLink(req.body.return_to) || '/';
  const go = (q) => res.redirect(`${back.split('#')[0].split('?')[0]}?${q}#request-form`);
  // Hidden "website" field: people leave it blank, bots fill it in.
  if (req.body.website) return go('sent=1');
  // Filled in and sent within 3 seconds of the page loading: a bot.
  const shownAt = parseInt(req.body.form_ts, 10);
  if (shownAt && Date.now() - shownAt < 3000) return go('sent=1');
  const ip = ratelimit.clientIp(req);
  // Per network address, shared by every server instance (rate_limit_hits).
  if (!(await ratelimit.allow('site-request', ip, { max: 5, windowSeconds: 600 }))) return go('form_error=' + encodeURIComponent('Too many requests from this connection. Please call us instead.'));
  try {
    const { request, customerCreated } = await serviceRequests.intake({
      name: req.body.name, email: req.body.email, phone: req.body.phone, address: req.body.address, city: req.body.city, state: req.body.state, zip: req.body.zip,
      account_type: req.body.account_type === 'commercial' ? 'commercial' : 'residential', company_name: req.body.company_name,
      kind: ['service', 'estimate', 'maintenance', 'emergency'].includes(req.body.kind) ? req.body.kind : 'service',
      description: req.body.description, preferred_date: req.body.preferred_date, preferred_time: req.body.preferred_time, source: 'website',
    });
    await audit.log({ headers: req.headers, ip }, 'service_request.website', 'service_request', request.id, { customerCreated, page: back });
    go('sent=1&ref=' + encodeURIComponent(request.request_number));
  } catch (err) {
    go('form_error=' + encodeURIComponent(err.code ? 'Something went wrong. Please call us.' : err.message));
  }
});

// Search engine instructions. Customer estimate / invoice links and
// password-reset links are private, so crawlers are asked to skip them;
// the signed-in app itself only shows the (noindex) login page to them.
router.get('/robots.txt', (req, res) => {
  res.type('text/plain').set('Cache-Control', 'public, max-age=3600');
  res.send(['User-agent: *', 'Disallow: /e/', 'Disallow: /i/', 'Disallow: /reset/', 'Disallow: /api/', 'Disallow: /website/preview/', 'Allow: /', '', `Sitemap: ${res.locals.siteOrigin}/sitemap.xml`, ''].join('\n'));
});

// Every published page of the public website.
router.get('/sitemap.xml', async (req, res) => {
  const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const pages = await site.publishedPages();
  const urls = pages.map((p) => {
    const loc = res.locals.siteOrigin + (p.slug === 'home' ? '/' : `/${p.slug}`);
    const lastmod = (p.published_at || '').slice(0, 10);
    return `  <url><loc>${xml(loc)}</loc>${/^\d{4}-\d{2}-\d{2}$/.test(lastmod) ? `<lastmod>${lastmod}</lastmod>` : ''}</url>`;
  });
  res.type('application/xml').set('Cache-Control', 'public, max-age=3600');
  res.send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}${urls.length ? '\n' : ''}</urlset>\n`);
});

// Any other published page. Must stay the last route before the 404.
router.get('/:slug', async (req, res, next) => {
  if (!/^[a-z0-9-]{1,60}$/.test(req.params.slug) || site.RESERVED.has(req.params.slug) || req.params.slug === 'home') return next();
  const page = await site.getPublishedBySlug(req.params.slug);
  if (!page) return next();
  await renderPage(req, res, page, JSON.parse(page.published_json));
});

module.exports = router;
module.exports.renderPage = renderPage;
