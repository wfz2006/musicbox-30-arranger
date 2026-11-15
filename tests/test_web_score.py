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


class TestW2R1TempoAndReadback(TempDirMixin, unittest.TestCase):
    def test_midi_132_bpm_reopened_exports_and_validates_musicxml_with_deterministic_delta(self) -> None:
        import xml.etree.ElementTree as ET

        case_dir = self.make_case_dir("w2r1_132")
        score_132 = ScoreIR(
            parts=["P1"],
            part_names={"P1": "MusicBox"},
            total_q=F(4),
            measures=[
                MeasureSpan(
                    measure_index=0,
                    measure="1",
                    start_q=F(0),
                    end_q=F(4),
                    length_q=F(4),
                    nominal_q=F(4),
                    beats=4,
                    beat_type=4,
                )
            ],
            tempos=[TempoEvent(onset_q=F(0), quarter_bpm=F(132), source="score")],
            events=[
                NoteEvent(id="n1", midi=72, onset_q=F(0), duration_q=F(1), role="melody", part="P1", voice="1", staff="1"),
                NoteEvent(id="n2", midi=74, onset_q=F(1), duration_q=F(1), role="melody", part="P1", voice="1", staff="1"),
                NoteEvent(id="n3", midi=76, onset_q=F(2), duration_q=F(1), role="melody", part="P1", voice="1", staff="1"),
                NoteEvent(id="n4", midi=79, onset_q=F(3), duration_q=F(1), role="melody", part="P1", voice="1", staff="1"),
            ],
            metadata={"title": "Tempo 132 Source"},
        )

        # Export 132 BPM MIDI and reopen as box draft (quantized to integer 454546 us/q => 30000000/227273 BPM)
        from musicbox_core.midi_import import load_midi

        mid_path = export_score_file(score_132, case_dir / "src132.mid", "midi")
        reopened = load_midi(mid_path)
        self.assertEqual(len(reopened.tempos), 1)
        self.assertEqual(reopened.tempos[0].quarter_bpm, F(30_000_000, 227_273))

        from musicbox_core.validation import validate_variant

        wire = score_to_wire(reopened)
        val_report = validate_wire_revision("rev-132", wire)
        self.assertTrue(val_report["passed"], val_report)

        xml_bytes, _media, export_report = export_wire_revision("rev-132", wire, "musicxml")
        self.assertTrue(export_report["passed"], export_report)
        parity = export_report["checks"]["xml_vs_ir"]
        self.assertTrue(parity["tempos_match"])
        self.assertTrue(parity["tempo_bounds_ok"])
        self.assertTrue(parity["playback_matches_notation"])
        self.assertEqual(parity["tempo_precision_decimals"], 6)
        self.assertEqual(len(parity["tempo_encoding_deltas"]), 1)
        delta_entry = parity["tempo_encoding_deltas"][0]
        self.assertEqual(delta_entry["expected_xml_bpm"], "65999921/500000")
        self.assertGreater(float(delta_entry["encoding_error_bpm"]), 0.0)
        self.assertLess(float(delta_entry["encoding_error_bpm"]), 1e-6)

        exported_xml = case_dir / "reopened_132.musicxml"
        exported_xml.write_bytes(xml_bytes)

        single_report = validate_score_file(reopened, exported_xml, "musicxml")
        self.assertTrue(single_report["passed"], single_report)
        self.assertTrue(single_report["checks"]["xml_vs_ir"]["tempos_match"])
        self.assertTrue(single_report["checks"]["xml_vs_ir"]["playback_matches_notation"])

        variant_report = validate_variant(reopened, {"musicxml": exported_xml, "midi": mid_path})
        self.assertEqual(variant_report["status"], "pass", variant_report)
        variant_parity = variant_report["layer2_fidelity"]["xml_vs_ir"]
        self.assertTrue(variant_parity["tempos_match"])
        self.assertTrue(variant_parity["tempo_bounds_ok"])
        self.assertTrue(variant_parity["playback_matches_notation"])
        self.assertEqual(variant_parity["tempo_encoding_deltas"], parity["tempo_encoding_deltas"])

        root = ET.fromstring(exported_xml.read_text(encoding="utf-8"))
        per_minute_vals = [el.text for el in root.findall(".//metronome/per-minute")]
        sound_vals = [el.attrib.get("tempo") for el in root.findall(".//sound[@tempo]")]
        self.assertEqual(per_minute_vals, ["131.999842"])
        self.assertEqual(sound_vals, ["131.999842"])

    def test_two_tempo_midi_quantization_and_tamper_rejection(self) -> None:
        import xml.etree.ElementTree as ET

        case_dir = self.make_case_dir("w2r1_dual_tamper")
        # 454546 us/q (~131.999842) @ 0q and 399999 us/q (~150.000375) @ 2q
        dual_score = ScoreIR(
            parts=["P1"],
            part_names={"P1": "MusicBox"},
            total_q=F(4),
            measures=[
                MeasureSpan(
                    measure_index=0,
                    measure="1",
                    start_q=F(0),
                    end_q=F(4),
                    length_q=F(4),
                    nominal_q=F(4),
                    beats=4,
                    beat_type=4,
                )
            ],
            tempos=[
                TempoEvent(onset_q=F(0), quarter_bpm=F(60_000_000, 454_546), source="midi"),
                TempoEvent(onset_q=F(2), quarter_bpm=F(60_000_000, 399_999), source="midi"),
            ],
            events=[
                NoteEvent(id="d1", midi=72, onset_q=F(0), duration_q=F(1), role="melody", part="P1", voice="1", staff="1"),
                NoteEvent(id="d2", midi=74, onset_q=F(1), duration_q=F(1), role="melody", part="P1", voice="1", staff="1"),
                NoteEvent(id="d3", midi=76, onset_q=F(2), duration_q=F(1), role="melody", part="P1", voice="1", staff="1"),
                NoteEvent(id="d4", midi=79, onset_q=F(3), duration_q=F(1), role="melody", part="P1", voice="1", staff="1"),
            ],
            metadata={"title": "Dual Fractional Tempo"},
        )

        from musicbox_core.midi_import import load_midi

        mid_path = export_score_file(dual_score, case_dir / "dual.mid", "midi")
        reopened = load_midi(mid_path)
        self.assertEqual([(t.onset_q, t.quarter_bpm) for t in reopened.tempos], [
            (F(0), F(30_000_000, 227_273)),
            (F(2), F(20_000_000, 133_333)),
        ])

        xml_path = export_score_file(reopened, case_dir / "dual.musicxml", "musicxml")
        ok_report = validate_score_file(reopened, xml_path, "musicxml")
        self.assertTrue(ok_report["passed"], ok_report)
        self.assertEqual(len(ok_report["checks"]["xml_vs_ir"]["tempo_encoding_deltas"]), 2)

        raw_xml = xml_path.read_text(encoding="utf-8")

        # Tamper 1: alter quantized BPM by even 1e-6 (131.999842 -> 131.999843) -> rejected
        tamper_precision = case_dir / "tamper_precision.musicxml"
        tamper_precision.write_text(raw_xml.replace("131.999842", "131.999843"), encoding="utf-8")
        r1 = validate_score_file(reopened, tamper_precision, "musicxml")
        self.assertFalse(r1["passed"])
        self.assertFalse(r1["checks"]["xml_vs_ir"]["tempos_match"])

        # Tamper 2: playback <sound> != notation <per-minute> -> rejected
        root_mismatch = ET.fromstring(raw_xml)
        first_sound = root_mismatch.find(".//sound[@tempo]")
        assert first_sound is not None
        first_sound.set("tempo", "132")
        tamper_mismatch = case_dir / "tamper_mismatch.musicxml"
        ET.ElementTree(root_mismatch).write(tamper_mismatch, encoding="utf-8", xml_declaration=True)
        r2 = validate_score_file(reopened, tamper_mismatch, "musicxml")
        self.assertFalse(r2["passed"])
        self.assertFalse(r2["checks"]["xml_vs_ir"]["playback_matches_notation"])

        # Tamper 3: wrong onset (move 2nd tempo direction from onset 2q to 3q) -> rejected
        root_shift = ET.fromstring(raw_xml)
        measure = root_shift.find(".//part/measure")
        assert measure is not None
        children = list(measure)
        directions = [i for i, el in enumerate(children) if el.tag == "direction"]
        assert len(directions) >= 2
        second_dir = children.pop(directions[1])
        # Move after the 3rd note instead of before it
        note_indices = [i for i, el in enumerate(children) if el.tag == "note"]
        insert_pos = note_indices[2] + 1
        children.insert(insert_pos, second_dir)
        for el in list(measure):
            measure.remove(el)
        for el in children:
            measure.append(el)
        tamper_shift = case_dir / "tamper_shift.musicxml"
        ET.ElementTree(root_shift).write(tamper_shift, encoding="utf-8", xml_declaration=True)
        r3 = validate_score_file(reopened, tamper_shift, "musicxml")
        self.assertFalse(r3["passed"])
        self.assertFalse(r3["checks"]["xml_vs_ir"]["tempos_match"])

        # Tamper 4: out-of-range BPM (>220 BPM) -> rejected cleanly even if quantized values match
        oob_score = ScoreIR(
            parts=["P1"],
            part_names={"P1": "MusicBox"},
            total_q=F(4),
            measures=[
                MeasureSpan(
                    measure_index=0,
                    measure="1",
                    start_q=F(0),
                    end_q=F(4),
                    length_q=F(4),
                    nominal_q=F(4),
                    beats=4,
                    beat_type=4,
                )
            ],
            tempos=[TempoEvent(onset_q=F(0), quarter_bpm=F(221), source="score")],
            events=[
                NoteEvent(id="o1", midi=72, onset_q=F(0), duration_q=F(1), role="melody", part="P1", voice="1", staff="1"),
            ],
            metadata={"title": "Out of Range Tempo"},
        )
        oob_xml = export_score_file(oob_score, case_dir / "oob.musicxml", "musicxml")
        r4 = validate_score_file(oob_score, oob_xml, "musicxml")
        self.assertFalse(r4["passed"])
        self.assertFalse(r4["checks"]["xml_vs_ir"]["tempo_bounds_ok"])


if __name__ == "__main__":
    unittest.main()
