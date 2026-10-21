from __future__ import annotations

import argparse
import importlib.util
import json
import re
import shutil
import sqlite3
from collections import defaultdict
from datetime import datetime
from pathlib import Path
from typing import Any

import jsonfmt

# Optional directory of previously shipped masterTrans files; each export reuses the byte format
# (indent/trailing newline) of its shipped counterpart so diffs show only real changes.
DEFAULT_MASTER_FORMAT = (False, 2, False, True)


ROOT = Path(__file__).resolve().parents[1]
DB_PATH = ROOT / "data" / "hoshimi.sqlite3"
MASTERDB_DIR = ROOT / "res" / "masterdb"
ADV_DIR = ROOT / "res" / "adv" / "resource"


def use_upstream_clones(db_path):
    """Prod keeps no res/ submodules; fall back to the data/upstream clones."""
    global MASTERDB_DIR, ADV_DIR
    up = Path(db_path).resolve().parent / "upstream"
    if not (MASTERDB_DIR / "Story.json").exists() and (up / "masterdb" / "Story.json").exists():
        MASTERDB_DIR = up / "masterdb"
    if not ADV_DIR.exists() and (up / "adv" / "resource").exists():
        ADV_DIR = up / "adv" / "resource"


LOCALIZATION_PATH = ROOT / "res" / "localization.json"
DEFAULT_OUTPUT_DIR = ROOT / "output"

ATTR_RE = re.compile(r"(?P<key>[A-Za-z_][A-Za-z0-9_]*)=(?P<value>.*?)(?=\s+[A-Za-z_][A-Za-z0-9_]*=|\]?$)")
PLACE_ATTR_RE = re.compile(r"(?<![A-Za-z0-9_])place=(?P<value>.*?)(?=\]|\s+[A-Za-z_][A-Za-z0-9_]*=|$)")
TAG_RE = re.compile(r"^\[(?P<tag>[a-zA-Z0-9_]+)\s*(?P<body>.*)\]$")
CHOICE_RE = re.compile(
    r"(?P<prefix>choices=\[choice\s+text=)(?P<value>.*?)(?P<suffix>\](?=\s+(?:choices=|clip=)))",
    re.DOTALL,
)
SOURCE_TEXT_RE = re.compile(r"[\u3041-\u3096\u30a1-\u30fa\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")


def load_ipr_rules() -> dict[str, Any]:
    path = ROOT / "scripts" / "ipr_rules.py"
    spec = importlib.util.spec_from_file_location("ipr_rules", path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Cannot load {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.IPR_RULES


def load_story_reuse_module() -> Any:
    path = ROOT / "scripts" / "story_reuse.py"
    spec = importlib.util.spec_from_file_location("hoshimi_story_reuse", path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Cannot load {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


IPR_RULES = load_ipr_rules()
STORY_REUSE_MODULE = load_story_reuse_module()


def read_json(path: Path) -> list[dict[str, Any]]:
    data = json.loads(path.read_text(encoding="utf-8"))
    rows = data.get("data", data) if isinstance(data, dict) else data
    return rows if isinstance(rows, list) else []


def pk_value(item: dict[str, Any], pk_fields: list[str]) -> str:
    return "_".join(str(item.get(field, "0")) for field in pk_fields)


def cache_key(category: str, row: dict[str, Any]) -> str:
    if category == "CardEvolutionMessage":
        return pk_value(row, ["cardId", "evolutionLevel", "number"])
    if category == "HomeTalkCallPattern":
        return pk_value(row, ["characterId", "patternId"])
    return str(row.get("id") or row.get("homeTalkId") or pk_value(row, ["id"]))


def nested_identifier(child: dict[str, Any], index: int) -> Any:
    return (
        child.get("id")
        or child.get("messageDetailId")
        or child.get("voiceAssetId")
        or child.get("level")
        or child.get("index")
        or index
    )


def output_rule_paths(rule: dict[str, Any]) -> list[str]:
    pk_prefix = "|".join(rule.get("pk", ["id"]))
    paths = [f"{pk_prefix}|{field}" for field in rule.get("fields", {})]
    for nested_name, nested_rule in rule.get("nested", {}).items():
        for field in nested_rule.get("fields", {}):
            paths.append(f"{pk_prefix}|{nested_name}.{field}")
    return paths


def output_pk_value(item: dict[str, Any], pk_fields: list[str]) -> str:
    return "|".join(str(item.get(field, "0")) for field in pk_fields)


def build_export_maps(category: str) -> tuple[dict[tuple[str, str], str], dict[str, str]]:
    path = MASTERDB_DIR / f"{category}.json"
    if not path.exists():
        return {}, {}
    rule = IPR_RULES[category]
    pk_fields = rule.get("pk", ["id"])
    path_map: dict[tuple[str, str], str] = {}
    key_map: dict[str, str] = {}
    for item in read_json(path):
        if not isinstance(item, dict):
            continue
        record_id = pk_value(item, pk_fields)
        key_map[record_id] = output_pk_value(item, pk_fields)
        for field in rule.get("fields", {}):
            path_map[(record_id, field)] = field
        for nested_name, nested_rule in rule.get("nested", {}).items():
            index_key = nested_rule.get("index_key", "index")
            child = item.get(nested_name)
            if isinstance(child, list):
                for index, element in enumerate(child):
                    if not isinstance(element, dict):
                        continue
                    ident = nested_identifier(element, index)
                    for field in nested_rule.get("fields", {}):
                        path_map[(record_id, f"{nested_name}[{ident};{index_key}].{field}")] = f"{nested_name}[{index}].{field}"
            elif isinstance(child, dict):
                for field in nested_rule.get("fields", {}):
                    path_map[(record_id, f"{nested_name}[{index_key}].{field}")] = f"{nested_name}.{field}"
                    path_map[(record_id, f"{nested_name}.{field}")] = f"{nested_name}.{field}"
    return path_map, key_map


def iter_rule_paths(rule: dict[str, Any]) -> list[tuple[list[str], str]]:
    paths: list[tuple[list[str], str]] = []
    for field in rule.get("fields", {}):
        paths.append(([field], field))
    for nested_name, nested_rule in rule.get("nested", {}).items():
        index_key = nested_rule.get("index_key", "index")
        for field in nested_rule.get("fields", {}):
            paths.append(([nested_name, field], f"{nested_name}[{index_key}].{field}"))
    return paths


def serializable_leaf(value: Any) -> str | None:
    if isinstance(value, str):
        return value
    if isinstance(value, list) and all(isinstance(x, (str, int, float)) for x in value):
        return "[LA_F]" + "[LA_N_F]".join(str(x) for x in value)
    return None


def extract_rule_path(item: Any, path: list[str], label_path: str) -> dict[str, str]:
    if not path:
        text = serializable_leaf(item)
        return {label_path: text} if text is not None else {}
    key, rest = path[0], path[1:]
    if isinstance(item, dict) and key in item:
        return extract_rule_path(item[key], rest, label_path)
    if isinstance(item, list):
        values: dict[str, str] = {}
        for index, child in enumerate(item):
            if isinstance(child, dict) and key in child:
                ident = nested_identifier(child, index)
                child_path = label_path.replace("[", f"[{ident};", 1) if "[" in label_path else label_path
                values.update(extract_rule_path(child[key], rest, child_path))
        return values
    return {}


def translation_values(item: dict[str, Any], rule: dict[str, Any]) -> dict[str, str]:
    values: dict[str, str] = {}
    for parts, field_path in iter_rule_paths(rule):
        values.update(extract_rule_path(item, parts, field_path))
    return values


def duplicate_story_map() -> dict[str, str]:
    path = MASTERDB_DIR / "Story.json"
    if not path.exists() or "Story" not in IPR_RULES:
        return {}
    rule = IPR_RULES["Story"]
    stories = [row for row in read_json(path) if isinstance(row, dict)]
    return STORY_REUSE_MODULE.duplicate_story_map(
        stories,
        lambda story: translation_values(story, rule),
    )


def duplicate_shelf_adv_map(story_duplicates: dict[str, str]) -> dict[str, list[str]]:
    stories = [
        row
        for row in read_json(MASTERDB_DIR / "Story.json")
        if isinstance(row, dict)
    ]
    return STORY_REUSE_MODULE.duplicate_shelf_adv_map(stories, story_duplicates, ADV_DIR)


def master_format(reference_dir: Path | None, category: str):
    if reference_dir is not None:
        ref = reference_dir / f"{category}.json"
        if ref.is_file():
            fp = jsonfmt.fingerprint(ref.read_bytes())
            if fp is not None:
                return fp
    return DEFAULT_MASTER_FORMAT


def master_key_order(reference_dir: Path | None, category: str, data: dict[str, str]) -> dict[str, str]:
    """Order keys like the shipped reference file; keys it lacks follow, sorted."""
    ref_keys: list[str] = []
    if reference_dir is not None:
        ref = reference_dir / f"{category}.json"
        if ref.is_file():
            try:
                ref_keys = list(json.loads(ref.read_text(encoding="utf-8")).get("data", {}))
            except (ValueError, AttributeError):
                ref_keys = []
    ordered = {key: data[key] for key in ref_keys if key in data}
    ordered.update(sorted((k, v) for k, v in data.items() if k not in ordered))
    return ordered


def master_reference(reference_dir: Path | None, category: str) -> dict[str, Any]:
    if reference_dir is not None:
        ref = reference_dir / f"{category}.json"
        if ref.is_file():
            try:
                loaded = json.loads(ref.read_text(encoding="utf-8"))
            except ValueError:
                return {}
            if isinstance(loaded, dict):
                return loaded
    return {}


def export_masterdb(
    conn: sqlite3.Connection,
    out_dir: Path,
    reference_dir: Path | None = None,
    shipped_keys_only: bool = False,
) -> int:
    master_dir = out_dir / "local-files" / "masterTrans"
    master_dir.mkdir(parents=True, exist_ok=True)
    total = 0
    story_duplicates = duplicate_story_map()
    story_copies: dict[str, list[str]] = defaultdict(list)
    for duplicate_id, canonical_id in story_duplicates.items():
        story_copies[canonical_id].append(duplicate_id)
    for category in sorted(IPR_RULES):
        rows = conn.execute(
            """
            SELECT record_id, field_path, translation_text
            FROM translation_units
            WHERE source_type = 'masterdb'
              AND category = ?
              AND translation_text <> ''
            ORDER BY record_id, field_path
            """,
            (category,),
        ).fetchall()
        if not rows:
            continue
        path_map, key_map = build_export_maps(category)
        reference = master_reference(reference_dir, category)
        ref_data = reference.get("data", {})
        data: dict[str, str] = {}
        for record_id, field_path, translation in rows:
            if category == "Story" and record_id in story_duplicates:
                continue
            export_path = path_map.get((record_id, field_path), field_path)
            export_key = key_map.get(record_id, record_id)
            data[f"{export_key}|{export_path}"] = translation
            if category == "Story":
                for duplicate_id in story_copies.get(record_id, []):
                    duplicate_export_path = path_map.get((duplicate_id, field_path), export_path)
                    duplicate_export_key = key_map.get(duplicate_id, duplicate_id)
                    duplicate_key = f"{duplicate_export_key}|{duplicate_export_path}"
                    data[duplicate_key] = ref_data.get(duplicate_key, translation)
        if shipped_keys_only and ref_data:
            data = {key: value for key, value in data.items() if key in ref_data}
        rule_paths = output_rule_paths(IPR_RULES[category])
        ref_rule = reference.get("rule")
        if isinstance(ref_rule, list) and sorted(ref_rule) == sorted(rule_paths):
            rule_paths = list(ref_rule)
        payload = {"rule": rule_paths, "data": master_key_order(reference_dir, category, data)}
        (master_dir / f"{category}.json").write_bytes(jsonfmt.render(payload, master_format(reference_dir, category)))
        total += len(data)
    return total


def replace_attr(line: str, attr: str, value: str, occurrence: int = 0) -> str:
    seen = 0

    def repl(match: re.Match[str]) -> str:
        nonlocal seen
        if match.group("key") != attr:
            return match.group(0)
        if seen == occurrence:
            seen += 1
            return f"{attr}={value}"
        seen += 1
        return match.group(0)

    return ATTR_RE.sub(repl, line)


def replace_choice_text(line: str, value: str, occurrence: int) -> str:
    matches = list(CHOICE_RE.finditer(line))
    if occurrence >= len(matches):
        raise ValueError(f"choice not found: choice[{occurrence}]")
    match = matches[occurrence]
    return line[: match.start("value")] + value + line[match.end("value") :]


def replace_mapped_places(line: str, translations: dict[str, str]) -> tuple[str, int]:
    applied = 0

    def repl(match: re.Match[str]) -> str:
        nonlocal applied
        original = match.group("value").strip()
        translated = translations.get(original)
        if not translated:
            return match.group(0)
        applied += 1
        return f"place={translated}"

    return PLACE_ATTR_RE.sub(repl, line), applied


ADV_REFERENCE_DIR: Path | None = None
TEXT_ATTRS = ("text", "name", "title", "place")


ADV_REVIEW: list[dict[str, Any]] = []


def adopt_reference_line(line: str, reference: str) -> tuple[str, dict[str, Any] | None]:
    """Keep the shipped line's non-text data and carry over our translated values.

    Returns the merged line plus a review note when the two lines cannot be merged safely.
    """
    match, ref_match = TAG_RE.match(line), TAG_RE.match(reference)
    if not match or not ref_match or match.group("tag") != ref_match.group("tag"):
        return line, {"field": "structure", "ours": line, "shipped": reference}
    if match.group("tag") == "choicegroup":
        ours = [m.group("value") for m in CHOICE_RE.finditer(line)]
        theirs = list(CHOICE_RE.finditer(reference))
        if len(ours) != len(theirs):
            return line, {"field": "choices", "ours": line, "shipped": reference}
        for occurrence in range(len(theirs) - 1, -1, -1):
            reference = (
                reference[: theirs[occurrence].start("value")]
                + ours[occurrence]
                + reference[theirs[occurrence].end("value") :]
            )
        return reference, None
    attrs, ref_attrs = parse_attrs(line), parse_attrs(reference)
    for attr in TEXT_ATTRS:
        if attr in attrs and attr in ref_attrs and attrs[attr] != ref_attrs[attr]:
            reference = replace_attr(reference, attr, attrs[attr])
    return reference, None


def introduces_source_text(ref_lines: list[str], lines: list[str]) -> bool:
    """True when we would replace shipped English with untranslated source text (CJK)."""
    return not SOURCE_TEXT_RE.search("\n".join(ref_lines)) and bool(SOURCE_TEXT_RE.search("\n".join(lines)))


def apply_adv_reference(output_name: str, lines: list[str]) -> list[str]:
    """Overlay our translated values onto the shipped file so unchanged non-text data stays byte-identical.

    A line-count mismatch means the upstream structure changed: ship our lines (source structure with
    our translations), recording the difference for review instead of holding the file back. The one
    exception is a file that would replace shipped English with untranslated source text; that file is
    held back and flagged as ``untranslated`` until the missing units are translated.
    """
    if ADV_REFERENCE_DIR is None:
        return lines
    ref_path = ADV_REFERENCE_DIR / output_name
    if not ref_path.is_file():
        return lines
    ref_lines = ref_path.read_bytes().decode("utf-8").split("\n")
    if len(ref_lines) != len(lines):
        if introduces_source_text(ref_lines, lines):
            ADV_REVIEW.append(
                {"file": output_name, "field": "untranslated", "ours": len(lines), "shipped": len(ref_lines)}
            )
            return ref_lines
        ADV_REVIEW.append(
            {"file": output_name, "field": "linecount", "ours": len(lines), "shipped": len(ref_lines)}
        )
        return lines
    merged: list[str] = []
    first_note: dict[str, Any] | None = None
    notes = 0
    for number, (line, ref) in enumerate(zip(lines, ref_lines), start=1):
        if line == ref:
            merged.append(line)
            continue
        result, note = adopt_reference_line(line, ref)
        merged.append(result)
        if note is not None:
            notes += 1
            if first_note is None:
                first_note = {"file": output_name, "line": number, **note}
    if first_note is not None:
        first_note["mismatches"] = notes
        ADV_REVIEW.append(first_note)
    if introduces_source_text(ref_lines, merged):
        ADV_REVIEW.append({"file": output_name, "field": "untranslated"})
        return ref_lines
    return merged


def parse_attrs(line: str) -> dict[str, str]:
    return {match.group("key"): match.group("value").strip() for match in ATTR_RE.finditer(line)}


def validate_choicegroup(source_file: str, line_no: int, source: str, translated: str) -> None:
    if not source.startswith("[choicegroup "):
        return
    expected = source.count("choices=[choice ")
    markers = translated.count("choices=[choice ")
    closed = len(CHOICE_RE.findall(translated))
    if markers != expected or closed != expected:
        raise ValueError(
            f"ADV choicegroup validation failed: {source_file}:{line_no}: "
            f"expected {expected} closed choices, got markers={markers} closed={closed}"
        )


def write_adv_file(
    adv_dir: Path,
    source_file: str,
    units: list[sqlite3.Row],
    output_file: str | None = None,
    match_by_text: bool = False,
) -> int:
    source_path = ADV_DIR / source_file
    if not source_path.exists():
        return 0
    lines = source_path.read_text(encoding="utf-8").splitlines()
    name_map = {row["original_text"]: row["translation_text"] for row in units if row["field_path"] == "name"}
    place_map = {row["original_text"]: row["translation_text"] for row in units if row["field_path"] == "place"}
    text_map = {
        (row["field_path"], row["original_text"]): row["translation_text"]
        for row in units
        if row["field_path"] not in {"name", "place"}
    }
    line_units: dict[int, list[sqlite3.Row]] = defaultdict(list)
    for row in units:
        if row["field_path"] not in {"name", "place"} and row["line_no"]:
            line_units[int(row["line_no"])].append(row)

    applied = 0
    for idx, line in enumerate(lines, start=1):
        original_line = line
        line, place_applied = replace_mapped_places(line, place_map)
        applied += place_applied
        for original, translated in name_map.items():
            attrs = parse_attrs(line)
            if attrs.get("name") == original:
                line = replace_attr(line, "name", translated)
                applied += 1
        if match_by_text:
            match = TAG_RE.match(line)
            if match:
                tag = match.group("tag")
                attrs = parse_attrs(line)
                if tag in {"message", "narration"} and attrs.get("text"):
                    translated = text_map.get(("text", attrs["text"]))
                    if translated:
                        line = replace_attr(line, "text", translated)
                        applied += 1
                elif tag == "title" and attrs.get("title"):
                    translated = text_map.get(("title", attrs["title"]))
                    if translated:
                        line = replace_attr(line, "title", translated)
                        applied += 1
                elif tag == "choicegroup":
                    for occurrence, text_match in enumerate(re.finditer(r"(?<![A-Za-z])text=(.*?)(?=\s+[A-Za-z_][A-Za-z0-9_]*=|\])", match.group("body"))):
                        field = f"choice[{occurrence}].text"
                        translated = text_map.get((field, text_match.group(1)))
                        if translated:
                            line = replace_choice_text(line, translated, occurrence)
                            applied += 1
            validate_choicegroup(source_file, idx, original_line, line)
            lines[idx - 1] = line
            continue
        for row in line_units.get(idx, []):
            field = row["field_path"]
            if field == "text":
                line = replace_attr(line, "text", row["translation_text"])
                applied += 1
            elif field == "title":
                line = replace_attr(line, "title", row["translation_text"])
                applied += 1
            elif field.startswith("choice[") and field.endswith("].text"):
                occurrence = int(field.removeprefix("choice[").split("]", 1)[0])
                line = replace_choice_text(line, row["translation_text"], occurrence)
                applied += 1
        validate_choicegroup(source_file, idx, original_line, line)
        lines[idx - 1] = line
    if not applied:
        return 0
    lines = apply_adv_reference(output_file or source_file, lines)
    (adv_dir / (output_file or source_file)).write_bytes("\n".join(lines).encode("utf-8"))
    return applied


def export_adv(conn: sqlite3.Connection, out_dir: Path) -> int:
    adv_dir = out_dir / "local-files" / "resource" / "adv"
    adv_dir.mkdir(parents=True, exist_ok=True)
    shelf_adv_duplicates = duplicate_shelf_adv_map(duplicate_story_map())
    rows = conn.execute(
        """
        SELECT source_file, line_no, field_path, original_text, translation_text
        FROM translation_units
        WHERE source_type = 'adv'
          AND translation_text <> ''
          AND source_file NOT LIKE 'adv_card_%_short.txt'
          AND source_file != 'adv_card_rei_17_03.txt'
        ORDER BY source_file, line_no, field_path
        """
    ).fetchall()
    by_file: dict[str, list[sqlite3.Row]] = defaultdict(list)
    for row in rows:
        by_file[row["source_file"]].append(row)

    exported = 0
    for source_file, units in sorted(by_file.items()):
        if source_file in shelf_adv_duplicates:
            continue
        applied = write_adv_file(adv_dir, source_file, units)
        if not applied:
            continue
        exported += len(units)
        if source_file.startswith("adv_card_") and source_file.endswith(".txt"):
            short_file = source_file.replace(".txt", "_short.txt")
            if (ADV_DIR / short_file).exists():
                exported += write_adv_file(adv_dir, short_file, units, short_file, match_by_text=True)
    for target_file, source_files in sorted(shelf_adv_duplicates.items()):
        units = [row for source_file in source_files for row in by_file.get(source_file, [])]
        if units:
            exported += write_adv_file(adv_dir, target_file, units, target_file, match_by_text=True)
    return exported


def export_localization(conn: sqlite3.Connection, out_dir: Path, shipped_path: Path | None = None) -> tuple[int, int]:
    if not LOCALIZATION_PATH.exists():
        return 0, 0
    source = json.loads(LOCALIZATION_PATH.read_text(encoding="utf-8"))
    if not isinstance(source, dict):
        raise ValueError(f"{LOCALIZATION_PATH} must contain a JSON object")

    translations = {
        row["record_id"]: row["translation_text"]
        for row in conn.execute(
            """
            SELECT record_id, translation_text
            FROM translation_units
            WHERE source_type = 'localization'
              AND category = 'Localization'
            ORDER BY record_id
            """
        )
    }
    payload = {
        str(key): translations.get(str(key), "")
        for key in source
    }
    if shipped_path and shipped_path.exists():
        # Shipped wins: keep its key order and values, append DB-only keys.
        shipped = json.loads(shipped_path.read_text(encoding="utf-8"))
        merged = {str(k): v for k, v in shipped.items()}
        for key, value in payload.items():
            merged.setdefault(key, value)
        payload = merged
    path = out_dir / "local-files" / "localization.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    translated = sum(1 for value in payload.values() if value)
    return len(payload), translated


def write_metadata(out_dir: Path) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "version.txt").write_text(datetime.now().strftime("%Y%m%d_%H%M%S"), encoding="utf-8")


def clear_output_dir(out_dir: Path) -> None:
    targets = [
        out_dir / "version.txt",
        out_dir / "local-files" / "localization.json",
        out_dir / "local-files" / "masterTrans",
        out_dir / "local-files" / "resource" / "adv",
    ]
    for target in targets:
        if not target.exists():
            continue
        if target.is_dir():
            shutil.rmtree(target)
        else:
            target.unlink()


def main() -> None:
    parser = argparse.ArgumentParser(description="Export translated DB rows into Localify output files.")
    parser.add_argument("--db", type=Path, default=DB_PATH)
    parser.add_argument("--out", type=Path, default=DEFAULT_OUTPUT_DIR)
    parser.add_argument("--overwrite", action="store_true")
    parser.add_argument("--format-reference", type=Path, default=None, help="Shipped masterTrans dir whose per-file JSON byte format is preserved.")
    parser.add_argument("--shipped-keys-only", action="store_true", help="With --format-reference, drop masterTrans keys absent from the shipped file.")
    parser.add_argument("--adv-reference", type=Path, default=None, help="Shipped resource/adv dir; its non-text data is kept so unchanged files stay byte-identical.")
    args = parser.parse_args()
    global ADV_REFERENCE_DIR
    ADV_REFERENCE_DIR = args.adv_reference.resolve() if args.adv_reference else None

    out_dir = args.out.resolve()
    if out_dir.exists() and args.overwrite:
        clear_output_dir(out_dir)
    elif out_dir.exists() and any(out_dir.iterdir()):
        raise SystemExit(f"{out_dir} already exists. Pass --overwrite to replace it.")

    use_upstream_clones(args.db)
    conn = sqlite3.connect(args.db)
    conn.row_factory = sqlite3.Row
    try:
        write_metadata(out_dir)
        master_count = export_masterdb(conn, out_dir, args.format_reference, args.shipped_keys_only)
        adv_count = export_adv(conn, out_dir)
        if ADV_REFERENCE_DIR is not None:
            adv_out = out_dir / "local-files" / "resource" / "adv"
            copied = 0
            for ref_file in sorted(ADV_REFERENCE_DIR.glob("*.txt")):
                if not (adv_out / ref_file.name).exists():
                    (adv_out / ref_file.name).write_bytes(ref_file.read_bytes())
                    copied += 1
            print(f"{copied} shipped adv files copied (not exported from DB)")
            (out_dir / "adv-review.json").write_text(
                json.dumps(ADV_REVIEW, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
            )
            print(f"{len(ADV_REVIEW)} adv files need review (structure/line-count); see {out_dir / 'adv-review.json'}")
        localization_total, localization_translated = export_localization(conn, out_dir, args.format_reference.parent / "localization.json" if args.format_reference else None)
    finally:
        conn.close()
    print(
        f"Exported {master_count} masterdb units, {adv_count} adv units, and "
        f"{localization_translated}/{localization_total} localization units to {out_dir}"
    )


if __name__ == "__main__":
    main()
