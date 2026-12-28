// Double-submit protection. Each POST form on the page gets a one-time
// code (?_once=...) added to its address when it's sent; the server runs
// a given code only once (form_submissions table), so a double-tapped
// Save, a slow connection's retry or a resent form can't save twice.
(function () {
  'use strict';
  function token() {
    var a = new Uint8Array(16);
    (window.crypto || window.msCrypto).getRandomValues(a);
    return Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }
  var tokens = new WeakMap();
  document.addEventListener('submit', function (e) {
    var form = e.target;
    // Respect "Are you sure?" prompts that cancelled the submit.
    if (e.defaultPrevented || !form || (form.method || '').toLowerCase() !== 'post') return;
    var url;
    try { url = new URL(form.action, location.href); } catch (err) { return; }
    if (url.origin !== location.origin) return;
    if (!tokens.has(form)) tokens.set(form, token());
    url.searchParams.set('_once', tokens.get(form));
    form.action = url.pathname + url.search + url.hash;
  });
  // Coming back with the Back button shows a fresh copy of the form.
  window.addEventListener('pageshow', function (e) { if (e.persisted) tokens = new WeakMap(); });
})();
