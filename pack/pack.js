/* Private pack page.
 *
 * Nothing here is a security boundary — the Worker is. This file only drives the UI.
 * The token it holds is issued by the Worker, expires in 2h, and is scoped to one pack.
 *
 * 🚨 DOM is built with createElement, never innerHTML.
 */
(function () {
  'use strict';

  var LOCAL = location.hostname === '127.0.0.1' || location.hostname === 'localhost';
  // Set by tools/set-pack-api.sh after the first `wrangler deploy`.
  var API = LOCAL ? 'http://127.0.0.1:8787' : 'https://rda-packs.likewter.workers.dev';

  var $ = function (s, r) { return (r || document).querySelector(s); };

  var gate = $('#gate'), open = $('#open'), list = $('#list');
  var modal = $('#modal'), modalTrack = $('#modal-track'), modalErr = $('#modal-err');
  var gateErr = $('#gate-err');

  // ?p=slug, or /pack/#slug, defaulting to the one pack most links will use.
  var params = new URLSearchParams(location.search);
  // 🚨 Must name a pack that EXISTS. This defaulted to a pack that had been
// deleted, so even a bare /pack/ failed and looked like a bad password.
var slug = params.get('p') || location.hash.replace('#', '') || 'pack-3';

  var token = null;
  var audio = new Audio();
  audio.preload = 'none';
  var playingId = null;

  /* ---------- unlock ---------- */

  function showErr(el, msg) {
    el.textContent = msg || '';
    el.classList.toggle('on', !!msg);
  }

  $('#unlock-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var btn = $('#unlock-btn'), pw = $('#pw').value;
    if (!pw) return;
    btn.disabled = true;
    btn.textContent = 'Checking…';
    showErr(gateErr, '');

    fetch(API + '/unlock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pack: slug, password: pw }),
    })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (res) {
        // The server deliberately gives one message for a bad password AND a dead
        // link, so nobody can discover which packs exist. Just show what it says.
        if (!res.ok) throw new Error(res.d.error || 'Wrong password, or this link is no longer valid.');
        token = res.d.token;
        try { sessionStorage.setItem('pk:' + slug, token); } catch (_) {}
        render(res.d);
      })
      .catch(function (err) {
        showErr(gateErr, err.message || 'Could not reach the server.');
      })
      .finally(function () {
        btn.disabled = false;
        btn.textContent = 'Enter';
      });
  });

  /* ---------- render ---------- */

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function render(data) {
    gate.hidden = true;
    open.hidden = false;
    $('#pk-title').textContent = data.pack.title || 'Pack';
    var note = $('#pk-note');
    note.textContent = data.pack.note || '';
    note.hidden = !data.pack.note;

    // whole-pack download, only when the zip has actually been built
    var allRow = $('#all-row');
    if (data.pack.hasZip) {
      allRow.hidden = false;
      $('#all-meta').textContent =
        (data.tracks || []).length + ' tracks' + (data.pack.zipSize ? '  ·  ' + data.pack.zipSize : '');
    } else {
      allRow.hidden = true;
    }

    list.textContent = '';
    (data.tracks || []).forEach(function (t, i) {
      var li = el('li', 'pk-row');
      li.dataset.id = t.id;

      var btn = el('button', 'pk-play');
      btn.type = 'button';
      btn.setAttribute('aria-label', 'Play ' + t.title);
      btn.appendChild(el('i', null, '▶'));
      btn.addEventListener('click', function () { toggle(t, li, btn); });

      var n = el('span', 'pk-n', String(i + 1).padStart(2, '0'));

      var mid = el('div', 'pk-mid');
      mid.appendChild(el('span', 'pk-t', t.title));
      var meta = [t.artist, t.note].filter(Boolean).join('  ·  ');
      if (meta) mid.appendChild(el('span', 'pk-meta', meta));

      var dur = el('span', 'pk-d', t.duration || '');

      var dl = el('button', 'pk-dl', 'Download');
      dl.type = 'button';
      dl.addEventListener('click', function () { askEmail(t); });

      var bar = el('div', 'pk-bar');
      bar.appendChild(el('b'));
      bar.appendChild(el('i'));                       // drag knob
      bar.tabIndex = 0;
      bar.setAttribute('role', 'slider');
      bar.setAttribute('aria-label', 'Scrub ' + t.title);
      wireScrub(bar, t);

      li.appendChild(n);
      li.appendChild(btn);
      li.appendChild(mid);
      li.appendChild(dur);
      li.appendChild(dl);
      li.appendChild(bar);
      list.appendChild(li);
    });
  }

  /* ---------- preview ---------- */

  function toggle(t, li, btn) {
    if (playingId === t.id) {
      if (audio.paused) { play(btn); } else { audio.pause(); setGlyph(btn, false); li.classList.remove('playing'); }
      return;
    }
    // switching track
    document.querySelectorAll('.pk-row.playing').forEach(function (r) {
      r.classList.remove('playing');
      var b = $('.pk-play', r); if (b) setGlyph(b, false);
      var pb = $('.pk-bar', r); if (pb) paint(pb, 0);
    });
    playingId = t.id;
    audio.src = API + '/stream?track=' + encodeURIComponent(t.id) + '&t=' + encodeURIComponent(token);
    li.classList.add('playing');
    play(btn);
  }

  /* Click or drag anywhere on the bar to move through the track.
   * Pointer events cover mouse, trackpad and touch in one path; setPointerCapture
   * keeps the drag alive when the finger leaves the 18px strip. */
  var dragging = null;

  function ratioFrom(bar, clientX) {
    var r = bar.getBoundingClientRect();
    return Math.min(1, Math.max(0, (clientX - r.left) / r.width));
  }

  function paint(bar, ratio) {
    var pct = ratio * 100 + '%';
    $('b', bar).style.width = pct;
    $('i', bar).style.left = pct;
  }

  function wireScrub(bar, t) {
    bar.addEventListener('pointerdown', function (e) {
      if (playingId !== t.id || !audio.duration) return;
      e.preventDefault();
      dragging = { bar: bar, id: t.id };
      bar.classList.add('dragging');
      bar.setPointerCapture(e.pointerId);
      paint(bar, ratioFrom(bar, e.clientX));
    });

    bar.addEventListener('pointermove', function (e) {
      if (!dragging || dragging.bar !== bar) return;
      paint(bar, ratioFrom(bar, e.clientX));
    });

    function release(e) {
      if (!dragging || dragging.bar !== bar) return;
      var ratio = ratioFrom(bar, e.clientX);
      bar.classList.remove('dragging');
      dragging = null;
      // 🚨 Seek on RELEASE, not on every move: each seek is a fresh Range request.
      if (audio.duration) audio.currentTime = ratio * audio.duration;
    }
    bar.addEventListener('pointerup', release);
    bar.addEventListener('pointercancel', release);

    bar.addEventListener('keydown', function (e) {
      if (playingId !== t.id || !audio.duration) return;
      var step = { ArrowRight: 10, ArrowLeft: -10, PageUp: 30, PageDown: -30 }[e.key];
      if (e.key === 'Home') step = -audio.currentTime;
      if (step === undefined) return;
      e.preventDefault();
      audio.currentTime = Math.min(audio.duration, Math.max(0, audio.currentTime + step));
    });
  }

  function setGlyph(btn, playing) {
    var i = btn.firstElementChild;
    if (i) i.textContent = playing ? '❚❚' : '▶';
  }

  function play(btn) {
    var p = audio.play();
    if (p && p.catch) {
      p.then(function () { setGlyph(btn, true); }).catch(function (err) {
        // 🚨 A rejected play() is a browser gesture rule, not a broken file.
        // Leave the row alone so a second tap works.
        setGlyph(btn, false);
        if (err && err.name !== 'NotAllowedError') {
          showErr(gateErr, 'Could not play that preview.');
        }
      });
    } else {
      setGlyph(btn, true);
    }
  }

  audio.addEventListener('timeupdate', function () {
    if (!playingId || !audio.duration) return;
    if (dragging) return;                 // his finger wins over the clock
    var row = list.querySelector('.pk-row[data-id="' + playingId + '"]');
    if (!row) return;
    var bar = $('.pk-bar', row);
    if (bar) paint(bar, audio.currentTime / audio.duration);
  });

  audio.addEventListener('ended', function () {
    var row = list.querySelector('.pk-row[data-id="' + playingId + '"]');
    if (row) {
      row.classList.remove('playing');
      var b = $('.pk-play', row); if (b) setGlyph(b, false);
      var pb = $('.pk-bar', row); if (pb) paint(pb, 0);
    }
    playingId = null;
  });

  /* ---------- download ---------- */

  var pending = null;

  function askEmail(t) {
    pending = t;
    modalTrack.textContent = t.title;
    showErr(modalErr, '');
    modal.hidden = false;
    setTimeout(function () { $('#email').focus(); }, 30);
  }

  $('#all-dl').addEventListener('click', function () {
    askEmail({ id: 'all', title: 'The whole pack' });
  });

  $('#cancel').addEventListener('click', function () { modal.hidden = true; pending = null; });
  modal.addEventListener('click', function (e) { if (e.target === modal) { modal.hidden = true; pending = null; } });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !modal.hidden) { modal.hidden = true; pending = null; } });

  $('#email-form').addEventListener('submit', function (e) {
    e.preventDefault();
    if (!pending) return;
    var btn = $('#dl-btn'), email = $('#email').value.trim();
    btn.disabled = true;
    btn.textContent = 'Preparing…';
    showErr(modalErr, '');

    fetch(API + '/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ track: pending.id, email: email, token: token }),
    })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (res) {
        if (!res.ok) throw new Error(res.d.error || 'Could not start the download.');
        // Navigating to the one-shot URL starts the file; the page stays put.
        var a = document.createElement('a');
        a.href = API + res.d.url;
        a.rel = 'noopener';
        document.body.appendChild(a);
        a.click();
        a.remove();
        modal.hidden = true;
        pending = null;
      })
      .catch(function (err) { showErr(modalErr, err.message); })
      .finally(function () {
        btn.disabled = false;
        btn.textContent = 'Get the file';
      });
  });

  /* ---------- a refresh should not re-ask ---------- */

  (function resume() {
    var saved = null;
    try { saved = sessionStorage.getItem('pk:' + slug); } catch (_) {}
    if (!saved) return;
    fetch(API + '/session?t=' + encodeURIComponent(saved))
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d) { try { sessionStorage.removeItem('pk:' + slug); } catch (_) {} return; }
        token = saved;
        render(d);
      })
      .catch(function () { /* stay on the gate; they can just type it again */ });
  })();
})();
