#!/usr/bin/env python3
"""Tests for exact rational SMF MIDI -> ScoreIR import (W1 T1)."""
from __future__ import annotations

from fractions import Fraction as F
import io
from pathlib import Path
import shutil
import struct
import sys
import unittest
import uuid

sys.dont_write_bytecode = True

PROJECT_ROOT = Path(__file__).resolve().parents[1]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

import mido  # noqa: E402

from musicbox_core import UnsupportedScoreError, analyze_score, arrange_score  # noqa: E402
from musicbox_core.midi_import import load_midi  # noqa: E402

TMP_ROOT = PROJECT_ROOT / ".tmp_test_mvp"


class TempDirMixin:
    def make_case_dir(self, prefix: str = "midi") -> Path:
        TMP_ROOT.mkdir(parents=True, exist_ok=True)
        path = TMP_ROOT / f"{prefix}_{uuid.uuid4().hex[:8]}"
        path.mkdir(parents=True, exist_ok=True)
        self.addCleanup(lambda p=path: shutil.rmtree(p, ignore_errors=True))
        return path


def _write_midi(path: Path, midi_file: mido.MidiFile) -> Path:
    midi_file.save(str(path))
    return path


class TestMidiImport(TempDirMixin, unittest.TestCase):
    def test_type1_tempo_track_and_velocity_zero(self) -> None:
        mid = mido.MidiFile(type=1, ticks_per_beat=480)

        t0 = mido.MidiTrack()
        t0.append(mido.MetaMessage("time_signature", numerator=4, denominator=4, time=0))
        t0.append(mido.MetaMessage("set_tempo", tempo=500_000, time=0))  # 120 BPM at q=0
        t0.append(mido.MetaMessage("set_tempo", tempo=600_000, time=960))  # 100 BPM at q=2
        t0.append(mido.MetaMessage("end_of_track", time=960))  # tail at q=4 (1920 ticks)
        mid.tracks.append(t0)

        t1 = mido.MidiTrack()
        t1.append(mido.MetaMessage("track_name", name="Piano RH", time=0))
        # ch 0: C5 tick 160..400 closed by note_on velocity=0
        t1.append(mido.Message("note_on", channel=0, note=72, velocity=90, time=160))
        # ch 2: C5 tick 240..480 (must NOT close ch 0 C5!)
        t1.append(mido.Message("note_on", channel=2, note=72, velocity=80, time=80))  # tick 240
        t1.append(mido.Message("note_on", channel=0, note=72, velocity=0, time=160))  # tick 400
        t1.append(mido.Message("note_off", channel=2, note=72, velocity=0, time=80))  # tick 480
        t1.append(mido.MetaMessage("end_of_track", time=0))
        mid.tracks.append(t1)

        t2 = mido.MidiTrack()
        t2.append(mido.MetaMessage("track_name", name="Piano LH", time=0))
        t2.append(mido.Message("note_on", channel=1, note=67, velocity=70, time=0))
        t2.append(mido.Message("note_off", channel=1, note=67, velocity=0, time=480))
        t2.append(mido.MetaMessage("end_of_track", time=0))
        mid.tracks.append(t2)

        case_dir = self.make_case_dir("type1")
        midi_path = _write_midi(case_dir / "type1_multi.mid", mid)

        score = load_midi(midi_path)

        self.assertEqual(score.total_q, F(4))
        self.assertEqual(len(score.measures), 1)
        self.assertEqual((score.measures[0].beats, score.measures[0].beat_type), (4, 4))
        self.assertEqual(
            [(t.onset_q, t.quarter_bpm) for t in score.tempos],
            [(F(0), F(120)), (F(2), F(100))],
        )
        self.assertEqual(len(score.parts), 3)
        self.assertEqual(len(set(score.parts)), 3)
        self.assertEqual(len(score.events), 3)

        ch0_c5 = [
            e for e in score.events
            if e.source_refs and e.source_refs[0].track_index == 1 and e.source_refs[0].channel == 0
        ]
        self.assertEqual(len(ch0_c5), 1)
        ev0 = ch0_c5[0]
        self.assertEqual(ev0.midi, 72)
        self.assertEqual(ev0.onset_q, F(1, 3))
        self.assertEqual(ev0.duration_q, F(1, 2))
        self.assertEqual(ev0.velocity, 90)
        self.assertEqual(ev0.source_refs[0].tick, 160)
        self.assertEqual(ev0.source_refs[0].end_tick, 400)

        ch2_c5 = [
            e for e in score.events
            if e.source_refs and e.source_refs[0].track_index == 1 and e.source_refs[0].channel == 2
        ]
        self.assertEqual(len(ch2_c5), 1)
        ev2 = ch2_c5[0]
        self.assertEqual(ev2.midi, 72)
        self.assertEqual(ev2.onset_q, F(1, 2))
        self.assertEqual(ev2.duration_q, F(1, 2))
        self.assertEqual(ev2.velocity, 80)
        self.assertEqual(ev2.source_refs[0].tick, 240)
        self.assertEqual(ev2.source_refs[0].end_tick, 480)
        self.assertNotEqual(ev0.part, ev2.part)

        t2_ch1 = [
            e for e in score.events
            if e.source_refs and e.source_refs[0].track_index == 2 and e.source_refs[0].channel == 1
        ]
        self.assertEqual(len(t2_ch1), 1)
        self.assertEqual(t2_ch1[0].midi, 67)
        self.assertEqual(t2_ch1[0].onset_q, F(0))
        self.assertEqual(t2_ch1[0].duration_q, F(1))
        self.assertNotEqual(t2_ch1[0].part, ev0.part)
        self.assertNotEqual(t2_ch1[0].part, ev2.part)

    def test_type0_defaults_when_tempo_and_timesig_missing(self) -> None:
        mid = mido.MidiFile(type=0, ticks_per_beat=480)
        t0 = mido.MidiTrack()
        t0.append(mido.Message("note_on", channel=0, note=72, velocity=85, time=0))
        t0.append(mido.Message("note_off", channel=0, note=72, velocity=0, time=480))
        t0.append(mido.MetaMessage("end_of_track", time=1440))  # total 4q
        mid.tracks.append(t0)

        case_dir = self.make_case_dir("type0")
        score = load_midi(_write_midi(case_dir / "type0_defaults.mid", mid))

        self.assertEqual([(t.onset_q, t.quarter_bpm) for t in score.tempos], [(F(0), F(120))])
        self.assertEqual((score.measures[0].beats, score.measures[0].beat_type), (4, 4))
        self.assertEqual(score.total_q, F(4))
        warn_codes = {w["code"] for w in score.warnings}
        self.assertIn("default_initial_tempo", warn_codes)
        self.assertIn("default_initial_time_signature", warn_codes)

    def test_rejects_type2_and_smpte_with_clear_error(self) -> None:
        case_dir = self.make_case_dir("bad_hdr")

        mid_t2 = mido.MidiFile(type=2, ticks_per_beat=480)
        tr = mido.MidiTrack()
        tr.append(mido.Message("note_on", channel=0, note=72, velocity=80, time=0))
        tr.append(mido.Message("note_off", channel=0, note=72, velocity=0, time=480))
        tr.append(mido.MetaMessage("end_of_track", time=0))
        mid_t2.tracks.append(tr)
        t2_path = _write_midi(case_dir / "type2.mid", mid_t2)

        with self.assertRaises(UnsupportedScoreError) as ctx_t2:
            load_midi(t2_path)
        self.assertTrue(any("type" in i.get("code", "") for i in ctx_t2.exception.issues))

        smpte_path = case_dir / "smpte.mid"
        smpte_bytes = (
            b"MThd"
            + struct.pack(">IHHH", 6, 1, 1, 0xE728)
            + b"MTrk"
            + struct.pack(">I", 4)
            + b"\x00\xFF\x2F\x00"
        )
        smpte_path.write_bytes(smpte_bytes)

        with self.assertRaises(UnsupportedScoreError) as ctx_smpte:
            load_midi(smpte_path)
        self.assertTrue(any("smpte" in i.get("code", "") for i in ctx_smpte.exception.issues))

    def test_resolves_same_track_channel_overlap_and_unclosed_note(self) -> None:
        case_dir = self.make_case_dir("overlap_unclosed")

        mid_ov = mido.MidiFile(type=1, ticks_per_beat=480)
        tr0 = mido.MidiTrack([
            mido.MetaMessage("set_tempo", tempo=500_000, time=0),
            mido.MetaMessage("end_of_track", time=0),
        ])
        tr1 = mido.MidiTrack([
            mido.Message("note_on", channel=0, note=72, velocity=80, time=0),
            mido.Message("note_on", channel=0, note=72, velocity=90, time=240),
            mido.Message("note_off", channel=0, note=72, velocity=0, time=240),
            mido.Message("note_off", channel=0, note=72, velocity=0, time=240),
            mido.MetaMessage("end_of_track", time=0),
        ])
        mid_ov.tracks.extend([tr0, tr1])
        score_ov = load_midi(_write_midi(case_dir / "overlap.mid", mid_ov))
        ov_warning = next((i for i in score_ov.warnings if i.get("code") == "overlapping_notes_truncated"), None)
        self.assertIsNotNone(ov_warning)
        self.assertEqual(ov_warning["count"], 1)
        self.assertEqual(ov_warning["samples"][0]["track_index"], 1)
        self.assertEqual(ov_warning["samples"][0]["channel"], 0)
        self.assertEqual(ov_warning["samples"][0]["retrigger_tick"], 240)
        note_72 = sorted((e for e in score_ov.events if e.midi == 72), key=lambda e: e.onset_q)
        self.assertEqual([str(e.duration_q) for e in note_72], ["1/2", "1/2"])

        mid_unc = mido.MidiFile(type=1, ticks_per_beat=480)
        tr_unc = mido.MidiTrack([
            mido.Message("note_on", channel=0, note=74, velocity=80, time=120),
            mido.MetaMessage("end_of_track", time=360),
        ])
        mid_unc.tracks.extend([tr0, tr_unc])
        score_unc = load_midi(_write_midi(case_dir / "unclosed.mid", mid_unc))
        unc_warning = next((i for i in score_unc.warnings if i.get("code") == "unclosed_notes_closed_at_end"), None)
        self.assertIsNotNone(unc_warning)
        self.assertEqual(unc_warning["count"], 1)
        self.assertEqual(unc_warning["samples"][0]["track_index"], 1)
        self.assertEqual(unc_warning["samples"][0]["channel"], 0)
        self.assertEqual(str(unc_warning["samples"][0]["tick"]), "120")
        note_74 = next(e for e in score_unc.events if e.midi == 74)
        self.assertEqual(str(note_74.duration_q), "3/4")

    def test_resolves_conflicting_tempo_but_still_rejects_timesig_conflict(self) -> None:
        case_dir = self.make_case_dir("conflicts")
        mid = mido.MidiFile(type=1, ticks_per_beat=480)
        t0 = mido.MidiTrack([
            mido.MetaMessage("time_signature", numerator=4, denominator=4, time=0),
            mido.MetaMessage("set_tempo", tempo=500_000, time=0),
            mido.MetaMessage("end_of_track", time=0),
        ])
        t1 = mido.MidiTrack([
            mido.MetaMessage("time_signature", numerator=4, denominator=4, time=0),
            mido.MetaMessage("set_tempo", tempo=400_000, time=0),
            mido.Message("note_on", channel=0, note=72, velocity=80, time=0),
            mido.Message("note_off", channel=0, note=72, velocity=0, time=480),
            mido.MetaMessage("end_of_track", time=0),
        ])
        mid.tracks.extend([t0, t1])
        score = load_midi(_write_midi(case_dir / "tempo_conflicts.mid", mid))
        tempo_warning = next((i for i in score.warnings if i.get("code") == "tempo_conflict_resolved"), None)
        self.assertIsNotNone(tempo_warning)
        self.assertEqual(tempo_warning["count"], 1)
        self.assertEqual(str(score.tempos[0].quarter_bpm), "120")

        mid_sig = mido.MidiFile(type=1, ticks_per_beat=480)
        s0 = mido.MidiTrack([
            mido.MetaMessage("time_signature", numerator=4, denominator=4, time=0),
            mido.MetaMessage("set_tempo", tempo=500_000, time=0),
            mido.MetaMessage("end_of_track", time=0),
        ])
        s1 = mido.MidiTrack([
            mido.MetaMessage("time_signature", numerator=3, denominator=4, time=0),
            mido.Message("note_on", channel=0, note=72, velocity=80, time=0),
            mido.Message("note_off", channel=0, note=72, velocity=0, time=480),
            mido.MetaMessage("end_of_track", time=0),
        ])
        mid_sig.tracks.extend([s0, s1])
        with self.assertRaises(UnsupportedScoreError) as ctx:
            load_midi(_write_midi(case_dir / "timesig_conflicts.mid", mid_sig))
        codes = {i["code"] for i in ctx.exception.issues}
        self.assertIn("time_signature_conflict", codes)

    def test_drums_excluded_from_arrangement_and_pedal_does_not_extend_notes(self) -> None:
        case_dir = self.make_case_dir("drums_pedal")
        mid = mido.MidiFile(type=1, ticks_per_beat=480)
        t0 = mido.MidiTrack([
            mido.MetaMessage("time_signature", numerator=4, denominator=4, time=0),
            mido.MetaMessage("set_tempo", tempo=500_000, time=0),
            mido.MetaMessage("end_of_track", time=1920),
        ])
        t1 = mido.MidiTrack([
            mido.MetaMessage("track_name", name="Melody", time=0),
            mido.Message("control_change", channel=0, control=64, value=127, time=0),
            mido.Message("pitchwheel", channel=0, pitch=2048, time=0),
            mido.Message("note_on", channel=0, note=72, velocity=95, time=0),
            mido.Message("note_off", channel=0, note=72, velocity=0, time=240),  # 1/2 q
            mido.Message("note_on", channel=0, note=74, velocity=95, time=240),  # q=1
            mido.Message("note_off", channel=0, note=74, velocity=0, time=480),
            mido.Message("control_change", channel=0, control=64, value=0, time=480),
            mido.MetaMessage("end_of_track", time=480),
        ])
        t2 = mido.MidiTrack([
            mido.MetaMessage("track_name", name="Drums", time=0),
            mido.Message("note_on", channel=9, note=36, velocity=100, time=0),
            mido.Message("note_off", channel=9, note=36, velocity=0, time=240),
            mido.Message("note_on", channel=9, note=80, velocity=100, time=240),
            mido.Message("note_off", channel=9, note=80, velocity=0, time=240),
            mido.MetaMessage("end_of_track", time=0),
        ])
        mid.tracks.extend([t0, t1, t2])

        score = load_midi(_write_midi(case_dir / "drums_pedal.mid", mid))
        self.assertEqual(len(score.events), 2)
        self.assertEqual(score.events[0].duration_q, F(1, 2))  # pedal did NOT stretch it!
        self.assertTrue(all(ev.source_refs[0].channel != 9 for ev in score.events))
        self.assertEqual(len(score.metadata.get("drum_parts", [])), 1)
        self.assertEqual(score.metadata["drum_parts"][0]["channel"], 9)

        warn_codes = {w["code"] for w in score.warnings}
        self.assertIn("drum_channel_excluded", warn_codes)
        self.assertIn("ignored_sustain_pedal", warn_codes)
        self.assertIn("ignored_pitch_bend", warn_codes)

        analysis = analyze_score(score)
        self.assertEqual(len(analysis["part_stats"]), 1)
        arranged = arrange_score(score, options={"texture": "sparse"})
        self.assertEqual(arranged["status"], "ok")
        self.assertEqual(len(arranged["variants"]["sparse"].events), 2)


if __name__ == "__main__":
    unittest.main()
