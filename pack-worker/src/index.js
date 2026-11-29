/* Rafael De Agua — private music packs.
 *
 * The EPK is a static site, so it cannot hold private files, check a password or
 * log anything. This Worker is the part that can. It sits in front of a private R2
 * bucket and a D1 table.
 *
 * Shape of a visit:
 *   POST /unlock    {pack, password}      -> track list + a signed token (2h)
 *   GET  /stream    ?pack&track&t=token   -> previews, Range-aware so the player can seek
 *   POST /download  {pack, track, email}  -> logs the email, returns a one-shot file token (60s)
 *   GET  /file      ?t=fileToken          -> the master, as an attachment
 *   GET  /admin/log ?key=ADMIN_KEY        -> who downloaded what
 *
 * 🚨 Audio NEVER goes in the GitHub repo. Anything in the repo is public to anyone
 * who guesses the filename, password page or not. The bucket is private; every byte
 * is served through here.
 *
 * Secrets (wrangler secret put ...): TOKEN_SECRET, ADMIN_KEY.
 * Pack passwords live hashed in D1, never in this file.
 */

const ALLOWED_ORIGINS = [
  'https://rafaeldeagua.com',
  'https://www.rafaeldeagua.com',
  'http://127.0.0.1:4545',
  'http://localhost:4545',
];

const enc = new TextEncoder();

/* ---------- small helpers ---------- */

function cors(origin) {
  const ok = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': ok,
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Vary': 'Origin',
  };
}

function json(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors(origin) },
  });
}

const b64url = {
  enc(bytes) {
    let s = '';
    for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  },
  dec(str) {
    const s = atob(str.replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(s, (c) => c.charCodeAt(0));
  },
};

async function hmacKey(secret) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ]);
}

/** Signed, expiring token. Not a JWT, just payload.signature — enough for this job.
 *  🚨 Every token carries a `typ`. Without it a 60s /file token and a 2h session token
 *  are interchangeable, because they are signed with the same secret. */
async function sign(payload, secret, ttlSeconds) {
  const body = { ...payload, exp: Math.floor(Date.now() / 1000) + ttlSeconds };
  const data = b64url.enc(enc.encode(JSON.stringify(body)));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(data));
  return `${data}.${b64url.enc(sig)}`;
}

async function verify(token, secret, wantType) {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const [data, sig] = token.split('.');
  let okSig = false;
  try {
    okSig = await crypto.subtle.verify('HMAC', await hmacKey(secret), b64url.dec(sig), enc.encode(data));
  } catch {
    return null;
  }
  if (!okSig) return null;
  let body;
  try {
    body = JSON.parse(new TextDecoder().decode(b64url.dec(data)));
  } catch {
    return null;
  }
  if (!body.exp || body.exp < Math.floor(Date.now() / 1000)) return null;
  if (wantType && body.typ !== wantType) return null;   // a file token is not a session token
  return body;
}

/** PBKDF2 so a leaked D1 dump does not hand over the pack passwords. */
async function hashPassword(password, saltB64) {
  const salt = b64url.dec(saltB64);
  const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
    base,
    256
  );
  return b64url.enc(bits);
}

/** Constant-time compare, so response timing does not leak the password. */
function sameString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// One sentence for every failed unlock, whatever the cause.
const BAD_UNLOCK = 'Wrong password, or this link is no longer valid.';

/* ---------- streaming R2 through the Worker ---------- */

/* Range matters: without it the <audio> element cannot seek, and Safari will not
 * play at all. Streaming costs duration, not CPU, so this stays inside the free tier. */
async function streamFromR2(request, env, key, { download, filename }) {
  const rangeHeader = request.headers.get('Range');
  let opts = {};
  if (rangeHeader) {
    const m = /bytes=(\d*)-(\d*)/.exec(rangeHeader);
    if (m) {
      const start = m[1] ? parseInt(m[1], 10) : undefined;
      const end = m[2] ? parseInt(m[2], 10) : undefined;
      if (start !== undefined && end !== undefined) opts.range = { offset: start, length: end - start + 1 };
      else if (start !== undefined) opts.range = { offset: start };
      else if (end !== undefined) opts.range = { suffix: end };
    }
  }

  const obj = await env.PACKS.get(key, opts);
  if (!obj) return new Response('Not found', { status: 404 });

  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set('etag', obj.httpEtag);
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Cache-Control', 'private, no-store');
  if (!headers.get('Content-Type')) headers.set('Content-Type', 'audio/mpeg');
  if (download) {
    headers.set('Content-Disposition', `attachment; filename="${(filename || 'track').replace(/"/g, '')}"`);
  }

  if (obj.range && rangeHeader) {
    const offset = obj.range.offset || 0;
    const len = obj.range.length ?? obj.size - offset;
    headers.set('Content-Range', `bytes ${offset}-${offset + len - 1}/${obj.size}`);
    return new Response(obj.body, { status: 206, headers });
  }
  return new Response(obj.body, { status: 200, headers });
}

/* ---------- routes ---------- */

/* Lockout: 8 guesses from one IP against one pack inside 15 minutes, then that pair
 * is frozen for the rest of the window. PBKDF2 already makes each guess slow; this
 * makes a sustained run pointless.
 *
 * 🚨 The counter moves BEFORE the password is checked, in ONE atomic statement.
 * Reading the count first and incrementing after is a TOCTOU hole: fire 100 requests
 * together and all 100 read n=0 before any of them writes, so the attacker gets 100
 * guesses instead of 8. The CASE resets the window in the same statement, so there is
 * no read-modify-write anywhere in this path.
 */
const MAX_TRIES = 8;
const WINDOW_MIN = 15;

/* 🚨 ONE bucket per IP, not per pack.
 * Separate buckets per pack would hand an attacker 8 tries EACH, and the
 * pack-less path is worse still: it tests the password against every pack in a
 * single request, so one "attempt" buys N password checks. Every unlock path
 * charges the same counter. */
const BUCKET = '*';

async function countAttempt(env, ip, pack) {
  const now = new Date().toISOString();
  const row = await env.DB.prepare(
    'INSERT INTO attempts (ip, pack, n, first) VALUES (?1, ?2, 1, ?3) ' +
      'ON CONFLICT(ip, pack) DO UPDATE SET ' +
      "  n     = CASE WHEN (julianday(?3) - julianday(first)) * 1440 > ?4 THEN 1   ELSE n + 1 END, " +
      "  first = CASE WHEN (julianday(?3) - julianday(first)) * 1440 > ?4 THEN ?3  ELSE first END " +
      'RETURNING n'
  )
    .bind(ip, pack, now, WINDOW_MIN)
    .first();
  return row ? row.n : 1;
}

function clearAttempts(env, ip, pack) {
  return env.DB.prepare('DELETE FROM attempts WHERE ip = ? AND pack = ?').bind(ip, pack).run();
}

/** Every pack this password opens, each with its tracks. Used when no single
 *  pack is named, so one link can show several sections. */
async function openAll(env, password, origin) {
  const { results } = await env.DB.prepare(
    'SELECT slug, title, note, salt, pass_hash, zip_key, zip_size FROM packs ORDER BY slug'
  ).all();

  const open = [];
  for (const row of results || []) {
    const got = await hashPassword(password, row.salt);
    if (sameString(got, row.pass_hash)) open.push(row);
  }
  if (!open.length) return null;

  const packs = [];
  for (const row of open) {
    const t = await env.DB.prepare(
      'SELECT id, title, artist, note, duration, master_name FROM tracks WHERE pack = ? ORDER BY sort, id'
    )
      .bind(row.slug)
      .all();
    packs.push({
      slug: row.slug,
      title: row.title,
      note: row.note,
      hasZip: !!row.zip_key,
      zipSize: row.zip_size,
      tracks: t.results || [],
      token: await sign({ typ: 'session', pack: row.slug }, env.TOKEN_SECRET, 2 * 60 * 60),
    });
  }
  return packs;
}

async function unlock(request, env, origin) {
  const { pack, password } = await request.json().catch(() => ({}));
  if (!password) return json({ error: 'Missing password.' }, 400, origin);

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';

  // No pack named: show every pack this password opens, as separate sections.
  if (!pack) {
    if ((await countAttempt(env, ip, BUCKET)) > MAX_TRIES) {
      return json({ error: `Too many tries. Wait ${WINDOW_MIN} minutes.` }, 429, origin);
    }
    const packs = await openAll(env, password, origin);
    if (!packs) return json({ error: BAD_UNLOCK }, 401, origin);
    await clearAttempts(env, ip, BUCKET);
    return json({ packs }, 200, origin);
  }

  // Costs this attempt up front, whatever the outcome.
  if ((await countAttempt(env, ip, BUCKET)) > MAX_TRIES) {
    return json({ error: `Too many tries. Wait ${WINDOW_MIN} minutes.` }, 429, origin);
  }

  const row = await env.DB.prepare('SELECT slug, title, note, salt, pass_hash, zip_key, zip_size FROM packs WHERE slug = ?')
    .bind(pack)
    .first();

  // Same message and roughly the same work whether the pack exists or not.
  // 🚨 A dead pack and a bad password must be INDISTINGUISHABLE to the caller:
  // same work, same status, same words. Flagging "this pack does not exist" lets
  // anyone enumerate the packs by POSTing junk passwords at guessed slugs.
  // The wording covers both cases so the owner is not misled either.
  if (!row) {
    await hashPassword(password, b64url.enc(crypto.getRandomValues(new Uint8Array(16))));
    return json({ error: BAD_UNLOCK }, 401, origin);
  }
  const got = await hashPassword(password, row.salt);
  if (!sameString(got, row.pass_hash)) return json({ error: BAD_UNLOCK }, 401, origin);
  await clearAttempts(env, ip, BUCKET);

  const { results } = await env.DB.prepare(
    'SELECT id, title, artist, note, duration, master_name FROM tracks WHERE pack = ? ORDER BY sort, id'
  )
    .bind(pack)
    .all();

  const token = await sign({ typ: 'session', pack }, env.TOKEN_SECRET, 2 * 60 * 60);
  return json(
    {
      pack: { slug: row.slug, title: row.title, note: row.note, hasZip: !!row.zip_key, zipSize: row.zip_size },
      tracks: results || [],
      token,
    },
    200,
    origin
  );
}

/** Re-open a pack from a token the browser already holds, so a refresh does not re-ask. */
async function session(request, env, origin) {
  const url = new URL(request.url);
  const claim = await verify(url.searchParams.get('t'), env.TOKEN_SECRET, 'session');
  if (!claim) return json({ error: 'expired' }, 401, origin);

  const row = await env.DB.prepare('SELECT slug, title, note, zip_key, zip_size FROM packs WHERE slug = ?').bind(claim.pack).first();
  if (!row) return json({ error: 'gone' }, 404, origin);

  const { results } = await env.DB.prepare(
    'SELECT id, title, artist, note, duration, master_name FROM tracks WHERE pack = ? ORDER BY sort, id'
  )
    .bind(claim.pack)
    .all();

  return json(
    {
      pack: { slug: row.slug, title: row.title, note: row.note, hasZip: !!row.zip_key, zipSize: row.zip_size },
      tracks: results || [],
      token: url.searchParams.get('t'),
    },
    200,
    origin
  );
}

async function download(request, env, origin, ctx) {
  const { track, email, token } = await request.json().catch(() => ({}));
  const claim = await verify(token, env.TOKEN_SECRET, 'session');
  if (!claim) return json({ error: 'Session expired. Enter the password again.' }, 401, origin);
  if (!email || !EMAIL_RE.test(String(email).trim())) return json({ error: 'That email does not look right.' }, 400, origin);

  // track === 'all' hands over the whole pack. The zip is built and uploaded by
  // tools/pack.py, not assembled here: zipping hundreds of MB of WAV inside a Worker
  // would blow the CPU limit, and the file never changes between downloads.
  let row;
  if (track === 'all') {
    const p = await env.DB.prepare('SELECT slug, title, zip_key, zip_name FROM packs WHERE slug = ?')
      .bind(claim.pack)
      .first();
    if (!p || !p.zip_key) return json({ error: 'The full-pack download is not ready yet.' }, 404, origin);
    row = { id: 0, title: p.title + ' (full pack)', master_key: p.zip_key, master_name: p.zip_name };
  } else {
    row = await env.DB.prepare('SELECT id, title, master_key, master_name FROM tracks WHERE id = ? AND pack = ?')
      .bind(track, claim.pack)
      .first();
    if (!row) return json({ error: 'Track not found.' }, 404, origin);
  }

  const cf = request.cf || {};
  await env.DB.prepare(
    'INSERT INTO downloads (pack, track_id, track_title, email, ts, country, city, ua) VALUES (?,?,?,?,?,?,?,?)'
  )
    .bind(
      claim.pack,
      row.id,
      row.title,
      String(email).trim().toLowerCase(),
      new Date().toISOString(),
      cf.country || null,
      cf.city || null,
      (request.headers.get('User-Agent') || '').slice(0, 300)
    )
    .run();

  // Short-lived and single-purpose: the link cannot be forwarded and still work.
  const fileToken = await sign(
    { typ: 'file', pack: claim.pack, key: row.master_key, name: row.master_name },
    env.TOKEN_SECRET,
    60
  );
  return json({ url: `/file?t=${encodeURIComponent(fileToken)}` }, 200, origin);
}

async function adminLog(request, env, origin) {
  // 🚨 Header, not ?key=. Query strings end up in server logs, browser history
  // and Referer headers; an admin key does not belong in any of those.
  const key = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!env.ADMIN_KEY || !sameString(key, env.ADMIN_KEY)) return json({ error: 'Nope.' }, 401, origin);

  const { results } = await env.DB.prepare(
    'SELECT pack, track_title, email, ts, country, city FROM downloads ORDER BY id DESC LIMIT 500'
  ).all();
  const packs = await env.DB.prepare('SELECT slug, title FROM packs ORDER BY slug').all();
  return json({ downloads: results || [], packs: packs.results || [] }, 200, origin);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(origin) });

    try {
      if (url.pathname === '/unlock' && request.method === 'POST') return await unlock(request, env, origin);
      if (url.pathname === '/session') return await session(request, env, origin);
      if (url.pathname === '/download' && request.method === 'POST') return await download(request, env, origin, ctx);
      if (url.pathname === '/admin/log') return await adminLog(request, env, origin);

      if (url.pathname === '/stream') {
        const claim = await verify(url.searchParams.get('t'), env.TOKEN_SECRET, 'session');
        if (!claim) return new Response('Session expired', { status: 401, headers: cors(origin) });
        const row = await env.DB.prepare('SELECT preview_key FROM tracks WHERE id = ? AND pack = ?')
          .bind(url.searchParams.get('track'), claim.pack)
          .first();
        if (!row) return new Response('Not found', { status: 404, headers: cors(origin) });
        const res = await streamFromR2(request, env, row.preview_key, { download: false });
        for (const [k, v] of Object.entries(cors(origin))) res.headers.set(k, v);
        return res;
      }

      if (url.pathname === '/file') {
        const claim = await verify(url.searchParams.get('t'), env.TOKEN_SECRET, 'file');
        if (!claim || !claim.key) return new Response('Link expired', { status: 401, headers: cors(origin) });
        const res = await streamFromR2(request, env, claim.key, { download: true, filename: claim.name });
        for (const [k, v] of Object.entries(cors(origin))) res.headers.set(k, v);
        return res;
      }

      if (url.pathname === '/health') return json({ ok: true }, 200, origin);

      return json({ error: 'Not found' }, 404, origin);
    } catch (err) {
      // Detail goes to the Worker log, never to the caller: it can carry SQL and schema.
      console.error('pack-worker', url.pathname, err && err.stack ? err.stack : err);
      return json({ error: 'Server error' }, 500, origin);
    }
  },
};
