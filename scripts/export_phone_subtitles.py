#!/usr/bin/env python3
"""Export phone-call subtitles from the translation DB into phoneSubtitles.json.

The shipped file is a JSON object mapping audio clip names
(``sud_vo_phone_<telephone_id>``) to lists of subtitle lines
(``{"line": int, "time": number, "text": str}``). The reference file holds the
human translations, so it wins: a reference clip is kept unchanged unless the
call is complete and every line is human-reviewed in the DB. Complete calls the
reference does not have yet are appended (AI drafts are allowed there), sorted
by clip name. Incomplete calls are skipped.

Subtitle text uses the literal two characters backslash + n for a line break,
and U+201A instead of a comma, matching the shipped file.

Usage:
    python3 scripts/export_phone_subtitles.py --db data/hoshimi.sqlite3 \\
        --reference local-files/phoneSubtitles.json --out local-files/phoneSubtitles.json
"""
from __future__ import annotations

import argparse
import json
import re
import sqlite3
import sys
from pathlib import Path
from typing import Any

MAX_WIDTH = 32
STAT_KEYS = ("kept", "added", "replaced", "incomplete_skipped", "reference_only", "total")
JAPANESE_RE = re.compile(r"[\u3040-\u30ff\u4e00-\u9fff]")


def parse_context(context_json: Any) -> dict[str, Any]:
    """Decode a row's context_json, tolerating NULL/garbage/JSON non-objects."""
    if not isinstance(context_json, str):
        return {}
    try:
        value = json.loads(context_json)
    except ValueError:
        return {}
    return value if isinstance(value, dict) else {}


def clip_name(scope_id: Any, context: dict[str, Any]) -> str:
    clip = context.get("audio_clip")
    if isinstance(clip, str) and clip:
        return clip
    return "sud_vo_phone_" + str(scope_id or "")


def start_time(context: dict[str, Any]) -> float:
    value = context.get("start")
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 0.0
    return float(value)


def format_text(text: str) -> str:
    """Wrap one subtitle to MAX_WIDTH columns per row, joining rows with ``\\n``.

    Real newlines in the translation are forced breaks. Within a part,
    whitespace is collapsed, commas become U+201A, and words are packed
    greedily; a word longer than MAX_WIDTH is never split.
    """
    rows: list[str] = []
    for part in text.split("\n"):
        part = re.sub(r"\s+", " ", part).strip().replace(",", "\u201a")
        if not part:
            continue
        current = ""
        for word in part.split(" "):
            if not current:
                current = word
            elif len(current) + 1 + len(word) <= MAX_WIDTH:
                current += " " + word
            else:
                rows.append(current)
                current = word
        if current:
            rows.append(current)
    return "\\n".join(rows)


def subtitle_line(line_no: Any, start: float, text: str) -> dict[str, Any]:
    seconds: float | int = round(start, 1)
    if seconds == int(seconds):
        seconds = int(seconds)
    return {"line": line_no, "time": seconds, "text": format_text(text)}


def build(conn: sqlite3.Connection, reference: dict) -> tuple[dict, dict, set]:
    """Merge DB phone transcripts into the shipped reference.

    Returns (merged, stats, replaced_keys). Reference key order is preserved;
    new clips follow it sorted by key. A reference clip is replaced only when
    its call is complete (every line translated) and human-reviewed (every line
    translated/reviewed by a non-"[ai] " translator). ``kept`` counts reference
    clips kept unchanged (including reference-only ones), ``reference_only``
    counts those with no DB rows at all.
    """
    stats = {key: 0 for key in STAT_KEYS}
    calls: dict[str, list[tuple[Any, Any, Any, Any, float]]] = {}
    rows = conn.execute(
        """
        SELECT scope_id, line_no, translation_text, status, translator_name, context_json
        FROM translation_units
        WHERE source_type = 'transcript'
        ORDER BY scope_id, line_no
        """
    ).fetchall()
    for scope_id, line_no, translation, status, translator, context_json in rows:
        context = parse_context(context_json)
        calls.setdefault(clip_name(scope_id, context), []).append(
            (line_no, translation, status, translator, start_time(context))
        )

    merged = dict(reference)
    replaced: set[str] = set()
    added: dict[str, list[dict[str, Any]]] = {}

    for clip, entries in calls.items():
        entries.sort(key=lambda entry: (entry[0] is None, entry[0] if entry[0] is not None else 0))
        if not all(isinstance(entry[1], str) and entry[1].strip() for entry in entries):
            stats["incomplete_skipped"] += 1
            continue
        human = all(
            entry[2] in ("translated", "reviewed") and not str(entry[3] or "").startswith("[ai]")
            for entry in entries
        )
        lines = [subtitle_line(line_no, start, text) for line_no, text, _status, _translator, start in entries]
        if clip in reference:
            if human:
                merged[clip] = lines
                replaced.add(clip)
                stats["replaced"] += 1
        else:
            added[clip] = lines

    for clip in sorted(added):
        merged[clip] = added[clip]
        stats["added"] += 1

    stats["kept"] = len(reference) - len(replaced)
    stats["reference_only"] = sum(1 for clip in reference if clip not in calls)
    stats["total"] = len(merged)
    return merged, stats, replaced


def verify(reference: dict, merged: dict, replaced: set) -> list[str]:
    """Report holes and bad subtitle text in new/replaced clips; empty list means the merge is safe."""
    problems: list[str] = []
    for key, value in reference.items():
        if key not in merged:
            problems.append(f"missing reference clip: {key}")
        elif merged[key] != value and key not in replaced:
            problems.append(f"reference clip changed without replacement: {key}")
    for key, lines in merged.items():
        if key in reference and key not in replaced:
            continue  # untouched shipped entries are checked for equality above, not re-linted
        if not isinstance(lines, list):
            problems.append(f"{key}: value is not a list")
            continue
        for index, line in enumerate(lines):
            where = f"{key}[{index}]"
            if not isinstance(line, dict):
                problems.append(f"{where}: line is not an object")
                continue
            text = line.get("text")
            if not isinstance(text, str) or not text.strip():
                problems.append(f"{where}: empty text")
                continue
            if "\n" in text:
                problems.append(f"{where}: text contains a real newline")
            if JAPANESE_RE.search(text):
                problems.append(f"{where}: text contains Japanese")
    return problems


def dump(data: dict) -> str:
    return json.dumps(data, ensure_ascii=False, indent=4) + "\n"


def stats_line(stats: dict) -> str:
    return "phone subtitles: " + " ".join(f"{key}={stats[key]}" for key in STAT_KEYS)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Export phone-call subtitles from the translation DB.")
    parser.add_argument("--db", type=Path, required=True, help="SQLite database path (opened read-only)")
    parser.add_argument("--reference", type=Path, required=True, help="shipped phoneSubtitles.json")
    parser.add_argument("--out", type=Path, required=True, help="output path (may equal --reference)")
    args = parser.parse_args(argv)

    reference = json.loads(args.reference.read_text(encoding="utf-8"))
    if not isinstance(reference, dict):
        print(f"{args.reference}: expected a JSON object", file=sys.stderr)
        return 2
    conn = sqlite3.connect(f"file:{args.db}?mode=ro", uri=True)
    try:
        merged, stats, replaced = build(conn, reference)
    finally:
        conn.close()

    problems = verify(reference, merged, replaced)
    if problems:
        for problem in problems:
            print(problem, file=sys.stderr)
        return 3
    args.out.write_text(dump(merged), encoding="utf-8")
    print(stats_line(stats))
    return 0


if __name__ == "__main__":
    sys.exit(main())
