#!/usr/bin/env python3
"""
Rafael De Agua — manage the private music packs.

  python3 tools/pack.py new  <slug> "Pack title" "password" ["note shown to them"]
  python3 tools/pack.py add  <slug> <audio-file> ["Track title"] ["note, e.g. 124 BPM · Am"]
  python3 tools/pack.py zip  <slug>                 # build the "download whole pack" archive
  python3 tools/pack.py rm   <slug>                 # delete a pack AND its audio
  python3 tools/pack.py usage                       # how much of the 10 GB free tier is used
  python3 tools/pack.py list [slug]
  python3 tools/pack.py log
  python3 tools/pack.py passwd <slug> "new password"

What `add` does, so there are no surprises:
  1. makes a 128 kbps mp3 PREVIEW (that is what streams on the page)
  2. uploads the preview AND your original master to the private R2 bucket
  3. writes the row to D1

🚨 The audio never enters the git repo. The repo is public; the bucket is not.

Requires: ffmpeg (already on his PATH) and `npx wrangler` logged in.
"""

import base64
import hashlib
import json
import os
import re
import secrets
import subprocess
import sys

# PACK_LOCAL=1 points every command at the local simulated D1/R2 instead of the real
# Cloudflare ones. Used for testing the page before anything is deployed.
REMOTE = "--local" if os.environ.get("PACK_LOCAL") == "1" else "--remote"

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
WORKER = os.path.join(ROOT, "pack-worker")
BUCKET = "rda-packs"
DB = "rda-packs"

# Must match the Worker's hashPassword() exactly or nobody can log in.
PBKDF2_ITERATIONS = 100_000


def b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def unb64url(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def hash_password(password: str, salt_b64: str) -> str:
    bits = hashlib.pbkdf2_hmac("sha256", password.encode(), unb64url(salt_b64), PBKDF2_ITERATIONS, 32)
    return b64url(bits)


def run(cmd, **kw):
    return subprocess.run(cmd, cwd=WORKER, text=True, capture_output=True, **kw)


def d1(sql: str, params=None):
    """One statement against the remote D1. Values are inlined as quoted literals."""
    if params:
        for p in params:
            if p is None:
                sql = sql.replace("?", "NULL", 1)
            elif isinstance(p, int):
                sql = sql.replace("?", str(p), 1)
            else:
                sql = sql.replace("?", "'" + str(p).replace("'", "''") + "'", 1)
    r = run(["npx", "wrangler", "d1", "execute", DB, "--json", REMOTE, "--command", sql])
    if r.returncode != 0:
        sys.exit("D1 failed:\n" + (r.stderr or r.stdout))
    try:
        payload = json.loads(r.stdout[r.stdout.index("[") :])
        return payload[0].get("results", [])
    except Exception:
        return []


def r2_put(local: str, key: str, content_type: str):
    # wrangler runs with cwd=pack-worker/, so a relative path would resolve wrongly.
    r = run(
        [
            "npx", "wrangler", "r2", "object", "put", f"{BUCKET}/{key}",
            "--file", os.path.abspath(local), "--content-type", content_type, REMOTE,
        ]
    )
    if r.returncode != 0:
        sys.exit("R2 upload failed:\n" + (r.stderr or r.stdout))
    print(f"  uploaded  {key}")


def duration_of(path: str) -> str:
    r = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path],
        text=True, capture_output=True,
    )
    try:
        s = int(float(r.stdout.strip()))
        return f"{s // 60}:{s % 60:02d}"
    except Exception:
        return ""


def slugify(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")[:60] or "track"


# ---------------------------------------------------------------- commands

def cmd_new(slug, title, password, note=None):
    salt = b64url(secrets.token_bytes(16))
    d1(
        "INSERT INTO packs (slug,title,note,salt,pass_hash,created) VALUES (?,?,?,?,?,datetime('now'))",
        [slug, title, note, salt, hash_password(password, salt)],
    )
    print(f"\nPack created: {title}")
    print(f"  link      https://rafaeldeagua.com/pack/?p={slug}")
    print(f"  password  {password}")
    print("\nSend those two together. The password is not recoverable from the database,")
    print("so keep it somewhere. `pack.py passwd` sets a new one.")


def cmd_passwd(slug, password):
    salt = b64url(secrets.token_bytes(16))
    d1("UPDATE packs SET salt=?, pass_hash=? WHERE slug=?", [salt, hash_password(password, salt), slug])
    print(f"Password for '{slug}' is now: {password}")


def cmd_add(slug, path, title=None, note=None):
    if not os.path.isfile(path):
        sys.exit(f"No such file: {path}")
    title = title or os.path.splitext(os.path.basename(path))[0]
    ext = os.path.splitext(path)[1].lower() or ".wav"

    # 🚨 The variant goes in the FILENAME, not just the on-screen note. Otherwise
    # a writer who takes both versions of a song ends up with two files called
    # the same thing, and the pack zip silently drops one.
    variant = next((v for v in ("Vocals", "Instrumental", "Beat", "Demo", "Banger")
                    if note and v in note), None)
    label = f"{title} ({variant})" if variant else title
    base = slugify(label)

    preview_key = f"{slug}/preview/{base}.mp3"
    master_key = f"{slug}/master/{base}{ext}"
    master_name = f"{label}{ext}"

    tmp = os.path.join("/tmp", f"pk-{base}.mp3")
    print(f"\n{title}")
    print("  encoding preview (128k mp3)…")
    enc = subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-i", path, "-vn", "-c:a", "libmp3lame", "-b:a", "128k", tmp],
        text=True, capture_output=True,
    )
    if enc.returncode != 0:
        sys.exit("ffmpeg failed:\n" + enc.stderr)

    r2_put(tmp, preview_key, "audio/mpeg")
    r2_put(path, master_key, "application/octet-stream")
    os.remove(tmp)

    rows = d1("SELECT COALESCE(MAX(sort),0)+1 AS n FROM tracks WHERE pack=?", [slug])
    nxt = rows[0]["n"] if rows else 1
    d1(
        "INSERT INTO tracks (pack,title,note,duration,preview_key,master_key,master_name,sort) "
        "VALUES (?,?,?,?,?,?,?,?)",
        [slug, title, note, duration_of(path), preview_key, master_key, master_name, nxt],
    )
    print(f"  added to pack '{slug}' as #{nxt}")
    cmd_usage(quiet=True)          # warns by itself once past 75% of the free tier


def cmd_zip(slug):
    """Build the whole-pack zip from the masters already in R2 and upload it.

    🚨 Built here, not in the Worker. Zipping hundreds of MB of WAV inside a request
    would blow the CPU limit, and the archive never changes between downloads.
    Stored (no compression): WAV barely compresses and deflating it wastes minutes.
    """
    import zipfile

    rows = d1("SELECT title, master_key, master_name FROM tracks WHERE pack=? ORDER BY sort,id", [slug])
    if not rows:
        sys.exit(f"No tracks in '{slug}'.")
    pack = d1("SELECT title FROM packs WHERE slug=?", [slug])
    nice = pack[0]["title"] if pack else slug

    tmpdir = os.path.join("/tmp", f"packzip-{slug}")
    os.makedirs(tmpdir, exist_ok=True)
    zip_path = os.path.join("/tmp", f"{slug}.zip")

    print(f"\nBuilding {nice} — {len(rows)} tracks")
    # 🚨 Two versions of a song (instrumental + vocals) share a title, so their
    # filenames collide. zipfile writes BOTH silently and the person unzipping
    # loses one. Guarantee unique entry names before anything is written.
    seen = {}
    for r in rows:
        name = r["master_name"]
        if name in seen:
            seen[name] += 1
            base, ext = os.path.splitext(name)
            r["master_name"] = f"{base} ({seen[name]}){ext}"
        else:
            seen[name] = 1

    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_STORED) as z:
        for i, r in enumerate(rows, 1):
            local = os.path.join(tmpdir, r["master_name"])
            g = run(["npx", "wrangler", "r2", "object", "get", f"{BUCKET}/{r['master_key']}",
                     "--file", local, REMOTE])
            if g.returncode != 0 or not os.path.isfile(local):
                sys.exit(f"Could not read {r['master_key']} back from R2:\n" + (g.stderr or g.stdout))
            z.write(local, arcname=f"{nice}/{r['master_name']}")
            os.remove(local)
            print(f"  {i:>2}/{len(rows)}  {r['title']}")

    size = os.path.getsize(zip_path)
    human = f"{size/1048576:.0f} MB" if size >= 1048576 else f"{size/1024:.0f} KB"
    key = f"{slug}/{slug}.zip"
    name = f"{nice}.zip"
    r2_put(zip_path, key, "application/zip")
    d1("UPDATE packs SET zip_key=?, zip_name=?, zip_size=? WHERE slug=?", [key, name, human, slug])
    os.remove(zip_path)
    try:
        os.rmdir(tmpdir)
    except OSError:
        pass
    print(f"\nWhole-pack download ready: {name}  ({human})")


def cmd_rm(slug):
    """Remove a pack: its R2 objects, its tracks, and the pack row.

    Deleting only the database rows leaves the audio sitting in the bucket,
    unreachable but still stored and still his to pay for one day.
    """
    rows = d1("SELECT preview_key, master_key FROM tracks WHERE pack=?", [slug])
    pack = d1("SELECT zip_key FROM packs WHERE slug=?", [slug])
    keys = []
    for r in rows:
        keys += [r["preview_key"], r["master_key"]]
    if pack and pack[0].get("zip_key"):
        keys.append(pack[0]["zip_key"])

    print(f"\nRemoving '{slug}': {len(rows)} tracks, {len(keys)} files")
    for k in keys:
        d = run(["npx", "wrangler", "r2", "object", "delete", f"{BUCKET}/{k}", REMOTE])
        print(("  deleted  " if d.returncode == 0 else "  FAILED   ") + k)
    d1("DELETE FROM tracks WHERE pack=?", [slug])
    d1("DELETE FROM packs WHERE slug=?", [slug])
    print(f"Pack '{slug}' is gone. Its link now fails like any bad password.")


FREE_TIER_GB = 10          # R2 Standard free allowance per month
WARN_AT = 0.75             # shout once three quarters of it is used


UNITS = {"B": 1, "KB": 1024, "MB": 1048576, "GB": 1073741824, "TB": 1099511627776}


def _usage():
    """(bytes, object_count) from the bucket. Both None if it cannot be read.

    🚨 Cloudflare recomputes bucket_size periodically, so right after an upload it
    can still read 0 B with 0 objects. Report that as 'catching up', never as zero.
    """
    # 🚨 `bucket info` does NOT take --remote (it errors out), and it has --json,
    # which beats scraping its text output.
    r = run(["npx", "wrangler", "r2", "bucket", "info", BUCKET, "--json"])
    out = r.stdout or ""
    try:
        d = json.loads(out[out.index("{"): out.rindex("}") + 1])
    except Exception:
        return None, None

    raw = d.get("bucket_size") if "bucket_size" in d else d.get("bucketSize")
    objects = d.get("object_count", d.get("objectCount"))
    # 🚨 wrangler returns these as STRINGS. "0" is truthy, which made the
    # "metric has not caught up yet" check never fire.
    try:
        objects = int(objects)
    except (TypeError, ValueError):
        objects = None
    if raw is None:
        return None, None
    if isinstance(raw, (int, float)):
        return int(raw), objects
    m = re.search(r"([\d.]+)\s*([KMGT]?B)", str(raw))
    return (int(float(m.group(1)) * UNITS[m.group(2)]), objects) if m else (None, objects)


def cmd_usage(quiet=False):
    """How much of the free tier is gone. 🚨 He asked to be told before 10 GB."""
    total, objects = _usage()
    if total is None:
        if not quiet:
            print("  Could not read the bucket size from Cloudflare.")
        return 0.0
    if total == 0 and not objects:
        if not quiet:
            print("\n  Cloudflare has not recomputed the bucket size yet "
                  "(it updates periodically, not instantly).")
            print("  Nothing to worry about: two packs is about 0.5 GB of the 10 GB free.\n")
        return 0.0
    gb = total / 1073741824
    frac = gb / FREE_TIER_GB
    if not quiet:
        bar = "█" * int(frac * 30) + "·" * (30 - int(frac * 30))
        print(f"\n  {bar}")
        print(f"  {gb:.2f} GB of {FREE_TIER_GB} GB free tier  ({frac*100:.1f}%)"
              + (f"   {objects} files" if objects else ""))
    if frac >= WARN_AT:
        print(f"\n  🚨 {gb:.2f} GB used of {FREE_TIER_GB} GB. Past {FREE_TIER_GB} GB "
              f"Cloudflare starts charging $0.015 per GB per month.")
        print("     Delete a pack with:  python3 tools/pack.py rm <slug>")
    elif not quiet:
        left_mb = (FREE_TIER_GB - gb) * 1024
        print(f"  Room for about {left_mb/450:.0f} more packs this size. Nothing to pay.\n")
    return frac


def cmd_list(slug=None):
    if slug:
        rows = d1("SELECT id,sort,title,duration,note FROM tracks WHERE pack=? ORDER BY sort,id", [slug])
        if not rows:
            print(f"No tracks in '{slug}'.")
            return
        for r in rows:
            print(f"  {r['sort']:>2}. [{r['id']}] {r['title']}  {r.get('duration') or ''}  {r.get('note') or ''}")
    else:
        for r in d1("SELECT slug,title,created FROM packs ORDER BY created DESC"):
            n = d1("SELECT COUNT(*) AS c FROM tracks WHERE pack=?", [r["slug"]])
            print(f"  {r['slug']:<22} {r['title']}  ({n[0]['c'] if n else 0} tracks)")


def cmd_log():
    rows = d1("SELECT ts,email,pack,track_title,country,city FROM downloads ORDER BY id DESC LIMIT 200")
    if not rows:
        print("No downloads yet.")
        return
    print(f"\n{'when':<22}{'email':<34}{'track':<34}where")
    print("-" * 104)
    for r in rows:
        where = ", ".join(x for x in [r.get("city"), r.get("country")] if x)
        print(f"{(r['ts'] or '')[:19]:<22}{(r['email'] or '')[:33]:<34}{(r['track_title'] or '')[:33]:<34}{where}")
    print(f"\n{len(rows)} download(s).")


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    cmd, args = sys.argv[1], sys.argv[2:]
    fns = {"new": cmd_new, "add": cmd_add, "zip": cmd_zip, "rm": cmd_rm, "usage": cmd_usage, "list": cmd_list, "log": cmd_log, "passwd": cmd_passwd}
    if cmd not in fns:
        sys.exit(__doc__)
    try:
        fns[cmd](*args)
    except TypeError:
        sys.exit(f"Wrong arguments for '{cmd}'.\n{__doc__}")


if __name__ == "__main__":
    main()
