#!/usr/bin/env python3
"""Incrementally import phone-call transcript segments into a live DB.

Adds units that are missing, refreshes speaker/original_text/context_json on
existing ones, and fills empty translations from ``transcripts/phone_en``.
Non-empty translations (human work) are never overwritten.

Usage:
    python3 scripts/import_transcripts.py [--db data/hoshimi.sqlite3] [--dry-run]
                                          [--in-dir DIR] [--en-dir DIR]
"""

from __future__ import annotations

import argparse
import sqlite3
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from import_db import DB_PATH, ROOT, import_transcripts  # noqa: E402


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Incrementally import phone-call transcript units into the translation DB."
    )
    parser.add_argument("--db", type=Path, default=DB_PATH, help="SQLite database path")
    parser.add_argument("--dry-run", action="store_true", help="run in a transaction and roll it back")
    parser.add_argument("--in-dir", type=Path, default=None, help="transcript directory (default transcripts/phone)")
    parser.add_argument("--en-dir", type=Path, default=None, help="translation directory (default transcripts/phone_en)")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if not args.db.is_file():
        print(f"error: database not found: {args.db}", file=sys.stderr)
        return 1
    in_dir = args.in_dir if args.in_dir is not None else ROOT / "transcripts" / "phone"
    if not in_dir.is_dir():
        print(f"error: transcript directory not found: {in_dir}", file=sys.stderr)
        return 1

    conn = sqlite3.connect(args.db)
    try:
        stats = import_transcripts(
            conn,
            ROOT,
            only_missing=True,
            in_dir=args.in_dir,
            en_dir=args.en_dir,
        )
        if args.dry_run:
            conn.rollback()
        else:
            conn.commit()
    finally:
        conn.close()

    print(f"db={args.db}")
    print(
        f"inserted={stats['inserted']} updated={stats['updated']} "
        f"translations_filled={stats['translations_filled']} skipped={stats['skipped']}"
    )
    if args.dry_run:
        print("dry run: transaction rolled back")
    for warning in stats["warnings"]:
        print(f"warning: {warning}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
