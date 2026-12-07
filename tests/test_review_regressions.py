"""Regression tests covering fixes from the codebase code review."""
from __future__ import annotations

from fractions import Fraction as F
from http.server import BaseHTTPRequestHandler, HTTPServer
import os
from pathlib import Path
import struct
import tempfile
import threading
import unittest

from fastapi.testclient import TestClient

from musicbox_core.arrange import arrange_score
from musicbox_core.exporter import export_score_file
from musicbox_core.importer import load_score
from musicbox_core.midi_import import load_midi
from musicbox_core.model import MeasureSpan, NoteEvent, ScoreIR, TempoEvent, UnsupportedScoreError, parse_fraction
from musicbox_core.musicxml_writer import check_representable, write_musicxml
from musicbox_desktop.runtime import _default_http_get
from musicbox_web.agent_bridge import AgentBridgeManager
from musicbox_web.app import create_app
from musicbox_web.contracts import check_score, score_to_wire
from musicbox_web.service import ValidationFailedError, export_wire_revision, import_uploaded_score
from tools.inspect_notation_midi import extract_xml_strikes


def _make_simple_score(
    *,
    beats: int = 4,
    beat_type: int = 4,
    bpm: F = F(120),
    events: list[NoteEvent] | None = None,
    tempos: list[TempoEvent] | None = None,
) -> ScoreIR:
    nominal_q = F(beats * 4, beat_type)
    measure = MeasureSpan(
        measure_index=0,
        measure="1",
        start_q=F(0),
        end_q=nominal_q,
        length_q=nominal_q,
        nominal_q=nominal_q,
        beats=beats,
        beat_type=beat_type,
    )
    return ScoreIR(
        parts=["P1"],
        part_names={"P1": "Piano"},
        events=events
        if events is not None
        else [NoteEvent(id="n1", part="P1", midi=72, onset_q=F(0), duration_q=F(1), role="melody")],
        tempos=tempos if tempos is not None else [TempoEvent(onset_q=F(0), quarter_bpm=bpm)],
        measures=[measure],
        total_q=nominal_q,
    )


class ReviewRegressionsTest(unittest.TestCase):
    def test_musicxml_writer_multilane_tempo_cut_alignment(self) -> None:
        score = _make_simple_score(
            events=[
                NoteEvent(id="e1", part="P1", midi=72, onset_q=F(0), duration_q=F(4), role="melody"),
                NoteEvent(id="e2", part="P1", midi=60, onset_q=F(0), duration_q=F(1, 36), role="accompaniment"),
                NoteEvent(id="e3", part="P1", midi=64, onset_q=F(2), duration_q=F(2), role="accompaniment"),
            ],
            tempos=[
                TempoEvent(onset_q=F(0), quarter_bpm=F(120)),
                TempoEvent(onset_q=F(1), quarter_bpm=F(130)),
            ],
        )
        check_representable(score)
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "multilane.musicxml"
            write_musicxml(score, out)
            self.assertTrue(out.is_file())
            self.assertGreater(out.stat().st_size, 0)

    def test_midi_import_rejects_huge_time_signature_denominator(self) -> None:
        # Format 0, 1 track, PPQ=480, time sig 4 / 2^32 (dd=32), 1 beat note C5, EOT.
        track_events = bytearray()
        track_events += b"\x00\xff\x58\x04\x04\x20\x18\x08"  # time sig 4 / 2^32
        track_events += b"\x00\xff\x51\x03\x07\xa1\x20"      # 120 BPM
        track_events += b"\x00\x90\x48\x50"                  # note on C5
        track_events += b"\x83\x60\x80\x48\x00"              # 480 ticks note off
        track_events += b"\x00\xff\x2f\x00"                  # end of track
        midi_bytes = (
            b"MThd"
            + struct.pack(">IHHH", 6, 0, 1, 480)
            + b"MTrk"
            + struct.pack(">I", len(track_events))
            + bytes(track_events)
        )
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "huge_den.mid"
            p.write_bytes(midi_bytes)
            with self.assertRaises(UnsupportedScoreError) as ctx:
                load_midi(p)
            self.assertTrue(any(i.get("code") == "unsupported_meter" for i in ctx.exception.issues))

    def test_arrange_candidate_scales_handles_slow_7_4_and_tight_4_4(self) -> None:
        score_7_4 = _make_simple_score(beats=7, beat_type=4, bpm=F(48))
        res_7_4 = arrange_score(score_7_4, {"texture": "sparse"})
        self.assertEqual(res_7_4["status"], "ok")

        # 4/4 at 48 BPM with consecutive 16th F#5 (MIDI 78, single octave in 30-note box):
        # needs scale >= 4 (192 BPM) to clear >= 1q same-pitch gap.
        score_4_4 = _make_simple_score(
            beats=4,
            beat_type=4,
            bpm=F(48),
            events=[
                NoteEvent(id="n1", part="P1", midi=78, onset_q=F(0), duration_q=F(1, 4), role="melody"),
                NoteEvent(id="n2", part="P1", midi=78, onset_q=F(1, 4), duration_q=F(1, 4), role="melody"),
            ],
        )
        res_4_4 = arrange_score(score_4_4, {"texture": "sparse"})
        self.assertEqual(res_4_4["status"], "ok")

    def test_arrange_invalid_inputs_and_float_parse_fraction(self) -> None:
        self.assertEqual(parse_fraction(1.2), F(6, 5))
        with self.assertRaises(ValueError):
            parse_fraction(float("nan"))

        no_tempo = _make_simple_score(tempos=[])
        with self.assertRaises(UnsupportedScoreError):
            arrange_score(no_tempo)

        valid = _make_simple_score()
        with self.assertRaises(UnsupportedScoreError):
            arrange_score(valid, {"time_scale": "not_a_fraction"})

    def test_negative_tempo_onset_rejected_across_import_validate_and_export(self) -> None:
        xml = """<?xml version="1.0" encoding="utf-8"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>P1</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes>
        <divisions>4</divisions>
        <time><beats>4</beats><beat-type>4</beat-type></time>
      </attributes>
      <direction>
        <direction-type><words/></direction-type>
        <offset sound="yes">-4</offset>
        <sound tempo="120"/>
      </direction>
      <note>
        <pitch><step>C</step><octave>5</octave></pitch>
        <duration>16</duration>
        <type>whole</type>
      </note>
    </measure>
  </part>
</score-partwise>"""
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "neg_tempo.musicxml"
            p.write_text(xml, encoding="utf-8")
            with self.assertRaises(UnsupportedScoreError) as ctx:
                load_score(p)
            self.assertTrue(any(i.get("code") == "invalid_tempo_offset" for i in ctx.exception.issues))

        neg_score = _make_simple_score(tempos=[TempoEvent(onset_q=F(-1), quarter_bpm=F(120))])
        issues = check_score(neg_score)
        self.assertTrue(any(i.get("subcode") == "invalid_tempo_offset" for i in issues))
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(UnsupportedScoreError):
                export_score_file(neg_score, Path(tmp) / "out.mid", "midi")

    def test_malformed_musicxml_and_grace_tie_isolation(self) -> None:
        bad_meter_xml = """<?xml version="1.0" encoding="utf-8"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>P1</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes>
        <divisions>4</divisions>
        <time><beats>4</beats><beat-type>0</beat-type></time>
      </attributes>
      <sound tempo="120"/>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration></note>
    </measure>
  </part>
</score-partwise>"""
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "bad_meter.musicxml"
            p.write_text(bad_meter_xml, encoding="utf-8")
            with self.assertRaises(UnsupportedScoreError):
                load_score(p)

        missing_div_xml = """<?xml version="1.0" encoding="utf-8"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>P1</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration></note>
    </measure>
  </part>
</score-partwise>"""
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "no_div.musicxml"
            p.write_text(missing_div_xml, encoding="utf-8")
            res = extract_xml_strikes(p)
            self.assertEqual(res["status"], "unsupported")

        grace_tie_xml = """<?xml version="1.0" encoding="utf-8"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>P1</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes>
        <divisions>4</divisions>
        <time><beats>4</beats><beat-type>4</beat-type></time>
      </attributes>
      <sound tempo="120"/>
      <note>
        <pitch><step>C</step><octave>5</octave></pitch>
        <duration>8</duration><voice>1</voice><tie type="start"/>
        <notations><tied type="start"/></notations>
      </note>
      <note>
        <grace/><pitch><step>C</step><octave>5</octave></pitch><voice>1</voice>
      </note>
      <note>
        <pitch><step>C</step><octave>5</octave></pitch>
        <duration>8</duration><voice>1</voice><tie type="stop"/>
        <notations><tied type="stop"/></notations>
      </note>
    </measure>
  </part>
</score-partwise>"""
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "grace_tie.musicxml"
            p.write_text(grace_tie_xml, encoding="utf-8")
            with self.assertRaises(UnsupportedScoreError) as ctx:
                load_score(p)
            codes = {i.get("code") for i in ctx.exception.issues}
            self.assertIn("unresolved_grace", codes)
            self.assertNotIn("broken_tie_chain", codes)
            self.assertNotIn("orphan_tie_stop", codes)

    def test_agent_bridge_source_inspect_does_not_overwrite_revision_and_suspended_returns_409(self) -> None:
        now = [1000.0]
        mgr = AgentBridgeManager(clock=lambda: now[0], heartbeat_ttl_s=10.0, recovery_grace_s=60.0)
        sc, opened = mgr.open_window_session(
            window_id="win_1",
            slot_label="流动版",
            editable=True,
            allow_source_read=True,
            collab_revision="win_1:flowing:1:1",
            auth_epoch=1,
            project_id="proj_1",
            slot_key="flowing:grp_1",
        )
        self.assertEqual(sc, 200)
        win_tok = opened["data"]["window_token"]
        pair_code = opened["data"]["pair_code"]

        sc_pair, paired = mgr.connect_with_pair_code(pair_code)
        self.assertEqual(sc_pair, 200)
        agent_tok = paired["data"]["agent_token"]

        import asyncio

        async def _drive_source_inspect() -> None:
            invoke_task = asyncio.create_task(
                mgr.invoke_agent_tool(
                    agent_tok,
                    "inspect_score",
                    {"target": "source", "from_measure": 1, "to_measure": 2},
                    wait_timeout_s=5.0,
                )
            )
            sc_poll, polled = await mgr.poll_next_command(win_tok, timeout_ms=2000)
            self.assertEqual(sc_poll, 200)
            self.assertEqual(len(polled["data"]["commands"]), 1)
            cmd_id = polled["data"]["commands"][0]["command_id"]
            sc_res, _ = mgr.submit_window_result(
                win_tok,
                command_id=cmd_id,
                result_payload={"ok": True, "data": {"target": "source", "revision": "src_1_1"}},
            )
            self.assertEqual(sc_res, 200)
            sc_inv, inv_body = await invoke_task
            self.assertEqual(sc_inv, 200)
            self.assertTrue(inv_body.get("ok"))

        asyncio.run(_drive_source_inspect())

        # sess.collab_revision must still be the working draft revision, NOT "src_1_1".
        self.assertEqual(mgr._session.collab_revision, "win_1:flowing:1:1")

        # Advance clock past heartbeat TTL into suspended grace window.
        now[0] += 15.0
        sc_auth, body_auth = mgr.authorize_window_command(
            win_tok, command_id="cmd_any", auth_epoch=1, expected_revision="win_1:flowing:1:1"
        )
        self.assertEqual(sc_auth, 409)
        self.assertEqual(body_auth["error"]["code"], "SESSION_RECOVERY_REQUIRED")

        sc_sub, body_sub = mgr.submit_window_result(
            win_tok, command_id="cmd_any", result_payload={"ok": True, "data": {}}
        )
        self.assertEqual(sc_sub, 409)
        self.assertEqual(body_sub["error"]["code"], "SESSION_RECOVERY_REQUIRED")

    def test_service_export_unrepresentable_returns_422_and_truncated_midi_hides_temp_path(self) -> None:
        # Duration 1/512q is below MIN_TYPE_QUARTER (1/256q) and unrepresentable for a note.
        # Construct score passing basic rules with a 1/5000q note that triggers ValueError in musicxml_writer.
        score = _make_simple_score(
            events=[NoteEvent(id="n1", part="P1", midi=72, onset_q=F(0), duration_q=F(1, 5000), role="melody")]
        )
        wire = score_to_wire(score)
        with self.assertRaises(ValidationFailedError) as ctx:
            export_wire_revision("rev_1", wire, "musicxml")
        self.assertEqual(ctx.exception.status_code, 422)
        self.assertEqual(ctx.exception.code, "export_preflight_failed")
        self.assertEqual(ctx.exception.issues[0]["event_ids"], [])

        # Truncated MIDI triggers empty-message EOFError in mido; must not leak temp path.
        with self.assertRaises(ValidationFailedError) as midi_ctx:
            import_uploaded_score("broken.mid", b"MThd\x00\x00")
        payload = midi_ctx.exception.to_payload()
        self.assertNotIn("musicbox_import_", str(payload))

        # Non-ASCII revision_id on /api/v1/export/midi must not cause 500 header encoding error.
        app = create_app()
        client = TestClient(app)
        ok_wire = score_to_wire(_make_simple_score())
        resp = client.post("/api/v1/export/midi", json={"revision_id": "修订_1", "score": ok_wire})
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(resp.headers["x-revision-id"].isascii())

    def test_desktop_runtime_default_http_get_ignores_proxy_env(self) -> None:
        class _Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                self.send_response(200)
                self.send_header("X-Musicbox-Instance-Id", "inst-1")
                self.end_headers()
                self.wfile.write(b'{"status":"ok"}')

            def log_message(self, format: str, *args: object) -> None:
                return

        server = HTTPServer(("127.0.0.1", 0), _Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        old_http = os.environ.get("HTTP_PROXY")
        old_no = os.environ.get("NO_PROXY")
        try:
            os.environ["HTTP_PROXY"] = "http://127.0.0.1:9"
            os.environ["NO_PROXY"] = ""
            status, headers, body = _default_http_get(f"http://127.0.0.1:{port}/api/v1/health", timeout=2.0)
            self.assertEqual(status, 200)
            self.assertEqual(headers.get("x-musicbox-instance-id"), "inst-1")
            self.assertIn("ok", body)
        finally:
            if old_http is None:
                os.environ.pop("HTTP_PROXY", None)
            else:
                os.environ["HTTP_PROXY"] = old_http
            if old_no is None:
                os.environ.pop("NO_PROXY", None)
            else:
                os.environ["NO_PROXY"] = old_no
            server.shutdown()
            server.server_close()

    def test_generate_licenses_includes_cryptography_and_pywin32_ctypes(self) -> None:
        from desktop.generate_licenses import _collect_python_runtime_dists, _norm_pkg

        names = {_norm_pkg(d.metadata["Name"]) for d in _collect_python_runtime_dists() if d.metadata.get("Name")}
        self.assertIn("pywin32-ctypes", names)
        self.assertIn("cryptography", names)


if __name__ == "__main__":
    unittest.main()
