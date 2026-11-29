#!/usr/bin/env python3
"""
Import the three K-Pop music packs from his Desktop into the private packs.

  python3 tools/kpop_import.py plan      # show the labelling, change nothing
  python3 tools/kpop_import.py apply     # create packs, encode previews, upload, register

PACK_LOCAL=1 targets the local simulated R2/D1 instead of Cloudflare.

Labelling comes from his own filenames, which already carry BPM, key and variant:
  "1.out of range (128)Gmajor music.wav"  -> Out Of Range  · 128 BPM · G major · Instrumental
  "captured (Gmajor.125)vocals.wav"       -> Captured      · 125 BPM · G major · Vocals

🚨 A song with a "vox"/"vocals" file gets its partner labelled Instrumental, so the
pair reads as one song in two forms rather than two unrelated tracks.
"""

import os
import re
import subprocess
import sys

DESKTOP = os.path.expanduser("~/Desktop/THe K-Pop (WINGMAN)/MUSIC PACKS")

# 🚨 Pack 1 is deliberately absent: "i only wanted pack 2 and 3 up".
# The folder is still on his Desktop; add the line back if he changes his mind.
# 🚨 No "K-Pop" in the titles or the slugs: "you put K pop in the title i dont
# want that". The slug is in the URL a songwriter sees, so it matters as much as
# the title. Source folders keep their own names; only what he ships is renamed.
PACKS = [
    ("music pack 2 (november)", "pack-2", "Pack 2 — November"),
    ("Music Pack 3 (november29)", "pack-3", "Pack 3 — November 29"),
]

AUDIO = (".wav", ".mp3", ".aiff", ".aif", ".m4a", ".flac")

KEYS = [
    (r"f#\s*/?\s*gb", "F# / Gb"),
    (r"g\s*major", "G major"),
    (r"g\s*maj\b", "G major"),
    (r"g\s*min\b", "G minor"),
    (r"\bcm\b", "C minor"),
    (r"\bam\b", "A minor"),
    (r"\bdm\b", "D minor"),
]

VARIANTS = [
    (r"\b(vox|vocals?)\b", "Vocals"),
    (r"\bmusic\b", "Instrumental"),
    (r"\binst(rumental)?\b", "Instrumental"),
    (r"\bbeat\b", "Beat"),
    (r"\bdemo\s*\d*\b", "Demo"),
    (r"\bbanger\b", "Banger"),
]

TAGS = [(r"latin\s*trap", "Latin trap"), (r"suno\s*ai", "Suno AI")]

# Articles and short prepositions only. NOT pronouns: "Miss My Turn", not "Miss my Turn".
SMALL_WORDS = {"a", "an", "the", "of", "to", "in", "on", "at", "for", "from", "and", "but", "or", "with"}


def title_case(s: str) -> str:
    words = s.split()
    out = []
    for i, w in enumerate(words):
        last = i == len(words) - 1
        if w.isupper() and len(w) > 1:
            out.append(w)                       # keep his shouting: PITO, LOW TIDE, DRIVE ME
        elif i and not last and w.lower() in SMALL_WORDS:
            out.append(w.lower())
        else:
            out.append(w[:1].upper() + w[1:])
    return " ".join(out)


def parse(filename: str):
    stem = os.path.splitext(filename)[0]
    # 🚨 "Cm_bpm139": an underscore is a word char, so \bcm\b never matches it.
    low = re.sub(r"_", " ", stem.lower())
    work = stem

    bpm = key = variant = None
    tags = []

    # his numbering: "1.", "5.1", "7."
    work = re.sub(r"^\s*\d+(\.\d+)*\s*\.\s*", "", work)
    work = re.sub(r"^\s*\d+(\.\d+)*\s+", "", work)
    work = re.sub(r"^\s*\d+(?=[A-Za-z])", "", work)   # "5.1No Walls" leaves a stray 1

    for pat, label in TAGS:
        if re.search(pat, low):
            tags.append(label)
    for pat, label in VARIANTS:
        if re.search(pat, low):
            variant = label
            break
    for pat, label in KEYS:
        if re.search(pat, low):
            key = label
            break

    # BPM: inside brackets, or attached to "bpm"/"bm", or a bare 2-3 digit number
    m = (
        re.search(r"(\d{2,3})\s*(?:bpm|bm)\b", low)       # 139bpm
        or re.search(r"(?:bpm|bm)\s*(\d{2,3})\b", low)     # bpm139
        or re.search(r"[_(\s.](\d{2,3})(?=[)\s._]|$)", low)
    )
    if m:
        bpm = m.group(1)

    work = re.sub(r"\([^)]*\)", " ", work)                       # bracketed metadata
    for pat, _ in KEYS + VARIANTS + TAGS:
        work = re.sub(pat, " ", work, flags=re.I)
    work = re.sub(r"\b(water)\b", " ", work, flags=re.I)         # his own tag, not a title
    if bpm:
        work = re.sub(r"\b" + bpm + r"\b", " ", work)
    work = re.sub(r"\b(bpm|bm)\b", " ", work, flags=re.I)
    work = re.sub(r"[._]+", " ", work)
    work = re.sub(r"\s*\d+\s*$", " ", work)                      # trailing version digit
    work = re.sub(r"\s{2,}", " ", work).strip(" -–—()")

    return {
        "title": title_case(work) or stem,
        "bpm": bpm,
        "key": key,
        "variant": variant,
        "tags": tags,
        "file": filename,
    }


def build(folder):
    path = os.path.join(DESKTOP, folder)
    files = sorted(f for f in os.listdir(path) if os.path.splitext(f)[1].lower() in AUDIO)
    items = [parse(f) for f in files]

    # a song with a Vocals file makes its partner the Instrumental
    has_vocals = {i["title"] for i in items if i["variant"] == "Vocals"}
    for i in items:
        if i["variant"] is None and i["title"] in has_vocals:
            i["variant"] = "Instrumental"

    # keep instrumental above its vocal twin, otherwise his order
    items.sort(key=lambda i: (i["title"].lower(), i["variant"] == "Vocals"))
    for i in items:
        i["note"] = " · ".join(
            x for x in ([f"{i['bpm']} BPM" if i["bpm"] else None, i["key"], i["variant"]] + i["tags"]) if x
        )
        i["path"] = os.path.join(path, i["file"])
    return items


def cmd_plan():
    total = 0
    for folder, slug, nice in PACKS:
        items = build(folder)
        total += len(items)
        print(f"\n═══ {nice}    ({slug})    {len(items)} tracks")
        for n, i in enumerate(items, 1):
            print(f"  {n:>2}. {i['title']:<24} {i['note']}")
    print(f"\n{total} tracks across {len(PACKS)} packs.")


def cmd_apply():
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import pack as P

    for folder, slug, nice in PACKS:
        items = build(folder)
        print(f"\n═══ {nice}  ({len(items)} tracks)")
        for i in items:
            P.cmd_add(slug, i["path"], i["title"], i["note"] or None)


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "plan"
    {"plan": cmd_plan, "apply": cmd_apply}.get(cmd, lambda: sys.exit(__doc__))()
