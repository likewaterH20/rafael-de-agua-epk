-- Rafael De Agua — private packs. D1 schema.
-- Passwords are PBKDF2 hashes with a per-pack salt; the plain password is never stored.

CREATE TABLE IF NOT EXISTS packs (
  slug       TEXT PRIMARY KEY,
  title      TEXT NOT NULL,
  note       TEXT,
  salt       TEXT NOT NULL,
  pass_hash  TEXT NOT NULL,
  created    TEXT NOT NULL,
  zip_key    TEXT,          -- R2 key of the pre-built whole-pack zip
  zip_name   TEXT,          -- filename they receive
  zip_size   TEXT           -- display only, e.g. "293 MB"
);

CREATE TABLE IF NOT EXISTS tracks (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  pack         TEXT NOT NULL REFERENCES packs(slug) ON DELETE CASCADE,
  title        TEXT NOT NULL,
  artist       TEXT,
  note         TEXT,          -- bpm, key, "needs a topline", whatever he wants them to see
  duration     TEXT,          -- display only, e.g. "3:42"
  preview_key  TEXT NOT NULL, -- R2 key, the streamable mp3
  master_key   TEXT NOT NULL, -- R2 key, the file they download
  master_name  TEXT NOT NULL, -- filename they receive
  sort         INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS downloads (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  pack        TEXT NOT NULL,
  track_id    INTEGER,
  track_title TEXT,
  email       TEXT NOT NULL,
  ts          TEXT NOT NULL,
  country     TEXT,
  city        TEXT,
  ua          TEXT
);

-- Failed unlock attempts, so a pack password cannot be brute-forced.
-- Cleared on a successful unlock.
CREATE TABLE IF NOT EXISTS attempts (
  ip     TEXT NOT NULL,
  pack   TEXT NOT NULL,
  n      INTEGER NOT NULL DEFAULT 0,
  first  TEXT NOT NULL,
  PRIMARY KEY (ip, pack)
);

CREATE INDEX IF NOT EXISTS idx_tracks_pack ON tracks(pack, sort);
CREATE INDEX IF NOT EXISTS idx_downloads_ts ON downloads(ts DESC);
CREATE INDEX IF NOT EXISTS idx_downloads_email ON downloads(email);
