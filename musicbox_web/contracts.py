"""V1 ScoreWire serialization and 30-note music box rule checking."""
from __future__ import annotations

from collections import defaultdict
from dataclasses import replace
from fractions import Fraction as F
from typing import Any

from musicbox_core.arrange import MAX_BPM, MIN_BPM
from musicbox_core.exporter import midi_note_velocity
from musicbox_core.model import (
    ALLOWED_MIDI,
    MeasureSpan,
    NoteEvent,
    ScoreIR,
    SourceRef,
    TempoEvent,
    UnsupportedScoreError,
    parse_fraction,
    pitch_name,
    serialize_rationals,
)

SCHEMA_VERSION = 1
PROFILE_ID = "musicbox-30-v1"
MIN_REPEAT_Q = F(1)
_REDACTED_KEYS = frozenset({"source_path", "output_dir", "temp_dir", "file_path"})


def project_midi_tracks(score: ScoreIR, layout: dict[str, Any] | None) -> ScoreIR:
    """Project a revision onto explicit MIDI tracks without changing the source score."""
    def fail(message: str, *event_ids: str) -> None:
        raise UnsupportedScoreError(message, [{"code": "invalid_track_layout", "message": message, "event_ids": list(event_ids)}])

    tracks = layout.get("tracks") if layout else None
    assignments = layout.get("assignments") if layout else None
    if not isinstance(tracks, list) or not 1 <= len(tracks) <= 8 or not isinstance(assignments, list):
        fail("编曲 MIDI 需要 1–8 条已定义的编辑轨，以及完整的音符归属。")
    names: dict[str, str] = {}
    for row in tracks:
        key, name = (row.get("id"), row.get("name")) if isinstance(row, dict) else (None, None)
        if (not isinstance(key, str) or not key.strip() or len(key) > 64 or key in names
                or not isinstance(name, str) or not name.strip() or "\0" in name):
            fail("编辑轨 ID 必须唯一，轨名不能为空。")
        try:
            name.encode("utf-8")
        except UnicodeError:
            fail("轨名必须是有效的 Unicode 文本。")
        names[key] = name
    event_ids = {ev.id for ev in score.events}
    routing: dict[str, str] = {}
    for row in assignments:
        eid, tid = (row.get("event_id"), row.get("track_id")) if isinstance(row, dict) else (None, None)
        if (not isinstance(eid, str) or eid not in event_ids or eid in routing
                or not isinstance(tid, str) or tid not in names):
            fail("发现重复或无效的音符归属，请确认轨道后重试。", *([eid] if isinstance(eid, str) else []))
        routing[eid] = tid
    missing = event_ids - routing.keys()
    if missing:
        fail("部分音符缺少编辑轨归属。", *sorted(missing))
    used = set(routing.values())
    flowing = score.metadata.get("variant") == "flowing"
    return replace(score, parts=[key for key in names if key in used], part_names=names,
                   events=[replace(ev, part=routing[ev.id], velocity=midi_note_velocity(ev, is_flowing=flowing))
                           for ev in score.events], metadata=dict(score.metadata))


def get_profile() -> dict[str, Any]:
    """Return the fixed 30-note music box profile backed by Python core constraints."""
    return {
        "id": PROFILE_ID,
        "pitches": sorted(ALLOWED_MIDI),
        "min_bpm": int(MIN_BPM),
        "max_bpm": int(MAX_BPM),
        "min_repeat_q": str(MIN_REPEAT_Q),
    }


def _strip_local_paths(value: Any) -> Any:
    if isinstance(value, dict):
        cleaned: dict[str, Any] = {}
        for k, v in value.items():
            if str(k) in _REDACTED_KEYS:
                continue
            cleaned[str(k)] = _strip_local_paths(v)
        return cleaned
    if isinstance(value, list):
        return [_strip_local_paths(item) for item in value]
    return value


def score_to_wire(score: ScoreIR) -> dict[str, Any]:
    """Serialize ScoreIR to the V1 ScoreWire JSON payload without local filesystem paths."""
    raw = score.to_dict()
    raw.pop("source_path", None)
    seen_ids: set[str] = set()
    for ev in raw.get("events", []):
        eid = str(ev.get("id", ""))
        if not eid or eid in seen_ids:
            raise ValueError(f"Duplicate or empty event id in ScoreIR: '{eid}'.")
        seen_ids.add(eid)

    raw["schema_version"] = SCHEMA_VERSION
    raw["metadata"] = _strip_local_paths(raw.get("metadata", {}))
    raw["warnings"] = _strip_local_paths(raw.get("warnings", []))
    raw["unsupported_issues"] = _strip_local_paths(raw.get("unsupported_issues", []))
    return serialize_rationals(raw)


def _parse_source_ref(raw: Any) -> SourceRef:
    if not isinstance(raw, dict):
        raise ValueError("SourceRef entry must be an object.")
    return SourceRef(
        part=str(raw.get("part", "P1")),
        measure=str(raw.get("measure", "1")),
        measure_index=int(raw.get("measure_index", 0)),
        note_index=int(raw.get("note_index", 1)),
        onset_q=parse_fraction(raw["onset_q"]) if raw.get("onset_q") is not None else None,
        duration_q=parse_fraction(raw["duration_q"]) if raw.get("duration_q") is not None else None,
        voice=str(raw.get("voice", "1")),
        staff=str(raw.get("staff", "1")),
        midi=int(raw["midi"]) if raw.get("midi") is not None else None,
        pitch=str(raw["pitch"]) if raw.get("pitch") is not None else None,
        track_index=int(raw["track_index"]) if raw.get("track_index") is not None else None,
        channel=int(raw["channel"]) if raw.get("channel") is not None else None,
        tick=int(raw["tick"]) if raw.get("tick") is not None else None,
        end_tick=int(raw["end_tick"]) if raw.get("end_tick") is not None else None,
    )


def score_from_wire(data: dict[str, Any]) -> ScoreIR:
    """Deserialize and validate a V1 ScoreWire JSON dict back into exact-rational ScoreIR."""
    if not isinstance(data, dict):
        raise UnsupportedScoreError(
            "ScoreWire payload must be a JSON object.",
            issues=[{"code": "unsupported_input", "subcode": "invalid_wire_type", "message": "Expected ScoreWire object."}],
        )
    if data.get("schema_version") != SCHEMA_VERSION:
        raise UnsupportedScoreError(
            f"Unsupported ScoreWire schema_version: {data.get('schema_version')!r}. Expected {SCHEMA_VERSION}.",
            issues=[{"code": "unsupported_input", "subcode": "invalid_schema_version", "message": "Invalid schema_version."}],
        )

    try:
        parts = [str(p) for p in data.get("parts", [])]
        raw_part_names = data.get("part_names", {})
        part_names = {str(k): str(v) for k, v in raw_part_names.items()}
        for pid in parts:
            part_names.setdefault(pid, pid)

        measures: list[MeasureSpan] = []
        for idx, m in enumerate(data.get("measures", [])):
            if not isinstance(m, dict):
                raise ValueError(f"Measure at index {idx} is not an object.")
            measures.append(
                MeasureSpan(
                    measure_index=int(m.get("measure_index", idx)),
                    measure=str(m.get("measure", str(idx + 1))),
                    start_q=parse_fraction(m["start_q"]),
                    end_q=parse_fraction(m["end_q"]),
                    length_q=parse_fraction(m["length_q"]),
                    nominal_q=parse_fraction(m["nominal_q"]),
                    beats=int(m.get("beats", 4)),
                    beat_type=int(m.get("beat_type", 4)),
                    implicit=bool(m.get("implicit", False)),
                )
            )

        tempos: list[TempoEvent] = []
        for idx, t in enumerate(data.get("tempos", [])):
            if not isinstance(t, dict):
                raise ValueError(f"Tempo at index {idx} is not an object.")
            tempos.append(
                TempoEvent(
                    onset_q=parse_fraction(t["onset_q"]),
                    quarter_bpm=parse_fraction(t["quarter_bpm"]),
                    source=str(t.get("source", "score")),
                )
            )

        events: list[NoteEvent] = []
        seen_ids: set[str] = set()
        for idx, ev in enumerate(data.get("events", [])):
            if not isinstance(ev, dict):
                raise ValueError(f"Event at index {idx} is not an object.")
            ev_id = str(ev.get("id", "")).strip()
            if not ev_id:
                raise ValueError(f"Event at index {idx} is missing a non-empty id.")
            if ev_id in seen_ids:
                raise ValueError(f"Duplicate event id '{ev_id}' in ScoreWire.")
            seen_ids.add(ev_id)

            refs = [_parse_source_ref(r) for r in ev.get("source_refs", [])]
            events.append(
                NoteEvent(
                    id=ev_id,
                    midi=int(ev["midi"]),
                    onset_q=parse_fraction(ev["onset_q"]),
                    duration_q=parse_fraction(ev["duration_q"]),
                    role=str(ev.get("role", "source")),
                    source_refs=refs,
                    part=str(ev.get("part", parts[0] if parts else "P1")),
                    voice=str(ev.get("voice", "1")),
                    staff=str(ev.get("staff", "1")),
                    original_midi=int(ev["original_midi"]) if ev.get("original_midi") is not None else None,
                    octave_adjusted=bool(ev.get("octave_adjusted", False)),
                    adjustment_reason=str(ev["adjustment_reason"]) if ev.get("adjustment_reason") is not None else None,
                    duration_clamped_from_q=(
                        parse_fraction(ev["duration_clamped_from_q"])
                        if ev.get("duration_clamped_from_q") is not None
                        else None
                    ),
                    velocity=int(ev["velocity"]) if ev.get("velocity") is not None else None,
                )
            )

        total_q = parse_fraction(data["total_q"])
        raw_warnings = data.get("warnings", [])
        raw_unsupported = data.get("unsupported_issues", [])
        raw_metadata = data.get("metadata", {})
        if not isinstance(raw_warnings, list) or not isinstance(raw_unsupported, list) or not isinstance(raw_metadata, dict):
            raise TypeError("warnings/unsupported_issues must be lists and metadata must be an object.")
        warnings = list(raw_warnings)
        unsupported_issues = list(raw_unsupported)
        metadata = _strip_local_paths(dict(raw_metadata))
    except (KeyError, TypeError, ValueError, ZeroDivisionError, AttributeError, OverflowError) as exc:
        raise UnsupportedScoreError(
            f"Invalid ScoreWire payload: {exc}",
            issues=[{"code": "unsupported_input", "subcode": "invalid_wire_fields", "message": str(exc), "event_ids": []}],
        ) from exc

    return ScoreIR(
        parts=parts,
        part_names=part_names,
        events=events,
        tempos=tempos,
        measures=measures,
        total_q=total_q,
        source_path=None,
        source_sha256=str(data["source_sha256"]) if data.get("source_sha256") is not None else None,
        warnings=warnings,
        unsupported_issues=unsupported_issues,
        metadata=metadata,
    )


def _event_source_ref(ev: NoteEvent) -> dict[str, Any] | None:
    if ev.source_refs:
        return serialize_rationals(ev.source_refs[0].to_dict())
    return None


def check_score(score: ScoreIR) -> list[dict[str, Any]]:
    """Run mechanical 30-note music box rules on a ScoreIR and return structured issues."""
    issues: list[dict[str, Any]] = []

    for raw_issue in score.unsupported_issues:
        item = {
            "code": "unsupported_input",
            "subcode": raw_issue.get("code"),
            "message": str(raw_issue.get("detail") or raw_issue.get("message") or raw_issue.get("code") or "Unsupported score input."),
            "event_ids": list(raw_issue.get("event_ids", [])),
        }
        if raw_issue.get("onset_q") is not None:
            item["onset_q"] = str(raw_issue["onset_q"])
        issues.append(item)

    if not score.events:
        issues.append(
            {
                "code": "empty_score",
                "message": "Score contains zero playable note events.",
                "event_ids": [],
            }
        )
        return serialize_rationals(issues)

    if score.total_q <= 0 or not score.measures:
        issues.append(
            {
                "code": "unsupported_input",
                "subcode": "invalid_timeline",
                "message": "Score must have positive total_q and at least one measure.",
                "event_ids": [],
            }
        )

    for ev in score.events:
        if ev.onset_q < 0 or ev.duration_q <= 0 or (score.total_q > 0 and ev.onset_q + ev.duration_q > score.total_q):
            item: dict[str, Any] = {
                "code": "unsupported_input",
                "subcode": "invalid_event_timing",
                "message": (
                    f"Event {ev.id} has invalid timing onset={ev.onset_q}q, "
                    f"duration={ev.duration_q}q within total={score.total_q}q."
                ),
                "event_ids": [ev.id],
                "onset_q": str(ev.onset_q),
            }
            ref = _event_source_ref(ev)
            if ref is not None:
                item["source_ref"] = ref
            issues.append(item)

        if ev.midi not in ALLOWED_MIDI:
            item = {
                "code": "pitch_not_in_profile",
                "message": f"Pitch {pitch_name(ev.midi)} (MIDI {ev.midi}) at {ev.onset_q}q is outside the 30-note music box preset.",
                "event_ids": [ev.id],
                "onset_q": str(ev.onset_q),
                "midi": ev.midi,
                "pitch": pitch_name(ev.midi),
            }
            ref = _event_source_ref(ev)
            if ref is not None:
                item["source_ref"] = ref
            issues.append(item)

    # Tempo checks (initial tempo, non-negative onset, conflicts, [100, 220] BPM inclusive).
    tempo_groups: dict[F, set[F]] = defaultdict(set)
    for t in score.tempos:
        if t.onset_q < 0:
            issues.append(
                {
                    "code": "unsupported_input",
                    "subcode": "invalid_tempo_offset",
                    "message": f"Tempo at negative onset {t.onset_q}q is invalid.",
                    "event_ids": [],
                    "onset_q": str(t.onset_q),
                    "quarter_bpm": str(t.quarter_bpm),
                }
            )
            continue
        tempo_groups[t.onset_q].add(t.quarter_bpm)
        if not (MIN_BPM <= t.quarter_bpm <= MAX_BPM):
            issues.append(
                {
                    "code": "tempo_out_of_range",
                    "message": f"Tempo {t.quarter_bpm} BPM at {t.onset_q}q is outside allowed range [{MIN_BPM}, {MAX_BPM}].",
                    "event_ids": [],
                    "onset_q": str(t.onset_q),
                    "quarter_bpm": str(t.quarter_bpm),
                }
            )

    if not score.tempos or not any(q == 0 for q in tempo_groups):
        issues.append(
            {
                "code": "tempo_out_of_range",
                "subcode": "missing_initial_tempo",
                "message": "Missing initial tempo at or before onset 0q.",
                "event_ids": [],
                "onset_q": "0",
            }
        )

    for onset_q, vals in sorted(tempo_groups.items()):
        if len(vals) > 1:
            issues.append(
                {
                    "code": "tempo_out_of_range",
                    "subcode": "tempo_conflict",
                    "message": f"Conflicting tempos {[str(v) for v in sorted(vals)]} at {onset_q}q.",
                    "event_ids": [],
                    "onset_q": str(onset_q),
                }
            )

    # Global strike deduplication & <1q same-pitch gap across ALL parts/voices/staves combined.
    by_midi_onset: dict[tuple[int, F], list[NoteEvent]] = defaultdict(list)
    for ev in score.events:
        by_midi_onset[(ev.midi, ev.onset_q)].append(ev)

    for (midi_val, onset_q), grp in sorted(by_midi_onset.items(), key=lambda kv: (kv[0][1], kv[0][0])):
        if len(grp) > 1:
            item = {
                "code": "duplicate_strike",
                "message": (
                    f"Simultaneous duplicate strike on {pitch_name(midi_val)} (MIDI {midi_val}) "
                    f"at {onset_q}q across events {[e.id for e in grp]}."
                ),
                "event_ids": [e.id for e in grp],
                "onset_q": str(onset_q),
                "midi": midi_val,
                "pitch": pitch_name(midi_val),
            }
            ref = next((_event_source_ref(e) for e in grp if e.source_refs), None)
            if ref is not None:
                item["source_ref"] = ref
            issues.append(item)

    strikes_by_midi: dict[int, list[tuple[F, list[NoteEvent]]]] = defaultdict(list)
    for (midi_val, onset_q), grp in sorted(by_midi_onset.items(), key=lambda kv: (kv[0][1], kv[0][0])):
        strikes_by_midi[midi_val].append((onset_q, grp))

    gap_issues: list[dict[str, Any]] = []
    for midi_val, points in sorted(strikes_by_midi.items()):
        for idx in range(len(points) - 1):
            prev_q, prev_grp = points[idx]
            cur_q, cur_grp = points[idx + 1]
            gap_q = cur_q - prev_q
            if gap_q < MIN_REPEAT_Q:
                ids = [e.id for e in prev_grp] + [e.id for e in cur_grp]
                item = {
                    "code": "repeat_gap",
                    "message": (
                        f"Same-pitch repeat gap on {pitch_name(midi_val)} (MIDI {midi_val}) between "
                        f"{prev_q}q and {cur_q}q is {gap_q}q (< 1q)."
                    ),
                    "event_ids": ids,
                    "onset_q": str(cur_q),
                    "previous_onset_q": str(prev_q),
                    "gap_q": str(gap_q),
                    "midi": midi_val,
                    "pitch": pitch_name(midi_val),
                }
                ref = next((_event_source_ref(e) for e in cur_grp + prev_grp if e.source_refs), None)
                if ref is not None:
                    item["source_ref"] = ref
                gap_issues.append(item)

    gap_issues.sort(key=lambda it: (parse_fraction(it["onset_q"]), it["midi"]))
    issues.extend(gap_issues)
    return serialize_rationals(issues)
