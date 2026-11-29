/* Owner page. Lists his packs with their links, and the download log.
 *
 * Gated by ADMIN_KEY, which is NOT any pack password. The key goes in an
 * Authorization header, never the URL, so it stays out of history and logs.
 * DOM is built with createElement, never innerHTML.
 */
(function () {
  'use strict';

  var LOCAL = location.hostname === '127.0.0.1' || location.hostname === 'localhost';
  var API = LOCAL ? 'http://127.0.0.1:8787' : 'https://rda-packs.likewater.workers.dev';
  var SITE = LOCAL ? location.origin + '/pack/' : 'https://rafaeldeagua.com/pack/';

  var $ = function (s, r) { return (r || document).querySelector(s); };

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function when(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d)) return String(iso).slice(0, 16).replace('T', '  ');
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) +
      '  ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }

  $('#key-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var btn = $('#go'), key = $('#key').value;
    btn.disabled = true;
    btn.textContent = 'Checking…';
    $('#err').classList.remove('on');

    fetch(API + '/admin/log', { headers: { Authorization: 'Bearer ' + key } })
      .then(function (r) {
        if (!r.ok) throw new Error(r.status === 401 ? 'That key is not right.' : 'Could not reach the server.');
        return r.json();
      })
      .then(function (d) {
        try { sessionStorage.setItem('pk:owner', key); } catch (_) {}
        render(d);
      })
      .catch(function (err) {
        $('#err').textContent = err.message;
        $('#err').classList.add('on');
      })
      .finally(function () {
        btn.disabled = false;
        btn.textContent = 'Open';
      });
  });

  function render(d) {
    $('#gate').hidden = true;
    $('#mine').hidden = false;

    // packs, each with the link he would actually send
    var wrap = $('#packs');
    wrap.textContent = '';
    var counts = {};
    (d.downloads || []).forEach(function (r) { counts[r.pack] = (counts[r.pack] || 0) + 1; });

    (d.packs || []).forEach(function (p) {
      var card = el('div', 'pk-mine');
      card.appendChild(el('span', 'pk-mine-t', p.title || p.slug));

      var url = SITE + '?p=' + p.slug;
      var a = el('a', 'pk-mine-u', url);
      a.href = url;
      card.appendChild(a);

      var row = el('div', 'pk-mine-row');
      var n = counts[p.slug] || 0;
      row.appendChild(el('span', 'pk-mine-n', n + (n === 1 ? ' download' : ' downloads')));

      var copy = el('button', 'pk-dl', 'Copy link');
      copy.type = 'button';
      copy.addEventListener('click', function () {
        navigator.clipboard.writeText(url).then(function () {
          copy.textContent = 'Copied';
          setTimeout(function () { copy.textContent = 'Copy link'; }, 1400);
        }).catch(function () { copy.textContent = 'Press ⌘C'; });
      });
      row.appendChild(copy);
      card.appendChild(row);
      wrap.appendChild(card);
    });

    // the log
    var t = $('#log');
    t.textContent = '';
    var head = el('tr');
    ['When', 'Email', 'Track', 'Where'].forEach(function (h) { head.appendChild(el('th', null, h)); });
    t.appendChild(head);

    (d.downloads || []).forEach(function (r) {
      var tr = el('tr');
      tr.appendChild(el('td', 'pk-log-when', when(r.ts)));
      tr.appendChild(el('td', 'pk-log-em', r.email || ''));
      tr.appendChild(el('td', null, r.track_title || ''));
      tr.appendChild(el('td', 'pk-log-where', [r.city, r.country].filter(Boolean).join(', ')));
      t.appendChild(tr);
    });

    var total = (d.downloads || []).length;
    var people = Object.keys((d.downloads || []).reduce(function (m, r) { m[r.email] = 1; return m; }, {})).length;
    $('#logfoot').textContent = total
      ? total + ' download' + (total === 1 ? '' : 's') + ' by ' + people + ' ' + (people === 1 ? 'person' : 'people') + '.'
      : 'Nobody has downloaded anything yet.';
  }

  // a refresh should not re-ask
  (function resume() {
    var k = null;
    try { k = sessionStorage.getItem('pk:owner'); } catch (_) {}
    if (!k) return;
    fetch(API + '/admin/log', { headers: { Authorization: 'Bearer ' + k } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) { if (d) render(d); })
      .catch(function () {});
  })();
})();
