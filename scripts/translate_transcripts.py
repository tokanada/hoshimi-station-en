#!/usr/bin/env python3
"""Machine-translate Japanese phone-call transcripts to English with Gemini.

Reads transcripts/phone/*.json, asks Gemini (OpenAI-compatible endpoint) for a
line-by-line English translation, validates the answer and writes
transcripts/phone_en/<same filename>.json. Resumable, rate-limited and safe to
re-run.

Usage:
    python3 scripts/translate_transcripts.py [options]
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.request
from collections import deque
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

API_URL = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
REQUEST_TIMEOUT = 300
MAX_ATTEMPTS = 4
BACKOFF_SECONDS = (5, 15, 45)

# Hiragana, katakana and CJK ideographs (U+3040-U+30FF, U+3400-U+9FFF).
JAPANESE_RE = re.compile(r"[\u3040-\u30ff\u3400-\u9fff]")
FENCE_RE = re.compile(r"^```(?:json)?\s*\n?(.*?)\n?```\s*$", re.DOTALL)

# These idols are always written lowercase in English (docs/GLOSSARY.md).
LOWERCASE_DISPLAY_NAMES = {"fran", "kana", "miho"}

PHONE_CALL_TASK = """PHONE CALL TASK

These are subtitles for a voiced phone call: one idol is talking to her manager (the player). The manager's replies are not voiced, so some lines are reactions to things he said off-screen; keep those reactions as they are (e.g. 「ん？鍛えてない？」 -> "Hm? You don't work out?").

- Translate each line separately and keep the one-to-one line mapping: never merge, split, drop or reorder lines.
- Read the whole call first so pronouns, tone and references stay consistent across lines.
- A line may be a fragment that continues on the next line; keep it a fragment so the subtitles flow.
- Keep the speaker's voice consistent with the Character voices section above.
- Address the player the way the source does: マネージャー(さん) -> "Manager".
- The transcripts have no 「」 brackets; when she quotes speech, a name or a title, use double quotes `"` (single quotes only for a quote nested inside one).
- Lines marked check_audio may contain speech-recognition errors; translate the most plausible meaning.
- Output ONLY JSON: {"lines":[{"line":<int>,"en":"<English>"}]}. No Japanese characters may remain; romanize proper nouns per the glossary."""


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


# ---------------------------------------------------------------------------
# .env loading
# ---------------------------------------------------------------------------


def load_dotenv(path: Path) -> None:
    """Load KEY=value lines into os.environ without overriding existing vars."""
    try:
        raw = path.read_text(encoding="utf-8")
    except OSError:
        return
    for line in raw.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[len("export ") :].lstrip()
        if "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        if key:
            os.environ.setdefault(key, value)


def mock_enabled() -> bool:
    value = os.environ.get("TRANSLATE_MOCK", "").strip().lower()
    return value not in ("", "0", "false", "no")


# ---------------------------------------------------------------------------
# Metadata (SQLite, read-only)
# ---------------------------------------------------------------------------


def display_speaker(label: str, subtitle: str) -> tuple[str, str]:
    """Return (JP name, EN display name) with the glossary casing rules."""
    jp = label.strip()
    en = subtitle.strip()
    if not en and jp and not JAPANESE_RE.search(jp):
        en = jp
    if en:
        lowered = en.lower()
        en = lowered if lowered in LOWERCASE_DISPLAY_NAMES else en.title()
    return jp, en


class Metadata:
    """Speaker and call-title lookups; degrades gracefully if the DB is unusable."""

    def __init__(self, db_path: Path) -> None:
        self.conn: sqlite3.Connection | None = None
        self._warned: set[str] = set()
        self._lock = threading.Lock()
        try:
            conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
            conn.execute("SELECT 1")
            self.conn = conn
        except sqlite3.Error as exc:
            self.warn(f"warning: cannot read database {db_path} ({exc}); continuing without speaker/title metadata")

    def warn(self, message: str) -> None:
        with self._lock:
            if message in self._warned:
                return
            self._warned.add(message)
            print(message, file=sys.stderr, flush=True)

    def speaker(self, character_id: str) -> tuple[str, str]:
        if not self.conn or not character_id:
            return "", ""
        try:
            row = self.conn.execute(
                "SELECT label, subtitle FROM entities WHERE entity_type = 'character' AND entity_id = ? LIMIT 1",
                (character_id,),
            ).fetchone()
            if row is None:
                row = self.conn.execute(
                    "SELECT label, subtitle FROM entities WHERE entity_id = ? LIMIT 1",
                    (character_id,),
                ).fetchone()
        except sqlite3.Error as exc:
            self.warn(f"warning: speaker lookup failed ({exc}); continuing without speaker metadata")
            return "", ""
        if not row:
            return "", ""
        return display_speaker(str(row[0] or ""), str(row[1] or ""))

    def call_title(self, telephone_id: str) -> tuple[str, str]:
        if not self.conn or not telephone_id:
            return "", ""
        unit_id = f"masterdb:Telephone:{telephone_id}:name"
        try:
            row = self.conn.execute(
                "SELECT original_text, translation_text FROM translation_units WHERE unit_id = ? LIMIT 1",
                (unit_id,),
            ).fetchone()
        except sqlite3.Error as exc:
            self.warn(f"warning: call title lookup failed ({exc}); continuing without call title")
            return "", ""
        if not row:
            return "", ""
        return str(row[0] or "").strip(), str(row[1] or "").strip()


# ---------------------------------------------------------------------------
# Prompt building
# ---------------------------------------------------------------------------


def read_text(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8")
    except OSError:
        return ""


def build_system_prompt() -> str:
    """Stable, byte-identical prefix for every call (Gemini implicit caching)."""
    guidelines = read_text(ROOT / "docs" / "ai-guidelines.txt") or read_text(ROOT / "docs" / "ai-guildlines.txt")
    glossary = read_text(ROOT / "docs" / "GLOSSARY.md").strip()
    if glossary:
        guidelines = f"{guidelines}\n\nGLOSSARY (docs/GLOSSARY.md):\n{glossary}"
    return f"{guidelines}\n\n{PHONE_CALL_TASK}"


def format_title(jp: str, en: str) -> str:
    jp = jp.strip()
    en = en.strip()
    if jp and en and en != jp:
        return f"{jp} / {en}"
    return jp or en


def build_user_prompt(call: dict, metadata: Metadata) -> str:
    speaker_jp, speaker_en = metadata.speaker(call["character_id"])
    title_jp, title_en = metadata.call_title(call["telephone_id"])

    parts: list[str] = []
    if speaker_jp and speaker_en:
        parts.append(f"SPEAKER: {speaker_jp} ({speaker_en})")
    elif speaker_jp or speaker_en:
        parts.append(f"SPEAKER: {speaker_jp or speaker_en}")
    title = format_title(title_jp, title_en)
    if title:
        parts.append(f"CALL TITLE: {title}")
    parts.append(f"TELEPHONE ID: {call['telephone_id']}")
    parts.append("")
    parts.append("LINES (line<TAB>text):")
    for seg in call["segments"]:
        row = f"{seg['line']}\t{seg['text']}"
        if "check_audio" in (seg.get("flags") or []):
            note = str(seg.get("proofread_note") or "").strip()
            row += f"  [check_audio: {note}]" if note else "  [check_audio]"
        parts.append(row)
    return "\n".join(parts)


# ---------------------------------------------------------------------------
# Rate limiting
# ---------------------------------------------------------------------------


class RateLimiter:
    """At most `rpm` request starts in any rolling 60 second window."""

    WINDOW = 60.0

    def __init__(self, rpm: int) -> None:
        self.rpm = rpm
        self._starts: deque[float] = deque()
        self._cond = threading.Condition()
        self._stopped = False

    def acquire(self) -> bool:
        """Block until a request may start. Returns False if we were told to stop."""
        if self.rpm <= 0:
            return True
        with self._cond:
            while True:
                if self._stopped:
                    return False
                now = time.monotonic()
                while self._starts and now - self._starts[0] >= self.WINDOW:
                    self._starts.popleft()
                if len(self._starts) < self.rpm:
                    self._starts.append(now)
                    return True
                self._cond.wait(timeout=max(self.WINDOW - (now - self._starts[0]), 0.05))

    def stop(self) -> None:
        with self._cond:
            self._stopped = True
            self._cond.notify_all()

    def wake(self) -> None:
        with self._cond:
            self._cond.notify_all()


# ---------------------------------------------------------------------------
# HTTP
# ---------------------------------------------------------------------------


class RetryableError(RuntimeError):
    def __init__(self, message: str, retry_after: float | None = None) -> None:
        super().__init__(message)
        self.retry_after = retry_after


class FatalError(RuntimeError):
    pass


class QuotaExhausted(RuntimeError):
    pass


def parse_retry_after(value: str | None) -> float | None:
    if not value:
        return None
    try:
        return max(0.0, float(value))
    except ValueError:
        pass
    try:
        when = parsedate_to_datetime(value)
        if when.tzinfo is None:
            when = when.replace(tzinfo=timezone.utc)
        return max(0.0, (when - datetime.now(timezone.utc)).total_seconds())
    except (TypeError, ValueError):
        return None


def is_per_day_quota(body: str) -> bool:
    lowered = body.lower()
    return "per day" in lowered or "perday" in lowered


def post_chat(api_key: str, model: str, system: str, user: str) -> tuple[str, dict]:
    body = {
        "model": model,
        "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": user},
        ],
        "response_format": {"type": "json_object"},
    }
    request = urllib.request.Request(
        API_URL,
        data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
        method="POST",
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "User-Agent": "translate-transcripts/1.0",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT) as response:
            raw = response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        error_body = exc.read().decode("utf-8", "replace") if exc.fp else ""
        if exc.code == 429 and is_per_day_quota(error_body):
            raise QuotaExhausted("daily request quota exhausted") from exc
        if exc.code == 429 or 500 <= exc.code < 600:
            raise RetryableError(
                f"HTTP {exc.code}: {error_body[:300] or exc.reason}",
                retry_after=parse_retry_after(exc.headers.get("Retry-After") if exc.headers else None),
            ) from exc
        raise FatalError(f"HTTP {exc.code}: {error_body[:300] or exc.reason}") from exc
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise RetryableError(f"network error: {exc}") from exc

    try:
        payload = json.loads(raw)
        content = payload["choices"][0]["message"]["content"]
        if not isinstance(content, str) or not content.strip():
            raise ValueError("empty message content")
    except (ValueError, KeyError, IndexError, TypeError) as exc:
        raise RetryableError(f"malformed API response: {exc}") from exc
    usage = payload.get("usage") or {}
    tokens = {key: int(usage.get(key) or 0) for key in ("prompt_tokens", "completion_tokens", "total_tokens")}
    return content, tokens


# ---------------------------------------------------------------------------
# Validation / output
# ---------------------------------------------------------------------------


def validate_content(content: str, line_numbers: list[int], expected: dict[int, str]) -> tuple[list[dict] | None, str | None]:
    """Return (ordered lines, None) or (None, problem description)."""
    text = content.strip()
    fence = FENCE_RE.match(text)
    if fence:
        text = fence.group(1).strip()
    try:
        data = json.loads(text)
    except json.JSONDecodeError as exc:
        return None, f"JSON does not parse ({exc.msg} at position {exc.pos})"
    if not isinstance(data, dict) or not isinstance(data.get("lines"), list):
        return None, 'missing a "lines" array'
    entries = data["lines"]
    if len(entries) != len(line_numbers):
        return None, f"expected {len(line_numbers)} lines but got {len(entries)}"

    parsed: dict[int, str] = {}
    for entry in entries:
        if not isinstance(entry, dict):
            return None, "a lines entry is not an object"
        line = entry.get("line")
        en = entry.get("en")
        if not isinstance(line, int) or isinstance(line, bool):
            return None, f"invalid line number {line!r}"
        if line not in expected:
            return None, f"unexpected line {line}"
        if line in parsed:
            return None, f"duplicate line {line}"
        if not isinstance(en, str) or not en.strip():
            return None, f"line {line} has an empty translation"
        if JAPANESE_RE.search(en):
            return None, f"line {line} still contains Japanese characters"
        if en.strip() == expected[line].strip():
            return None, f"line {line} is identical to the Japanese source"
        parsed[line] = en.strip()

    missing = sorted(set(line_numbers) - set(parsed))
    if missing:
        return None, f"missing line(s) {', '.join(map(str, missing))}"
    return [{"line": line, "en": parsed[line]} for line in line_numbers], None


def write_output(path: Path, payload: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp.{os.getpid()}.{threading.get_ident()}")
    try:
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
        os.replace(tmp, path)
    finally:
        try:
            tmp.unlink()
        except OSError:
            pass


def output_covers(path: Path, segments: list[dict]) -> bool:
    """True when an existing output has a usable entry for every input line."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    entries = data.get("lines") if isinstance(data, dict) else None
    if not isinstance(entries, list):
        return False
    covered: set[int] = set()
    for entry in entries:
        if (
            isinstance(entry, dict)
            and isinstance(entry.get("line"), int)
            and isinstance(entry.get("en"), str)
            and entry["en"].strip()
        ):
            covered.add(entry["line"])
    return {seg["line"] for seg in segments} <= covered


# ---------------------------------------------------------------------------
# Per-call translation
# ---------------------------------------------------------------------------


@dataclass
class CallResult:
    status: str  # ok | fail | stopped
    telephone_id: str
    lines: int
    tokens: int
    error: str = ""


class RunContext:
    def __init__(self, args: argparse.Namespace, system: str, api_key: str, mock: bool) -> None:
        self.model: str = args.model
        self.out_dir = Path(args.out_dir)
        self.system = system
        self.api_key = api_key
        self.mock = mock
        self.rate = RateLimiter(max(0, args.rpm))
        self.stop = threading.Event()
        self.quota_exhausted = threading.Event()
        self._usage = {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0}
        self._usage_lock = threading.Lock()
        self._print_lock = threading.Lock()
        self._failure_lock = threading.Lock()

    def add_usage(self, usage: dict) -> None:
        with self._usage_lock:
            for key in self._usage:
                self._usage[key] += int(usage.get(key) or 0)

    def usage_totals(self) -> dict:
        with self._usage_lock:
            return dict(self._usage)

    def log(self, message: str) -> None:
        with self._print_lock:
            print(message, flush=True)

    def append_failure(self, record: dict) -> None:
        with self._failure_lock:
            self.out_dir.mkdir(parents=True, exist_ok=True)
            with open(self.out_dir / "_failures.jsonl", "a", encoding="utf-8") as handle:
                handle.write(json.dumps(record, ensure_ascii=False) + "\n")

    def stop_for_quota(self) -> None:
        if self.quota_exhausted.is_set():
            return
        self.quota_exhausted.set()
        self.stop.set()
        self.rate.stop()
        self.log(
            "ERROR: Gemini daily request quota exhausted (429 per-day limit). "
            "No new calls will be scheduled; letting in-flight calls finish."
        )


def mock_content(line_numbers: list[int]) -> str:
    return json.dumps({"lines": [{"line": line, "en": f"[mock] line {line}"} for line in line_numbers]})


def translate_call(call: dict, ctx: RunContext) -> CallResult:
    segments = call["segments"]
    line_numbers = [seg["line"] for seg in segments]
    expected = {seg["line"]: seg["text"] for seg in segments}
    base_user = call["user_prompt"]
    telephone_id = call["telephone_id"]

    attempts = 0
    tokens = 0
    note = ""
    last_error = "unknown error"

    while attempts < MAX_ATTEMPTS:
        if ctx.stop.is_set():
            return CallResult("stopped", telephone_id, len(segments), tokens)
        if not ctx.mock and not ctx.rate.acquire():
            return CallResult("stopped", telephone_id, len(segments), tokens)

        attempts += 1
        user = base_user if not note else f"{base_user}\n\nNOTE: {note}"
        try:
            if ctx.mock:
                content = mock_content(line_numbers)
                usage = {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0}
            else:
                content, usage = post_chat(ctx.api_key, ctx.model, ctx.system, user)
                ctx.add_usage(usage)
                tokens += usage["total_tokens"]
        except QuotaExhausted:
            ctx.stop_for_quota()
            return CallResult("stopped", telephone_id, len(segments), tokens)
        except RetryableError as exc:
            last_error = str(exc)
            if attempts >= MAX_ATTEMPTS:
                break
            delay = exc.retry_after
            if delay is None:
                delay = BACKOFF_SECONDS[min(attempts - 1, len(BACKOFF_SECONDS) - 1)]
            if ctx.stop.wait(timeout=delay):
                return CallResult("stopped", telephone_id, len(segments), tokens)
            continue
        except FatalError as exc:
            last_error = str(exc)
            break

        lines, problem = validate_content(content, line_numbers, expected)
        if lines is not None:
            payload = {
                "telephone_id": telephone_id,
                "character_id": call["character_id"],
                "model": ctx.model,
                "translated_at": now_iso(),
                "lines": lines,
            }
            write_output(ctx.out_dir / call["filename"], payload)
            return CallResult("ok", telephone_id, len(segments), tokens)
        last_error = problem or "invalid output"
        note = (
            f"your previous output was invalid: {last_error}. "
            "Return ONLY the JSON object with exactly one entry per input line."
        )

    ctx.append_failure({"telephone_id": telephone_id, "error": last_error, "at": now_iso()})
    return CallResult("fail", telephone_id, len(segments), tokens, last_error)


# ---------------------------------------------------------------------------
# Input loading / CLI
# ---------------------------------------------------------------------------


def load_calls(in_dir: Path) -> list[dict]:
    calls: list[dict] = []
    for path in sorted(in_dir.glob("*.json")):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            print(f"warning: skipping {path.name}: {exc}", file=sys.stderr)
            continue
        if not isinstance(data, dict) or not isinstance(data.get("segments"), list) or not data["segments"]:
            print(f"warning: skipping {path.name}: no segments", file=sys.stderr)
            continue
        segments: list[dict] = []
        malformed = False
        for seg in data["segments"]:
            if (
                not isinstance(seg, dict)
                or not isinstance(seg.get("line"), int)
                or not isinstance(seg.get("text"), str)
            ):
                print(f"warning: skipping {path.name}: malformed segment", file=sys.stderr)
                malformed = True
                break
            segments.append(seg)
        if malformed or not segments:
            continue
        calls.append(
            {
                "filename": path.name,
                "telephone_id": str(data.get("telephone_id") or path.stem),
                "character_id": str(data.get("character_id") or ""),
                "segments": segments,
            }
        )
    return calls


def parse_args(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Machine-translate Japanese phone-call transcripts to English with Gemini."
    )
    parser.add_argument("--model", default="gemini-4-hydrogen", help="model id sent to the API")
    parser.add_argument("--concurrency", type=int, default=4, help="max requests in flight (default 4)")
    parser.add_argument("--rpm", type=int, default=14, help="max request starts per rolling 60s (default 14)")
    parser.add_argument("--limit", type=int, help="only consider the first N selected calls")
    parser.add_argument("--only", help="comma-separated telephone_id list to process")
    parser.add_argument("--force", action="store_true", help="re-translate calls even if output exists")
    parser.add_argument("--dry-run", action="store_true", help="print prompts for the first selected call; no network")
    parser.add_argument("--db", default=str(ROOT / "data" / "hoshimi.sqlite3"), help="SQLite database path")
    parser.add_argument("--in", dest="in_dir", default=str(ROOT / "transcripts" / "phone"), help="input directory")
    parser.add_argument("--out", dest="out_dir", default=str(ROOT / "transcripts" / "phone_en"), help="output directory")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    load_dotenv(ROOT / ".env")

    in_dir = Path(args.in_dir)
    out_dir = Path(args.out_dir)

    calls = load_calls(in_dir)
    if not calls:
        print(f"error: no transcript files found in {in_dir}", file=sys.stderr)
        return 1

    if args.only:
        wanted = [item.strip() for item in args.only.split(",") if item.strip()]
        wanted_set = set(wanted)
        calls = [call for call in calls if call["telephone_id"] in wanted_set]
        missing = wanted_set - {call["telephone_id"] for call in calls}
        if missing:
            print(f"warning: no transcript for: {', '.join(sorted(missing))}", file=sys.stderr)
        if not calls:
            print("error: --only matched no transcripts", file=sys.stderr)
            return 1

    if args.limit is not None:
        calls = calls[: max(args.limit, 0)]
        if not calls:
            print("Nothing to do (--limit is 0).")
            return 0

    metadata = Metadata(Path(args.db))
    system = build_system_prompt()

    if args.dry_run:
        print(f"SYSTEM prompt: {len(system)} characters")
        print("--- SYSTEM (first 400 characters) ---")
        print(system[:400])
        first = calls[0]
        user = build_user_prompt(first, metadata)
        print(f"--- USER: {first['telephone_id']} ({len(first['segments'])} lines) ---")
        print(user)
        return 0

    mock = mock_enabled()
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not mock and not api_key:
        print("error: GEMINI_API_KEY is not set in the environment or .env", file=sys.stderr)
        return 1

    pending: list[dict] = []
    skipped = 0
    for call in calls:
        if not args.force and output_covers(out_dir / call["filename"], call["segments"]):
            skipped += 1
        else:
            call["user_prompt"] = build_user_prompt(call, metadata)
            pending.append(call)

    if not pending:
        print(f"Summary: done=0 skipped={skipped} failed=0 total_tokens=0")
        return 0

    ctx = RunContext(args, system, api_key, mock)
    total = len(pending)
    done = failed = stopped = 0
    interrupted = False

    executor = ThreadPoolExecutor(max_workers=max(1, args.concurrency))
    futures = {executor.submit(translate_call, call, ctx): call for call in pending}
    try:
        for index, future in enumerate(as_completed(futures), 1):
            result = future.result()
            if result.status == "ok":
                done += 1
            elif result.status == "fail":
                failed += 1
            else:
                stopped += 1
            if result.status != "stopped":
                suffix = f": {result.error}" if result.error else ""
                ctx.log(
                    f"[{index}/{total}] {result.telephone_id} lines={result.lines} "
                    f"tokens={result.tokens} {result.status}{suffix}"
                )
    except KeyboardInterrupt:
        interrupted = True
        ctx.stop.set()
        ctx.rate.stop()
        for future in futures:
            future.cancel()
        print("\nInterrupted: no new calls will start; waiting for in-flight requests...", file=sys.stderr)
    finally:
        executor.shutdown(wait=True, cancel_futures=True)

    totals = ctx.usage_totals()
    stopped_part = f" stopped={stopped}" if stopped else ""
    print(
        f"Summary: done={done} skipped={skipped} failed={failed} "
        f"total_tokens={totals['total_tokens']}{stopped_part}"
    )
    print(
        f"Tokens: prompt={totals['prompt_tokens']} completion={totals['completion_tokens']} "
        f"total={totals['total_tokens']}"
    )

    if interrupted:
        return 130
    if ctx.quota_exhausted.is_set():
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
