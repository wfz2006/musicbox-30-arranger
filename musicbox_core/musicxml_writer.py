"""Exact MusicXML 4.0 partwise writer for ScoreIR.

The writer is deliberately independent of music21: every duration is written as an
exact rational multiple of the score divisions, and any duration that cannot be
expressed as a plain (possibly dotted) note is written with an explicit
<time-modification> tuplet ratio.  This keeps arbitrary arrangement grids
(1/30q, 1/60q, 23/5q, ...) representable in MusicXML instead of crashing on
sub-2048th tuplet inference inside music21.
"""
from __future__ import annotations

from collections import defaultdict
from fractions import Fraction as F
import math
from pathlib import Path
from typing import Iterable
import xml.etree.ElementTree as ET

from .model import NoteEvent, ScoreIR

# MusicXML note type -> duration in quarter notes.
NOTE_TYPE_QUARTER: tuple[tuple[str, F], ...] = (
    ("maxima", F(32)),
    ("long", F(16)),
    ("breve", F(8)),
    ("whole", F(4)),
    ("half", F(2)),
    ("quarter", F(1)),
    ("eighth", F(1, 2)),
    ("16th", F(1, 4)),
    ("32nd", F(1, 8)),
    ("64th", F(1, 16)),
    ("128th", F(1, 32)),
    ("256th", F(1, 64)),
    ("512th", F(1, 128)),
    ("1024th", F(1, 256)),
)
DOT_MULTIPLIERS: tuple[tuple[int, F], ...] = (
    (0, F(1)),
    (1, F(3, 2)),
    (2, F(7, 4)),
    (3, F(15, 8)),
)
MAX_TUPLET_NOTES = 64
MIN_TYPE_QUARTER = F(1, 256)

_STEPS = ("C", "C", "D", "D", "E", "F", "F", "G", "G", "A", "A", "B")
_ALTERS = (0, 1, 0, 1, 0, 0, 1, 0, 1, 0, 1, 0)


def _best_single(d_q: F) -> tuple[str, int, int, int] | None:
    """Best single note for ``d_q``: (type, dots, normal, actual)."""
    for name, base in NOTE_TYPE_QUARTER:
        for dots, mult in DOT_MULTIPLIERS:
            if base * mult == d_q:
                return (name, dots, 1, 1)
    best: tuple[tuple[float, int, float], tuple[str, int, int, int]] | None = None
    for name, base in NOTE_TYPE_QUARTER:
        for dots, mult in DOT_MULTIPLIERS:
            nominal = base * mult
            ratio = d_q / nominal
            normal, actual = ratio.numerator, ratio.denominator
            if actual > MAX_TUPLET_NOTES or normal > MAX_TUPLET_NOTES:
                continue
            if not (F(3, 4) <= ratio <= F(3, 2)):
                continue
            cost = abs(math.log2(float(normal) / float(actual)))
            score = (round(cost, 6), actual, dots)
            if best is None or score < best[0]:
                best = (score, (name, dots, normal, actual))
    return best[1] if best is not None else None


def _binary_pieces(d_q: F, depth: int = 0) -> list[tuple[str, int, int, int]] | None:
    """Decompose using only plain (dotted) notes; None when the remainder is not binary."""
    if d_q <= 0:
        return []
    if depth > 6:
        return None
    for name, base in NOTE_TYPE_QUARTER:
        for dots, mult in DOT_MULTIPLIERS:
            if base * mult == d_q:
                return [(name, dots, 1, 1)]
    prefix: tuple[F, str, int] | None = None
    for name, base in NOTE_TYPE_QUARTER:
        for dots, mult in DOT_MULTIPLIERS:
            value = base * mult
            if value <= d_q and (prefix is None or value > prefix[0]):
                prefix = (value, name, dots)
    if prefix is None:
        return None
    value, name, dots = prefix
    rest = _binary_pieces(d_q - value, depth + 1)
    if rest is None:
        return None
    return [(name, dots, 1, 1)] + rest


def _notation_pieces(
    d_q: F, depth: int = 0, allow_forward: bool = False
) -> list[tuple[str, int, int, int]]:
    """Decompose ``d_q`` into representable note pieces that sum exactly.

    Rests may opt into a trailing ``<forward>`` piece for a sliver below the
    smallest note type (1/1024th whole = 1/256 quarter); note content may not.
    """
    if d_q <= 0:
        return []
    if depth > 8:
        raise ValueError(f"Cannot decompose duration {d_q} into MusicXML note types.")
    if d_q >= F(1, 8):
        binary = _binary_pieces(d_q)
        if binary is not None:
            return binary
    single = _best_single(d_q)
    if single is not None:
        return [single]
    if d_q < MIN_TYPE_QUARTER:
        normal, actual = (d_q / MIN_TYPE_QUARTER).numerator, (d_q / MIN_TYPE_QUARTER).denominator
        if actual <= MAX_TUPLET_NOTES and normal <= MAX_TUPLET_NOTES:
            return [("1024th", 0, normal, actual)]
        if allow_forward:
            return [("forward", 0, 0, 0)]
        raise ValueError(f"Duration {d_q} is too small for MusicXML note types.")
    prefix: tuple[F, str, int] | None = None
    for name, base in NOTE_TYPE_QUARTER:
        for dots, mult in DOT_MULTIPLIERS:
            value = base * mult
            if value <= d_q and (prefix is None or value > prefix[0]):
                prefix = (value, name, dots)
    assert prefix is not None
    value, name, dots = prefix
    return [(name, dots, 1, 1)] + _notation_pieces(d_q - value, depth + 1, allow_forward)


def _divs(q: F, divisions: int) -> int:
    value = q * divisions
    if value.denominator != 1:
        raise ValueError(f"Duration {q} is not representable at divisions={divisions}.")
    return int(value)


def _compute_divisions(score: ScoreIR) -> int:
    denoms: list[int] = [4]
    for m in score.measures:
        denoms.extend((m.start_q.denominator, m.end_q.denominator, m.length_q.denominator, m.nominal_q.denominator))
    for t in score.tempos:
        denoms.append(t.onset_q.denominator)
    for ev in score.events:
        denoms.extend((ev.onset_q.denominator, ev.duration_q.denominator, (ev.onset_q + ev.duration_q).denominator))
    denoms.append(score.total_q.denominator)
    divisions = math.lcm(*denoms)
    durations = {ev.duration_q for ev in score.events}
    durations.update(m.length_q for m in score.measures)
    # Rest gaps are not event durations; include every segment actually written.
    tempo_cuts = [t.onset_q for t in score.tempos]
    for part_index, part_id in enumerate(score.parts):
        lanes = _part_lanes([ev for ev in score.events if ev.part == part_id])
        for measure in score.measures:
            for lane_index, items in enumerate(lanes):
                cuts = tempo_cuts if (part_index == 0 and lane_index == 0) else []
                for segment in _measure_segments(measure, items, cuts):
                    durations.add(segment["dur"])
    for value in durations:
        pieces = _notation_pieces(value, allow_forward=True)
        known = F(0)
        for name, dots, normal, actual in pieces:
            if name == "forward":
                continue
            piece_q = NOTE_TYPE_QUARTER_BY_NAME[name] * DOT_MULTIPLIERS[dots][1] * F(normal, actual)
            known += piece_q
            divisions = math.lcm(divisions, piece_q.denominator)
        remainder = value - known
        if remainder > 0:
            divisions = math.lcm(divisions, remainder.denominator)
    return divisions


def _part_lanes(events: Iterable[NoteEvent]) -> list[list[dict]]:
    """Split a part into monophonic-ish lanes, merging identical onsets into chords."""
    groups: dict[tuple[F, F], set[int]] = defaultdict(set)
    for ev in events:
        groups[(ev.onset_q, ev.duration_q)].add(ev.midi)
    items = [
        {"onset": onset, "dur": dur, "midis": sorted(midis)}
        for (onset, dur), midis in groups.items()
    ]
    items.sort(key=lambda item: (item["onset"], -item["dur"], item["midis"]))
    seen: set[tuple[int, F]] = set()
    kept: list[dict] = []
    for item in items:
        midis = []
        for midi in item["midis"]:
            key = (midi, item["onset"])
            if key in seen:
                continue
            seen.add(key)
            midis.append(midi)
        if midis:
            kept.append({"onset": item["onset"], "dur": item["dur"], "midis": midis})
    lanes: list[dict] = []
    for item in kept:
        for lane in lanes:
            if lane["end"] <= item["onset"]:
                lane["items"].append(item)
                lane["end"] = item["onset"] + item["dur"]
                break
        else:
            lanes.append({"end": item["onset"] + item["dur"], "items": [item]})
    return [lane["items"] for lane in lanes] or [[]]


def _split_range(start: F, end: F, cuts: Iterable[F]) -> list[tuple[F, F]]:
    points = [start] + sorted(c for c in cuts if start < c < end) + [end]
    return [(points[i], points[i + 1]) for i in range(len(points) - 1)]


def _measure_segments(measure, items: list[dict], tempo_cuts: list[F]) -> list[dict]:
    cuts = [c for c in tempo_cuts if measure.start_q < c < measure.end_q]
    segments: list[dict] = []
    cursor = measure.start_q
    for item in sorted(items, key=lambda it: it["onset"]):
        onset = max(measure.start_q, item["onset"])
        end = min(measure.end_q, item["onset"] + item["dur"])
        if onset >= end:
            continue
        if onset > cursor:
            for a, b in _split_range(cursor, onset, cuts):
                segments.append({"start": a, "dur": b - a, "kind": "rest"})
        pieces = _split_range(onset, end, cuts)
        for index, (a, b) in enumerate(pieces):
            segments.append(
                {
                    "start": a,
                    "dur": b - a,
                    "kind": "note",
                    "midis": item["midis"],
                    "tie_in": item["onset"] < measure.start_q or index > 0,
                    "tie_out": item["onset"] + item["dur"] > measure.end_q or index < len(pieces) - 1,
                }
            )
        cursor = end
    if cursor < measure.end_q:
        for a, b in _split_range(cursor, measure.end_q, cuts):
            segments.append({"start": a, "dur": b - a, "kind": "rest"})
    return segments


def _write_pitch_note(
    parent: ET.Element,
    midi: int,
    duration_divs: int,
    voice: str,
    note_type: str,
    dots: int,
    normal: int,
    actual: int,
    tie_in: bool,
    tie_out: bool,
    chord: bool,
) -> None:
    note = ET.SubElement(parent, "note")
    if chord:
        ET.SubElement(note, "chord")
    pitch = ET.SubElement(note, "pitch")
    ET.SubElement(pitch, "step").text = _STEPS[midi % 12]
    alter = _ALTERS[midi % 12]
    if alter:
        ET.SubElement(pitch, "alter").text = str(alter)
    ET.SubElement(pitch, "octave").text = str(midi // 12 - 1)
    ET.SubElement(note, "duration").text = str(duration_divs)
    if tie_in:
        ET.SubElement(note, "tie", {"type": "stop"})
    if tie_out:
        ET.SubElement(note, "tie", {"type": "start"})
    ET.SubElement(note, "voice").text = voice
    ET.SubElement(note, "type").text = note_type
    for _ in range(dots):
        ET.SubElement(note, "dot")
    if normal != actual:
        tm = ET.SubElement(note, "time-modification")
        ET.SubElement(tm, "actual-notes").text = str(actual)
        ET.SubElement(tm, "normal-notes").text = str(normal)
    if tie_in or tie_out:
        notations = ET.SubElement(note, "notations")
        if tie_in:
            ET.SubElement(notations, "tied", {"type": "stop"})
        if tie_out:
            ET.SubElement(notations, "tied", {"type": "start"})


def _write_rest(
    parent: ET.Element,
    duration_divs: int,
    voice: str,
    note_type: str,
    dots: int,
    normal: int,
    actual: int,
) -> None:
    note = ET.SubElement(parent, "note")
    ET.SubElement(note, "rest")
    ET.SubElement(note, "duration").text = str(duration_divs)
    ET.SubElement(note, "voice").text = voice
    ET.SubElement(note, "type").text = note_type
    for _ in range(dots):
        ET.SubElement(note, "dot")
    if normal != actual:
        tm = ET.SubElement(note, "time-modification")
        ET.SubElement(tm, "actual-notes").text = str(actual)
        ET.SubElement(tm, "normal-notes").text = str(normal)


def _write_direction(parent: ET.Element, tempo_text: str) -> None:
    direction = ET.SubElement(parent, "direction", {"placement": "above"})
    direction_type = ET.SubElement(direction, "direction-type")
    metronome = ET.SubElement(direction_type, "metronome")
    ET.SubElement(metronome, "beat-unit").text = "quarter"
    ET.SubElement(metronome, "per-minute").text = tempo_text
    ET.SubElement(direction, "sound", {"tempo": tempo_text})


def _write_attributes(parent: ET.Element, divisions: int, measure, first: bool) -> None:
    attributes = ET.SubElement(parent, "attributes")
    if first:
        ET.SubElement(attributes, "divisions").text = str(divisions)
        key = ET.SubElement(attributes, "key")
        ET.SubElement(key, "fifths").text = "0"
    time = ET.SubElement(attributes, "time")
    ET.SubElement(time, "beats").text = str(measure.beats)
    ET.SubElement(time, "beat-type").text = str(measure.beat_type)
    if first:
        clef = ET.SubElement(attributes, "clef")
        ET.SubElement(clef, "sign").text = "G"
        ET.SubElement(clef, "line").text = "2"


def check_representable(score: ScoreIR) -> None:
    """Raise ValueError if any note segment cannot be written exactly.

    Rest segments are allowed to fall back to ``<forward>``; note segments are not.
    This mirrors the real writer path without producing a file.
    """
    divisions = _compute_divisions(score)
    tempo_cuts = [t.onset_q for t in score.tempos]
    for part_index, part_id in enumerate(score.parts):
        lanes = _part_lanes([ev for ev in score.events if ev.part == part_id])
        for measure in score.measures:
            for lane_index, items in enumerate(lanes):
                cuts = tempo_cuts if (part_index == 0 and lane_index == 0) else []
                for segment in _measure_segments(measure, items, cuts):
                    if segment["kind"] != "note":
                        continue
                    try:
                        _notation_pieces(segment["dur"])
                    except ValueError as exc:
                        raise ValueError(
                            f"part {part_id}, measure {measure.measure}, onset {segment['start']}: {exc}"
                        ) from exc
                    _divs(segment["dur"], divisions)


def write_musicxml(score: ScoreIR, path: Path | str) -> Path:
    """Write ``score`` as an exact MusicXML 4.0 partwise document."""
    divisions = _compute_divisions(score)
    root = ET.Element("score-partwise", {"version": "4.0"})

    part_list = ET.SubElement(root, "part-list")
    for part_id in score.parts:
        score_part = ET.SubElement(part_list, "score-part", {"id": part_id})
        ET.SubElement(score_part, "part-name").text = score.part_names.get(part_id, part_id)

    for part_index, part_id in enumerate(score.parts):
        part_el = ET.SubElement(root, "part", {"id": part_id})
        events = [ev for ev in score.events if ev.part == part_id]
        lanes = _part_lanes(events)
        previous_sig: tuple[int, int] | None = None
        for measure_index, measure in enumerate(score.measures):
            measure_el = ET.SubElement(part_el, "measure", {"number": measure.measure})
            if measure.implicit or measure.length_q < measure.nominal_q:
                measure_el.set("implicit", "yes")
            signature = (measure.beats, measure.beat_type)
            if measure_index == 0 or signature != previous_sig:
                _write_attributes(measure_el, divisions, measure, measure_index == 0)
                previous_sig = signature

            tempos = []
            if part_index == 0:
                is_last_measure = measure_index == len(score.measures) - 1
                tempos = [
                    t
                    for t in score.tempos
                    if measure.start_q <= t.onset_q < measure.end_q
                    or (is_last_measure and t.onset_q == measure.end_q)
                ]
            tempo_texts: dict[F, list[str]] = defaultdict(list)
            for tempo in tempos:
                tempo_texts[tempo.onset_q].append(encode_tempo_text(tempo.quarter_bpm))

            for lane_index, items in enumerate(lanes):
                voice = str(lane_index + 1)
                segments = _measure_segments(measure, items, list(tempo_texts))
                for segment in segments:
                    if segment["start"] in tempo_texts:
                        for text in tempo_texts.pop(segment["start"]):
                            _write_direction(measure_el, text)
                    duration_divs = int(segment["dur"] * divisions)
                    if segment["kind"] == "rest":
                        rest_pieces = _notation_pieces(segment["dur"], allow_forward=True)
                        written_q = F(0)
                        for note_type, dots, normal, actual in rest_pieces:
                            if note_type == "forward":
                                continue
                            piece_q = F(NOTE_TYPE_QUARTER_BY_NAME[note_type]) * DOT_MULTIPLIERS[dots][1] * F(normal, actual)
                            written_q += piece_q
                            piece_divs = _divs(piece_q, divisions)
                            _write_rest(measure_el, piece_divs, voice, note_type, dots, normal, actual)
                        forward_q = segment["dur"] - written_q
                        if forward_q > 0:
                            forward = ET.SubElement(measure_el, "forward")
                            ET.SubElement(forward, "duration").text = str(_divs(forward_q, divisions))
                    else:
                        pieces = _notation_pieces(segment["dur"])
                        for piece_index, (note_type, dots, normal, actual) in enumerate(pieces):
                            piece_divs = _divs(
                                NOTE_TYPE_QUARTER_BY_NAME[note_type]
                                * DOT_MULTIPLIERS[dots][1]
                                * F(normal, actual),
                                divisions,
                            )
                            for midi_index, midi in enumerate(segment["midis"]):
                                _write_pitch_note(
                                    measure_el,
                                    midi,
                                    piece_divs,
                                    voice,
                                    note_type,
                                    dots,
                                    normal,
                                    actual,
                                    segment["tie_in"] if piece_index == 0 else True,
                                    segment["tie_out"] if piece_index == len(pieces) - 1 else True,
                                    chord=midi_index > 0,
                                )
                    del duration_divs
                if part_index == 0 and lane_index == 0:
                    for text in tempo_texts.pop(measure.end_q, []):
                        _write_direction(measure_el, text)
                if lane_index < len(lanes) - 1:
                    backup = ET.SubElement(measure_el, "backup")
                    ET.SubElement(backup, "duration").text = str(_divs(measure.length_q, divisions))

    ET.indent(root, space="  ")
    doctype = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" '
        '"http://www.musicxml.org/dtds/partwise.dtd">\n'
    )
    Path(path).write_text(doctype + ET.tostring(root, encoding="unicode"), encoding="utf-8")
    return Path(path)


def encode_tempo_text(quarter_bpm: F) -> str:
    """Same fixed-6-decimals text used by the rest of the exporter."""
    from .exporter import encode_tempo_xml

    return encode_tempo_xml(quarter_bpm)[2]


NOTE_TYPE_QUARTER_BY_NAME: dict[str, F] = dict(NOTE_TYPE_QUARTER)
