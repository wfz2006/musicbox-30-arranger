#!/usr/bin/env python3
"""FastAPI endpoint contract tests for musicbox_web (W1 T3)."""
from __future__ import annotations

from fractions import Fraction as F
import io
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True

PROJECT_ROOT = Path(__file__).resolve().parents[1]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from fastapi.testclient import TestClient  # noqa: E402
import mido  # noqa: E402

from musicbox_core import MeasureSpan, NoteEvent, ScoreIR, TempoEvent  # noqa: E402
from musicbox_web.app import create_app  # noqa: E402
from musicbox_web.contracts import score_to_wire  # noqa: E402


def _make_midi_bytes() -> bytes:
    mid = mido.MidiFile(type=1, ticks_per_beat=480)
    t0 = mido.MidiTrack([
        mido.MetaMessage("time_signature", numerator=4, denominator=4, time=0),
        mido.MetaMessage("set_tempo", tempo=500_000, time=0),
        mido.MetaMessage("end_of_track", time=1920),
    ])
    t1 = mido.MidiTrack([
        mido.MetaMessage("track_name", name="Lead", time=0),
        mido.Message("note_on", channel=0, note=72, velocity=90, time=0),
        mido.Message("note_off", channel=0, note=72, velocity=0, time=480),
        mido.Message("note_on", channel=0, note=74, velocity=90, time=0),
        mido.Message("note_off", channel=0, note=74, velocity=0, time=480),
        mido.MetaMessage("end_of_track", time=960),
    ])
    mid.tracks.extend([t0, t1])
    buf = io.BytesIO()
    mid.save(file=buf)
    return buf.getvalue()


class TestWebApi(unittest.TestCase):
    def setUp(self) -> None:
        self.client = TestClient(create_app())

    def test_profile_import_arrange_validate_and_export_endpoints(self) -> None:
        health_plain = self.client.get("/api/v1/health")
        self.assertEqual(health_plain.status_code, 200)
        self.assertEqual(health_plain.json(), {"status": "ok"})
        self.assertNotIn("x-musicbox-instance-id", health_plain.headers)

        with patch.dict(os.environ, {"MUSICBOX_INSTANCE_ID": "inst-verify-123"}):
            health_inst = self.client.get("/api/v1/health")
        self.assertEqual(health_inst.status_code, 200)
        self.assertEqual(health_inst.json(), {"status": "ok"})
        self.assertEqual(health_inst.headers.get("x-musicbox-instance-id"), "inst-verify-123")

        prof = self.client.get("/api/v1/profile")
        self.assertEqual(prof.status_code, 200)
        pdata = prof.json()
        self.assertEqual(pdata["id"], "musicbox-30-v1")
        self.assertEqual(len(pdata["pitches"]), 30)
        self.assertEqual((pdata["min_bpm"], pdata["max_bpm"], pdata["min_repeat_q"]), (100, 220, "1"))

        imp = self.client.post(
            "/api/v1/import",
            files={"file": ("sample.mid", _make_midi_bytes(), "audio/midi")},
        )
        self.assertEqual(imp.status_code, 200)
        source_wire = imp.json()["score"]
        self.assertEqual(source_wire["schema_version"], 1)
        self.assertNotIn("source_path", source_wire)

        arr = self.client.post(
            "/api/v1/arrange",
            json={"source": source_wire, "options": {"texture": "sparse"}},
        )
        self.assertEqual(arr.status_code, 200)
        arr_data = arr.json()
        self.assertEqual(arr_data["status"], "ok")
        sparse_wire = arr_data["variants"]["sparse"]

        val = self.client.post(
            "/api/v1/validate",
            json={"revision_id": "rev-api-1", "score": sparse_wire},
        )
        self.assertEqual(val.status_code, 200)
        self.assertEqual(val.json()["revision_id"], "rev-api-1")
        self.assertTrue(val.json()["passed"])

        exp_mid = self.client.post(
            "/api/v1/export/midi",
            json={"revision_id": "rev-api-1", "score": sparse_wire},
        )
        self.assertEqual(exp_mid.status_code, 200)
        self.assertEqual(exp_mid.headers.get("x-revision-id"), "rev-api-1")
        self.assertTrue(exp_mid.content.startswith(b"MThd"))

        exp_xml = self.client.post(
            "/api/v1/export/musicxml",
            json={"revision_id": "rev-api-1", "score": sparse_wire},
        )
        self.assertEqual(exp_xml.status_code, 200)
        self.assertEqual(exp_xml.headers.get("x-revision-id"), "rev-api-1")
        self.assertIn(b"<score-partwise", exp_xml.content)

    def test_error_status_codes_and_midi_overlap_isolation(self) -> None:
        bad_imp = self.client.post(
            "/api/v1/import",
            files={"file": ("score.mxl", b"PK\x03\x04", "application/octet-stream")},
        )
        self.assertEqual(bad_imp.status_code, 422)
        self.assertEqual(bad_imp.json()["code"], "unsupported_input")

        bad_fmt = self.client.post(
            "/api/v1/export/wav",
            json={"revision_id": "rev-x", "score": {}},
        )
        self.assertEqual(bad_fmt.status_code, 400)
        self.assertIn("code", bad_fmt.json())

        ov_score = ScoreIR(
            parts=["P1"],
            part_names={"P1": "P1"},
            events=[
                NoteEvent("ov1", 72, F(0), F(3, 2), "melody", part="P1"),
                NoteEvent("ov2", 72, F(1), F(1, 2), "melody", part="P1"),
            ],
            tempos=[TempoEvent(F(0), F(120))],
            measures=[MeasureSpan(0, "1", F(0), F(4), F(4), F(4), 4, 4, implicit=False)],
            total_q=F(4),
        )
        ov_wire = score_to_wire(ov_score)

        res_xml = self.client.post("/api/v1/export/musicxml", json={"revision_id": "rev-ov", "score": ov_wire})
        self.assertEqual(res_xml.status_code, 200)

        res_mid = self.client.post("/api/v1/export/midi", json={"revision_id": "rev-ov", "score": ov_wire})
        self.assertEqual(res_mid.status_code, 422)
        err = res_mid.json()
        self.assertEqual(err["code"], "midi_overlap")
        self.assertEqual(err["revision_id"], "rev-ov")
        self.assertEqual(set(err["issues"][0]["event_ids"]), {"ov1", "ov2"})


if __name__ == "__main__":
    unittest.main()
