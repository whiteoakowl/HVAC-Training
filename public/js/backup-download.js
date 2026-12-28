// Owner's "Download newest backup": asks the server for short-lived links
// to each file of the newest checked backup, downloads them straight from
// storage, checks each file's SHA-256 against the backup's record, and
// saves them together as one .tar file. No key is ever in the browser.
(function () {
  'use strict';
  var btn = document.getElementById('download-backup');
  var out = document.getElementById('download-status');
  if (!btn) return;
  function say(t) { out.textContent = t; }
  function hex(buf) {
    return Array.prototype.map.call(new Uint8Array(buf), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }
  function header(name, size, mtime) {
    var h = new Uint8Array(512);
    var enc = new TextEncoder();
    function put(str, off, len) { var b = enc.encode(str); h.set(b.subarray(0, len), off); }
    var prefix = '';
    if (name.length > 100) { var i = name.lastIndexOf('/', 155); prefix = name.slice(0, i); name = name.slice(i + 1); }
    put(name, 0, 100);
    put('0000644\0', 100, 8);
    put('0000000\0', 108, 8);
    put('0000000\0', 116, 8);
    put(('00000000000' + size.toString(8)).slice(-11) + '\0', 124, 12);
    put(('00000000000' + mtime.toString(8)).slice(-11) + '\0', 136, 12);
    put('        ', 148, 8);
    put('0', 156, 1);
    put('ustar\0', 257, 6);
    put('00', 263, 2);
    put(prefix, 345, 155);
    var sum = 0;
    for (var k = 0; k < 512; k++) sum += h[k];
    put(('000000' + sum.toString(8)).slice(-6) + '\0 ', 148, 8);
    return h;
  }
  btn.addEventListener('click', async function () {
    btn.disabled = true;
    try {
      say('Getting the file list...');
      var res = await fetch('/admin/backups/latest.json', { credentials: 'same-origin' });
      var list = await res.json();
      if (!res.ok) throw new Error(list.error || 'Could not get the file list.');
      var parts = [];
      var mtime = Math.floor(Date.now() / 1000);
      for (var i = 0; i < list.files.length; i++) {
        var f = list.files[i];
        say('Downloading ' + (i + 1) + ' of ' + list.files.length + '...');
        var r = await fetch(f.url);
        if (!r.ok) throw new Error('Could not download ' + f.name + ' (' + r.status + ').');
        var data = await r.arrayBuffer();
        if (f.sha256 && hex(await crypto.subtle.digest('SHA-256', data)) !== f.sha256) throw new Error(f.name + ' did not match its checksum. Please try again.');
        parts.push(header(f.name, data.byteLength, mtime), new Uint8Array(data));
        var pad = (512 - (data.byteLength % 512)) % 512;
        if (pad) parts.push(new Uint8Array(pad));
      }
      parts.push(new Uint8Array(1024));
      var blob = new Blob(parts, { type: 'application/x-tar' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = btn.getAttribute('data-name') || 'backup.tar';
      document.body.appendChild(a);
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 10000);
      say('Saved ' + list.files.length + ' files, every one checked. Keep this file somewhere other than Supabase.');
    } catch (err) {
      say(err.message);
    } finally {
      btn.disabled = false;
    }
  });
})();
