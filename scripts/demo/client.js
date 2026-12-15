/*
 * Skrip situs demo statis. Disalin ke /demo.js oleh scripts/build-demo.ts dan dipasang di setiap halaman.
 * Tugasnya: (1) menandai bahwa ini demo, (2) mencegat form supaya TIDAK ada yang dikirim ke mana pun,
 * dan (3) pada alur booking dan Cek Status, membawa pengunjung ke halaman contoh berikutnya.
 * Tanpa dependensi dan tanpa memuat apa pun dari luar.
 */
(function () {
  if (window.__arjDemo) return;
  window.__arjDemo = true;

  var mapPromise = null;
  function demoMap() {
    if (!mapPromise) {
      mapPromise = fetch('/demo.json', { cache: 'no-store' })
        .then(function (r) {
          return r.ok ? r.json() : { next: {}, requestConfirm: null };
        })
        .catch(function () {
          return { next: {}, requestConfirm: null };
        });
    }
    return mapPromise;
  }
  var realFetch = window.fetch.bind(window);

  function normal(path) {
    return path.length > 1 ? path.replace(/\/+$/, '') : path;
  }

  // Request a Quote mengirim lewat fetch JSON: dibalas seolah berhasil, tanpa jaringan.
  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : input && input.url;
    var method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    var path = '';
    try {
      path = new URL(url, location.href).pathname;
    } catch {
      path = '';
    }
    if (method === 'POST' && normal(path) === '/private-trip/request/kirim') {
      return demoMap().then(function (m) {
        var body = JSON.stringify({ ok: true, redirect: m.requestConfirm || '/private-trip/' });
        return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
      });
    }
    return realFetch(input, init);
  };

  var css =
    '#arj-demo-pill{position:fixed;left:12px;bottom:12px;z-index:2147483000;background:#1f2937;color:#fff;' +
    'font:600 12px/1.3 system-ui,sans-serif;padding:8px 12px;border-radius:999px;box-shadow:0 2px 10px rgba(0,0,0,.3);' +
    'pointer-events:none;max-width:calc(100vw - 24px)}' +
    '#arj-demo-modal{position:fixed;inset:0;z-index:2147483001;display:flex;align-items:center;justify-content:center;' +
    'background:rgba(15,23,42,.55);padding:16px}' +
    '#arj-demo-modal[hidden]{display:none}' +
    '#arj-demo-box{background:#fff;color:#111827;max-width:420px;width:100%;border-radius:16px;padding:24px;' +
    'font:400 15px/1.5 system-ui,sans-serif;box-shadow:0 10px 40px rgba(0,0,0,.35)}' +
    '#arj-demo-box h2{margin:0 0 8px;font:700 18px/1.3 system-ui,sans-serif}' +
    '#arj-demo-box p{margin:0 0 16px}' +
    '#arj-demo-box button{background:#0f766e;color:#fff;border:0;border-radius:10px;padding:10px 18px;' +
    'font:600 14px system-ui,sans-serif;cursor:pointer}';

  function ready(fn) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn);
    else fn();
  }

  var modal;
  var lastFocus = null;
  function build() {
    var style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);

    var pill = document.createElement('div');
    pill.id = 'arj-demo-pill';
    pill.textContent = 'Mode demo · data tidak disimpan';
    document.body.appendChild(pill);

    modal = document.createElement('div');
    modal.id = 'arj-demo-modal';
    modal.hidden = true;
    modal.innerHTML =
      '<div id="arj-demo-box" role="dialog" aria-modal="true" aria-labelledby="arj-demo-title">' +
      '<h2 id="arj-demo-title"></h2><p id="arj-demo-text"></p><button type="button">Mengerti</button></div>';
    document.body.appendChild(modal);
    modal.querySelector('button').addEventListener('click', close);
    modal.addEventListener('click', function (e) {
      if (e.target === modal) close();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !modal.hidden) close();
    });
  }

  function close() {
    modal.hidden = true;
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  }

  function show(title, text) {
    lastFocus = document.activeElement;
    modal.querySelector('#arj-demo-title').textContent = title;
    modal.querySelector('#arj-demo-text').textContent = text;
    modal.hidden = false;
    modal.querySelector('button').focus();
  }

  // Berjalan setelah penangan form milik halaman (fase gelembung): bila halaman sudah menanganinya sendiri
  // (validasi gagal atau Request a Quote), tidak diganggu.
  document.addEventListener('submit', function (e) {
    if (e.defaultPrevented) return;
    var form = e.target;
    if (!form || form.tagName !== 'FORM') return;
    var method = (form.getAttribute('method') || 'get').toLowerCase();
    // Form bawaan <dialog> (banner cookie) hanya menutup dialog: biarkan.
    if (method === 'dialog') return;
    e.preventDefault();
    if (method === 'get') {
      show(
        'Pencarian dan filter belum aktif',
        'Ini versi demo statis: daftar yang tampil adalah contoh tetap.',
      );
      return;
    }
    demoMap().then(function (m) {
      var next = m.next[normal(location.pathname)];
      if (next) {
        location.assign(next);
        return;
      }
      show(
        'Ini versi demo',
        'Formulir ini tidak mengirim apa pun. Di versi asli, data disimpan dan tim Arunika menghubungi Anda.',
      );
    });
  });

  // Hitung mundur batas bayar (halaman Pending Payment): selalu dua jam dari saat halaman dibuka, supaya contoh
  // tidak pernah tampil "Waktu habis" berapa pun lamanya sejak situs dibuat.
  var HOLD_MS = 2 * 3600 * 1000;
  function pad(n) {
    return String(n).padStart(2, '0');
  }
  function deadlineText(ms) {
    var d = new Date(ms);
    var date = new Intl.DateTimeFormat('id-ID', {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'Asia/Jakarta',
    }).format(d);
    var time = new Intl.DateTimeFormat('id-ID', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: 'Asia/Jakarta',
    })
      .format(d)
      .replace(':', '.');
    return date + ' pukul ' + time + ' WIB. ';
  }
  function startCountdowns() {
    document.querySelectorAll('[data-demo-countdown]').forEach(function (el) {
      var end = Date.now() + HOLD_MS;
      var note = el.nextElementSibling;
      if (note && note.firstChild && note.firstChild.nodeType === 3) {
        note.firstChild.nodeValue = deadlineText(end);
      }
      function tick() {
        var left = Math.max(0, Math.ceil((end - Date.now()) / 1000));
        el.textContent =
          pad(Math.floor(left / 3600)) +
          ':' +
          pad(Math.floor((left % 3600) / 60)) +
          ':' +
          pad(left % 60);
      }
      tick();
      window.setInterval(tick, 1000);
    });
  }

  ready(function () {
    build();
    startCountdowns();
  });
})();
