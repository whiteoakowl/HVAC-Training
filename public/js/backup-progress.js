// While a backup or practice restore is running and the Backups page is
// open, ask the server for one short step every few seconds, then reload
// the page when the run has finished (or a different one is running).
(function () {
  'use strict';
  var box = document.getElementById('backup-progress');
  if (!box) return;
  var id = Number(box.getAttribute('data-active'));
  var out = document.getElementById('backup-progress-status');
  var steps = 0;
  var busy = false;
  async function step() {
    if (busy || document.hidden) return;
    busy = true;
    try {
      var res = await fetch('/admin/backups/continue.json', { method: 'POST', credentials: 'same-origin', headers: { Accept: 'application/json' } });
      var r = await res.json();
      steps += 1;
      if (!r.active || r.active.id !== id) return location.reload();
      out.textContent = (r.active.status === 'checking' ? 'Checking files' : 'Saving') + '... (' + steps + ' step' + (steps === 1 ? '' : 's') + ' so far)';
    } catch (err) {
      out.textContent = 'Lost connection for a moment; trying again...';
    } finally {
      busy = false;
    }
  }
  step();
  setInterval(step, 5000);
})();
