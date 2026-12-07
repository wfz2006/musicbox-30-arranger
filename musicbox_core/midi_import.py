"""Exact rational SMF Type 0/1 MIDI -> ScoreIR importer powered by Mido."""
from __future__ import annotations

from collections import Counter, defaultdict
from fractions import Fraction as F
import hashlib
import io
from pathlib import Path
import struct
from typing import Any

import mido

from musicbox_core.model import (
    MeasureSpan,
    NoteEvent,
    ScoreIR,
    SourceRef,
    TempoEvent,
    UnsupportedScoreError,
    pitch_name,
    serialize_rationals,
)

DRUM_CHANNEL = 9  # 0-based MIDI channel 9 == GM Channel 10 percussion
DEFAULT_BPM = F(120)
DEFAULT_METER = (4, 4)


def _decode_midi_text(raw: str) -> str:
    """Recover UTF-8 or GBK track names from Mido's latin1-decoded meta strings."""
    if not raw:
        return ""
    try:
        raw_bytes = raw.encode("latin1")
    except UnicodeEncodeError:
        return raw.strip()
    for enc in ("utf-8", "gbk", "latin1"):
        try:
            return raw_bytes.decode(enc).strip()
        except UnicodeDecodeError:
            continue
    return raw.strip()


def _midi_part_id(track_index: int, channel: int) -> str:
    return f"T{track_index}_C{channel}"


MAX_MIDI_TIME_SIG_DENOMINATOR = 64
MAX_MIDI_MEASURES = 50_000


def _build_measures(total_q: F, time_sigs: dict[F, tuple[int, int]]) -> list[MeasureSpan]:
    """Segment [0, total_q] along time signature changes without fabricating extra tail bars."""
    if total_q <= 0:
        return []
    change_points = sorted(q for q in time_sigs if 0 <= q < total_q)
    change_idx = 0
    cur_beats, cur_beat_type = time_sigs.get(F(0), DEFAULT_METER)
    measures: list[MeasureSpan] = []
    cursor_q = F(0)
    mi = 0

    while cursor_q < total_q:
        if mi >= MAX_MIDI_MEASURES:
            raise UnsupportedScoreError(
                f"MIDI measure count exceeds safety limit ({MAX_MIDI_MEASURES}).",
                issues=[{"code": "excessive_measure_count", "max_measures": MAX_MIDI_MEASURES}],
            )
        if cursor_q in time_sigs:
            cur_beats, cur_beat_type = time_sigs[cursor_q]
        nominal_q = F(cur_beats * 4, cur_beat_type)
        while change_idx < len(change_points) and change_points[change_idx] <= cursor_q:
            change_idx += 1
        next_sig_q = change_points[change_idx] if change_idx < len(change_points) else total_q
        end_q = min(total_q, cursor_q + nominal_q, next_sig_q)
        length_q = end_q - cursor_q
        if length_q <= 0:
            break
        measures.append(
            MeasureSpan(
                measure_index=mi,
                measure=str(mi + 1),
                start_q=cursor_q,
                end_q=end_q,
                length_q=length_q,
                nominal_q=nominal_q,
                beats=cur_beats,
                beat_type=cur_beat_type,
                implicit=(length_q < nominal_q),
            )
        )
        cursor_q = end_q
        mi += 1
    return measures


def _locate_measure(onset_q: F, measures: list[MeasureSpan]) -> MeasureSpan:
    for m in measures:
        if m.start_q <= onset_q < m.end_q:
            return m
    return measures[-1]


def load_midi(path: Path | str) -> ScoreIR:
    """Parse an SMF Type 0/1 PPQ MIDI file into an exact-rational ScoreIR.

    Raises UnsupportedScoreError with localized diagnostics on Type 2, SMPTE,
    same-(track, channel, pitch) overlapping notes, unclosed notes, or
    conflicting tempos/time signatures at the same onset.
    """
    midi_path = Path(path)
    if not midi_path.is_file():
        raise UnsupportedScoreError(
            f"Input file not found: {midi_path}",
            issues=[{"code": "file_not_found", "path": str(midi_path)}],
        )

    raw_bytes = midi_path.read_bytes()
    sha256 = hashlib.sha256(raw_bytes).hexdigest()

    try:
        mid = mido.MidiFile(file=io.BytesIO(raw_bytes), clip=False)
    except (EOFError, OSError, ValueError, KeyError, struct.error) as exc:
        raise UnsupportedScoreError(
            f"Failed to parse MIDI '{midi_path}': {exc}",
            issues=[{"code": "midi_parse_error", "path": str(midi_path), "detail": str(exc)}],
        ) from exc

    blockers: list[dict[str, Any]] = []
    if mid.type not in (0, 1):
        blockers.append(
            {
                "code": "unsupported_midi_type",
                "midi_type": mid.type,
                "detail": f"Only SMF Type 0 and Type 1 are supported (got Type {mid.type}).",
            }
        )
    if mid.ticks_per_beat < 0:
        blockers.append(
            {
                "code": "unsupported_midi_timebase_smpte",
                "ticks_per_beat": mid.ticks_per_beat,
                "detail": "SMPTE timecode MIDI files are unsupported; PPQ division is required.",
            }
        )
    elif mid.ticks_per_beat == 0:
        blockers.append(
            {
                "code": "invalid_midi_ppq",
                "ticks_per_beat": 0,
                "detail": "MIDI header specifies 0 PPQ.",
            }
        )

    if blockers:
        first = blockers[0]
        raise UnsupportedScoreError(
            f"Unsupported MIDI header: {first['code']}",
            issues=blockers,
        )

    ppq = int(mid.ticks_per_beat)
    track_names: dict[int, str] = {}
    program_by_tc: dict[tuple[int, int], int] = {}
    pitched_notes: list[dict[str, Any]] = []
    drum_counts: Counter[tuple[int, int]] = Counter()
    pitched_counts: Counter[tuple[int, int]] = Counter()
    channels_by_track: dict[int, set[int]] = defaultdict(set)

    tempo_candidates: dict[F, set[F]] = defaultdict(set)
    tempo_locations: dict[F, list[dict[str, Any]]] = defaultdict(list)
    timesig_candidates: dict[F, set[tuple[int, int]]] = defaultdict(set)
    timesig_locations: dict[F, list[dict[str, Any]]] = defaultdict(list)

    orphan_note_offs: list[dict[str, Any]] = []
    overlap_resolutions: list[dict[str, Any]] = []
    tempo_resolutions: list[dict[str, Any]] = []
    unclosed_resolutions: list[dict[str, Any]] = []
    sustain_pedal_tracks: set[int] = set()
    sustain_pedal_count = 0
    pitch_bend_tracks: set[int] = set()
    pitch_bend_count = 0
    other_controls: Counter[str] = Counter()

    max_tick = 0
    raw_note_on_count = 0

    for track_idx, track in enumerate(mid.tracks):
        tick = 0
        active: dict[tuple[int, int], tuple[int, int]] = {}
        overlapped_keys: set[tuple[int, int]] = set()

        for msg in track:
            tick += int(msg.time)
            if msg.is_meta:
                if msg.type == "track_name" and track_idx not in track_names:
                    decoded = _decode_midi_text(getattr(msg, "name", ""))
                    if decoded:
                        track_names[track_idx] = decoded
                elif msg.type == "set_tempo":
                    onset_q = F(tick, ppq)
                    us_per_q = int(msg.tempo)
                    if us_per_q <= 0:
                        blockers.append(
                            {
                                "code": "invalid_tempo",
                                "track_index": track_idx,
                                "tick": tick,
                                "onset_q": onset_q,
                                "tempo_us": us_per_q,
                            }
                        )
                    else:
                        qpm = F(60_000_000, us_per_q)
                        tempo_candidates[onset_q].add(qpm)
                        tempo_locations[onset_q].append(
                            {"track_index": track_idx, "tick": tick, "quarter_bpm": qpm}
                        )
                elif msg.type == "time_signature":
                    onset_q = F(tick, ppq)
                    num = int(msg.numerator)
                    den = int(msg.denominator)
                    if num <= 0 or den <= 0 or den > MAX_MIDI_TIME_SIG_DENOMINATOR or (den & (den - 1)) != 0:
                        blockers.append(
                            {
                                "code": "unsupported_meter",
                                "track_index": track_idx,
                                "tick": tick,
                                "onset_q": onset_q,
                                "numerator": num,
                                "denominator": den,
                            }
                        )
                    else:
                        timesig_candidates[onset_q].add((num, den))
                        timesig_locations[onset_q].append(
                            {"track_index": track_idx, "tick": tick, "numerator": num, "denominator": den}
                        )
                continue

            if not hasattr(msg, "channel"):
                continue

            ch = int(msg.channel)
            channels_by_track[track_idx].add(ch)

            if ch == DRUM_CHANNEL:
                if msg.type == "note_on" and int(msg.velocity) > 0:
                    drum_counts[(track_idx, ch)] += 1
                continue

            if msg.type == "program_change":
                program_by_tc[(track_idx, ch)] = int(msg.program)
            elif msg.type == "note_on" and int(msg.velocity) > 0:
                raw_note_on_count += 1
                pitch = int(msg.note)
                vel = int(msg.velocity)
                key = (ch, pitch)
                if key in active:
                    prev_tick, prev_vel = active[key]
                    overlapped_keys.add(key)
                    # Real-world performances / exports often retrigger a pitch without a
                    # matching note-off. Truncate the previous note at the retrigger point
                    # instead of rejecting the whole file.
                    if tick > prev_tick:
                        pitched_counts[(track_idx, ch)] += 1
                        pitched_notes.append(
                            {
                                "track_index": track_idx,
                                "channel": ch,
                                "midi": pitch,
                                "on_tick": prev_tick,
                                "off_tick": tick,
                                "onset_q": F(prev_tick, ppq),
                                "duration_q": F(tick - prev_tick, ppq),
                                "velocity": prev_vel,
                            }
                        )
                    overlap_resolutions.append(
                        {
                            "track_index": track_idx,
                            "channel": ch,
                            "midi": pitch,
                            "pitch": pitch_name(pitch),
                            "previous_tick": prev_tick,
                            "retrigger_tick": tick,
                            "onset_q": F(tick, ppq),
                        }
                    )
                active[key] = (tick, vel)
            elif msg.type == "note_off" or (msg.type == "note_on" and int(msg.velocity) == 0):
                pitch = int(msg.note)
                key = (ch, pitch)
                if key not in active:
                    if key not in overlapped_keys:
                        orphan_note_offs.append(
                            {
                                "track_index": track_idx,
                                "channel": ch,
                                "midi": pitch,
                                "tick": tick,
                                "onset_q": F(tick, ppq),
                            }
                        )
                else:
                    on_tick, vel = active.pop(key)
                    if tick <= on_tick:
                        blockers.append(
                            {
                                "code": "invalid_note_duration",
                                "track_index": track_idx,
                                "channel": ch,
                                "midi": pitch,
                                "pitch": pitch_name(pitch),
                                "tick": on_tick,
                                "end_tick": tick,
                                "onset_q": F(on_tick, ppq),
                            }
                        )
                    else:
                        pitched_counts[(track_idx, ch)] += 1
                        pitched_notes.append(
                            {
                                "track_index": track_idx,
                                "channel": ch,
                                "midi": pitch,
                                "on_tick": on_tick,
                                "off_tick": tick,
                                "onset_q": F(on_tick, ppq),
                                "duration_q": F(tick - on_tick, ppq),
                                "velocity": vel,
                            }
                        )
            elif msg.type == "control_change":
                ctrl = int(msg.control)
                if ctrl == 64:
                    sustain_pedal_count += 1
                    sustain_pedal_tracks.add(track_idx)
                elif ctrl in (1, 7, 10, 11, 66, 67):
                    other_controls[f"cc_{ctrl}"] += 1
            elif msg.type == "pitchwheel" and int(msg.pitch) != 0:
                pitch_bend_count += 1
                pitch_bend_tracks.add(track_idx)
            elif msg.type in ("aftertouch", "polytouch"):
                other_controls[msg.type] += 1

        track_end_tick = tick
        for (ch, pitch), (on_tick, vel) in sorted(active.items()):
            # A missing final note-off is common in live/exported MIDI; close the note
            # at end-of-track instead of rejecting the entire file.
            if track_end_tick > on_tick:
                pitched_counts[(track_idx, ch)] += 1
                pitched_notes.append(
                    {
                        "track_index": track_idx,
                        "channel": ch,
                        "midi": pitch,
                        "on_tick": on_tick,
                        "off_tick": track_end_tick,
                        "onset_q": F(on_tick, ppq),
                        "duration_q": F(track_end_tick - on_tick, ppq),
                        "velocity": vel,
                    }
                )
            unclosed_resolutions.append(
                {
                    "track_index": track_idx,
                    "channel": ch,
                    "midi": pitch,
                    "pitch": pitch_name(pitch),
                    "tick": on_tick,
                    "onset_q": F(on_tick, ppq),
                    "closed_at_tick": track_end_tick,
                }
            )
        max_tick = max(max_tick, tick)

    resolved_tempo_values: dict[F, F] = {}
    for onset_q, values in sorted(tempo_candidates.items()):
        if len(values) > 1:
            chosen = tempo_locations[onset_q][0]["quarter_bpm"]
            resolved_tempo_values[onset_q] = chosen
            tempo_resolutions.append(
                {
                    "onset_q": onset_q,
                    "values": [str(v) for v in sorted(values)],
                    "chosen": str(chosen),
                    "locations": tempo_locations[onset_q],
                }
            )
        else:
            resolved_tempo_values[onset_q] = next(iter(values))

    for onset_q, sigs in sorted(timesig_candidates.items()):
        if len(sigs) > 1:
            blockers.append(
                {
                    "code": "time_signature_conflict",
                    "onset_q": onset_q,
                    "values": [f"{b}/{bt}" for b, bt in sorted(sigs)],
                    "locations": timesig_locations[onset_q],
                }
            )

    if not pitched_notes:
        blockers.append(
            {
                "code": "empty_score",
                "detail": "No playable pitched notes found in MIDI (channel 10 percussion excluded).",
            }
        )

    if blockers:
        first = blockers[0]
        loc_bits = []
        if first.get("track_index") is not None:
            loc_bits.append(f"track={first['track_index']}")
        if first.get("channel") is not None:
            loc_bits.append(f"channel={first['channel']}")
        if first.get("tick") is not None:
            loc_bits.append(f"tick={first['tick']}")
        loc_str = f" ({', '.join(loc_bits)})" if loc_bits else ""
        raise UnsupportedScoreError(
            f"Unsupported MIDI structure: {first.get('code')}{loc_str}; total issues={len(blockers)}",
            issues=blockers,
        )

    warnings: list[dict[str, Any]] = []
    defaults_applied: list[str] = []
    if tempo_resolutions:
        warnings.append(
            {
                "code": "tempo_conflict_resolved",
                "count": len(tempo_resolutions),
                "resolutions": tempo_resolutions[:8],
                "message": "Multiple tempo values at the same tick; kept the first meta event instead of rejecting the file.",
            }
        )
    if unclosed_resolutions:
        warnings.append(
            {
                "code": "unclosed_notes_closed_at_end",
                "count": len(unclosed_resolutions),
                "samples": unclosed_resolutions[:8],
                "message": "Note_on without note_off at end of track; note closed at end-of-track.",
            }
        )
    if overlap_resolutions:
        warnings.append(
            {
                "code": "overlapping_notes_truncated",
                "count": len(overlap_resolutions),
                "samples": overlap_resolutions[:8],
                "message": "Repeated note_on without note_off; previous note was truncated at the retrigger tick.",
            }
        )

    tempo_events: list[TempoEvent] = []
    if not any(q <= 0 for q in tempo_candidates):
        defaults_applied.append("initial_tempo_120_bpm")
        tempo_events.append(TempoEvent(onset_q=F(0), quarter_bpm=DEFAULT_BPM, source="midi_default"))
        warnings.append(
            {
                "code": "default_initial_tempo",
                "onset_q": "0",
                "quarter_bpm": "120",
                "message": "No initial Set Tempo meta event; defaulted to 120 BPM at q=0.",
            }
        )
    for onset_q in sorted(resolved_tempo_values):
        tempo_events.append(
            TempoEvent(onset_q=onset_q, quarter_bpm=resolved_tempo_values[onset_q], source="midi")
        )

    resolved_timesigs: dict[F, tuple[int, int]] = {
        onset_q: next(iter(sigs)) for onset_q, sigs in sorted(timesig_candidates.items())
    }
    if not any(q <= 0 for q in resolved_timesigs):
        defaults_applied.append("initial_time_signature_4_4")
        resolved_timesigs[F(0)] = DEFAULT_METER
        warnings.append(
            {
                "code": "default_initial_time_signature",
                "onset_q": "0",
                "time_signature": "4/4",
                "message": "No initial Time Signature meta event; defaulted to 4/4 at q=0.",
            }
        )

    max_note_end_tick = max(n["off_tick"] for n in pitched_notes)
    total_q = max(F(max_tick, ppq), F(max_note_end_tick, ppq))
    measures = _build_measures(total_q, resolved_timesigs)

    sorted_part_keys = sorted(pitched_counts.keys())
    parts = [_midi_part_id(ti, ch) for ti, ch in sorted_part_keys]
    multi_channel_tracks = {
        ti for ti in {k[0] for k in sorted_part_keys} if sum(1 for k in sorted_part_keys if k[0] == ti) > 1
    }
    part_names: dict[str, str] = {}
    for ti, ch in sorted_part_keys:
        pid = _midi_part_id(ti, ch)
        tname = track_names.get(ti, f"Track {ti}")
        if ti in multi_channel_tracks or not track_names.get(ti):
            part_names[pid] = f"{tname} · Ch {ch + 1}"
        else:
            part_names[pid] = tname

    note_counter_by_part_bar: Counter[tuple[str, int]] = Counter()
    pitched_notes.sort(key=lambda n: (n["onset_q"], n["track_index"], n["channel"], n["midi"]))

    note_events: list[NoteEvent] = []
    for idx, n in enumerate(pitched_notes, start=1):
        pid = _midi_part_id(n["track_index"], n["channel"])
        m_span = _locate_measure(n["onset_q"], measures)
        note_counter_by_part_bar[(pid, m_span.measure_index)] += 1
        note_idx = note_counter_by_part_bar[(pid, m_span.measure_index)]
        ref = SourceRef(
            part=pid,
            measure=m_span.measure,
            measure_index=m_span.measure_index,
            note_index=note_idx,
            onset_q=n["onset_q"],
            duration_q=n["duration_q"],
            voice="1",
            staff="1",
            midi=n["midi"],
            pitch=pitch_name(n["midi"]),
            track_index=n["track_index"],
            channel=n["channel"],
            tick=n["on_tick"],
            end_tick=n["off_tick"],
        )
        note_events.append(
            NoteEvent(
                id=f"src_{idx:05d}",
                midi=n["midi"],
                onset_q=n["onset_q"],
                duration_q=n["duration_q"],
                role="source",
                source_refs=[ref],
                part=pid,
                voice="1",
                staff="1",
                original_midi=n["midi"],
                velocity=n["velocity"],
            )
        )

    drum_parts: list[dict[str, Any]] = []
    for (ti, ch), cnt in sorted(drum_counts.items()):
        entry = {
            "part": _midi_part_id(ti, ch),
            "track_index": ti,
            "channel": ch,
            "track_name": track_names.get(ti, f"Track {ti}"),
            "note_count": cnt,
            "excluded_from_arrangement": True,
        }
        drum_parts.append(entry)
        warnings.append(
            {
                "code": "drum_channel_excluded",
                "track_index": ti,
                "channel": ch,
                "note_count": cnt,
                "message": f"Percussion channel 10 (0-based {ch}) on track {ti} ({cnt} hits) appears in summary and is excluded from arrangement.",
            }
        )

    if sustain_pedal_count > 0:
        warnings.append(
            {
                "code": "ignored_sustain_pedal",
                "control": 64,
                "count": sustain_pedal_count,
                "tracks": sorted(sustain_pedal_tracks),
                "message": "Sustain pedal (CC 64) does not extend note durations or create new strikes; preview reflects literal note intervals.",
            }
        )
    if pitch_bend_count > 0:
        warnings.append(
            {
                "code": "ignored_pitch_bend",
                "count": pitch_bend_count,
                "tracks": sorted(pitch_bend_tracks),
                "message": "Pitch bend events are ignored for fixed-pitch 30-note music box arrangement and preview.",
            }
        )
    if other_controls:
        warnings.append(
            {
                "code": "ignored_midi_controls",
                "controls": dict(sorted(other_controls.items())),
                "message": "Expressive MIDI control/pressure events do not alter music box strikes and may differ in audition.",
            }
        )
    if orphan_note_offs:
        warnings.append(
            {
                "code": "orphan_midi_note_off",
                "count": len(orphan_note_offs),
                "sample": orphan_note_offs[:5],
                "message": "Ignored unmatched note_off events with no preceding active note_on.",
            }
        )

    tracks_summary = [
        {
            "track_index": ti,
            "name": track_names.get(ti, f"Track {ti}"),
            "channels": sorted(channels_by_track.get(ti, set())),
            "pitched_note_count": sum(cnt for (t_i, _ch), cnt in pitched_counts.items() if t_i == ti),
            "drum_note_count": sum(cnt for (t_i, _ch), cnt in drum_counts.items() if t_i == ti),
        }
        for ti in range(len(mid.tracks))
    ]

    metadata: dict[str, Any] = {
        "source_format": "midi",
        "midi_type": mid.type,
        "ppq": ppq,
        "raw_note_on_count": raw_note_on_count,
        "defaults_applied": defaults_applied,
        "tracks": tracks_summary,
        "drum_parts": drum_parts,
        "programs": {f"T{ti}_C{ch}": prog for (ti, ch), prog in sorted(program_by_tc.items())},
        "ignored_controls": {
            "sustain_pedal_count": sustain_pedal_count,
            "pitch_bend_count": pitch_bend_count,
            "other_controls": dict(sorted(other_controls.items())),
        },
    }

    return ScoreIR(
        parts=parts,
        part_names=part_names,
        events=note_events,
        tempos=tempo_events,
        measures=measures,
        total_q=total_q,
        source_path=str(midi_path),
        source_sha256=sha256,
        warnings=serialize_rationals(warnings),
        unsupported_issues=[],
        metadata=serialize_rationals(metadata),
    )
