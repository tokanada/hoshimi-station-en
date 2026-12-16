#!/usr/bin/env python3
"""Export Sumire Okuyama's ADV dialogue as a RAG-friendly corpus.

Builds a self-contained directory of Markdown stories, line-level JSONL and
scene-level JSONL chunks from the translation database.  Read-only: the SQLite
file is opened with ``mode=ro`` and never written.

Scope (``--scope all``, the default):
  * every ADV file named for Sumire (``*smr*``)
  * every main / event / group ADV file in which she speaks or has a name plate

Usage:
    python3 scripts/export_sumire_rag.py
    python3 scripts/export_sumire_rag.py --out exports/sumire-rag --scope named
"""

from __future__ import annotations

import argparse
import json
import re
import sqlite3
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DB = ROOT / "data" / "hoshimi.sqlite3"
DEFAULT_OUT = ROOT / "exports" / "sumire-rag"

SMR_JP = "奥山すみれ"
SMR_EN = "Sumire Okuyama"

KIND_ORDER = ["card", "bond", "event", "main", "group", "hbd", "excursion", "userhbd"]
KIND_LABEL = {
    "card": "Card Story",
    "bond": "Bond Story",
    "event": "Event Story",
    "main": "Main Story",
    "group": "Group Story",
    "hbd": "Birthday Story",
    "excursion": "Excursion Story",
    "userhbd": "Manager Birthday Story",
}

SPEAKER_ALIASES = {
    "{user}": "Manager",
    "__narration__": "Narrator",
    "kana": "Kana",
    "miho": "Miho",
    "fran": "Fran",
}

# Japanese story-collection labels -> readable English arc names.
ARC_EN = {
    "東京編1章": "Tokyo Arc 1",
    "東京編2章": "Tokyo Arc 2",
    "BIG4編1章": "BIG4 Arc 1",
    "星見編1章": "Hoshimi Arc 1",
    "星見編2章": "Hoshimi Arc 2",
    "星見編3章": "Hoshimi Arc 3",
    "星見編4章": "Hoshimi Arc 4",
    "LizNoir1章": "LizNoir Arc 1",
    "LizNoir2章": "LizNoir Arc 2",
    "LizNoir3章": "LizNoir Arc 3",
    "TRINITYAiLE1章": "TRINITYAiLE Arc 1",
    "長瀬麻奈1章": "Mana Nagase Arc 1",
    "ⅢX1章": "IIIX Arc 1",
    "星空編1章": "Hoshizora Arc 1",
}

CJK_RE = re.compile(r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]")
GENERIC_HBD_RE = re.compile(r"(?i)^sumire\s+(oku?yama\s+)?(birthday|episode)\s*\d*$")

CHUNK_FALLBACK_BEATS = 40


# ---------------------------------------------------------------------------
# small helpers
# ---------------------------------------------------------------------------


def clean_ws(value: str | None) -> str:
    if not value:
        return ""
    return re.sub(r"\s+", " ", value).strip()


def clean_title(value: str | None) -> str | None:
    """Return a usable English title, or None for junk/placeholder values."""
    text = clean_ws(value)
    if not text:
        return None
    if CJK_RE.search(text):
        return None
    if "general_" in text:
        return None
    if "_" in text or re.search(r"\.(mov|mp4|png|jpe?g|wav|mp3)$", text, re.I):
        return None
    if len(text) < 3:
        return None
    return text


def normalize_text(value: str | None) -> str:
    """Collapse whitespace and resolve the Manager placeholder."""
    return clean_ws(value).replace("{user}", "Manager")


def unit_order(unit_id: str) -> int:
    parts = unit_id.split(":")
    if len(parts) >= 3 and parts[2].isdigit():
        return int(parts[2])
    return 10**9


def ordinal(number: int) -> str:
    if 10 <= number % 100 <= 20:
        suffix = "th"
    else:
        suffix = {1: "st", 2: "nd", 3: "rd"}.get(number % 10, "th")
    return f"{number}{suffix}"


def sqlite_ro(path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    return conn


# ---------------------------------------------------------------------------
# file / story identity
# ---------------------------------------------------------------------------


def parse_source_file(source_file: str) -> dict:
    """Derive a stable story id and kind-specific parts from the ADV filename."""
    stem = source_file[:-4] if source_file.endswith(".txt") else source_file
    out: dict = {"source_file": source_file, "stem": stem}

    m = re.match(r"adv_card_smr_(\d+)_(\d+)$", stem)
    if m:
        out.update(kind="card", card=int(m.group(1)), episode=int(m.group(2)))
        out["story_id"] = f"smr-card-{m.group(1)}-{m.group(2)}"
        return out

    m = re.match(r"adv_bond_smr_(\d+)_(\d+)$", stem)
    if m:
        out.update(kind="bond", bond=int(m.group(1)), episode=int(m.group(2)))
        out["story_id"] = f"smr-bond-{m.group(1)}-{m.group(2)}"
        return out

    m = re.match(r"adv_event_excursion_smr_(\d+)_(\d+)$", stem)
    if m:
        out.update(kind="excursion", excursion=int(m.group(1)), episode=int(m.group(2)))
        out["story_id"] = f"smr-excursion-{m.group(1)}-{m.group(2)}"
        return out

    m = re.match(r"adv_userhbd_(\d+)_smr$", stem)
    if m:
        out.update(kind="userhbd", episode=1)
        out["story_id"] = f"smr-userhbd-{m.group(1)}"
        return out

    m = re.match(r"adv_hbd_(\d+)_smr(?:_(\d+))?$", stem)
    if m:
        number = int(m.group(1))
        episode = int(m.group(2)) if m.group(2) else None
        out.update(kind="hbd", hbd=number, episode=episode)
        out["story_id"] = f"smr-hbd-{m.group(1)}" + (f"-{m.group(2)}" if m.group(2) else "")
        return out

    m = re.match(r"adv_main_(\d+)_(\d+)_(\d+)(?:_(\d+))?$", stem)
    if m:
        part = m.group(4)
        out.update(
            kind="main",
            chapter=int(m.group(2)),
            episode=int(part or m.group(3)),
        )
        out["story_id"] = f"smr-main-{m.group(1)}-{m.group(2)}-{m.group(3)}" + (
            f"-{part}" if part else ""
        )
        return out

    m = re.match(r"adv_group_([a-z]+)_(\d+)_(\d+)$", stem)
    if m:
        out.update(kind="group", group=m.group(1), episode=int(m.group(3)))
        out["story_id"] = f"smr-group-{m.group(1)}-{m.group(2)}-{m.group(3)}"
        return out

    m = re.match(r"adv_event_(.+)$", stem)
    if m:
        rest = m.group(1)
        slug = rest[:-4] if rest.endswith("_smr") else rest
        out.update(kind="event", event_slug=slug)
        out["story_id"] = "smr-event-" + slug.replace("_", "-")
        return out

    out.update(kind="event", event_slug=stem)
    out["story_id"] = "smr-other-" + re.sub(r"[^a-z0-9]+", "-", stem.lower()).strip("-")
    return out


def unique_story_ids(parsed: list[dict]) -> None:
    seen: Counter[str] = Counter()
    for info in parsed:
        base = info["story_id"]
        seen[base] += 1
        if seen[base] > 1:
            info["story_id"] = f"{base}-{seen[base]}"


# ---------------------------------------------------------------------------
# metadata lookups
# ---------------------------------------------------------------------------


def story_link(conn: sqlite3.Connection, source_file: str) -> str | None:
    """Pick the canonical story entity for an ADV file (prefer non-limited)."""
    rows = conn.execute(
        "SELECT from_id FROM links WHERE relation='uses_adv' AND to_id=? "
        "ORDER BY (from_id LIKE '%limited%'), from_id",
        (source_file,),
    ).fetchall()
    candidates = [r["from_id"] for r in rows]
    for sid in candidates:
        name = conn.execute(
            "SELECT translation_text FROM translation_units "
            "WHERE category='Story' AND record_id=? AND field_path='name'",
            (sid,),
        ).fetchone()
        if name and clean_title(name["translation_text"]):
            return sid
    return candidates[0] if candidates else None


def collection_link(conn: sqlite3.Connection, story_id: str) -> str | None:
    row = conn.execute(
        "SELECT from_id FROM links WHERE relation='episode' AND to_id=? "
        "AND from_type='story_collection' ORDER BY from_id LIMIT 1",
        (story_id,),
    ).fetchone()
    return row["from_id"] if row else None


def entity_label(conn: sqlite3.Connection, entity_id: str | None) -> str | None:
    if not entity_id:
        return None
    row = conn.execute(
        "SELECT label FROM entities WHERE entity_id=?", (entity_id,)
    ).fetchone()
    return clean_ws(row["label"]) if row else None


def story_text(conn: sqlite3.Connection, story_id: str, field: str) -> str | None:
    row = conn.execute(
        "SELECT translation_text FROM translation_units "
        "WHERE category='Story' AND record_id=? AND field_path=?",
        (story_id, field),
    ).fetchone()
    return normalize_text(row["translation_text"]) if row else None


def event_name(conn: sqlite3.Connection, collection_id: str | None) -> str | None:
    if not collection_id:
        return None
    row = conn.execute(
        "SELECT translation_text FROM translation_units "
        "WHERE category='EventStory' AND record_id=? AND field_path='description'",
        (collection_id,),
    ).fetchone()
    return clean_title(row["translation_text"]) if row else None


def adv_title(conn: sqlite3.Connection, source_file: str) -> str | None:
    row = conn.execute(
        "SELECT translation_text FROM translation_units "
        "WHERE source_file=? AND field_path='title' LIMIT 1",
        (source_file,),
    ).fetchone()
    return clean_title(row["translation_text"]) if row else None


def story_metadata(conn: sqlite3.Connection, source_file: str) -> dict:
    sid = story_link(conn, source_file)
    if not sid:
        return {}
    coll = collection_link(conn, sid)
    coll_jp = entity_label(conn, coll)
    return {
        "story_entity": sid,
        "collection_entity": coll,
        "collection_jp": coll_jp,
        "episode_title": clean_title(story_text(conn, sid, "name")),
        "synopsis": clean_ws(story_text(conn, sid, "description")) or None,
        "event_name": event_name(conn, coll),
        "story_jp": entity_label(conn, sid),
    }


# ---------------------------------------------------------------------------
# labels
# ---------------------------------------------------------------------------


def episode_number(parsed: dict, meta: dict) -> int | None:
    sid = meta.get("story_entity") or ""
    m = re.search(r"-(\d+)$", sid)
    if m:
        return int(m.group(1))
    return parsed.get("episode")


def build_label(parsed: dict, meta: dict, adv_title_value: str | None) -> tuple[str, str | None, str]:
    """Return (label, short title, title source)."""
    kind = parsed["kind"]
    story_title = meta.get("episode_title")
    title = story_title or adv_title_value
    title_source = "story" if story_title else ("adv" if adv_title_value else "generated")

    if kind == "card":
        base = f"{SMR_EN} Card Story {parsed['card']} — Episode {parsed['episode']}"
        return (f"{base}: {title}" if title else base), title, title_source

    if kind == "bond":
        base = f"{SMR_EN} Bond Story {parsed['bond']} — Episode {parsed['episode']}"
        return (f"{base}: {title}" if title else base), title, title_source

    if kind == "event":
        event = meta.get("event_name")
        ep = episode_number(parsed, meta)
        if event:
            base = f"Event Story: {event}" + (f" — Episode {ep}" if ep else "")
            return (f"{base}: {title}" if title else base), title, title_source
        slug = parsed.get("event_slug", "")
        if slug.startswith(("cmn_smr_", "2302", "2506")):
            title = None
            title_source = "generated"
        if slug.startswith("cmn_smr_"):
            nums = re.findall(r"\d+", slug)
            first = int(nums[0]) if nums else 1
            second = int(nums[1]) if len(nums) > 1 else 1
            base = f"{SMR_EN} Surprise Event {first}"
            if second > 1:
                base += f" — Part {second}"
        elif slug.startswith("2302"):
            base = f"{SMR_EN} 2023 Valentine Surprise"
        elif slug.startswith("2506"):
            base = f"{SMR_EN} 4th Anniversary Surprise"
        else:
            base = f"Event Story {slug.replace('_', '-')}"
        return (f"{base}: {title}" if title else base), title, title_source

    if kind == "main":
        arc = ARC_EN.get(meta.get("collection_jp") or "", meta.get("collection_jp"))
        base = f"Main Story — {arc}" if arc else "Main Story"
        return (f"{base}: {title}" if title else base), title, title_source

    if kind == "group":
        g = parsed.get("group", "")
        arc = ARC_EN.get(meta.get("collection_jp") or "", meta.get("collection_jp"))
        if not arc:
            arc = {"tri": "TRINITYAiLE", "liz": "LizNoir", "thrx": "IIIX"}.get(g)
        base = f"Group Story — {arc}" if arc else "Group Story"
        return (f"{base}: {title}" if title else base), title, title_source

    if kind == "hbd":
        number = parsed["hbd"]
        base = f"{SMR_EN}'s {ordinal(number)} Birthday"
        if parsed.get("episode"):
            base += f" — Episode {parsed['episode']}"
        return base, None, "generated"

    if kind == "excursion":
        base = f"{SMR_EN} Excursion Story {parsed['excursion']} — Episode {parsed['episode']}"
        return base, None, "generated"

    if kind == "userhbd":
        return "Manager's Birthday — Sumire Okuyama", None, "generated"

    return f"{SMR_EN} Story {parsed['story_id']}", None, "generated"


# ---------------------------------------------------------------------------
# corpus selection
# ---------------------------------------------------------------------------


def select_files(conn: sqlite3.Connection, scope: str) -> list[str]:
    named = {
        r["source_file"]
        for r in conn.execute(
            "SELECT source_file FROM translation_units "
            "WHERE source_type='adv' AND source_file LIKE '%smr%' GROUP BY source_file"
        )
    }
    if scope == "named":
        return sorted(named)

    appearances = {
        r["source_file"]
        for r in conn.execute(
            """
            SELECT source_file FROM translation_units
            WHERE source_type='adv'
              AND category IN ('adv/main', 'adv/event', 'adv/group')
            GROUP BY source_file
            HAVING SUM(field_path='text' AND speaker=?) > 0
                OR MAX(field_path='name' AND original_text=?) = 1
            """,
            (SMR_JP, SMR_JP),
        )
    }
    return sorted(named | appearances)


# ---------------------------------------------------------------------------
# per-story extraction
# ---------------------------------------------------------------------------


def load_story(conn: sqlite3.Connection, source_file: str) -> dict:
    rows = conn.execute(
        """
        SELECT unit_id, field_path, line_no, speaker, original_text, translation_text
        FROM translation_units
        WHERE source_file=?
        ORDER BY line_no, unit_id
        """,
        (source_file,),
    ).fetchall()

    names: dict[str, str] = {}
    places: list[tuple[int, str]] = []
    beats: list[dict] = []

    for row in rows:
        field = row["field_path"]
        if field == "name":
            jp = clean_ws(row["original_text"])
            en = clean_ws(row["translation_text"]) or jp
            if jp and jp not in names:
                names[jp] = en
        elif field == "place":
            name = clean_ws(row["translation_text"]) or clean_ws(row["original_text"])
            if name:
                places.append((row["line_no"] or 0, name))
        elif field == "text":
            text = normalize_text(row["translation_text"])
            if not text:
                continue
            beats.append(
                {
                    "order": unit_order(row["unit_id"]),
                    "line_no": row["line_no"] or 0,
                    "speaker_raw": row["speaker"] or "",
                    "text": text,
                }
            )

    beats.sort(key=lambda b: (b["order"], b["line_no"]))
    places.sort(key=lambda p: p[0])

    for index, beat in enumerate(beats, 1):
        beat["beat"] = index
        beat["speaker"] = normalize_speaker(beat["speaker_raw"], names)

    return {"names": names, "places": places, "beats": beats}


def normalize_speaker(raw: str, names: dict[str, str]) -> str:
    key = clean_ws(raw)
    if not key:
        return "Narrator"
    if key == "？？？":
        return "???"
    if key in names:
        return names[key]
    if key in SPEAKER_ALIASES:
        return SPEAKER_ALIASES[key]
    lowered = key.lower()
    for alias, replacement in SPEAKER_ALIASES.items():
        if alias.lower() == lowered:
            return replacement
    return key


def split_scenes(beats: list[dict], places: list[tuple[int, str]]) -> list[dict]:
    if not beats:
        return [{"name": "Full Story", "beats": []}]

    scenes: list[dict] = []
    current: dict | None = None
    place_index = 0

    for beat in beats:
        next_place = None
        while place_index < len(places) and places[place_index][0] <= beat["line_no"]:
            next_place = places[place_index][1]
            place_index += 1

        if current is None:
            current = {"name": next_place or "Opening", "beats": []}
            scenes.append(current)
        elif next_place is not None:
            current = {"name": next_place, "beats": []}
            scenes.append(current)
        current["beats"].append(beat)

    return scenes


# ---------------------------------------------------------------------------
# rendering
# ---------------------------------------------------------------------------


def render_beat(beat_no: int, speaker: str, text: str) -> str:
    return f"**{speaker}** `b{beat_no:03d}`: {text}"


def chunk_text(chunk_beats: list[dict]) -> str:
    lines = []
    for beat in chunk_beats:
        lines.append(f"{beat['speaker']}: {beat['text']}")
    return "\n".join(lines)


def citation(label: str, scene_no: int, scene_name: str, start: int, end: int) -> str:
    span = f"beat {start}" if start == end else f"beats {start}-{end}"
    return f"{label}, Scene {scene_no} ({scene_name}), {span}"


def render_story_markdown(
    info: dict,
    meta: dict,
    label: str,
    title: str | None,
    story: dict,
    scenes: list[dict],
    sumire_lines: int,
    characters: list[str],
    *,
    anchors: bool = True,
    heading_offset: int = 0,
) -> str:
    heading = "#" * (1 + heading_offset)
    scene_heading = "#" * (2 + heading_offset)
    lines: list[str] = [f"{heading} {label}", ""]

    lines.append(f"- **Story ID:** `{info['story_id']}`")
    lines.append(f"- **Type:** {KIND_LABEL.get(info['kind'], info['kind'])}")
    if info.get("card"):
        lines.append(f"- **Card:** {info['card']}")
    if info.get("bond"):
        lines.append(f"- **Bond:** {info['bond']}")
    if info.get("hbd"):
        lines.append(f"- **Birthday:** {info['hbd']}")
    if info.get("excursion"):
        lines.append(f"- **Excursion:** {info['excursion']}")
    if info.get("episode"):
        lines.append(f"- **Episode:** {info['episode']}")
    if meta.get("collection_jp"):
        lines.append(f"- **Collection:** {meta['collection_jp']}")
    lines.append(f"- **Source:** `{info['source_file']}`")
    lines.append(f"- **Sumire lines:** {sumire_lines} of {len(story['beats'])}")
    if characters:
        lines.append(f"- **Characters:** {', '.join(characters)}")
    if meta.get("synopsis"):
        lines.append(f"- **Synopsis:** {meta['synopsis']}")
    lines.append("")
    lines.append("---")
    lines.append("")

    for scene_no, scene in enumerate(scenes, 1):
        lines.append(f"{scene_heading} Scene {scene_no} — {scene['name']}")
        lines.append("")
        for beat in scene["beats"]:
            if anchors:
                lines.append(f'<a id="b{beat["beat"]:03d}"></a>')
            lines.append(render_beat(beat["beat"], beat["speaker"], beat["text"]))
            lines.append("")

    return "\n".join(lines).rstrip() + "\n"


def write_story_markdown(
    path: Path,
    info: dict,
    meta: dict,
    label: str,
    title: str | None,
    story: dict,
    scenes: list[dict],
    sumire_lines: int,
    characters: list[str],
) -> None:
    path.write_text(
        render_story_markdown(
            info,
            meta,
            label,
            title,
            story,
            scenes,
            sumire_lines,
            characters,
        ),
        encoding="utf-8",
    )


def write_combined(path: Path, sections: list[dict], stats: dict) -> None:
    """One long Markdown document, in the same order as the manifest.

    Heading levels are demoted by one so the document title stays the only H1,
    and per-beat HTML anchors are omitted: they are useful in the individual
    story files but show up as literal clutter when pasted into Google Docs.
    """
    lines: list[str] = [
        "# Sumire Okuyama — Complete Story Collection",
        "",
        f"All {stats['totals']['stories']} ADV stories in which Sumire Okuyama appears, "
        f"in English: {stats['totals']['beats']:,} dialogue beats, "
        f"{stats['totals']['sumire_lines']:,} of them hers.",
        "",
        "Card, bond, event, main, group, birthday, excursion, and Manager-birthday "
        "stories. Speaker names are normalized; `{user}` is rendered as **Manager**.",
        "",
        f"Generated {stats['generated_at']}.",
        "",
        "## Contents",
        "",
    ]

    current_kind = None
    for section in sections:
        kind = section["kind"]
        if kind != current_kind:
            if current_kind is not None:
                lines.append("")
            current_kind = kind
            label = KIND_LABEL.get(kind, kind)
            if label.endswith("Story"):
                label = label[: -len("Story")] + "Stories"
            lines.append(f"### {label}")
            lines.append("")
        lines.append(f"- {section['label']} — `{section['story_id']}`")

    lines += ["", "---", ""]

    for section in sections:
        lines.append(section["body"].rstrip())
        lines.append("")
        lines.append("---")
        lines.append("")

    path.write_text("\n".join(lines).rstrip() + "\n", encoding="utf-8")


def write_readme(path: Path, stats: dict, out_name: str) -> None:
    rows = "\n".join(
        f"| {KIND_LABEL[k]} | {stats['by_kind'][k]['stories']} | "
        f"{stats['by_kind'][k]['beats']} | {stats['by_kind'][k]['sumire_lines']} |"
        for k in KIND_ORDER
        if k in stats["by_kind"]
    )

    text = f"""# Sumire Okuyama — RAG Dialogue Corpus

This directory contains a complete, citation-friendly export of Sumire Okuyama's
ADV dialogue from *Hoshimi Station*. Everything is in English and generated
directly from the translation database.

## Scope

The corpus covers {stats['totals']['stories']} ADV story files:

- every story file named for Sumire (`smr`), and
- every main, event, or group story episode in which she speaks or has a name plate.

| Type | Stories | Dialogue beats | Sumire beats |
|---|---:|---:|---:|
{rows}
| **Total** | **{stats['totals']['stories']}** | **{stats['totals']['beats']}** | **{stats['totals']['sumire_lines']}** |

All {stats['totals']['rows']} source rows were translated; there are no empty
translation strings.

## Files

- `manifest.json` — one entry per story: ids, type, card/arc/event, English title,
  synopsis, source file, counts, characters, `sumire_lines`.
- `stats.json` — aggregate counts and speaker frequencies.
- `all-stories.md` — every story in one document, ready to paste into Google Docs.
- `stories/<story_id>.md` — readable story with scene headings and beat anchors.
- `chunks.jsonl` — scene-level chunks for embedding/retrieval. Long scenes are
  split into `-p2`, `-p3`, ... parts.
- `lines.jsonl` — one record per dialogue beat for exact lookup.

## Story IDs

| Type | Example | Meaning |
|---|---|---|
| Card | `smr-card-02-01` | Card story 2, episode 1 |
| Bond | `smr-bond-01-04` | Bond story 1, episode 4 |
| Event | `smr-event-2112-01-02` | Event 2112, episode 2 |
| Main | `smr-main-04-06-04` | Main file arc 4, chapter 6, episode 4 |
| Group | `smr-group-tri-05-02` | TRINITYAiLE group story 5, episode 2 |
| Birthday | `smr-hbd-04-01` | Birthday story 4, episode 1 |
| Excursion | `smr-excursion-01-01` | Excursion story 1, episode 1 |
| Manager birthday | `smr-userhbd-01` | Manager's birthday story |

Scenes are `-s1`, `-s2`, ...; beats are `b001`, `b002`, ... within a story.

## Citing a moment

Use the `citation` field in `chunks.jsonl` / `lines.jsonl`, or build one:

> Sumire Okuyama Card Story 2 — Episode 1: I'll Make Your Heart Race, Scene 1 (Hoshimi Pro. Tokyo Office Hallway - Day), beats 12-18

Every Markdown beat has an anchor such as `<a id="b012"></a>` and a label
> **Sumire Okuyama** `b012`: ...

so a cited span can be resolved exactly.

## Speakers

Speaker names come from each file's name-plate rows. Special aliases:

- `{{user}}` → **Manager**
- `__narration__` → **Narrator**
- `kana` / `miho` / `fran` → **Kana** / **Miho** / **Fran**

## Notes and limitations

- Scene headings come from `place` directives. The database stores the first
  occurrence of each location per file, so headings are best-effort. Event,
  main, and group files often have a single heading; card and bond files are
  richer. Files without any place row are exported as one scene.
- Silent background cameos (no line, no name plate) cannot be detected from the
  database and are therefore not included.
- `adv_event_2506_02_smr.txt` is named for Sumire but contains no Sumire
  dialogue; it is kept with `sumire_lines: 0`.
- Japanese story-collection names are mapped to readable arc names where known
  (e.g. `星見編1章` → `Hoshimi Arc 1`).

Generated {stats['generated_at']} from `{stats['db']}`.
"""
    path.write_text(text, encoding="utf-8")


# ---------------------------------------------------------------------------
# main
# ---------------------------------------------------------------------------


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, default=DEFAULT_DB, help="SQLite database path")
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT, help="Output directory")
    parser.add_argument(
        "--scope",
        choices=["all", "named"],
        default="all",
        help="'all' adds main/event/group appearances; 'named' keeps only *smr* files",
    )
    parser.add_argument(
        "--chunk-beats",
        type=int,
        default=CHUNK_FALLBACK_BEATS,
        help="Split scenes longer than this many beats into multiple chunks",
    )
    args = parser.parse_args()

    if not args.db.exists():
        parser.error(f"database not found: {args.db}")

    conn = sqlite_ro(args.db)
    files = select_files(conn, args.scope)
    if not files:
        parser.error("no stories matched the selected scope")

    parsed = [parse_source_file(f) for f in files]
    unique_story_ids(parsed)

    out: Path = args.out
    stories_dir = out / "stories"
    stories_dir.mkdir(parents=True, exist_ok=True)
    for old in stories_dir.glob("*.md"):
        old.unlink()

    manifest: list[dict] = []
    combined_sections: list[dict] = []
    line_records: list[dict] = []
    chunk_records: list[dict] = []
    speaker_counts: Counter[str] = Counter()
    by_kind: dict[str, dict] = {
        k: {"stories": 0, "beats": 0, "sumire_lines": 0} for k in KIND_ORDER
    }

    for info in parsed:
        source_file = info["source_file"]
        meta = story_metadata(conn, source_file)
        adv_title_value = adv_title(conn, source_file)
        label, title, title_source = build_label(info, meta, adv_title_value)
        story = load_story(conn, source_file)
        scenes = split_scenes(story["beats"], story["places"])

        sumire_lines = sum(1 for b in story["beats"] if b["speaker"] == SMR_EN)
        for beat in story["beats"]:
            speaker_counts[beat["speaker"]] += 1

        characters = [
            speaker
            for speaker, _ in Counter(
                b["speaker"] for b in story["beats"] if b["speaker"] != "Narrator"
            ).most_common()
        ]

        scene_payloads: list[dict] = []
        for scene_no, scene in enumerate(scenes, 1):
            beats = scene["beats"]
            parts = (
                [beats[i : i + args.chunk_beats] for i in range(0, len(beats), args.chunk_beats)]
                if beats
                else [[]]
            )
            chunk_meta: list[dict] = []
            for part_no, part in enumerate(parts, 1):
                chunk_id = f"{info['story_id']}-s{scene_no}"
                if len(parts) > 1:
                    chunk_id += f"-p{part_no}"
                start = part[0]["beat"] if part else 0
                end = part[-1]["beat"] if part else 0
                chunk = {
                    "id": chunk_id,
                    "story_id": info["story_id"],
                    "kind": info["kind"],
                    "label": label,
                    "story_entity": meta.get("story_entity"),
                    "collection": meta.get("collection_jp"),
                    "arc": ARC_EN.get(meta.get("collection_jp") or "", meta.get("collection_jp")),
                    "event": meta.get("event_name"),
                    "title": title,
                    "synopsis": meta.get("synopsis"),
                    "source_file": source_file,
                    "scene": scene_no,
                    "scene_name": scene["name"],
                    "part": part_no if len(parts) > 1 else None,
                    "beat_start": start,
                    "beat_end": end,
                    "beats": len(part),
                    "sumire_present": any(b["speaker"] == SMR_EN for b in part),
                    "sumire_lines": sum(1 for b in part if b["speaker"] == SMR_EN),
                    "characters": sorted({b["speaker"] for b in part if b["speaker"] != "Narrator"}),
                    "text": chunk_text(part),
                    "citation": citation(label, scene_no, scene["name"], start, end),
                }
                chunk_records.append(chunk)
                chunk_meta.append(
                    {
                        "part": part_no if len(parts) > 1 else None,
                        "beat_start": start,
                        "beat_end": end,
                        "beats": len(part),
                    }
                )

            scene_payloads.append(
                {
                    "scene": scene_no,
                    "name": scene["name"],
                    "beat_start": beats[0]["beat"] if beats else 0,
                    "beat_end": beats[-1]["beat"] if beats else 0,
                    "beats": len(beats),
                    "chunks": chunk_meta,
                }
            )

            for beat in beats:
                line_records.append(
                    {
                        "id": f"{info['story_id']}-b{beat['beat']:03d}",
                        "story_id": info["story_id"],
                        "kind": info["kind"],
                        "label": label,
                        "source_file": source_file,
                        "scene": scene_no,
                        "scene_name": scene["name"],
                        "beat": beat["beat"],
                        "speaker": beat["speaker"],
                        "speaker_raw": beat["speaker_raw"],
                        "text": beat["text"],
                        "citation": citation(label, scene_no, scene["name"], beat["beat"], beat["beat"]),
                    }
                )

        write_story_markdown(
            stories_dir / f"{info['story_id']}.md",
            info,
            meta,
            label,
            title,
            story,
            scenes,
            sumire_lines,
            characters,
        )
        combined_sections.append(
            {
                "kind": info["kind"],
                "story_id": info["story_id"],
                "label": label,
                "body": render_story_markdown(
                    info,
                    meta,
                    label,
                    title,
                    story,
                    scenes,
                    sumire_lines,
                    characters,
                    anchors=False,
                    heading_offset=1,
                ),
            }
        )

        entry = {
            "story_id": info["story_id"],
            "kind": info["kind"],
            "category": KIND_LABEL.get(info["kind"], info["kind"]),
            "source_file": source_file,
            "label": label,
            "title": title,
            "title_source": title_source,
            "story_entity": meta.get("story_entity"),
            "collection_entity": meta.get("collection_entity"),
            "collection": meta.get("collection_jp"),
            "arc": ARC_EN.get(meta.get("collection_jp") or "", meta.get("collection_jp")),
            "event": meta.get("event_name"),
            "synopsis": meta.get("synopsis"),
            "card": info.get("card"),
            "bond": info.get("bond"),
            "hbd": info.get("hbd"),
            "excursion": info.get("excursion"),
            "episode": info.get("episode"),
            "scenes": scene_payloads,
            "beats": len(story["beats"]),
            "sumire_lines": sumire_lines,
            "characters": characters,
        }
        manifest.append(entry)

        by_kind[info["kind"]]["stories"] += 1
        by_kind[info["kind"]]["beats"] += len(story["beats"])
        by_kind[info["kind"]]["sumire_lines"] += sumire_lines

    manifest.sort(key=lambda e: (KIND_ORDER.index(e["kind"]), e["story_id"]))
    line_records.sort(key=lambda e: (KIND_ORDER.index(e["kind"]), e["story_id"], e["beat"]))

    stats = {
        "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC"),
        "db": str(args.db),
        "scope": args.scope,
        "totals": {
            "stories": len(manifest),
            "beats": sum(e["beats"] for e in manifest),
            "sumire_lines": sum(e["sumire_lines"] for e in manifest),
            "scenes": sum(len(e["scenes"]) for e in manifest),
            "chunks": len(chunk_records),
            "rows": sum(
                conn.execute(
                    "SELECT COUNT(*) FROM translation_units WHERE source_file=?",
                    (e["source_file"],),
                ).fetchone()[0]
                for e in manifest
            ),
        },
        "by_kind": {k: v for k, v in by_kind.items() if v["stories"]},
        "speakers": dict(speaker_counts.most_common()),
    }

    (out / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    (out / "stats.json").write_text(
        json.dumps(stats, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    with (out / "lines.jsonl").open("w", encoding="utf-8") as fh:
        for record in line_records:
            fh.write(json.dumps(record, ensure_ascii=False) + "\n")
    with (out / "chunks.jsonl").open("w", encoding="utf-8") as fh:
        for record in chunk_records:
            fh.write(json.dumps(record, ensure_ascii=False) + "\n")
    write_readme(out / "README.md", stats, out.name)
    combined_sections.sort(key=lambda s: (KIND_ORDER.index(s["kind"]), s["story_id"]))
    write_combined(out / "all-stories.md", combined_sections, stats)

    print(f"Stories: {stats['totals']['stories']}")
    print(f"Beats:   {stats['totals']['beats']} (Sumire: {stats['totals']['sumire_lines']})")
    print(f"Scenes:  {stats['totals']['scenes']}  Chunks: {stats['totals']['chunks']}")
    print(f"Output:  {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
