#!/usr/bin/env python3
"""W8 agent transaction, cross-track rule enforcement, and loopback bridge tests."""
from __future__ import annotations

from fractions import Fraction as F
import io
from pathlib import Path
import sys
import unittest

sys.dont_write_bytecode = True

PROJECT_ROOT = Path(__file__).resolve().parents[1]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

import mido  # noqa: E402

from musicbox_core import MeasureSpan, NoteEvent, ScoreIR, TempoEvent  # noqa: E402
from musicbox_web.contracts import score_to_wire  # noqa: E402
from musicbox_web.service import ValidationFailedError, export_wire_revision, validate_wire_revision  # noqa: E402


class TestW8CrossTrackAndBatchContracts(unittest.TestCase):
    def test_cross_track_three_quarter_repeat_gap_is_rejected_by_validate_and_export(self) -> None:
        score = ScoreIR(
            parts=["P1"],
            part_names={"P1": "Music Box"},
            events=[
                NoteEvent(
                    id="mel_001",
                    midi=72,
                    onset_q=F(0),
                    duration_q=F(1, 2),
                    role="melody",
                    part="P1",
                    voice="1",
                    staff="1",
                    velocity=92,
                ),
                NoteEvent(
                    id="usr_00001",
                    midi=72,
                    onset_q=F(3, 4),
                    duration_q=F(1, 4),
                    role="accompaniment",
                    part="P1",
                    voice="1",
                    staff="1",
                    velocity=64,
                ),
            ],
            tempos=[TempoEvent(onset_q=F(0), quarter_bpm=F(120), source="score")],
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
                    implicit=False,
                )
            ],
            total_q=F(4),
        )
        wire = score_to_wire(score)

        res = validate_wire_revision("rev-w8a-gap", wire)
        self.assertFalse(res["passed"])
        gap_issues = [iss for iss in res["issues"] if iss.get("code") == "repeat_gap"]
        self.assertEqual(len(gap_issues), 1)
        self.assertEqual(gap_issues[0]["gap_q"], "3/4")
        self.assertEqual(gap_issues[0]["event_ids"], ["mel_001", "usr_00001"])

        for fmt in ("midi", "musicxml"):
            with self.assertRaises(ValidationFailedError) as ctx:
                export_wire_revision("rev-w8a-gap", wire, fmt)
            self.assertEqual(ctx.exception.code, "repeat_gap")
            self.assertTrue(any(i.get("code") == "repeat_gap" and i.get("gap_q") == "3/4" for i in ctx.exception.issues))

    def test_muted_track_notes_still_export_completely_in_both_formats(self) -> None:
        score = ScoreIR(
            parts=["P1"],
            part_names={"P1": "Music Box"},
            events=[
                NoteEvent(id="mel_001", midi=72, onset_q=F(0), duration_q=F(1), role="melody", part="P1", voice="1", staff="1", velocity=90),
                NoteEvent(id="acc_001", midi=60, onset_q=F(1), duration_q=F(1), role="accompaniment", part="P1", voice="2", staff="2", velocity=64),
            ],
            tempos=[TempoEvent(onset_q=F(0), quarter_bpm=F(120), source="score")],
            measures=[
                MeasureSpan(measure_index=0, measure="1", start_q=F(0), end_q=F(4), length_q=F(4), nominal_q=F(4), beats=4, beat_type=4, implicit=False)
            ],
            total_q=F(4),
        )
        wire = score_to_wire(score)
        wire["editor_tracks_v1"] = {
            "tracks": [
                {"id": "melody", "name": "旋律", "timbre": "inherit", "volume": 1, "mute": False, "solo": False},
                {"id": "accompaniment", "name": "伴奏", "timbre": "inherit", "volume": 0.5, "mute": True, "solo": False},
            ],
            "note_tracks": {"acc_001": "accompaniment"},
        }
        val = validate_wire_revision("rev-w8a-mute", wire)
        self.assertTrue(val["passed"])

        mid_bytes, _, mid_report = export_wire_revision("rev-w8a-mute", wire, "midi")
        self.assertEqual(mid_report["status"], "pass")
        mid = mido.MidiFile(file=io.BytesIO(mid_bytes))
        on_notes = sorted(msg.note for tr in mid.tracks for msg in tr if msg.type == "note_on" and msg.velocity > 0)
        self.assertEqual(on_notes, [60, 72])

        xml_bytes, _, xml_report = export_wire_revision("rev-w8a-mute", wire, "musicxml")
        self.assertEqual(xml_report["status"], "pass")
        self.assertIn(b"<step>C</step>", xml_bytes)
        self.assertGreaterEqual(xml_bytes.count(b"<note"), 2)


if __name__ == "__main__":
    unittest.main()
