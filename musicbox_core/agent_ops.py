"""Shared Python transactional interpreter for AI workbench batch operations and phrase candidates.

Keeps 1:1 behavioral parity with ``web/src/agentEdits.ts`` and ``web/src/phrase.ts`` so Live
and Headless modes produce identical ScoreWire states, stats, dry-run hints, and error codes.
"""
from __future__ import annotations

import copy
from fractions import Fraction as F
import math
import re
from typing import Any

from .model import ALLOWED_MIDI, pitch_name

MAX_AGENT_BATCH_OPS = 128
MAX_APPEND_MEASURES_PER_OP = 32
MAX_BATCH_NOTE_DELTA = 1024
MAX_EDITOR_TRACKS = 8
MAX_SCORE_MEASURES = 5000

MELODY_TRACK_ID = "melody"
ACCOMP_TRACK_ID = "accompaniment"

_STRICT_RATIONAL_RE = re.compile(r"^-?(?:\d+/\d+|\d+(?:\.\d+)?)$")
_ALLOWED_UPDATE_KEYS = frozenset({"midi", "onset_q", "duration_q", "velocity"})
_FORBIDDEN_KEYS = frozenset({"__proto__", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty"})
_VALID_TRACK_TIMBRES = frozenset(
    {"inherit", "music_box", "music_box_warm", "soft_music_box", "piano", "glockenspiel"}
)

PHRASE_MODE_LABELS: dict[str, str] = {
    "thin_accompaniment": "伴奏减密",
    "octave_up": "提高八度",
    "octave_down": "降低八度",
    "match_register": "沿用首次乐句音区",
    "custom": "AI 自由编排",
}


def default_profile() -> dict[str, Any]:
    return {
        "id": "musicbox-30-v1",
        "pitches": sorted(ALLOWED_MIDI),
        "min_bpm": 100,
        "max_bpm": 220,
        "min_repeat_q": "1",
    }


def format_fraction(val: F) -> str:
    return str(val.numerator) if val.denominator == 1 else f"{val.numerator}/{val.denominator}"


def parse_fraction_value(raw: Any) -> F:
    if isinstance(raw, F):
        return raw
    if isinstance(raw, bool):
        raise ValueError("Boolean is not a valid rational")
    if isinstance(raw, int):
        return F(raw, 1)
    if isinstance(raw, float):
        if not math.isfinite(raw):
            raise ValueError("Non-finite float")
        return F(str(raw))
    if isinstance(raw, str):
        s = raw.strip()
        if not s:
            raise ValueError("Empty rational string")
        return F(s)
    raise ValueError(f"Unsupported rational type: {type(raw).__name__}")


def _js_round(value: float) -> int:
    """Match JavaScript Math.round (half towards +infinity)."""
    return int(math.floor(value + 0.5))


def _is_int(raw: Any) -> bool:
    return isinstance(raw, int) and not isinstance(raw, bool)


def _is_number(raw: Any) -> bool:
    return isinstance(raw, (int, float)) and not isinstance(raw, bool) and math.isfinite(raw)


def _is_safe_key(raw: Any) -> bool:
    return isinstance(raw, str) and 0 < len(raw) <= 64 and raw not in _FORBIDDEN_KEYS


def _clamp_track_volume(raw: Any, fallback: float = 1.0) -> float:
    if not _is_number(raw):
        return fallback
    return max(0.0, min(1.0, _js_round(float(raw) * 1000.0) / 1000.0))


def _normalize_track_timbre(raw: Any) -> str:
    if raw in (None, "inherit"):
        return "inherit"
    return raw if isinstance(raw, str) and raw in _VALID_TRACK_TIMBRES else "inherit"


def _normalize_track_name(raw: Any, fallback: str) -> str:
    if not isinstance(raw, str):
        return fallback
    trimmed = raw.strip().replace("\0", "")
    return trimmed or fallback


def _default_tracks() -> list[dict[str, Any]]:
    return [
        {"id": MELODY_TRACK_ID, "name": "旋律", "timbre": "inherit", "volume": 1, "mute": False, "solo": False},
        {"id": ACCOMP_TRACK_ID, "name": "伴奏", "timbre": "inherit", "volume": 1, "mute": False, "solo": False},
    ]


def _normalize_mixer_settings(raw: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    gain_raw = raw.get("gainDb")
    if _is_number(gain_raw):
        gain = max(-60.0, min(12.0, _js_round(float(gain_raw) * 10.0) / 10.0))
        if gain:
            out["gainDb"] = gain
    pan_raw = raw.get("pan")
    if _is_number(pan_raw):
        pan = max(-1.0, min(1.0, _js_round(float(pan_raw) * 100.0) / 100.0))
        if pan:
            out["pan"] = pan
    return out


def normalize_editor_tracks(raw: Any, events: list[dict[str, Any]]) -> dict[str, Any]:
    src = raw if isinstance(raw, dict) else {}
    ordered = src.get("ordered") is True
    defaults = _default_tracks()
    tracks_by_id: dict[str, dict[str, Any]] = {}
    if not ordered:
        tracks_by_id[MELODY_TRACK_ID] = dict(defaults[0])
        tracks_by_id[ACCOMP_TRACK_ID] = dict(defaults[1])
    custom_tracks: list[dict[str, Any]] = []

    raw_tracks = src.get("tracks")
    if isinstance(raw_tracks, list):
        for item in raw_tracks:
            if not isinstance(item, dict):
                continue
            tid = item.get("id", "").strip() if isinstance(item.get("id"), str) else ""
            if not _is_safe_key(tid):
                continue
            if not ordered and tid in (MELODY_TRACK_ID, ACCOMP_TRACK_ID):
                base = tracks_by_id[tid]
                tracks_by_id[tid] = {
                    "id": tid,
                    "name": _normalize_track_name(item.get("name"), base["name"]),
                    "timbre": _normalize_track_timbre(item.get("timbre")),
                    "volume": _clamp_track_volume(item.get("volume"), 1.0),
                    "mute": bool(item.get("mute")),
                    "solo": bool(item.get("solo")),
                    **_normalize_mixer_settings(item),
                }
                continue
            if tid in tracks_by_id or len(tracks_by_id) >= MAX_EDITOR_TRACKS:
                continue
            norm_custom = {
                "id": tid,
                "name": _normalize_track_name(item.get("name"), f"音轨 {len(tracks_by_id) + 1}"),
                "timbre": _normalize_track_timbre(item.get("timbre")),
                "volume": _clamp_track_volume(item.get("volume"), 1.0),
                "mute": bool(item.get("mute")),
                "solo": bool(item.get("solo")),
                **_normalize_mixer_settings(item),
            }
            tracks_by_id[tid] = norm_custom
            custom_tracks.append(norm_custom)

    if ordered:
        normalized_tracks = custom_tracks if custom_tracks else defaults
    else:
        normalized_tracks = [tracks_by_id[MELODY_TRACK_ID], tracks_by_id[ACCOMP_TRACK_ID], *custom_tracks]

    valid_track_ids = {t["id"] for t in normalized_tracks}
    valid_event_ids = {ev["id"] for ev in events if _is_safe_key(ev.get("id"))}

    clean_note_tracks: dict[str, str] = {}
    raw_note_tracks = src.get("note_tracks")
    if isinstance(raw_note_tracks, dict):
        for ev_id, target_trk in raw_note_tracks.items():
            if not _is_safe_key(ev_id) or ev_id not in valid_event_ids:
                continue
            if not _is_safe_key(target_trk) or target_trk not in valid_track_ids:
                continue
            clean_note_tracks[ev_id] = target_trk

    result: dict[str, Any] = {
        "tracks": normalized_tracks,
        "note_tracks": clean_note_tracks,
    }
    if ordered and custom_tracks:
        result["ordered"] = True
    return result


def resolve_fallback_track_id_for_role(role: str | None) -> str:
    return ACCOMP_TRACK_ID if role == "accompaniment" else MELODY_TRACK_ID


def _get_imported_track_groups(score: dict[str, Any]) -> list[dict[str, Any]]:
    counts: dict[str, int] = {}
    for ev in score.get("events", []):
        part = ev.get("part")
        if part:
            counts[part] = counts.get(part, 0) + 1
    seen: list[str] = []
    for p in list(score.get("parts") or []) + list(counts.keys()):
        if p in counts and p not in seen:
            seen.append(p)
    part_names = score.get("part_names") or {}
    return [{"part": p, "name": _normalize_track_name(part_names.get(p), p), "noteCount": counts[p]} for p in seen]


def get_normalized_tracks_for_score(score: dict[str, Any]) -> dict[str, Any]:
    events = score.get("events", [])
    if "editor_tracks_v1" not in score or score.get("editor_tracks_v1") is None:
        meta = score.get("metadata") or {}
        if (
            events
            and all(ev.get("role") == "source" for ev in events)
            and (meta.get("source_format") == "midi" or len(score.get("parts") or []) > 1)
        ):
            groups = _get_imported_track_groups(score)
            if 0 < len(groups) <= MAX_EDITOR_TRACKS:
                by_part = {g["part"]: f"import_{idx + 1}" for idx, g in enumerate(groups)}
                return {
                    "ordered": True,
                    "tracks": [
                        {
                            "id": by_part[g["part"]],
                            "name": g["name"],
                            "timbre": "inherit",
                            "volume": 1,
                            "mute": False,
                            "solo": False,
                        }
                        for g in groups
                    ],
                    "note_tracks": {
                        ev["id"]: by_part[ev["part"]]
                        for ev in events
                        if ev.get("part") and ev["part"] in by_part
                    },
                }
        if meta.get("variant") in ("sparse", "flowing"):
            tracks = _default_tracks()
            part_names = score.get("part_names") or {}
            tracks[0]["name"] = _normalize_track_name(part_names.get("P1"), tracks[0]["name"])
            tracks[1]["name"] = _normalize_track_name(part_names.get("P2"), tracks[1]["name"])
            return {"tracks": tracks, "note_tracks": {}}
    return normalize_editor_tracks(score.get("editor_tracks_v1"), events)


def resolve_note_track_id_from_normalized(tracks_meta: dict[str, Any], ev: dict[str, Any]) -> str:
    valid_ids = {t["id"] for t in tracks_meta["tracks"]}
    ev_id = ev.get("id")
    if _is_safe_key(ev_id) and ev_id in tracks_meta["note_tracks"]:
        mapped = tracks_meta["note_tracks"][ev_id]
        if _is_safe_key(mapped) and mapped in valid_ids:
            return mapped
    fallback = resolve_fallback_track_id_for_role(ev.get("role"))
    if fallback in valid_ids:
        return fallback
    return tracks_meta["tracks"][0]["id"] if tracks_meta["tracks"] else fallback


def resolve_note_track_id(score: dict[str, Any], ev: dict[str, Any]) -> str:
    return resolve_note_track_id_from_normalized(get_normalized_tracks_for_score(score), ev)


def resolve_valid_active_track_id(score: dict[str, Any], active_track_id: str | None) -> str:
    meta = get_normalized_tracks_for_score(score)
    if active_track_id and any(t["id"] == active_track_id for t in meta["tracks"]):
        return active_track_id
    return meta["tracks"][0]["id"] if meta["tracks"] else MELODY_TRACK_ID


def build_track_export_layout(score: dict[str, Any]) -> dict[str, Any]:
    meta = get_normalized_tracks_for_score(score)
    return {
        "tracks": [{"id": t["id"], "name": t["name"]} for t in meta["tracks"]],
        "assignments": [
            {"event_id": ev["id"], "track_id": resolve_note_track_id_from_normalized(meta, ev)}
            for ev in score.get("events", [])
        ],
    }


def add_track_on_score(score: dict[str, Any], raw_name: str | None = None) -> dict[str, Any] | None:
    meta = get_normalized_tracks_for_score(score)
    if len(meta["tracks"]) >= MAX_EDITOR_TRACKS:
        return None
    used = {t["id"] for t in meta["tracks"]}
    idx = 1
    while f"trk_{idx}" in used:
        idx += 1
    next_id = f"trk_{idx}"
    name = _normalize_track_name(raw_name, f"音轨 {len(meta['tracks']) + 1}")
    next_track = {
        "id": next_id,
        "name": name,
        "timbre": "inherit",
        "volume": 1,
        "mute": False,
        "solo": False,
    }
    out = dict(score)
    out["editor_tracks_v1"] = {
        **meta,
        "tracks": [*meta["tracks"], next_track],
        "note_tracks": dict(meta["note_tracks"]),
    }
    return out


def sort_note_events(events: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return sorted(
        events,
        key=lambda ev: (parse_fraction_value(ev["onset_q"]), int(ev["midi"]), str(ev["id"])),
    )


def generate_unique_event_id(existing: list[dict[str, Any]], prefix: str = "usr") -> str:
    used = {ev["id"] for ev in existing}
    pattern = re.compile(rf"^{re.escape(prefix)}_(\d+)$")
    max_num = 0
    for eid in used:
        m = pattern.match(str(eid))
        if m:
            n = int(m.group(1))
            if n > max_num:
                max_num = n
    idx = max_num + 1
    while f"{prefix}_{idx:05d}" in used:
        idx += 1
    return f"{prefix}_{idx:05d}"


def new_blank_score(
    title: str = "未命名八音盒作品",
    *,
    measure_count: int = 4,
    beats: int = 4,
    beat_type: int = 4,
    bpm: str = "120",
) -> dict[str, Any]:
    count = max(1, min(MAX_SCORE_MEASURES, int(measure_count)))
    nominal_q = F(int(beats) * 4, int(beat_type))
    nominal_str = format_fraction(nominal_q)
    measures: list[dict[str, Any]] = []
    cursor = F(0)
    for idx in range(count):
        end_q = cursor + nominal_q
        measures.append(
            {
                "measure_index": idx,
                "measure": str(idx + 1),
                "start_q": format_fraction(cursor),
                "end_q": format_fraction(end_q),
                "length_q": nominal_str,
                "nominal_q": nominal_str,
                "beats": int(beats),
                "beat_type": int(beat_type),
                "implicit": False,
            }
        )
        cursor = end_q
    bpm_str = format_fraction(parse_fraction_value(bpm))
    return {
        "schema_version": 1,
        "source_sha256": None,
        "parts": ["P1"],
        "part_names": {"P1": "Music Box"},
        "total_q": format_fraction(cursor),
        "measure_count": len(measures),
        "event_count": 0,
        "measures": measures,
        "tempos": [{"onset_q": "0", "quarter_bpm": bpm_str, "source": "score"}],
        "events": [],
        "warnings": [],
        "unsupported_issues": [],
        "metadata": {"title": title or "未命名八音盒作品", "manual": True},
    }


def add_measure_to_score(score: dict[str, Any]) -> dict[str, Any]:
    measures_in = score.get("measures", [])
    if len(measures_in) >= MAX_SCORE_MEASURES:
        raise ValueError(f"谱面总小节数不能超过 {MAX_SCORE_MEASURES} 小节，请检查输入的拍位或时值。")
    last = measures_in[-1] if measures_in else None
    beats = int(last["beats"]) if last and last.get("beats") is not None else 4
    beat_type = int(last["beat_type"]) if last and last.get("beat_type") is not None else 4
    raw_nominal = parse_fraction_value(last["nominal_q"]) if last else F(beats * 4, beat_type)
    nominal_q = raw_nominal if raw_nominal > 0 else F(4)
    start_q = parse_fraction_value(last["end_q"]) if last else F(0)
    end_q = start_q + nominal_q
    next_index = len(measures_in)
    next_label = str(next_index + 1)
    if last is not None:
        m = re.match(r"^\s*(\d+)", str(last.get("measure", "")))
        if m and int(m.group(1)) >= 1:
            next_label = str(int(m.group(1)) + 1)
    next_measure = {
        "measure_index": next_index,
        "measure": next_label,
        "start_q": format_fraction(start_q),
        "end_q": format_fraction(end_q),
        "length_q": format_fraction(nominal_q),
        "nominal_q": format_fraction(nominal_q),
        "beats": beats,
        "beat_type": beat_type,
        "implicit": False,
    }
    measures = [*measures_in, next_measure]
    return {
        **score,
        "measures": measures,
        "measure_count": len(measures),
        "total_q": next_measure["end_q"],
    }


def ensure_score_covers_end(score: dict[str, Any], end_q: F) -> dict[str, Any]:
    base_measures = list(score.get("measures", []))
    if not base_measures:
        base_measures = add_measure_to_score({**score, "measures": []})["measures"]
    last = base_measures[-1]
    last_end = parse_fraction_value(last["end_q"])
    if last_end >= end_q:
        return {
            **score,
            "measures": base_measures,
            "measure_count": len(base_measures),
            "total_q": last["end_q"],
        }
    beats = int(last.get("beats", 4))
    beat_type = int(last.get("beat_type", 4))
    raw_nominal = parse_fraction_value(last["nominal_q"])
    nominal_q = raw_nominal if raw_nominal > 0 else F(4)
    gap = end_q - last_end
    num = gap.numerator * nominal_q.denominator
    den = gap.denominator * nominal_q.numerator
    needed = (num + den - 1) // den
    max_add = max(0, MAX_SCORE_MEASURES - len(base_measures))
    if needed > max_add:
        raise ValueError(f"谱面总小节数不能超过 {MAX_SCORE_MEASURES} 小节，请检查输入的拍位或时值。")
    nominal_str = format_fraction(nominal_q)
    m = re.match(r"^\s*(\d+)", str(last.get("measure", "")))
    parsed_last = int(m.group(1)) if m and int(m.group(1)) >= 1 else None
    cursor = last_end
    for idx_add in range(needed):
        next_end = cursor + nominal_q
        idx = len(base_measures)
        base_measures.append(
            {
                "measure_index": idx,
                "measure": str(parsed_last + idx_add + 1) if parsed_last is not None else str(idx + 1),
                "start_q": format_fraction(cursor),
                "end_q": format_fraction(next_end),
                "length_q": nominal_str,
                "nominal_q": nominal_str,
                "beats": beats,
                "beat_type": beat_type,
                "implicit": False,
            }
        )
        cursor = next_end
    return {
        **score,
        "measures": base_measures,
        "measure_count": len(base_measures),
        "total_q": base_measures[-1]["end_q"],
    }


def _fail_op(op_index: int | None, code: str, message: str) -> dict[str, Any]:
    return {
        "ok": False,
        "status": "error",
        "code": code,
        "message": message,
        "op_index": op_index,
    }


def _empty_stats() -> dict[str, Any]:
    return {
        "addedCount": 0,
        "updatedCount": 0,
        "deletedCount": 0,
        "assignedTrackCount": 0,
        "appendedMeasuresCount": 0,
        "createdNoteIds": [],
        "updatedNoteIds": [],
        "deletedNoteIds": [],
        "reassignedNoteIds": [],
        "affectedMeasures": [],
        "focusOnsetQ": None,
        "focusMidi": None,
        "focusNoteId": None,
        "mechanismChanged": False,
    }


def _parse_strict_rational(raw: Any, op_index: int, field_name: str) -> tuple[F, str] | dict[str, Any]:
    if not isinstance(raw, str):
        return _fail_op(op_index, "INVALID_OPERATION", f"字段 '{field_name}' 必须是字符串格式有理数。")
    trimmed = raw.strip()
    if not trimmed or not _STRICT_RATIONAL_RE.match(trimmed):
        return _fail_op(op_index, "INVALID_RATIONAL", f"字段 '{field_name}' 不是有效有理数字符串: {raw!r}")
    try:
        parsed = F(trimmed)
        return parsed, format_fraction(parsed)
    except (ValueError, ZeroDivisionError):
        return _fail_op(op_index, "INVALID_RATIONAL", f"字段 '{field_name}' 无法解析为分数: '{trimmed}'。")


def _validate_midi(
    raw: Any,
    allowed_set: set[int],
    op_index: int,
    enforce_allowed: bool = True,
) -> int | dict[str, Any]:
    if not _is_int(raw):
        return _fail_op(op_index, "INVALID_OPERATION", "字段 'midi' 必须是整数 MIDI 音高。")
    if raw < 0 or raw > 127:
        return _fail_op(op_index, "INVALID_PITCH", f"MIDI 音高 {raw} 超出 0..127 范围。")
    if enforce_allowed and allowed_set and raw not in allowed_set:
        return _fail_op(op_index, "DISALLOWED_PITCH", f"MIDI 音高 {raw} 不在当前 30 音机芯可用范围内。")
    return int(raw)


def _validate_velocity(raw: Any, op_index: int) -> int | dict[str, Any]:
    if not _is_int(raw):
        return _fail_op(op_index, "INVALID_OPERATION", "字段 'velocity' 必须是整数。")
    if raw < 1 or raw > 127:
        return _fail_op(op_index, "INVALID_VELOCITY", f"力度 {raw} 超出 1..127 允许范围。")
    return int(raw)


def _resolve_note_onset_input(work: dict[str, Any], raw_op: dict[str, Any], op_index: int) -> tuple[F, str] | dict[str, Any]:
    onset_raw = raw_op.get("onset_q")
    if onset_raw is not None and str(onset_raw).strip() != "":
        return _parse_strict_rational(onset_raw, op_index, "onset_q")
    measure_num = raw_op.get("measure")
    measures = work.get("measures", [])
    if not _is_int(measure_num) or measure_num < 1 or measure_num > len(measures):
        return _fail_op(op_index, "OUT_OF_SCORE_BOUNDS", f"字段 'measure' 必须是 1..{len(measures)} 之间的整数。")
    bar = measures[measure_num - 1]
    offset_val = F(0)
    if raw_op.get("measure_offset_q") is not None:
        parsed_off = _parse_strict_rational(raw_op["measure_offset_q"], op_index, "measure_offset_q")
        if isinstance(parsed_off, dict):
            return parsed_off
        if parsed_off[0] < 0:
            return _fail_op(op_index, "OUT_OF_SCORE_BOUNDS", "measure_offset_q 不能小于 0。")
        offset_val = parsed_off[0]
    abs_val = parse_fraction_value(bar["start_q"]) + offset_val
    return abs_val, format_fraction(abs_val)


def _validate_measure_range(
    work: dict[str, Any],
    from_raw: Any,
    to_raw: Any,
    op_index: int,
) -> tuple[int, int, F, F] | dict[str, Any]:
    measures = work.get("measures", [])
    if (
        not _is_int(from_raw)
        or not _is_int(to_raw)
        or from_raw < 1
        or to_raw < from_raw
        or to_raw > len(measures)
    ):
        return _fail_op(
            op_index,
            "OUT_OF_SCORE_BOUNDS",
            f"小节范围 [{from_raw}, {to_raw}] 超出当前 1..{len(measures)} 小节。",
        )
    return (
        int(from_raw),
        int(to_raw),
        parse_fraction_value(measures[from_raw - 1]["start_q"]),
        parse_fraction_value(measures[to_raw - 1]["end_q"]),
    )


def _is_protected_melody_event(score: dict[str, Any], ev: dict[str, Any]) -> bool:
    return ev.get("role") == "melody" or resolve_note_track_id(score, ev) == MELODY_TRACK_ID


def _snap_midi_to_allowed(midi: int, allowed_list: list[int]) -> int | None:
    pc = midi % 12
    candidates = [p for p in allowed_list if p % 12 == pc]
    if not candidates:
        return None
    best = candidates[0]
    best_dist = abs(best - midi)
    for c in candidates[1:]:
        d = abs(c - midi)
        if d < best_dist:
            best = c
            best_dist = d
    return best


def _find_measure_number_for_onset(score: dict[str, Any], onset_q_str: str) -> int | None:
    measures = score.get("measures", [])
    if not measures:
        return None
    try:
        onset_val = parse_fraction_value(onset_q_str)
    except ValueError:
        return None
    for m in measures:
        try:
            start = parse_fraction_value(m["start_q"])
            end = parse_fraction_value(m["end_q"])
            if start <= onset_val < end:
                return int(m["measure_index"]) + 1
        except (ValueError, KeyError):
            continue
    return int(measures[-1]["measure_index"]) + 1


def _strip_editor_tracks(score: dict[str, Any]) -> dict[str, Any]:
    out = dict(score)
    out.pop("editor_tracks_v1", None)
    return out


def _are_scores_mechanism_identical(a: dict[str, Any], b: dict[str, Any]) -> bool:
    sa = _strip_editor_tracks(a)
    sb = _strip_editor_tracks(b)
    return (
        sa.get("total_q") == sb.get("total_q")
        and sa.get("measure_count") == sb.get("measure_count")
        and sa.get("event_count") == sb.get("event_count")
        and sa.get("tempos") == sb.get("tempos")
        and sa.get("measures") == sb.get("measures")
        and sa.get("events") == sb.get("events")
    )


def _tracks_equal_semantic(a: dict[str, Any], b: dict[str, Any]) -> bool:
    norm_a = get_normalized_tracks_for_score(a)
    norm_b = get_normalized_tracks_for_score(b)
    if norm_a["tracks"] != norm_b["tracks"]:
        return False
    ev_a = a.get("events", [])
    ev_b = b.get("events", [])
    if len(ev_a) != len(ev_b):
        return False
    b_map = {ev["id"]: ev for ev in ev_b}
    for item_a in ev_a:
        item_b = b_map.get(item_a["id"])
        if item_b is None:
            return False
        if resolve_note_track_id(a, item_a) != resolve_note_track_id(b, item_b):
            return False
    return True


def _are_events_physically_identical(a: dict[str, Any], b: dict[str, Any]) -> bool:
    return (
        a.get("midi") == b.get("midi")
        and a.get("onset_q") == b.get("onset_q")
        and a.get("duration_q") == b.get("duration_q")
        and a.get("velocity") == b.get("velocity")
        and a.get("role") == b.get("role")
    )


def collect_live_mechanism_hints(score: dict[str, Any], profile: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    """Lightweight deterministic 30-note mechanism check matching web/src/liveMechanismHints.ts."""
    prof = profile or default_profile()
    allowed_set = set(prof.get("pitches") or sorted(ALLOWED_MIDI))
    min_bpm = F(int(round(float(prof.get("min_bpm", 100)))))
    max_bpm = F(int(round(float(prof.get("max_bpm", 220)))))
    min_repeat = parse_fraction_value(prof.get("min_repeat_q", "1"))

    issues: list[dict[str, Any]] = []
    for t in score.get("tempos", []):
        bpm = parse_fraction_value(t["quarter_bpm"])
        if bpm < min_bpm or bpm > max_bpm:
            issues.append(
                {
                    "code": "tempo_out_of_range",
                    "severity": "error",
                    "message": f"速度 {format_fraction(bpm)} BPM 超出机芯范围 [{min_bpm}, {max_bpm}]。",
                    "onset_q": str(t["onset_q"]),
                    "quarter_bpm": format_fraction(bpm),
                    "event_ids": [],
                }
            )

    by_midi: dict[int, list[tuple[F, dict[str, Any]]]] = {}
    for ev in score.get("events", []):
        midi = int(ev["midi"])
        onset = parse_fraction_value(ev["onset_q"])
        if allowed_set and midi not in allowed_set:
            issues.append(
                {
                    "code": "disallowed_pitch",
                    "severity": "error",
                    "message": f"音高 {pitch_name(midi)} (MIDI {midi}) 不在 30 音机芯可用范围内。",
                    "onset_q": format_fraction(onset),
                    "midi": midi,
                    "event_ids": [ev["id"]],
                }
            )
        by_midi.setdefault(midi, []).append((onset, ev))

    for midi, items in sorted(by_midi.items()):
        items.sort(key=lambda pair: (pair[0], str(pair[1]["id"])))
        prev_onset: F | None = None
        prev_ev: dict[str, Any] | None = None
        for onset, ev in items:
            if prev_onset is not None and prev_ev is not None:
                gap = onset - prev_onset
                if gap < min_repeat:
                    issues.append(
                        {
                            "code": "repeat_gap",
                            "severity": "error",
                            "message": (
                                f"同音 {pitch_name(midi)} 在 {format_fraction(prev_onset)}q 与 "
                                f"{format_fraction(onset)}q 间隔仅 {format_fraction(gap)}q（需 >= {format_fraction(min_repeat)}q）。"
                            ),
                            "onset_q": format_fraction(onset),
                            "previous_onset_q": format_fraction(prev_onset),
                            "midi": midi,
                            "event_ids": [prev_ev["id"], ev["id"]],
                        }
                    )
            prev_onset = onset
            prev_ev = ev
    return issues


def apply_agent_operations(
    score: dict[str, Any],
    operations: list[dict[str, Any]],
    profile: dict[str, Any] | None = None,
    active_track_id: str = MELODY_TRACK_ID,
) -> dict[str, Any]:
    """Pure transactional interpreter for AI workbench batch operations (mirrors agentEdits.ts)."""
    if not isinstance(operations, list):
        return _fail_op(None, "INVALID_OPERATION", "operations 必须是数组。")
    if len(operations) > MAX_AGENT_BATCH_OPS:
        return _fail_op(
            None,
            "TOO_MANY_OPERATIONS",
            f"单批操作最多支持 {MAX_AGENT_BATCH_OPS} 条，当前收到 {len(operations)} 条。",
        )
    if len(operations) == 0:
        return {
            "ok": True,
            "status": "no_change",
            "code": "NO_CHANGE",
            "nextScore": score,
            "createdNoteIds": [],
            "stats": _empty_stats(),
        }

    prof = profile or default_profile()
    allowed_list = sorted(int(p) for p in (prof.get("pitches") or []))
    allowed_set = set(allowed_list)
    created_track_ids: list[str] = []
    work = copy.deepcopy(score)

    for i, raw_op in enumerate(operations):
        if not isinstance(raw_op, dict) or not isinstance(raw_op.get("op"), str):
            return _fail_op(i, "INVALID_OPERATION", f"第 {i} 条操作必须是合法对象并包含 op 字段。")
        op_name = raw_op["op"]

        if op_name == "add_note":
            midi_val = _validate_midi(raw_op.get("midi"), allowed_set, i, True)
            if isinstance(midi_val, dict):
                return midi_val

            onset_res = _resolve_note_onset_input(work, raw_op, i)
            if isinstance(onset_res, dict):
                return onset_res
            onset_frac, onset_fmt = onset_res
            if onset_frac < 0:
                return _fail_op(i, "OUT_OF_SCORE_BOUNDS", f"起拍 {onset_fmt}q 不能小于 0。")

            dur_res = _parse_strict_rational(raw_op.get("duration_q"), i, "duration_q")
            if isinstance(dur_res, dict):
                return dur_res
            dur_frac, dur_fmt = dur_res
            if dur_frac <= 0:
                return _fail_op(i, "INVALID_RATIONAL", f"时值 {dur_fmt}q 必须大于 0。")

            total_frac = parse_fraction_value(work["total_q"])
            note_end_frac = onset_frac + dur_frac
            if note_end_frac > total_frac:
                return _fail_op(
                    i,
                    "OUT_OF_SCORE_BOUNDS",
                    f"新增音符结束拍 {format_fraction(note_end_frac)}q 超出当前总拍长 {work['total_q']}q。",
                )

            velocity = 90
            if raw_op.get("velocity") is not None:
                vel_res = _validate_velocity(raw_op["velocity"], i)
                if isinstance(vel_res, dict):
                    return vel_res
                velocity = vel_res

            target_track_id = resolve_valid_active_track_id(work, active_track_id)
            if raw_op.get("track_id") is not None:
                if not isinstance(raw_op["track_id"], str) or not raw_op["track_id"].strip():
                    return _fail_op(i, "INVALID_OPERATION", "字段 'track_id' 必须是非空字符串。")
                target_track_id = raw_op["track_id"].strip()

            tracks_meta = get_normalized_tracks_for_score(work)
            if not any(t["id"] == target_track_id for t in tracks_meta["tracks"]):
                return _fail_op(i, "UNKNOWN_TRACK", f"目标音轨 '{target_track_id}' 不存在。")

            created_id = generate_unique_event_id(work["events"], "usr")
            created_ev = {
                "id": created_id,
                "midi": midi_val,
                "onset_q": onset_fmt,
                "duration_q": dur_fmt,
                "role": "accompaniment" if target_track_id == ACCOMP_TRACK_ID else "melody",
                "source_refs": [],
                "part": work["parts"][0] if work.get("parts") else "P1",
                "voice": "1",
                "staff": "1",
                "velocity": velocity,
            }
            next_events = [*work["events"], created_ev]
            next_tracks = work.get("editor_tracks_v1")
            if target_track_id not in (MELODY_TRACK_ID, ACCOMP_TRACK_ID):
                base = next_tracks if next_tracks is not None else tracks_meta
                next_tracks = normalize_editor_tracks(
                    {**base, "note_tracks": {**base["note_tracks"], created_id: target_track_id}},
                    next_events,
                )
            elif next_tracks is not None:
                cleaned = dict(next_tracks["note_tracks"])
                cleaned.pop(created_id, None)
                next_tracks = normalize_editor_tracks({**next_tracks, "note_tracks": cleaned}, next_events)

            work = {**work, "events": next_events, "event_count": len(next_events)}
            if next_tracks is not None:
                work["editor_tracks_v1"] = next_tracks

        elif op_name == "update_note":
            note_id = raw_op.get("note_id")
            if not isinstance(note_id, str) or not note_id.strip():
                return _fail_op(i, "INVALID_OPERATION", "update_note 缺少有效 note_id。")
            ev_idx = next((idx for idx, ev in enumerate(work["events"]) if ev["id"] == note_id), -1)
            if ev_idx == -1:
                return _fail_op(i, "UNKNOWN_NOTE", f"音符 '{note_id}' 不存在。")
            changes = raw_op.get("changes")
            if not isinstance(changes, dict):
                return _fail_op(i, "INVALID_OPERATION", "update_note 的 changes 必须是对象。")
            defined_keys = [k for k, v in changes.items() if v is not None]
            if not defined_keys:
                return _fail_op(i, "INVALID_OPERATION", "update_note 的 changes 至少需包含一个修改字段。")
            for key in changes:
                if key in _FORBIDDEN_KEYS or key not in _ALLOWED_UPDATE_KEYS:
                    return _fail_op(i, "INVALID_OPERATION", f"update_note 不支持修改字段 '{key}'。")

            existing = work["events"][ev_idx]
            next_midi = int(existing["midi"])
            if changes.get("midi") is not None:
                midi_val = _validate_midi(changes["midi"], allowed_set, i, True)
                if isinstance(midi_val, dict):
                    return midi_val
                next_midi = midi_val

            next_onset_frac = parse_fraction_value(existing["onset_q"])
            next_onset_str = format_fraction(next_onset_frac)
            if changes.get("onset_q") is not None:
                onset_res = _parse_strict_rational(changes["onset_q"], i, "changes.onset_q")
                if isinstance(onset_res, dict):
                    return onset_res
                if onset_res[0] < 0:
                    return _fail_op(i, "OUT_OF_SCORE_BOUNDS", f"起拍 {onset_res[1]}q 不能小于 0。")
                next_onset_frac, next_onset_str = onset_res

            next_dur_frac = parse_fraction_value(existing["duration_q"])
            next_dur_str = format_fraction(next_dur_frac)
            if changes.get("duration_q") is not None:
                dur_res = _parse_strict_rational(changes["duration_q"], i, "changes.duration_q")
                if isinstance(dur_res, dict):
                    return dur_res
                if dur_res[0] <= 0:
                    return _fail_op(i, "INVALID_RATIONAL", f"时值 {dur_res[1]}q 必须大于 0。")
                next_dur_frac, next_dur_str = dur_res

            total_frac = parse_fraction_value(work["total_q"])
            if next_onset_frac + next_dur_frac > total_frac:
                return _fail_op(
                    i,
                    "OUT_OF_SCORE_BOUNDS",
                    f"修改后音符结束拍 {format_fraction(next_onset_frac + next_dur_frac)}q 超出当前总拍长 {work['total_q']}q。",
                )

            next_vel = existing.get("velocity")
            if changes.get("velocity") is not None:
                vel_res = _validate_velocity(changes["velocity"], i)
                if isinstance(vel_res, dict):
                    return vel_res
                next_vel = vel_res

            updated_ev = {**existing, "midi": next_midi, "onset_q": next_onset_str, "duration_q": next_dur_str}
            if next_vel is not None:
                updated_ev["velocity"] = next_vel
            next_events = list(work["events"])
            next_events[ev_idx] = updated_ev
            work = {**work, "events": next_events}

        elif op_name == "delete_note":
            note_id = raw_op.get("note_id")
            if not isinstance(note_id, str) or not note_id.strip():
                return _fail_op(i, "INVALID_OPERATION", "delete_note 缺少有效 note_id。")
            if not any(ev["id"] == note_id for ev in work["events"]):
                return _fail_op(i, "UNKNOWN_NOTE", f"音符 '{note_id}' 不存在或已在前序操作中删除。")
            next_events = [ev for ev in work["events"] if ev["id"] != note_id]
            work = {**work, "events": next_events, "event_count": len(next_events)}
            if work.get("editor_tracks_v1") is not None:
                work["editor_tracks_v1"] = normalize_editor_tracks(work["editor_tracks_v1"], next_events)

        elif op_name == "assign_track":
            note_id = raw_op.get("note_id")
            track_id_raw = raw_op.get("track_id")
            if not isinstance(note_id, str) or not note_id.strip():
                return _fail_op(i, "INVALID_OPERATION", "assign_track 缺少有效 note_id。")
            if not isinstance(track_id_raw, str) or not track_id_raw.strip():
                return _fail_op(i, "INVALID_OPERATION", "assign_track 缺少有效 track_id。")
            target_track_id = track_id_raw.strip()
            ev = next((item for item in work["events"] if item["id"] == note_id), None)
            if ev is None:
                return _fail_op(i, "UNKNOWN_NOTE", f"音符 '{note_id}' 不存在。")
            tracks_meta = get_normalized_tracks_for_score(work)
            if not any(t["id"] == target_track_id for t in tracks_meta["tracks"]):
                return _fail_op(i, "UNKNOWN_TRACK", f"目标音轨 '{target_track_id}' 不存在。")
            prev_track_id = resolve_note_track_id(work, ev)
            if prev_track_id != target_track_id:
                next_map = dict(tracks_meta["note_tracks"])
                if target_track_id == resolve_fallback_track_id_for_role(ev.get("role")):
                    next_map.pop(note_id, None)
                else:
                    next_map[note_id] = target_track_id
                work = {
                    **work,
                    "editor_tracks_v1": normalize_editor_tracks({**tracks_meta, "note_tracks": next_map}, work["events"]),
                }

        elif op_name == "append_measures":
            count = raw_op.get("count")
            if not _is_int(count) or count < 1 or count > MAX_APPEND_MEASURES_PER_OP:
                return _fail_op(
                    i,
                    "INVALID_OPERATION",
                    f"append_measures.count 必须是 1..{MAX_APPEND_MEASURES_PER_OP} 之间的整数。",
                )
            for _ in range(count):
                try:
                    work = add_measure_to_score(work)
                except ValueError as exc:
                    return _fail_op(i, "OUT_OF_SCORE_BOUNDS", str(exc))

        elif op_name == "clear_range":
            rng = _validate_measure_range(work, raw_op.get("from_measure"), raw_op.get("to_measure"), i)
            if isinstance(rng, dict):
                return rng
            _, _, start_frac, end_frac = rng
            preserve_melody = raw_op.get("preserve_melody", True) is not False
            filter_track_id: str | None = None
            if raw_op.get("track_id") is not None:
                if not isinstance(raw_op["track_id"], str) or not raw_op["track_id"].strip():
                    return _fail_op(i, "INVALID_OPERATION", "clear_range.track_id 必须是非空字符串。")
                filter_track_id = raw_op["track_id"].strip()
                tracks_meta = get_normalized_tracks_for_score(work)
                if not any(t["id"] == filter_track_id for t in tracks_meta["tracks"]):
                    return _fail_op(i, "UNKNOWN_TRACK", f"目标音轨 '{filter_track_id}' 不存在。")

            next_events: list[dict[str, Any]] = []
            for ev in work["events"]:
                onset = parse_fraction_value(ev["onset_q"])
                if onset < start_frac or onset >= end_frac:
                    next_events.append(ev)
                    continue
                if filter_track_id and resolve_note_track_id(work, ev) != filter_track_id:
                    next_events.append(ev)
                    continue
                if preserve_melody and _is_protected_melody_event(work, ev):
                    next_events.append(ev)
                    continue
            work = {**work, "events": next_events, "event_count": len(next_events)}
            if work.get("editor_tracks_v1") is not None:
                work["editor_tracks_v1"] = normalize_editor_tracks(work["editor_tracks_v1"], next_events)

        elif op_name == "copy_range":
            rng = _validate_measure_range(work, raw_op.get("from_measure"), raw_op.get("to_measure"), i)
            if isinstance(rng, dict):
                return rng
            from_m, to_m, start_frac, end_frac = rng
            target_measure = raw_op.get("target_measure")
            if not _is_int(target_measure) or target_measure < 1:
                return _fail_op(i, "INVALID_OPERATION", "copy_range.target_measure 必须是 >= 1 的整数。")
            span_count = to_m - from_m + 1
            required_end_measure = target_measure + span_count - 1
            while len(work["measures"]) < required_end_measure:
                try:
                    work = add_measure_to_score(work)
                except ValueError as exc:
                    return _fail_op(i, "OUT_OF_SCORE_BOUNDS", str(exc))

            tracks_meta = get_normalized_tracks_for_score(work)
            src_track_filter: str | None = None
            if raw_op.get("source_track_id") is not None:
                if not isinstance(raw_op["source_track_id"], str) or not raw_op["source_track_id"].strip():
                    return _fail_op(i, "INVALID_OPERATION", "copy_range.source_track_id 必须是非空字符串。")
                src_track_filter = raw_op["source_track_id"].strip()
                if not any(t["id"] == src_track_filter for t in tracks_meta["tracks"]):
                    return _fail_op(i, "UNKNOWN_TRACK", f"源音轨 '{src_track_filter}' 不存在。")

            dst_track_override: str | None = None
            if raw_op.get("target_track_id") is not None:
                if not isinstance(raw_op["target_track_id"], str) or not raw_op["target_track_id"].strip():
                    return _fail_op(i, "INVALID_OPERATION", "copy_range.target_track_id 必须是非空字符串。")
                dst_track_override = raw_op["target_track_id"].strip()
                if not any(t["id"] == dst_track_override for t in tracks_meta["tracks"]):
                    return _fail_op(i, "UNKNOWN_TRACK", f"目标音轨 '{dst_track_override}' 不存在。")

            tr_semi = raw_op.get("transpose_semitones", 0)
            if tr_semi is None:
                tr_semi = 0
            if not _is_int(tr_semi) or tr_semi < -36 or tr_semi > 36:
                return _fail_op(i, "INVALID_OPERATION", "copy_range.transpose_semitones 必须是 -36..36 的整数。")
            snap_policy = raw_op.get("snap_to_allowed", "error")
            if snap_policy is None:
                snap_policy = "error"
            if snap_policy not in ("error", "nearest_octave", "skip"):
                return _fail_op(i, "INVALID_OPERATION", "copy_range.snap_to_allowed 必须是 error / nearest_octave / skip。")
            overwrite_target = bool(raw_op.get("overwrite_target", False))
            preserve_melody = raw_op.get("preserve_melody", True) is not False

            source_notes: list[tuple[dict[str, Any], int, F, str]] = []
            for ev in work["events"]:
                onset = parse_fraction_value(ev["onset_q"])
                if onset < start_frac or onset >= end_frac:
                    continue
                ev_track = resolve_note_track_id(work, ev)
                if src_track_filter and ev_track != src_track_filter:
                    continue
                m_num = _find_measure_number_for_onset(work, ev["onset_q"])
                if m_num is None or m_num < from_m or m_num > to_m:
                    continue
                src_bar = work["measures"][m_num - 1]
                source_notes.append((ev, m_num - from_m, onset - parse_fraction_value(src_bar["start_q"]), ev_track))

            next_events = list(work["events"])
            raw_nt = work.get("editor_tracks_v1", {}).get("note_tracks") if isinstance(work.get("editor_tracks_v1"), dict) else None
            next_note_tracks = dict(raw_nt if raw_nt is not None else tracks_meta["note_tracks"])
            tracks_touched = work.get("editor_tracks_v1") is not None

            if overwrite_target:
                tgt_start = parse_fraction_value(work["measures"][target_measure - 1]["start_q"])
                tgt_end = parse_fraction_value(work["measures"][required_end_measure - 1]["end_q"])
                clear_track_id = dst_track_override or src_track_filter
                kept: list[dict[str, Any]] = []
                for ev in next_events:
                    onset = parse_fraction_value(ev["onset_q"])
                    if onset < tgt_start or onset >= tgt_end:
                        kept.append(ev)
                        continue
                    if clear_track_id and resolve_note_track_id(work, ev) != clear_track_id:
                        kept.append(ev)
                        continue
                    if preserve_melody and _is_protected_melody_event(work, ev):
                        kept.append(ev)
                        continue
                    next_note_tracks.pop(ev["id"], None)
                next_events = kept

            for ev_src, bar_offset, rel_onset, src_track_id in source_notes:
                next_midi = int(ev_src["midi"]) + int(tr_semi)
                if next_midi < 0 or next_midi > 127 or (allowed_set and next_midi not in allowed_set):
                    if snap_policy == "skip":
                        continue
                    if snap_policy == "nearest_octave":
                        snapped = _snap_midi_to_allowed(next_midi, allowed_list)
                        if snapped is None:
                            continue
                        next_midi = snapped
                    else:
                        return _fail_op(
                            i,
                            "DISALLOWED_PITCH",
                            f"copy_range 移调后音符 '{ev_src['id']}' 的 MIDI {next_midi} 不在 30 音机芯范围内。",
                        )
                dst_bar = work["measures"][target_measure - 1 + bar_offset]
                dst_onset = parse_fraction_value(dst_bar["start_q"]) + rel_onset
                dst_dur = parse_fraction_value(ev_src["duration_q"])
                dst_end = dst_onset + dst_dur
                if dst_end > parse_fraction_value(work["total_q"]):
                    try:
                        work = ensure_score_covers_end(work, dst_end)
                    except ValueError as exc:
                        return _fail_op(i, "OUT_OF_SCORE_BOUNDS", str(exc))
                created_id = generate_unique_event_id(next_events, "usr")
                assigned_track = dst_track_override or src_track_id
                if assigned_track == ACCOMP_TRACK_ID:
                    role = "accompaniment"
                elif assigned_track == MELODY_TRACK_ID:
                    role = "melody"
                else:
                    role = ev_src.get("role", "melody")
                created_ev = {
                    **copy.deepcopy(ev_src),
                    "id": created_id,
                    "midi": next_midi,
                    "onset_q": format_fraction(dst_onset),
                    "duration_q": format_fraction(dst_dur),
                    "role": role,
                    "source_refs": [],
                }
                next_events.append(created_ev)
                if assigned_track not in (MELODY_TRACK_ID, ACCOMP_TRACK_ID):
                    next_note_tracks[created_id] = assigned_track
                    tracks_touched = True

            work = {**work, "events": next_events, "event_count": len(next_events)}
            if tracks_touched:
                work["editor_tracks_v1"] = normalize_editor_tracks(
                    {**tracks_meta, "note_tracks": next_note_tracks}, next_events
                )

        elif op_name == "transpose_range":
            rng = _validate_measure_range(work, raw_op.get("from_measure"), raw_op.get("to_measure"), i)
            if isinstance(rng, dict):
                return rng
            _, _, start_frac, end_frac = rng
            semi = raw_op.get("semitones")
            if not _is_int(semi) or semi == 0 or semi < -36 or semi > 36:
                return _fail_op(i, "INVALID_OPERATION", "transpose_range.semitones 必须是 -36..36 之间的非零整数。")
            preserve_melody = bool(raw_op.get("preserve_melody", False))
            filter_track_id = None
            if raw_op.get("track_id") is not None:
                if not isinstance(raw_op["track_id"], str) or not raw_op["track_id"].strip():
                    return _fail_op(i, "INVALID_OPERATION", "transpose_range.track_id 必须是非空字符串。")
                filter_track_id = raw_op["track_id"].strip()
                tracks_meta = get_normalized_tracks_for_score(work)
                if not any(t["id"] == filter_track_id for t in tracks_meta["tracks"]):
                    return _fail_op(i, "UNKNOWN_TRACK", f"目标音轨 '{filter_track_id}' 不存在。")
            id_filter = {str(x) for x in raw_op["note_ids"]} if isinstance(raw_op.get("note_ids"), list) else None

            next_events = []
            for ev in work["events"]:
                onset = parse_fraction_value(ev["onset_q"])
                in_range = start_frac <= onset < end_frac
                match_track = not filter_track_id or resolve_note_track_id(work, ev) == filter_track_id
                match_id = id_filter is None or ev["id"] in id_filter
                if not in_range or not match_track or not match_id or (preserve_melody and _is_protected_melody_event(work, ev)):
                    next_events.append(ev)
                    continue
                next_midi = int(ev["midi"]) + int(semi)
                midi_check = _validate_midi(next_midi, allowed_set, i, True)
                if isinstance(midi_check, dict):
                    sign = "+" if semi > 0 else ""
                    return _fail_op(
                        i,
                        midi_check["code"],
                        f"音符 '{ev['id']}' 移调 {sign}{semi} 半音后 MIDI {next_midi} 不在 30 音机芯范围内。",
                    )
                next_events.append({**ev, "midi": midi_check})
            work = {**work, "events": next_events}

        elif op_name == "set_velocity_curve":
            rng = _validate_measure_range(work, raw_op.get("from_measure"), raw_op.get("to_measure"), i)
            if isinstance(rng, dict):
                return rng
            from_m, to_m, start_frac, end_frac = rng
            start_vel = _validate_velocity(raw_op.get("start_velocity"), i)
            if isinstance(start_vel, dict):
                return start_vel
            end_vel = _validate_velocity(raw_op.get("end_velocity"), i)
            if isinstance(end_vel, dict):
                return end_vel
            curve = raw_op.get("curve", "linear")
            if curve is None:
                curve = "linear"
            if curve not in ("linear", "ease_in", "ease_out"):
                return _fail_op(i, "INVALID_OPERATION", "set_velocity_curve.curve 必须是 linear / ease_in / ease_out。")
            accent = raw_op.get("accent_downbeat", 0)
            if accent is None:
                accent = 0
            if not _is_int(accent) or accent < -20 or accent > 20:
                return _fail_op(i, "INVALID_OPERATION", "set_velocity_curve.accent_downbeat 必须是 -20..20 的整数。")
            filter_track_id = None
            if raw_op.get("track_id") is not None:
                if not isinstance(raw_op["track_id"], str) or not raw_op["track_id"].strip():
                    return _fail_op(i, "INVALID_OPERATION", "set_velocity_curve.track_id 必须是非空字符串。")
                filter_track_id = raw_op["track_id"].strip()
                tracks_meta = get_normalized_tracks_for_score(work)
                if not any(t["id"] == filter_track_id for t in tracks_meta["tracks"]):
                    return _fail_op(i, "UNKNOWN_TRACK", f"目标音轨 '{filter_track_id}' 不存在。")

            span_num = max(1e-6, float(end_frac - start_frac))
            start_num = float(start_frac)
            downbeat_set = {
                format_fraction(parse_fraction_value(m["start_q"]))
                for m in work["measures"][from_m - 1 : to_m]
            }
            next_events = []
            for ev in work["events"]:
                onset = parse_fraction_value(ev["onset_q"])
                if onset < start_frac or onset >= end_frac:
                    next_events.append(ev)
                    continue
                if filter_track_id and resolve_note_track_id(work, ev) != filter_track_id:
                    next_events.append(ev)
                    continue
                t_raw = max(0.0, min(1.0, (float(onset) - start_num) / span_num))
                if curve == "ease_in":
                    t = t_raw * t_raw
                elif curve == "ease_out":
                    t = 1.0 - (1.0 - t_raw) * (1.0 - t_raw)
                else:
                    t = t_raw
                vel = _js_round(start_vel + (end_vel - start_vel) * t)
                if accent != 0 and format_fraction(onset) in downbeat_set:
                    vel += int(accent)
                vel = max(1, min(127, vel))
                next_events.append({**ev, "velocity": vel})
            work = {**work, "events": next_events}

        elif op_name == "set_tempo":
            mode = raw_op.get("mode", "replace_single")
            if mode is None:
                mode = "replace_single"
            if mode not in ("replace_single", "upsert_point", "remove_point"):
                return _fail_op(i, "INVALID_OPERATION", "set_tempo.mode 必须是 replace_single / upsert_point / remove_point。")
            onset_raw = "0" if raw_op.get("onset_q") is None else str(raw_op["onset_q"])
            onset_res = _parse_strict_rational(onset_raw, i, "onset_q")
            if isinstance(onset_res, dict):
                return onset_res
            onset_frac, onset_fmt = onset_res
            if onset_frac < 0:
                return _fail_op(i, "OUT_OF_SCORE_BOUNDS", "set_tempo.onset_q 不能小于 0。")
            if mode == "remove_point":
                if onset_frac == 0:
                    return _fail_op(i, "INVALID_OPERATION", "不能删除 0q 处的初始速度点。")
                filtered = [t for t in work["tempos"] if parse_fraction_value(t["onset_q"]) != onset_frac]
                if not filtered:
                    return _fail_op(i, "INVALID_OPERATION", "谱面至少保留一个速度点。")
                work = {**work, "tempos": filtered}
                continue
            bpm_raw = raw_op.get("bpm")
            bpm_str = str(bpm_raw) if _is_number(bpm_raw) else bpm_raw
            bpm_res = _parse_strict_rational(bpm_str, i, "bpm")
            if isinstance(bpm_res, dict):
                return bpm_res
            bpm_frac, bpm_fmt = bpm_res
            min_bpm = F(int(round(float(prof.get("min_bpm", 100)))))
            max_bpm = F(int(round(float(prof.get("max_bpm", 220)))))
            if bpm_frac < min_bpm or bpm_frac > max_bpm:
                return _fail_op(
                    i,
                    "OUT_OF_SCORE_BOUNDS",
                    f"速度 {bpm_fmt} BPM 超出机芯范围 [{prof.get('min_bpm', 100)}, {prof.get('max_bpm', 220)}]。",
                )
            if mode == "replace_single":
                work = {**work, "tempos": [{"onset_q": "0", "quarter_bpm": bpm_fmt, "source": "agent"}]}
            else:
                rest = [t for t in work["tempos"] if parse_fraction_value(t["onset_q"]) != onset_frac]
                merged = sorted(
                    [*rest, {"onset_q": onset_fmt, "quarter_bpm": bpm_fmt, "source": "agent"}],
                    key=lambda t: parse_fraction_value(t["onset_q"]),
                )
                work = {**work, "tempos": merged}

        elif op_name == "create_track":
            name_raw = raw_op.get("name")
            if not isinstance(name_raw, str) or not name_raw.strip():
                return _fail_op(i, "INVALID_OPERATION", "create_track.name 必须是非空字符串。")
            meta = get_normalized_tracks_for_score(work)
            if len(meta["tracks"]) >= MAX_EDITOR_TRACKS:
                return _fail_op(i, "INVALID_OPERATION", f"最多支持 {MAX_EDITOR_TRACKS} 条试听音轨。")
            timbre_raw = raw_op.get("timbre", "inherit")
            if timbre_raw is None:
                timbre_raw = "inherit"
            if not isinstance(timbre_raw, str) or timbre_raw not in _VALID_TRACK_TIMBRES:
                return _fail_op(i, "INVALID_OPERATION", f"create_track.timbre '{timbre_raw}' 无效。")
            vol_raw = raw_op.get("volume", 1.0)
            if vol_raw is None:
                vol_raw = 1.0
            if not _is_number(vol_raw) or float(vol_raw) < 0 or float(vol_raw) > 1:
                return _fail_op(i, "INVALID_OPERATION", "create_track.volume 必须是 0..1 的数值。")
            added = add_track_on_score(work, name_raw.strip()[:40])
            if added is None or added.get("editor_tracks_v1") is None:
                return _fail_op(i, "INVALID_OPERATION", f"无法新建音轨（已达上限 {MAX_EDITOR_TRACKS}）。")
            tracks = [dict(t) for t in added["editor_tracks_v1"]["tracks"]]
            newest = tracks[-1]
            custom_id_raw = raw_op.get("track_id")
            if isinstance(custom_id_raw, str) and custom_id_raw.strip():
                custom_id = custom_id_raw.strip()
                if custom_id in _FORBIDDEN_KEYS or any(t["id"] == custom_id for t in meta["tracks"]):
                    return _fail_op(i, "INVALID_OPERATION", f"track_id '{custom_id}' 非法或已存在。")
                newest["id"] = custom_id
            newest["timbre"] = timbre_raw
            newest["volume"] = _js_round(float(vol_raw) * 1000.0) / 1000.0
            created_track_ids.append(newest["id"])
            work = {
                **added,
                "editor_tracks_v1": normalize_editor_tracks(
                    {**added["editor_tracks_v1"], "tracks": tracks}, added["events"]
                ),
            }

        else:
            return _fail_op(i, "INVALID_OPERATION", f"不支持的编辑操作 '{op_name}'。")

    sorted_events = sort_note_events(work["events"])
    candidate_next = {**work, "events": sorted_events, "event_count": len(sorted_events)}
    if work.get("editor_tracks_v1") is not None:
        candidate_next["editor_tracks_v1"] = normalize_editor_tracks(work["editor_tracks_v1"], sorted_events)

    mechanism_changed = not _are_scores_mechanism_identical(score, candidate_next)
    tracks_identical = _tracks_equal_semantic(score, candidate_next)
    if not mechanism_changed and tracks_identical:
        return {
            "ok": True,
            "status": "no_change",
            "code": "NO_CHANGE",
            "nextScore": score,
            "createdNoteIds": [],
            "stats": _empty_stats(),
        }

    initial_map = {ev["id"]: ev for ev in score.get("events", [])}
    final_map = {ev["id"]: ev for ev in candidate_next["events"]}
    created_note_ids: list[str] = []
    updated_note_ids: list[str] = []
    deleted_note_ids: list[str] = []
    reassigned_note_ids: list[str] = []
    affected_measures_set: set[int] = set()

    def _record_measure(sc: dict[str, Any], onset_str: str) -> None:
        m_num = _find_measure_number_for_onset(sc, onset_str)
        if m_num is not None:
            affected_measures_set.add(m_num)

    for ev_after in candidate_next["events"]:
        ev_before = initial_map.get(ev_after["id"])
        if ev_before is None:
            created_note_ids.append(ev_after["id"])
            _record_measure(candidate_next, ev_after["onset_q"])
            continue
        physical_changed = not _are_events_physically_identical(ev_before, ev_after)
        track_changed = resolve_note_track_id(score, ev_before) != resolve_note_track_id(candidate_next, ev_after)
        if physical_changed:
            updated_note_ids.append(ev_after["id"])
            _record_measure(score, ev_before["onset_q"])
            _record_measure(candidate_next, ev_after["onset_q"])
        if track_changed:
            reassigned_note_ids.append(ev_after["id"])
            _record_measure(candidate_next, ev_after["onset_q"])

    for ev_before in score.get("events", []):
        if ev_before["id"] not in final_map:
            deleted_note_ids.append(ev_before["id"])
            _record_measure(score, ev_before["onset_q"])

    if len(created_note_ids) + len(deleted_note_ids) > MAX_BATCH_NOTE_DELTA:
        return _fail_op(
            None,
            "TOO_MANY_OPERATIONS",
            f"单批音符增删总量（{len(created_note_ids) + len(deleted_note_ids)}）超过安全上限 {MAX_BATCH_NOTE_DELTA}，请分批提交。",
        )

    tempo_changed = score.get("tempos") != candidate_next.get("tempos")
    appended_measures_count = max(0, int(candidate_next["measure_count"]) - int(score["measure_count"]))
    for idx in range(int(score["measure_count"]), int(candidate_next["measure_count"])):
        affected_measures_set.add(idx + 1)

    primary_focus_id = (
        created_note_ids[0]
        if created_note_ids
        else updated_note_ids[0]
        if updated_note_ids
        else reassigned_note_ids[0]
        if reassigned_note_ids
        else None
    )
    primary_focus_ev = final_map.get(primary_focus_id) if primary_focus_id else None
    fallback_deleted_ev = initial_map.get(deleted_note_ids[0]) if (not primary_focus_ev and deleted_note_ids) else None

    stats: dict[str, Any] = {
        "addedCount": len(created_note_ids),
        "updatedCount": len(updated_note_ids),
        "deletedCount": len(deleted_note_ids),
        "assignedTrackCount": len(reassigned_note_ids),
        "appendedMeasuresCount": appended_measures_count,
        "createdNoteIds": created_note_ids,
        "updatedNoteIds": updated_note_ids,
        "deletedNoteIds": deleted_note_ids,
        "reassignedNoteIds": reassigned_note_ids,
        "affectedMeasures": sorted(affected_measures_set),
        "focusOnsetQ": (primary_focus_ev or fallback_deleted_ev or {}).get("onset_q"),
        "focusMidi": (primary_focus_ev or fallback_deleted_ev or {}).get("midi"),
        "focusNoteId": primary_focus_ev["id"] if primary_focus_ev else None,
        "mechanismChanged": mechanism_changed,
    }
    if created_track_ids:
        stats["createdTrackIds"] = created_track_ids
    if tempo_changed:
        stats["tempoChanged"] = True

    return {
        "ok": True,
        "status": "applied",
        "code": "APPLIED",
        "nextScore": candidate_next,
        "createdNoteIds": created_note_ids,
        "stats": stats,
    }


def _hint_fingerprint(issue: dict[str, Any]) -> str:
    return (
        f"{issue.get('code', '')}|{issue.get('onset_q', '')}|{issue.get('midi', '')}|"
        f"{issue.get('previous_onset_q', '')}|{issue.get('quarter_bpm', '')}"
    )


def preview_agent_operations_dry_run(
    score: dict[str, Any],
    operations: list[dict[str, Any]],
    profile: dict[str, Any] | None = None,
    active_track_id: str = MELODY_TRACK_ID,
    max_hints: int = 24,
) -> dict[str, Any]:
    prof = profile or default_profile()
    res = apply_agent_operations(score, operations, prof, active_track_id)
    if not res["ok"]:
        return res
    before_hints = collect_live_mechanism_hints(score, prof)
    after_hints = before_hints if res["status"] == "no_change" else collect_live_mechanism_hints(res["nextScore"], prof)
    before_keys = {_hint_fingerprint(h) for h in before_hints}
    after_keys = {_hint_fingerprint(h) for h in after_hints}
    added_hints = [h for h in after_hints if _hint_fingerprint(h) not in before_keys]
    resolved_hints = [h for h in before_hints if _hint_fingerprint(h) not in after_keys]
    cap = max(1, int(max_hints))
    return {
        "ok": True,
        "dry_run": True,
        "status": res["status"],
        "stats": res["stats"],
        "createdNoteIds": res["createdNoteIds"],
        "before_hint_count": len(before_hints),
        "after_hint_count": len(after_hints),
        "added_hints": added_hints[:cap],
        "resolved_hints": resolved_hints[:cap],
        "remaining_hints": after_hints[:cap],
        "remaining_hints_truncated": len(after_hints) > cap,
    }


def _in_span(ev: dict[str, Any], first: dict[str, Any], last: dict[str, Any] | None = None) -> bool:
    last_bar = last or first
    onset = parse_fraction_value(ev["onset_q"])
    return parse_fraction_value(first["start_q"]) <= onset < parse_fraction_value(last_bar["end_q"])


def describe_phrase_changes(before: dict[str, Any], after: dict[str, Any]) -> list[dict[str, Any]]:
    old_notes = {n["id"]: n for n in before.get("events", [])}
    new_notes = {n["id"]: n for n in after.get("events", [])}
    changes: list[dict[str, Any]] = []
    for note in before.get("events", []):
        other = new_notes.get(note["id"])
        if other and other["midi"] == note["midi"]:
            continue
        m_idx = next((idx for idx, b in enumerate(before["measures"]) if _in_span(note, b)), 0)
        changes.append(
            {
                "noteId": note["id"],
                "measure": m_idx + 1,
                "onsetQ": note["onset_q"],
                "fromMidi": note["midi"],
                "toMidi": other["midi"] if other else None,
            }
        )
    for note in after.get("events", []):
        if note["id"] in old_notes:
            continue
        m_idx = next((idx for idx, b in enumerate(after["measures"]) if _in_span(note, b)), 0)
        changes.append(
            {
                "noteId": note["id"],
                "measure": m_idx + 1,
                "onsetQ": note["onset_q"],
                "fromMidi": None,
                "toMidi": note["midi"],
            }
        )
    return changes


def build_phrase_candidate(
    score: dict[str, Any],
    profile: dict[str, Any] | None,
    base_revision: str,
    request: dict[str, Any],
) -> dict[str, Any]:
    """Build a phrase candidate matching web/src/phrase.ts."""
    prof = profile or default_profile()
    from_m = request.get("from_measure")
    to_m = request.get("to_measure")
    mode = request.get("mode")
    lock_melody = request.get("lock_melody", True)
    if not base_revision or mode not in PHRASE_MODE_LABELS or not isinstance(lock_melody, bool):
        raise ValueError("乐句操作或修订号无效，请重新读取草稿。")
    measures = score.get("measures", [])
    if not _is_int(from_m) or not _is_int(to_m) or from_m < 1 or from_m > to_m or to_m > len(measures):
        raise ValueError(f"请选择第 1 至 {len(measures)} 小节内的连续范围。")

    bars = measures[from_m - 1 : to_m]
    first, last = bars[0], bars[-1]
    tracks = get_normalized_tracks_for_score(score)
    track_id = request.get("track_id") or (ACCOMP_TRACK_ID if mode in ("thin_accompaniment", "custom") else MELODY_TRACK_ID)
    if not any(t["id"] == track_id for t in tracks["tracks"]):
        raise ValueError("请选择现有的目标音轨。")
    melody_id = request.get("melody_track_id") or MELODY_TRACK_ID
    if request.get("melody_track_id") and not any(t["id"] == melody_id for t in tracks["tracks"]):
        raise ValueError("旋律轨已改变，请重新选择。")
    if mode == "thin_accompaniment" and track_id == melody_id:
        raise ValueError("伴奏减密请选择伴奏轨。")

    def _is_melody(note: dict[str, Any]) -> bool:
        return note.get("role") == "melody" or resolve_note_track_id_from_normalized(tracks, note) == melody_id

    allowed_set = set(prof.get("pitches") or [])
    span_start = parse_fraction_value(first["start_q"])
    span_end = parse_fraction_value(last["end_q"])
    total_end = parse_fraction_value(score["total_q"])
    range_label = f"第 {from_m} 小节" if from_m == to_m else f"第 {from_m}–{to_m} 小节"

    if mode == "custom":
        notes_in = request.get("notes")
        if not isinstance(notes_in, list):
            raise ValueError("custom 模式必须提供 notes 音符数组。")
        if len(notes_in) > 256:
            raise ValueError("custom 乐句候选单次最多包含 256 个音符。")
        if lock_melody and track_id == melody_id:
            raise ValueError("锁定旋律时不可直接替换旋律轨，请指定伴奏轨或解除 lock_melody。")

        kept_events = [
            note
            for note in score["events"]
            if (
                not _in_span(note, first, last)
                or resolve_note_track_id_from_normalized(tracks, note) != track_id
                or (lock_melody and _is_melody(note))
            )
        ]
        next_events = copy.deepcopy(kept_events)
        raw_nt = score.get("editor_tracks_v1", {}).get("note_tracks") if isinstance(score.get("editor_tracks_v1"), dict) else None
        next_note_tracks = dict(raw_nt if raw_nt is not None else tracks["note_tracks"])
        tracks_touched = score.get("editor_tracks_v1") is not None
        created_ids: set[str] = set()

        for idx, spec in enumerate(notes_in):
            midi = spec.get("midi")
            if not _is_int(midi) or midi < 0 or midi > 127 or (allowed_set and midi not in allowed_set):
                raise ValueError(f"候选第 {idx + 1} 个音符 MIDI {midi} 不在 30 音机芯范围内。")
            if spec.get("onset_q") is not None and str(spec["onset_q"]).strip() != "":
                onset_frac = parse_fraction_value(spec["onset_q"])
            elif _is_int(spec.get("measure")) and from_m <= spec["measure"] <= to_m:
                bar = measures[spec["measure"] - 1]
                rel = parse_fraction_value(spec["measure_offset_q"]) if spec.get("measure_offset_q") is not None else F(0)
                if rel < 0:
                    raise ValueError(f"候选第 {idx + 1} 个音符的 measure_offset_q 不能小于 0。")
                onset_frac = parse_fraction_value(bar["start_q"]) + rel
            else:
                raise ValueError(f"候选第 {idx + 1} 个音符缺少有效 onset_q 或在选区内的 measure。")
            dur_frac = parse_fraction_value(spec["duration_q"])
            if dur_frac <= 0:
                raise ValueError(f"候选第 {idx + 1} 个音符时值必须大于 0。")
            if onset_frac < span_start or onset_frac >= span_end:
                raise ValueError(f"候选第 {idx + 1} 个音符起拍 {format_fraction(onset_frac)}q 超出第 {from_m}–{to_m} 小节选区。")
            if onset_frac + dur_frac > total_end:
                raise ValueError(f"候选第 {idx + 1} 个音符结束拍超出谱面总长度。")
            note_track = (spec.get("track_id") or "").strip() or track_id
            if not any(t["id"] == note_track for t in tracks["tracks"]):
                raise ValueError(f"候选音轨 '{note_track}' 不存在。")
            if lock_melody and note_track == melody_id:
                raise ValueError("锁定旋律时不可向旋律轨写入候选音符。")
            vel = max(1, min(127, _js_round(float(spec["velocity"])))) if spec.get("velocity") is not None else 72
            new_id = generate_unique_event_id(next_events, "phr")
            created_ids.add(new_id)
            next_events.append(
                {
                    "id": new_id,
                    "midi": int(midi),
                    "onset_q": format_fraction(onset_frac),
                    "duration_q": format_fraction(dur_frac),
                    "role": "accompaniment" if note_track == ACCOMP_TRACK_ID else "melody",
                    "source_refs": [],
                    "part": score["parts"][0] if score.get("parts") else "P1",
                    "voice": "1",
                    "staff": "1",
                    "velocity": vel,
                }
            )
            if note_track not in (MELODY_TRACK_ID, ACCOMP_TRACK_ID):
                next_note_tracks[new_id] = note_track
                tracks_touched = True

        sorted_after = sort_note_events(next_events)
        after = {**copy.deepcopy(score), "events": sorted_after, "event_count": len(sorted_after)}
        if tracks_touched:
            after["editor_tracks_v1"] = normalize_editor_tracks({**tracks, "note_tracks": next_note_tracks}, sorted_after)

        if request.get("require_clean", True) is not False:
            conflict = next(
                (iss for iss in collect_live_mechanism_hints(after, prof) if any(eid in created_ids for eid in iss.get("event_ids", []))),
                None,
            )
            if conflict is not None:
                raise ValueError(f"候选与机芯规则冲突：{conflict['message']}")
        changes = describe_phrase_changes(score, after)
        if not changes:
            raise ValueError("候选与当前选区完全一致，未产生变化。")
        name = (request.get("name") or "").strip() or f"{range_label} · {PHRASE_MODE_LABELS['custom']}"
        added_count = sum(1 for c in changes if c["fromMidi"] is None)
        removed_count = sum(1 for c in changes if c["toMidi"] is None)
        return {
            "before": score,
            "after": after,
            "name": name,
            "request": {**request, "name": name},
            "baseRevision": base_revision,
            "changes": changes,
            "changedIds": [c["noteId"] for c in changes],
            "summary": f"{range_label}，AI 自由编排（新增 {added_count} 音、替换移除 {removed_count} 音）。",
            "startQ": float(parse_fraction_value(measures[max(0, from_m - 2)]["start_q"])),
            "endQ": float(parse_fraction_value(last["end_q"])),
        }

    # Built-in modes: thin_accompaniment, octave_up, octave_down, match_register
    route = [n for n in score["events"] if resolve_note_track_id_from_normalized(tracks, n) == track_id]
    target = sort_note_events([n for n in route if _in_span(n, first, last)])
    if request.get("selected_note_ids") is not None:
        if mode not in ("octave_up", "octave_down"):
            raise ValueError("选中音符仅用于八度调整。")
        ids = set(request["selected_note_ids"])
        target = [n for n in target if n["id"] in ids]
        if not target or len(target) != len(ids):
            raise ValueError("选中的音符须全部位于目标轨和当前小节范围内。")
    if not target:
        raise ValueError("所选乐句在目标轨上没有音符。")

    edits: dict[str, int | None] = {}
    if mode == "thin_accompaniment":
        for bar in bars:
            bar_notes = [n for n in target if _in_span(n, bar)]
            attacks: dict[str, list[dict[str, Any]]] = {}
            for note in bar_notes:
                k = format_fraction(parse_fraction_value(note["onset_q"]))
                attacks.setdefault(k, []).append(note)
            pulses = list(attacks.values())

            def _on_beat(chord: list[dict[str, Any]], b: dict[str, Any] = bar) -> bool:
                off = parse_fraction_value(chord[0]["onset_q"]) - parse_fraction_value(b["start_q"])
                return (off.numerator * int(b["beat_type"])) % (off.denominator * 4) == 0

            for idx in range(0, len(pulses) - 1, 2):
                keep_second = idx > 0 and not _on_beat(pulses[idx]) and _on_beat(pulses[idx + 1])
                for note in pulses[idx if keep_second else idx + 1]:
                    edits[note["id"]] = None
    elif mode in ("octave_up", "octave_down"):
        delta = 12 if mode == "octave_up" else -12
        for note in target:
            next_midi = int(note["midi"]) + delta
            if allowed_set and next_midi not in allowed_set:
                raise ValueError(f"移八度后 MIDI {next_midi} 不在 30 音机芯范围内。")
            edits[note["id"]] = next_midi
    elif mode == "match_register":
        ref_from = request.get("reference_from_measure")
        span_len = to_m - from_m + 1
        if not _is_int(ref_from) or ref_from < 1 or ref_from + span_len - 1 > len(measures):
            raise ValueError("reference_from_measure 超出谱面范围。")
        for offset in range(span_len):
            tgt_bar = measures[from_m - 1 + offset]
            ref_bar = measures[ref_from - 1 + offset]
            tgt_notes = [n for n in target if _in_span(n, tgt_bar)]
            ref_notes = sort_note_events([n for n in route if _in_span(n, ref_bar)])
            if (
                len(tgt_notes) != len(ref_notes)
                or tgt_bar["beats"] != ref_bar["beats"]
                or tgt_bar["beat_type"] != ref_bar["beat_type"]
                or parse_fraction_value(tgt_bar["length_q"]) != parse_fraction_value(ref_bar["length_q"])
            ):
                raise ValueError("两段的节拍、时值或音级不能逐音对应，请缩小选区或保留当前写法。")
            pitches_map: dict[str, int] = {}
            for rn in ref_notes:
                k = f"{format_fraction(parse_fraction_value(rn['onset_q']) - parse_fraction_value(ref_bar['start_q']))}|{format_fraction(parse_fraction_value(rn['duration_q']))}|{int(rn['midi']) % 12}"
                if k in pitches_map:
                    raise ValueError("首次乐句有同拍同音级的多个声部，无法确定对应音。")
                pitches_map[k] = int(rn["midi"])
            for tn in tgt_notes:
                k = f"{format_fraction(parse_fraction_value(tn['onset_q']) - parse_fraction_value(tgt_bar['start_q']))}|{format_fraction(parse_fraction_value(tn['duration_q']))}|{int(tn['midi']) % 12}"
                if k not in pitches_map:
                    raise ValueError("两段的节拍、时值或音级不能逐音对应，请缩小选区或保留当前写法。")
                p = pitches_map.pop(k)
                if p != int(tn["midi"]):
                    edits[tn["id"]] = p

    if lock_melody:
        for ev in score["events"]:
            if ev["id"] in edits and _is_melody(ev):
                raise ValueError("锁定旋律时不可改动主旋律音符。")

    next_events = []
    for ev in score["events"]:
        if ev["id"] not in edits:
            next_events.append(copy.deepcopy(ev))
            continue
        target_midi = edits[ev["id"]]
        if target_midi is None:
            continue
        next_events.append({**copy.deepcopy(ev), "midi": target_midi})

    sorted_after = sort_note_events(next_events)
    after = {**copy.deepcopy(score), "events": sorted_after, "event_count": len(sorted_after)}
    if after.get("editor_tracks_v1") is not None:
        after["editor_tracks_v1"] = normalize_editor_tracks(after["editor_tracks_v1"], sorted_after)

    changes = describe_phrase_changes(score, after)
    if not changes:
        raise ValueError("所选操作未产生实际变化。")
    name = (request.get("name") or "").strip() or f"{range_label} · {PHRASE_MODE_LABELS[mode]}"
    return {
        "before": score,
        "after": after,
        "name": name,
        "request": {**request, "name": name},
        "baseRevision": base_revision,
        "changes": changes,
        "changedIds": [c["noteId"] for c in changes],
        "summary": f"{range_label}，{PHRASE_MODE_LABELS[mode]}（改动 {len(changes)} 音）。",
        "startQ": float(parse_fraction_value(measures[max(0, from_m - 2)]["start_q"])),
        "endQ": float(parse_fraction_value(last["end_q"])),
    }
