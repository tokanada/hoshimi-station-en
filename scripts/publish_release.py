#!/usr/bin/env python3
"""Export the translation DB and publish it to the public data repo.

  publish_release.py [--mirror DIR] [--push] [--no-phone]

Without --push: exports, updates the mirror working tree, prints the diff summary, and
leaves everything uncommitted for inspection (use `git -C DIR checkout . && git clean -fd`
to discard). With --push: bumps version.txt, commits "Release <VER>" and pushes to origin.
release.yml in the data repo then builds the GitHub release.

The DB is the source of truth. Only the DB-exported parts of the mirror are replaced
(local-files/masterTrans, localization.json, resource/adv, and phoneSubtitles.json
unless --no-phone); other shipped files (genericTrans, resource/img) are left untouched.
The mirror's own files serve as format reference so unchanged files stay byte-identical.

Env: PUBLISH_MIRROR (default ~/ipr-translation-data-en-public),
     PUBLISH_REQUIRE_REVIEW=1 refuses to publish while ai_suggestions are pending acceptance.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DB = ROOT / "data" / "hoshimi.sqlite3"
PARTS = ["masterTrans", "localization.json", "resource/adv"]


def run(*a: str, cwd: Path | None = None, check: bool = True) -> subprocess.CompletedProcess:
    r = subprocess.run(list(a), cwd=cwd, capture_output=True, text=True)
    if check and r.returncode:
        sys.stderr.write(f"command failed ({r.returncode}): {' '.join(a)}\n{r.stdout[-2000:]}\n{r.stderr[-4000:]}\n")
        raise SystemExit(1)
    return r


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--db", type=Path, default=DB)
    ap.add_argument("--mirror", type=Path, default=Path(os.environ.get("PUBLISH_MIRROR", "~/ipr-translation-data-en-public")).expanduser())
    ap.add_argument("--push", action="store_true")
    ap.add_argument("--include-new", action="store_true", default=os.environ.get("PUBLISH_INCLUDE_NEW") == "1",
                    help="also ship masterTrans keys that are not in the shipped files yet (env PUBLISH_INCLUDE_NEW=1)")
    ap.add_argument("--no-phone", action="store_true", help="leave phoneSubtitles.json untouched")
    args = ap.parse_args()
    mirror: Path = args.mirror
    if not (mirror / ".git").exists():
        print(f"mirror {mirror} is not a git checkout", file=sys.stderr)
        return 2
    if run("git", "status", "--porcelain", cwd=mirror).stdout.strip():
        print("mirror has uncommitted changes; clean it first", file=sys.stderr)
        return 2
    run("git", "pull", "--ff-only", cwd=mirror)

    if os.environ.get("PUBLISH_REQUIRE_REVIEW") == "1":
        conn = sqlite3.connect(f"file:{args.db}?mode=ro", uri=True)
        pending = conn.execute("SELECT COUNT(*) FROM ai_suggestions WHERE accepted_at IS NULL").fetchone()[0]
        conn.close()
        if pending:
            print(f"review required: {pending} AI suggestions not yet accepted", file=sys.stderr)
            return 3

    ref = mirror / "local-files"
    with tempfile.TemporaryDirectory(prefix="hoshimi-export-") as tmp:
        out = Path(tmp) / "out"
        r = run(sys.executable, str(ROOT / "scripts" / "export_output.py"), "--db", str(args.db), "--out", str(out),
                "--overwrite", "--format-reference", str(ref / "masterTrans"),
                *([] if args.include_new else ["--shipped-keys-only"]),
                "--adv-reference", str(ref / "resource" / "adv"))
        print(r.stdout.strip().splitlines()[-1])
        for part in PARTS:
            src, dst = out / "local-files" / part, ref / part
            if not src.exists():
                print(f"export missing {part}; aborting", file=sys.stderr)
                run("git", "checkout", ".", cwd=mirror)
                return 4
            if src.is_dir():
                keep = [f for f in dst.rglob(".gitkeep")]
                shutil.rmtree(dst, ignore_errors=True)
                shutil.copytree(src, dst)
                for f in keep:
                    f.touch()
            else:
                shutil.copy2(src, dst)

    phone_path = ref / "phoneSubtitles.json"
    if not args.no_phone and phone_path.exists():
        sys.path.insert(0, str(ROOT / "scripts"))
        import export_phone_subtitles

        phone_text = phone_path.read_text(encoding="utf-8")
        reference = json.loads(phone_text)
        conn = sqlite3.connect(f"file:{args.db}?mode=ro", uri=True)
        try:
            merged, stats, replaced = export_phone_subtitles.build(conn, reference)
        finally:
            conn.close()
        problems = export_phone_subtitles.verify(reference, merged, replaced)
        if problems:
            for problem in problems:
                print(problem, file=sys.stderr)
            run("git", "checkout", ".", cwd=mirror)
            run("git", "clean", "-fd", cwd=mirror)
            return 5
        phone_new = export_phone_subtitles.dump(merged)
        if phone_new != phone_text:
            phone_path.write_text(phone_new, encoding="utf-8")
        print(export_phone_subtitles.stats_line(stats))

    stat = run("git", "diff", "--stat", cwd=mirror).stdout.strip().splitlines()
    status = run("git", "status", "--porcelain", cwd=mirror).stdout.strip()
    if not status:
        print("no changes to publish")
        return 0
    print("\n".join(stat[-1:] or [f"{len(status.splitlines())} files changed"]))
    if not args.push:
        # the mirror was clean on entry, so restoring it keeps a later --push from tripping the dirty guard
        run("git", "checkout", ".", cwd=mirror)
        run("git", "clean", "-fd", cwd=mirror)
        print("dry run: nothing committed, mirror restored to clean")
        return 0
    ver = datetime.now().strftime("%Y%m%d_%H%M%S")
    (mirror / "version.txt").write_text(ver + "\n")
    run("git", "add", "-A", cwd=mirror)
    run("git", "commit", "-m", f"Release {ver}", cwd=mirror)
    run("git", "push", "origin", "HEAD", cwd=mirror)
    print(f"published {ver}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
