/* Private pack page.
 *
 * ?p=slug  -> that one pack, and nothing else. Use this to send a writer a
 *             single pack without revealing that others exist.
 * no ?p=   -> every pack the password opens, each as its own section.
 *
 * Nothing here is a security boundary; the Worker is. Tokens are issued per
 * pack, expire in 2h, and are scoped to that pack.
 * 🚨 DOM is built with createElement, never innerHTML.
 */
(function () {
  'use strict';

  var LOCAL = location.hostname === '127.0.0.1' || location.hostname === 'localhost';
  var API = LOCAL ? 'http://127.0.0.1:8787' : 'https://rda-packs.likewater.workers.dev';

  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };

  var params = new URLSearchParams(location.search);
  var slug = params.get('p') || location.hash.replace('#', '') || null;

  var gate = $('#gate'), open = $('#open'), body = $('#packs-body');
  var modal = $('#modal'), modalTrack = $('#modal-track'), modalErr = $('#modal-err');
  var gateErr = $('#gate-err');

  var tokens = {};                 // slug -> session token
  var audio = new Audio();
  audio.preload = 'none';
  var playing = null;              // {id, slug}
  var dragging = null;

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function showErr(e, msg) {
    e.textContent = msg || '';
    e.classList.toggle('on', !!msg);
  }

  /* ---------- unlock ---------- */

  $('#unlock-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var btn = $('#unlock-btn'), pw = $('#pw').value;
    if (!pw) return;
    btn.disabled = true;
    btn.textContent = 'Opening…';
    showErr(gateErr, '');

    fetch(API + '/unlock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(slug ? { pack: slug, password: pw } : { password: pw }),
    })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (res) {
        if (!res.ok) throw new Error(res.d.error || 'Wrong password, or this link is no longer valid.');
        var packs = res.d.packs || [{
          slug: res.d.pack.slug, title: res.d.pack.title, note: res.d.pack.note,
          hasZip: res.d.pack.hasZip, zipSize: res.d.pack.zipSize,
          tracks: res.d.tracks, token: res.d.token,
        }];
        // 🚨 Store the per-pack TOKENS, never the password. A token expires in
        // 2h and is scoped to one pack; the password is the keys to everything.
        try {
          sessionStorage.setItem('pk:tokens', JSON.stringify(packs.map(function (x) { return x.token; })));
        } catch (_) {}
        render(packs);
      })
      .catch(function (err) { showErr(gateErr, err.message); })
      .finally(function () {
        btn.disabled = false;
        btn.textContent = 'Enter';
      });
  });

  /* ---------- render ---------- */

  function render(packs) {
    gate.hidden = true;
    open.hidden = false;
    body.textContent = '';

    packs.forEach(function (p) {
      tokens[p.slug] = p.token;

      var sec = el('section', 'pk-sec');

      // one pack heading per section, so several packs read as separate things
      var head = el('div', 'pk-sec-head');
      head.appendChild(el('h2', 'pk-sec-t', p.title || p.slug));
      if (p.note) head.appendChild(el('p', 'pk-sec-n', p.note));
      sec.appendChild(head);

      if (p.hasZip) {
        var all = el('div', 'pk-all');
        var left = el('div');
        left.appendChild(el('span', 'pk-all-t', 'The whole pack'));
        left.appendChild(el('span', 'pk-all-m',
          (p.tracks || []).length + ' tracks' + (p.zipSize ? '  ·  ' + p.zipSize : '')));
        all.appendChild(left);
        var ab = el('button', 'pk-btn', 'Download all');
        ab.type = 'button';
        ab.addEventListener('click', function () { askEmail({ id: 'all', title: p.title }, p.slug); });
        all.appendChild(ab);
        sec.appendChild(all);
      }

      var list = el('ol', 'pk-list');
      group(p.tracks || []).forEach(function (g, i) {
        list.appendChild(row(g.lead, i, p.slug, g.alt));
      });
      sec.appendChild(list);

      body.appendChild(sec);
    });

    $('#pk-foot').hidden = false;
  }

  /* One entry per SONG. Two tracks sharing a title are one song in two forms:
   * the instrumental leads, the vocal take hides behind a toggle. A song with no
   * second version is unchanged, so a closed row looks like any other row. */
  function isVocal(t) { return /\bvocals?\b/i.test(t.note || ''); }

  function group(tracks) {
    var byTitle = {}, order = [];
    tracks.forEach(function (t) {
      var k = (t.title || '').toLowerCase();
      if (!byTitle[k]) { byTitle[k] = []; order.push(k); }
      byTitle[k].push(t);
    });
    return order.map(function (k) {
      var list = byTitle[k];
      if (list.length < 2) return { lead: list[0], alt: null };
      var vocal = list.filter(isVocal)[0];
      var other = list.filter(function (t) { return t !== vocal; })[0];
      // if nothing is marked Vocals, leave them both as plain rows
      return vocal ? { lead: other, alt: vocal } : { lead: list[0], alt: list[1] };
    });
  }

  /* "142 BPM · G major · Instrumental" -> "142 BPM · G major" once the toggle
     already says the other version exists. */
  function trimVariant(note) {
    return (note || '').replace(/\s*·\s*(Instrumental|Vocals?)\s*$/i, '');
  }

  function row(t, i, packSlug, alt) {
    var li = el('li', 'pk-row');
    li.dataset.id = t.id;
    li.dataset.pack = packSlug;

    // the index IS the play control: it becomes a triangle on hover, pause while playing
    var btn = el('button', 'pk-play');
    btn.type = 'button';
    btn.setAttribute('aria-label', 'Play ' + t.title);
    btn.appendChild(el('span', 'pk-num', i === null ? '' : String(i + 1).padStart(2, '0')));
    btn.appendChild(el('span', 'pk-glyph', '▶'));
    btn.addEventListener('click', function () { toggle(t, packSlug, li, btn); });

    var mid = el('div', 'pk-mid');
    mid.appendChild(el('span', 'pk-t', t.title));
    var noteText = alt ? trimVariant(t.note) : t.note;
    var meta = [t.artist, noteText].filter(Boolean).join('  ·  ');
    var metaEl = null;
    if (meta || alt) {
      metaEl = el('span', 'pk-meta');
      if (meta) metaEl.appendChild(document.createTextNode(meta));
      mid.appendChild(metaEl);
    }

    var dur = el('span', 'pk-d', t.duration || '');

    // a down arrow, not the word DOWNLOAD in a box
    var dl = el('button', 'pk-dl', '↓');
    dl.type = 'button';
    dl.setAttribute('aria-label', 'Download ' + t.title);
    dl.addEventListener('click', function () { askEmail(t, packSlug); });

    var bar = el('div', 'pk-bar');
    bar.appendChild(el('b'));
    bar.appendChild(el('i'));
    bar.tabIndex = 0;
    bar.setAttribute('role', 'slider');
    bar.setAttribute('aria-label', 'Scrub ' + t.title);
    wireScrub(bar, t, packSlug);

    li.appendChild(btn);
    li.appendChild(mid);
    li.appendChild(dur);
    li.appendChild(dl);
    li.appendChild(bar);

    if (!alt) return li;

    // the vocal take: a sub-row revealed by a text toggle on the meta line
    var sub = row(alt, null, packSlug, null);
    sub.classList.add('pk-sub');
    sub.hidden = true;
    $('.pk-meta', sub).textContent = 'Vocals';

    var tog = el('button', 'pk-vox');
    tog.type = 'button';
    tog.setAttribute('aria-expanded', 'false');
    tog.textContent = '+ vocals';
    tog.addEventListener('click', function () {
      var open = sub.hidden;
      sub.hidden = !open;
      tog.textContent = open ? '\u2212 vocals' : '+ vocals';
      tog.setAttribute('aria-expanded', String(open));
      if (!open && playing && playing.id === alt.id) { audio.pause(); clearAll(); playing = null; }
    });
    if (metaEl) {
      if (meta) metaEl.appendChild(document.createTextNode('  \u00b7  '));
      metaEl.appendChild(tog);
    }

    var wrap = document.createDocumentFragment();
    wrap.appendChild(li);
    wrap.appendChild(sub);
    return wrap;
  }

  /* ---------- preview ---------- */

  function rowOf(t) {
    return $('.pk-row[data-id="' + t.id + '"][data-pack="' + t.pack + '"]');
  }

  function clearAll() {
    $$('.pk-row.playing').forEach(function (r) {
      r.classList.remove('playing');
      var g = $('.pk-glyph', r); if (g) g.textContent = '▶';
      var bar = $('.pk-bar', r); if (bar) paint(bar, 0);
    });
  }

  function toggle(t, packSlug, li, btn) {
    if (playing && playing.id === t.id && playing.pack === packSlug) {
      if (audio.paused) { play(btn); }
      else { audio.pause(); setGlyph(btn, false); }
      return;
    }
    clearAll();
    playing = { id: t.id, pack: packSlug };
    audio.src = API + '/stream?track=' + encodeURIComponent(t.id) +
      '&t=' + encodeURIComponent(tokens[packSlug] || '');
    li.classList.add('playing');
    play(btn);
  }

  function setGlyph(btn, on) {
    var g = $('.pk-glyph', btn);
    if (g) g.textContent = on ? '❚❚' : '▶';
  }

  function play(btn) {
    var p = audio.play();
    if (p && p.catch) {
      p.then(function () { setGlyph(btn, true); }).catch(function (err) {
        // 🚨 A rejected play() is a browser gesture rule, not a broken file.
        setGlyph(btn, false);
      });
    } else {
      setGlyph(btn, true);
    }
  }

  /* ---------- scrub ---------- */

  function ratioFrom(bar, clientX) {
    var r = bar.getBoundingClientRect();
    return Math.min(1, Math.max(0, (clientX - r.left) / r.width));
  }

  function paint(bar, ratio) {
    var pct = ratio * 100 + '%';
    $('b', bar).style.width = pct;
    $('i', bar).style.left = pct;
  }

  function isLive(t, packSlug) {
    return playing && playing.id === t.id && playing.pack === packSlug && audio.duration;
  }

  function wireScrub(bar, t, packSlug) {
    bar.addEventListener('pointerdown', function (e) {
      if (!isLive(t, packSlug)) return;
      e.preventDefault();
      dragging = bar;
      bar.classList.add('dragging');
      try { bar.setPointerCapture(e.pointerId); } catch (_) {}
      paint(bar, ratioFrom(bar, e.clientX));
    });
    bar.addEventListener('pointermove', function (e) {
      if (dragging !== bar) return;
      paint(bar, ratioFrom(bar, e.clientX));
    });
    function release(e) {
      if (dragging !== bar) return;
      var ratio = ratioFrom(bar, e.clientX);
      bar.classList.remove('dragging');
      dragging = null;
      // 🚨 Seek on RELEASE: each seek is a fresh Range request.
      if (audio.duration) audio.currentTime = ratio * audio.duration;
    }
    bar.addEventListener('pointerup', release);
    bar.addEventListener('pointercancel', release);
    bar.addEventListener('keydown', function (e) {
      if (!isLive(t, packSlug)) return;
      var step = { ArrowRight: 10, ArrowLeft: -10, PageUp: 30, PageDown: -30 }[e.key];
      if (e.key === 'Home') step = -audio.currentTime;
      if (step === undefined) return;
      e.preventDefault();
      audio.currentTime = Math.min(audio.duration, Math.max(0, audio.currentTime + step));
    });
  }

  audio.addEventListener('timeupdate', function () {
    if (!playing || !audio.duration || dragging) return;   // his finger wins over the clock
    var row = rowOf(playing);
    if (!row) return;
    var bar = $('.pk-bar', row);
    if (bar) paint(bar, audio.currentTime / audio.duration);
  });

  audio.addEventListener('ended', function () { clearAll(); playing = null; });

  /* ---------- download ---------- */

  var pending = null;

  function askEmail(t, packSlug) {
    pending = { track: t.id, pack: packSlug };
    modalTrack.textContent = t.title;
    showErr(modalErr, '');
    modal.hidden = false;
    setTimeout(function () { $('#email').focus(); }, 30);
  }

  function closeModal() { modal.hidden = true; pending = null; }
  $('#cancel').addEventListener('click', closeModal);
  modal.addEventListener('click', function (e) { if (e.target === modal) closeModal(); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !modal.hidden) closeModal(); });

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
      body: JSON.stringify({ track: pending.track, email: email, token: tokens[pending.pack] }),
    })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (res) {
        if (!res.ok) throw new Error(res.d.error || 'Could not start the download.');
        var a = document.createElement('a');
        a.href = API + res.d.url;
        a.rel = 'noopener';
        document.body.appendChild(a);
        a.click();
        a.remove();
        closeModal();
      })
      .catch(function (err) { showErr(modalErr, err.message); })
      .finally(function () {
        btn.disabled = false;
        btn.textContent = 'Get the file';
      });
  });

  /* ---------- a refresh should not re-ask ---------- */

  (function resume() {
    var saved = [];
    try { saved = JSON.parse(sessionStorage.getItem('pk:tokens') || '[]'); } catch (_) {}
    if (!saved.length) return;

    // One /session call per token. Tokens that have expired just drop out.
    Promise.all(
      saved.map(function (tk) {
        return fetch(API + '/session?t=' + encodeURIComponent(tk))
          .then(function (r) { return r.ok ? r.json() : null; })
          .catch(function () { return null; });
      })
    ).then(function (list) {
      var packs = list.filter(Boolean).map(function (d) {
        return {
          slug: d.pack.slug, title: d.pack.title, note: d.pack.note,
          hasZip: d.pack.hasZip, zipSize: d.pack.zipSize,
          tracks: d.tracks, token: d.token,
        };
      });
      if (!packs.length) { try { sessionStorage.removeItem('pk:tokens'); } catch (_) {} return; }
      render(packs);
    });
  })();
})();
