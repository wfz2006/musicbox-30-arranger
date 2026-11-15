#!/usr/bin/env python3
"""Tests for ScoreWire contract, mechanical rules, and single-format roundtrip validation (W1 T2)."""
from __future__ import annotations

from fractions import Fraction as F
import json
from pathlib import Path
import shutil
import sys
import unittest
import uuid

sys.dont_write_bytecode = True

PROJECT_ROOT = Path(__file__).resolve().parents[1]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from musicbox_core import MeasureSpan, NoteEvent, ScoreIR, SourceRef, TempoEvent, load_score  # noqa: E402
from musicbox_core.exporter import export_score_file  # noqa: E402
from musicbox_core.validation import extract_midi_note_intervals, validate_score_file  # noqa: E402
from musicbox_web.contracts import check_score, score_from_wire, score_to_wire  # noqa: E402
from musicbox_web.service import ValidationFailedError, export_wire_revision, validate_wire_revision  # noqa: E402

TMP_ROOT = PROJECT_ROOT / ".tmp_test_mvp"


class TempDirMixin:
    def make_case_dir(self, prefix: str = "web_score") -> Path:
        TMP_ROOT.mkdir(parents=True, exist_ok=True)
        path = TMP_ROOT / f"{prefix}_{uuid.uuid4().hex[:8]}"
        path.mkdir(parents=True, exist_ok=True)
        self.addCleanup(lambda p=path: shutil.rmtree(p, ignore_errors=True))
        return path


def _make_base_score(
    events: list[NoteEvent],
    tempos: list[TempoEvent] | None = None,
    measures: list[MeasureSpan] | None = None,
    total_q: F = F(4),
    parts: list[str] | None = None,
    source_path: str | None = None,
) -> ScoreIR:
    used_parts = parts or sorted({e.part for e in events}) or ["P1"]
    return ScoreIR(
        parts=used_parts,
        part_names={p: p for p in used_parts},
        events=events,
        tempos=tempos or [TempoEvent(onset_q=F(0), quarter_bpm=F(120))],
        measures=measures
        or [MeasureSpan(measure_index=0, measure="1", start_q=F(0), end_q=total_q, length_q=total_q, nominal_q=F(4), beats=4, beat_type=4, implicit=(total_q < F(4)))],
        total_q=total_q,
        source_path=source_path,
    )


class TestWebScoreContractAndExport(TempDirMixin, unittest.TestCase):
    def test_rules_cross_parts_and_boundaries(self) -> None:
        # 1. Cross-part C5@0 and C5@1/2 -> repeat_gap citing both IDs
        s_gap = _make_base_score(
            events=[
                NoteEvent(id="e_p1", midi=72, onset_q=F(0), duration_q=F(1, 2), role="melody", part="P1"),
                NoteEvent(id="e_p2", midi=72, onset_q=F(1, 2), duration_q=F(1, 2), role="accompaniment", part="P2"),
            ],
            parts=["P1", "P2"],
        )
        issues = check_score(s_gap)
        gap_issues = [i for i in issues if i["code"] == "repeat_gap"]
        self.assertEqual(len(gap_issues), 1)
        self.assertEqual(set(gap_issues[0]["event_ids"]), {"e_p1", "e_p2"})

        # Moving second C5 to 1q passes
        s_ok_gap = _make_base_score(
            events=[
                NoteEvent(id="e_p1", midi=72, onset_q=F(0), duration_q=F(1, 2), role="melody", part="P1"),
                NoteEvent(id="e_p2", midi=72, onset_q=F(1), duration_q=F(1, 2), role="accompaniment", part="P2"),
            ],
            parts=["P1", "P2"],
        )
        self.assertEqual(check_score(s_ok_gap), [])

        # Different pitches simultaneously and at 1/2q pass
        s_diff = _make_base_score(
            events=[
                NoteEvent(id="e1", midi=72, onset_q=F(0), duration_q=F(1, 2), role="melody", part="P1"),
                NoteEvent(id="e2", midi=74, onset_q=F(0), duration_q=F(1, 2), role="accompaniment", part="P2"),
                NoteEvent(id="e3", midi=76, onset_q=F(1, 2), duration_q=F(1, 2), role="melody", part="P1"),
            ],
            parts=["P1", "P2"],
        )
        self.assertEqual(check_score(s_diff), [])

        # 2. Simultaneous C#5 / Db5 (both MIDI 73) -> duplicate_strike
        s_dup = _make_base_score(
            events=[
                NoteEvent(id="cs5", midi=73, onset_q=F(0), duration_q=F(1), role="melody", part="P1"),
                NoteEvent(id="db5", midi=73, onset_q=F(0), duration_q=F(1), role="accompaniment", part="P2"),
            ],
            parts=["P1", "P2"],
        )
        dup_issues = [i for i in check_score(s_dup) if i["code"] == "duplicate_strike"]
        self.assertEqual(len(dup_issues), 1)
        self.assertEqual(set(dup_issues[0]["event_ids"]), {"cs5", "db5"})

        # 3. Missing reed pitch (A3 = 57) -> pitch_not_in_profile
        s_pitch = _make_base_score(
            events=[NoteEvent(id="bad_p", midi=57, onset_q=F(0), duration_q=F(1), role="melody", part="P1")]
        )
        pitch_issues = [i for i in check_score(s_pitch) if i["code"] == "pitch_not_in_profile"]
        self.assertEqual(len(pitch_issues), 1)
        self.assertEqual(pitch_issues[0]["event_ids"], ["bad_p"])

        # 4. BPM boundaries: 99 and 221 fail; 100 and 220 pass
        for bad_bpm in (99, 221):
            s_bpm = _make_base_score(
                events=[NoteEvent(id="n1", midi=72, onset_q=F(0), duration_q=F(1), role="melody", part="P1")],
                tempos=[TempoEvent(onset_q=F(0), quarter_bpm=F(bad_bpm))],
            )
            self.assertEqual([i["code"] for i in check_score(s_bpm)], ["tempo_out_of_range"])

        for ok_bpm in (100, 220):
            s_bpm = _make_base_score(
                events=[NoteEvent(id="n1", midi=72, onset_q=F(0), duration_q=F(1), role="melody", part="P1")],
                tempos=[TempoEvent(onset_q=F(0), quarter_bpm=F(ok_bpm))],
            )
            self.assertEqual(check_score(s_bpm), [])

        # 5. Wire roundtrip with 1/3q, velocity, MIDI SourceRef, and zero local path leaks
        s_wire_src = _make_base_score(
            events=[
                NoteEvent(
                    id="tri1",
                    midi=72,
                    onset_q=F(1, 3),
                    duration_q=F(1, 2),
                    role="melody",
                    part="T1_C0",
                    velocity=91,
                    source_refs=[
                        SourceRef(
                            part="T1_C0",
                            measure="1",
                            measure_index=0,
                            note_index=1,
                            onset_q=F(1, 3),
                            duration_q=F(1, 2),
                            midi=72,
                            pitch="C5",
                            track_index=1,
                            channel=0,
                            tick=160,
                            end_tick=400,
                        )
                    ],
                )
            ],
            parts=["T1_C0"],
            source_path="D:/secret_local_dir/private_score.mid",
        )
        wire = score_to_wire(s_wire_src)
        self.assertEqual(wire["schema_version"], 1)
        self.assertNotIn("source_path", wire)
        wire_text = json.dumps(wire)
        self.assertNotIn("secret_local_dir", wire_text)
        self.assertEqual(wire["events"][0]["onset_q"], "1/3")
        self.assertEqual(wire["events"][0]["velocity"], 91)

        rehydrated = score_from_wire(wire)
        self.assertIsNone(rehydrated.source_path)
        self.assertEqual(rehydrated.events[0].onset_q, F(1, 3))
        self.assertEqual(rehydrated.events[0].duration_q, F(1, 2))
        self.assertEqual(rehydrated.events[0].velocity, 91)
        self.assertEqual(rehydrated.events[0].source_refs[0].track_index, 1)
        self.assertEqual(rehydrated.events[0].source_refs[0].channel, 0)
        self.assertEqual(rehydrated.events[0].source_refs[0].tick, 160)
        self.assertEqual(rehydrated.events[0].source_refs[0].end_tick, 400)

    def test_output_roundtrip_and_format_specific_failure(self) -> None:
        case_dir = self.make_case_dir("roundtrip")

        # 1. Valid score with 1/3q, 220 BPM + 100 BPM, 4/4 + 3/4, and trailing rest up to 7q
        measures = [
            MeasureSpan(0, "1", F(0), F(4), F(4), F(4), 4, 4, implicit=False),
            MeasureSpan(1, "2", F(4), F(7), F(3), F(3), 3, 4, implicit=False),
        ]
        events = [
            NoteEvent("n1", 72, F(1, 3), F(1, 2), "melody", part="P1"),
            NoteEvent("n2", 76, F(2), F(1), "melody", part="P1"),
            NoteEvent("n3", 60, F(4), F(3, 2), "accompaniment", part="P2"),
        ]
        tempos = [
            TempoEvent(F(0), F(220)),
            TempoEvent(F(4), F(100)),
        ]
        score = _make_base_score(
            events=events,
            tempos=tempos,
            measures=measures,
            total_q=F(7),
            parts=["P1", "P2"],
        )
        wire = score_to_wire(score)

        midi_bytes, midi_mime, midi_rep = export_wire_revision("rev-1", wire, "midi")
        xml_bytes, xml_mime, xml_rep = export_wire_revision("rev-1", wire, "musicxml")
        self.assertEqual(midi_mime, "audio/midi")
        self.assertIn("xml", xml_mime)
        self.assertTrue(midi_rep["passed"])
        self.assertTrue(xml_rep["passed"])

        mid_path = case_dir / "rev1.mid"
        xml_path = case_dir / "rev1.musicxml"
        mid_path.write_bytes(midi_bytes)
        xml_path.write_bytes(xml_bytes)

        midi_read = extract_midi_note_intervals(mid_path)
        xml_read = load_score(xml_path)
        expected_set = sorted((e.midi, e.onset_q, e.duration_q) for e in score.events)
        midi_set = sorted((i["midi"], i["onset_q"], i["duration_q"]) for i in midi_read["intervals"])
        xml_set = sorted((e.midi, e.onset_q, e.duration_q) for e in xml_read.events)
        self.assertEqual(midi_set, expected_set)
        self.assertEqual(xml_set, expected_set)
        self.assertEqual(midi_read["track0_eot_q"], F(7))
        self.assertEqual(xml_read.total_q, F(7))
        # 220 BPM integer microsecond encoding must not round > 220 BPM
        self.assertLessEqual(F(60_000_000, midi_read["tempo_events"][0]["us_per_quarter"]), F(220))
        self.assertEqual(
            [(m.beats, m.beat_type) for m in xml_read.measures],
            [(4, 4), (3, 4)],
        )

        # 2. Same-part C5@0 (3/2q) + C5@1 (1/2q): rules pass, MusicXML passes, MIDI fails with midi_overlap
        overlap_score = _make_base_score(
            events=[
                NoteEvent("ov1", 72, F(0), F(3, 2), "melody", part="P1"),
                NoteEvent("ov2", 72, F(1), F(1, 2), "melody", part="P1"),
            ],
            parts=["P1"],
        )
        overlap_wire = score_to_wire(overlap_score)
        val_res = validate_wire_revision("rev-ov", overlap_wire)
        self.assertTrue(val_res["passed"])
        self.assertEqual(val_res["issues"], [])

        # MusicXML export succeeds independently and preserves 3/2q duration
        xml_ov_bytes, _mime, xml_ov_rep = export_wire_revision("rev-ov", overlap_wire, "musicxml")
        self.assertTrue(xml_ov_rep["passed"])
        ov_xml_path = case_dir / "overlap.musicxml"
        ov_xml_path.write_bytes(xml_ov_bytes)
        ov_xml_reloaded = load_score(ov_xml_path)
        self.assertEqual(
            sorted((e.onset_q, e.duration_q) for e in ov_xml_reloaded.events),
            [(F(0), F(3, 2)), (F(1), F(1, 2))],
        )

        # MIDI export fails with midi_overlap and does NOT shorten ov1 duration
        with self.assertRaises(ValidationFailedError) as ctx:
            export_wire_revision("rev-ov", overlap_wire, "midi")
        self.assertEqual(ctx.exception.code, "midi_overlap")
        self.assertEqual(set(ctx.exception.issues[0]["event_ids"]), {"ov1", "ov2"})
        self.assertEqual(overlap_score.events[0].duration_q, F(3, 2))

        # Verify direct musicbox_core export_score_file + validate_score_file behave identically
        raw_mid = export_score_file(overlap_score, case_dir / "direct.mid", "midi")
        raw_mid_val = validate_score_file(overlap_score, raw_mid, "midi")
        self.assertFalse(raw_mid_val["passed"])
        self.assertEqual(raw_mid_val["issues"][0]["code"], "midi_overlap")


if __name__ == "__main__":
    unittest.main()
