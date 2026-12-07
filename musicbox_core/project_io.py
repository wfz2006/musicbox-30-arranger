"""Compatible .musicbox.json v1/v2 project encoder & decoder shared with web/src/projectStore.ts."""
from __future__ import annotations

import base64
import copy
from datetime import datetime, timezone
from fractions import Fraction as F
import gzip
import json
from pathlib import Path
import re
from typing import Any

from .agent_ops import normalize_editor_tracks, parse_fraction_value

COMPRESSION_THRESHOLD = 8 * 1024 * 1024

_FORBIDDEN_PATH_KEYS = frozenset({"source_path", "local_path", "file_path", "fs_path", "abs_path", "path"})
_WIN_PATH_RE = re.compile(r"^[a-zA-Z]:[\\/]")
_UNC_PATH_RE = re.compile(r"^\\\\")
_UNIX_PATH_RE = re.compile(r"^/(Users|home|var|tmp|mnt|Volumes|opt|etc)/", re.IGNORECASE)
_URL_RE = re.compile(r"^(?:https?|file)://", re.IGNORECASE)
_VALID_TIMBRES = frozenset({"music_box", "music_box_warm", "soft_music_box", "piano", "glockenspiel"})


class ProjectFormatError(ValueError):
    """Raised when a .musicbox.json file is malformed or unsupported."""


def _looks_like_path_or_url(val: str) -> bool:
    s = val.strip()
    return bool(
        _WIN_PATH_RE.match(s)
        or _UNC_PATH_RE.match(s)
        or _UNIX_PATH_RE.match(s)
        or _URL_RE.match(s)
    )


def clean_filename_only(raw: Any, fallback: str = "untitled") -> str:
    if not isinstance(raw, str) or not raw:
        return fallback
    parts = re.split(r"[\\/]", raw)
    last = parts[-1].strip() if parts else ""
    return last or fallback


def _strip_paths_deep(value: Any) -> Any:
    if value is None:
        return None
    if isinstance(value, str):
        return clean_filename_only(value, "[redacted]") if _looks_like_path_or_url(value) else value
    if isinstance(value, list):
        return [_strip_paths_deep(item) for item in value]
    if isinstance(value, dict):
        return {
            str(k): _strip_paths_deep(v)
            for k, v in value.items()
            if str(k) not in _FORBIDDEN_PATH_KEYS
        }
    return value


def sanitize_score_for_project(score: dict[str, Any], strip_tracks: bool = False) -> dict[str, Any]:
    clean_events = [
        {
            **ev,
            "source_refs": [dict(r) for r in ev.get("source_refs", [])] if isinstance(ev.get("source_refs"), list) else [],
        }
        for ev in score.get("events", [])
    ]
    normalized_tracks = (
        normalize_editor_tracks(score.get("editor_tracks_v1"), clean_events)
        if not strip_tracks and score.get("editor_tracks_v1") is not None
        else None
    )
    base = {k: v for k, v in score.items() if k != "editor_tracks_v1"}
    cleaned = _strip_paths_deep(
        {
            **base,
            "measures": [dict(m) for m in score.get("measures", [])],
            "tempos": [dict(t) for t in score.get("tempos", [])],
            "events": clean_events,
            "warnings": list(score.get("warnings") or []),
            "unsupported_issues": list(score.get("unsupported_issues") or []),
            "metadata": dict(score.get("metadata") or {}),
        }
    )
    if normalized_tracks is not None:
        cleaned["editor_tracks_v1"] = normalized_tracks
    return cleaned


def _assert_valid_score_wire(raw: Any, label: str, strip_tracks: bool = False) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise ProjectFormatError(f"{label} 缺少有效的曲谱对象。")
    if raw.get("schema_version") != 1:
        raise ProjectFormatError(f"{label} 不受支持的 schema_version: {raw.get('schema_version')!r}")
    if (
        not isinstance(raw.get("measures"), list)
        or not isinstance(raw.get("tempos"), list)
        or not isinstance(raw.get("events"), list)
    ):
        raise ProjectFormatError(f"{label} 缺少 measures / tempos / events 数组。")
    if not isinstance(raw.get("parts"), list) or not isinstance(raw.get("part_names"), dict):
        raise ProjectFormatError(f"{label} 缺少有效的声部信息。")
    try:
        parse_fraction_value(raw["total_q"])
        for m in raw["measures"]:
            start_q = parse_fraction_value(m["start_q"])
            end_q = parse_fraction_value(m["end_q"])
            length_q = parse_fraction_value(m["length_q"])
            nominal_q = parse_fraction_value(m["nominal_q"])
            if nominal_q <= 0 or length_q <= 0 or end_q <= start_q:
                raise ValueError("Non-positive measure span")
        for t in raw["tempos"]:
            parse_fraction_value(t["onset_q"])
            if parse_fraction_value(t["quarter_bpm"]) <= 0:
                raise ValueError("Non-positive BPM")
        seen_ids: set[str] = set()
        for idx, ev in enumerate(raw["events"]):
            eid = ev.get("id", "").strip() if isinstance(ev.get("id"), str) else ""
            if not eid or eid in seen_ids:
                raise ValueError(f"Invalid or duplicate event id at index {idx}")
            seen_ids.add(eid)
            midi = ev.get("midi")
            if not isinstance(midi, int) or isinstance(midi, bool) or midi < 0 or midi > 127:
                raise ValueError(f"Invalid midi on event '{eid}'")
            onset = parse_fraction_value(ev["onset_q"])
            dur = parse_fraction_value(ev["duration_q"])
            if onset < 0 or dur <= 0:
                raise ValueError(f"Invalid timing on event '{eid}'")
    except Exception as exc:
        raise ProjectFormatError(f"{label} 分数拍或音符字段无效: {exc}") from exc
    return sanitize_score_for_project(raw, strip_tracks)


def _normalize_preview_settings(raw: Any) -> dict[str, Any]:
    src = raw if isinstance(raw, dict) else {}
    timbre = src.get("timbre") if src.get("timbre") in _VALID_TIMBRES else "music_box"
    vol_raw = src.get("volume", 0.75)
    volume = max(0.0, min(1.0, float(vol_raw))) if isinstance(vol_raw, (int, float)) and not isinstance(vol_raw, bool) else 0.75
    loop_enabled = bool(src.get("loopEnabled", False))
    loop_start = max(0.0, float(src.get("loopStartQ", 0.0))) if isinstance(src.get("loopStartQ"), (int, float)) else 0.0
    loop_end = max(loop_start, float(src.get("loopEndQ", max(loop_start, 4.0)))) if isinstance(src.get("loopEndQ"), (int, float)) else max(loop_start, 4.0)
    return {
        "timbre": timbre,
        "volume": volume,
        "loopEnabled": loop_enabled,
        "loopStartQ": loop_start,
        "loopEndQ": loop_end,
    }


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def validate_and_sanitize_project(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise ProjectFormatError("工程文件根节点必须是 JSON 对象。")
    if raw.get("schema_version") != 1:
        raise ProjectFormatError(f"不支持的工程版本 schema_version={raw.get('schema_version')!r}。")
    active_rev = raw.get("active_revision")
    if not isinstance(active_rev, dict):
        raise ProjectFormatError("工程文件缺少 active_revision 字段。")
    active_score = _assert_valid_score_wire(active_rev.get("score"), "active_revision.score")

    source = None
    if raw.get("source") is not None:
        src_obj = raw["source"]
        if not isinstance(src_obj, dict):
            raise ProjectFormatError("工程文件 source 字段格式无效。")
        kind = src_obj.get("kind")
        if kind not in ("midi", "musicxml"):
            raise ProjectFormatError("工程文件 source.kind 必须是 midi 或 musicxml。")
        source = {
            "filename": clean_filename_only(str(src_obj.get("filename", "source")), "source"),
            "kind": kind,
            "score": _assert_valid_score_wire(src_obj.get("score"), "source.score", strip_tracks=True),
        }

    variants: dict[str, dict[str, Any]] = {}
    if isinstance(raw.get("variants"), dict):
        for k, v in raw["variants"].items():
            if v is not None:
                variants[str(k)] = _assert_valid_score_wire(v, f"variants.{k}")

    mode_raw = raw.get("mode")
    mode = mode_raw if mode_raw in ("manual", "arranged", "draft_import") else ("draft_import" if source else "manual")

    project_id = raw.get("project_id")
    if not isinstance(project_id, str) or not project_id.strip():
        project_id = f"proj_{int(datetime.now(timezone.utc).timestamp() * 1000)}"
    else:
        project_id = project_id.strip()

    title_raw = raw.get("title")
    title = (
        _strip_paths_deep(title_raw).strip()
        if isinstance(title_raw, str)
        else (clean_filename_only(source["filename"], "") if source else "")
    ) or "未命名八音盒作品"

    updated_at = raw.get("updated_at")
    if not isinstance(updated_at, str) or not updated_at.strip():
        updated_at = _now_iso()

    active_out: dict[str, Any] = {
        "score": active_score,
        "arrange_selection": _strip_paths_deep(active_rev.get("arrange_selection"))
        if isinstance(active_rev.get("arrange_selection"), dict)
        else None,
    }
    for k in ("melody_part", "melody_staff", "melody_voice"):
        if isinstance(active_rev.get(k), str):
            active_out[k] = active_rev[k]

    out: dict[str, Any] = {
        "schema_version": 1,
        "project_id": project_id,
        "title": title,
        "updated_at": updated_at,
        "mode": mode,
        "source": source,
        "variants": variants,
        "active_revision": active_out,
        "preview_settings": _normalize_preview_settings(raw.get("preview_settings")),
    }

    if isinstance(raw.get("arrangement_groups"), list):
        groups_out: list[dict[str, Any]] = []
        for idx, grp in enumerate(raw["arrangement_groups"]):
            if not isinstance(grp, dict):
                raise ProjectFormatError(f"工程文件 arrangement_groups[{idx}] 格式无效。")
            gid = grp.get("group_id").strip() if isinstance(grp.get("group_id"), str) and grp.get("group_id").strip() else f"grp_{idx + 1}"
            snaps_raw = grp.get("snapshots") if isinstance(grp.get("snapshots"), dict) else {}
            edited_raw = grp.get("edited_variants") if isinstance(grp.get("edited_variants"), dict) else {}
            snaps: dict[str, Any] = {}
            if snaps_raw.get("sparse"):
                snaps["sparse"] = _assert_valid_score_wire(snaps_raw["sparse"], f"{gid}.snapshots.sparse", strip_tracks=True)
            if snaps_raw.get("flowing"):
                snaps["flowing"] = _assert_valid_score_wire(snaps_raw["flowing"], f"{gid}.snapshots.flowing", strip_tracks=True)
            edited: dict[str, Any] = {}
            if edited_raw.get("sparse"):
                edited["sparse"] = _assert_valid_score_wire(edited_raw["sparse"], f"{gid}.edited_variants.sparse")
            if edited_raw.get("flowing"):
                edited["flowing"] = _assert_valid_score_wire(edited_raw["flowing"], f"{gid}.edited_variants.flowing")
            groups_out.append(
                {
                    "group_id": gid,
                    "label": (_strip_paths_deep(grp.get("label")).strip() if isinstance(grp.get("label"), str) else "") or gid,
                    "created_at": grp["created_at"] if isinstance(grp.get("created_at"), str) else _now_iso(),
                    "options": _strip_paths_deep(grp["options"]) if isinstance(grp.get("options"), dict) else {},
                    "selected": _strip_paths_deep(grp["selected"]) if isinstance(grp.get("selected"), dict) else None,
                    "analysis": _strip_paths_deep(grp["analysis"]) if isinstance(grp.get("analysis"), dict) else {},
                    "changes": _strip_paths_deep(grp["changes"]) if isinstance(grp.get("changes"), dict) else {},
                    "snapshots": snaps,
                    "edited_variants": edited,
                    "active_variant": "flowing" if grp.get("active_variant") == "flowing" else "sparse",
                }
            )
        out["arrangement_groups"] = groups_out

    if "active_group_id" in raw:
        out["active_group_id"] = raw["active_group_id"] if isinstance(raw["active_group_id"], str) else None
    if raw.get("active_variant_key") in ("sparse", "flowing", "custom_draft", None) and "active_variant_key" in raw:
        out["active_variant_key"] = raw["active_variant_key"]
    if "custom_draft" in raw:
        out["custom_draft"] = None if raw["custom_draft"] is None else _assert_valid_score_wire(raw["custom_draft"], "custom_draft")
    if isinstance(raw.get("phrase_comparisons"), list):
        comps: list[dict[str, Any]] = []
        for idx, item in enumerate(raw["phrase_comparisons"]):
            if not isinstance(item, dict):
                raise ProjectFormatError(f"乐句对照 {idx + 1} 格式无效。")
            comps.append(
                {
                    "id": str(item["id"]),
                    "name": _strip_paths_deep(str(item.get("name", f"乐句对照 {idx + 1}")).strip()),
                    "slotKey": str(item.get("slotKey", "target")),
                    "fromMeasure": int(item["fromMeasure"]),
                    "toMeasure": int(item["toMeasure"]),
                    "before": _assert_valid_score_wire(item["before"], f"乐句对照 {idx + 1} 原稿"),
                    "after": _assert_valid_score_wire(item["after"], f"乐句对照 {idx + 1} 改稿"),
                    **({"summary": _strip_paths_deep(item["summary"])} if isinstance(item.get("summary"), str) else {}),
                }
            )
        out["phrase_comparisons"] = comps
    return out


def encode_project_bytes(
    project: dict[str, Any],
    *,
    compress_threshold: int = COMPRESSION_THRESHOLD,
) -> bytes:
    """Encode a ProjectV1 dict to UTF-8 bytes compatible with web/src/projectStore.ts."""
    clean = validate_and_sanitize_project(project)
    plain = (json.dumps(clean, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
    if len(plain) < compress_threshold:
        return plain
    zipped = gzip.compress(plain)
    envelope = {
        "schema_version": 2,
        "encoding": "gzip+base64",
        "byte_length": len(plain),
        "payload": base64.b64encode(zipped).decode("ascii"),
    }
    packed = json.dumps(envelope, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return packed if len(packed) < len(plain) else plain


def decode_project_bytes(raw_bytes: bytes) -> dict[str, Any]:
    """Decode plain v1 or gzip+base64 v2 .musicbox.json bytes into a sanitized ProjectV1 dict."""
    try:
        parsed = json.loads(raw_bytes.decode("utf-8"))
    except Exception as exc:
        raise ProjectFormatError(f"工程文件 JSON 解析失败: {exc}") from exc

    if isinstance(parsed, dict) and parsed.get("schema_version") == 2:
        size = parsed.get("byte_length")
        if (
            parsed.get("encoding") != "gzip+base64"
            or not isinstance(parsed.get("payload"), str)
            or not isinstance(size, int)
            or isinstance(size, bool)
            or size <= 0
        ):
            raise ProjectFormatError("工程压缩格式或长度无效。")
        try:
            raw_gz = base64.b64decode(parsed["payload"].encode("ascii"), validate=True)
            unpacked = gzip.decompress(raw_gz)
        except Exception as exc:
            raise ProjectFormatError("工程压缩数据损坏或不完整。") from exc
        if len(unpacked) != size:
            raise ProjectFormatError("工程压缩数据损坏或不完整。")
        try:
            inner = json.loads(unpacked.decode("utf-8"))
        except Exception as exc:
            raise ProjectFormatError(f"工程文件 JSON 解析失败: {exc}") from exc
        return validate_and_sanitize_project(inner)

    return validate_and_sanitize_project(parsed)


def save_project_file(path: Path, project: dict[str, Any], *, compress_threshold: int = COMPRESSION_THRESHOLD) -> int:
    data = encode_project_bytes(copy.deepcopy(project), compress_threshold=compress_threshold)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return len(data)


def load_project_file(path: Path) -> dict[str, Any]:
    return decode_project_bytes(path.read_bytes())
