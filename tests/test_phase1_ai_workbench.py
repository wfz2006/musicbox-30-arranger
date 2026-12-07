"""Phase 1 AI Workbench tests: shared analysis, musicality report, and bridge protocol upgrades."""
from __future__ import annotations

import asyncio
from fractions import Fraction as F
import unittest

from fastapi.testclient import TestClient

from musicbox_core.analysis import build_score_overview, evaluate_musicality
from musicbox_core.model import MeasureSpan, NoteEvent, ScoreIR, TempoEvent
from musicbox_web.agent_bridge import (
    AgentBridgeManager,
    MAX_BATCH_OPS,
    MAX_INSPECT_SPAN,
)
from musicbox_web.app import create_app
from musicbox_web.contracts import score_to_wire


def _make_sample_score() -> ScoreIR:
    measures = [
        MeasureSpan(
            measure_index=i,
            measure=str(i + 1),
            start_q=F(i * 4),
            end_q=F((i + 1) * 4),
            length_q=F(4),
            nominal_q=F(4),
            beats=4,
            beat_type=4,
            implicit=False,
        )
        for i in range(4)
    ]
    # Bars 1-2 and Bars 3-4 share a C-major melody motif, with bass + harmony.
    events: list[NoteEvent] = [
        # Bar 1
        NoteEvent(id="m1", midi=72, onset_q=F(0), duration_q=F(1), role="melody", part="P1", velocity=100),
        NoteEvent(id="m2", midi=76, onset_q=F(1), duration_q=F(1), role="melody", part="P1", velocity=100),
        NoteEvent(id="m3", midi=79, onset_q=F(2), duration_q=F(2), role="melody", part="P1", velocity=100),
        NoteEvent(id="a1", midi=60, onset_q=F(0), duration_q=F(2), role="accompaniment", part="P2", velocity=64),
        NoteEvent(id="a2", midi=67, onset_q=F(2), duration_q=F(2), role="accompaniment", part="P2", velocity=64),
        # Bar 2
        NoteEvent(id="m4", midi=77, onset_q=F(4), duration_q=F(2), role="melody", part="P1", velocity=100),
        NoteEvent(id="m5", midi=76, onset_q=F(6), duration_q=F(2), role="melody", part="P1", velocity=100),
        NoteEvent(id="a3", midi=53, onset_q=F(4), duration_q=F(2), role="accompaniment", part="P2", velocity=62),
        NoteEvent(id="a4", midi=65, onset_q=F(6), duration_q=F(2), role="accompaniment", part="P2", velocity=62),
        # Bar 3 (repeats Bar 1 melody)
        NoteEvent(id="m6", midi=72, onset_q=F(8), duration_q=F(1), role="melody", part="P1", velocity=100),
        NoteEvent(id="m7", midi=76, onset_q=F(9), duration_q=F(1), role="melody", part="P1", velocity=100),
        NoteEvent(id="m8", midi=79, onset_q=F(10), duration_q=F(2), role="melody", part="P1", velocity=100),
        NoteEvent(id="a5", midi=60, onset_q=F(8), duration_q=F(2), role="accompaniment", part="P2", velocity=64),
        # Bar 4 (repeats Bar 2 melody)
        NoteEvent(id="m9", midi=77, onset_q=F(12), duration_q=F(2), role="melody", part="P1", velocity=100),
        NoteEvent(id="m10", midi=76, onset_q=F(14), duration_q=F(2), role="melody", part="P1", velocity=100),
        NoteEvent(id="a6", midi=55, onset_q=F(12), duration_q=F(4), role="accompaniment", part="P2", velocity=62),
    ]
    return ScoreIR(
        parts=["P1", "P2"],
        part_names={"P1": "Melody", "P2": "Accompaniment"},
        events=events,
        tempos=[TempoEvent(onset_q=F(0), quarter_bpm=F(120))],
        measures=measures,
        total_q=F(16),
    )


class Phase1AiWorkbenchTests(unittest.TestCase):
    def test_overview_and_musicality_report_detects_structure_and_soft_issues(self) -> None:
        score = _make_sample_score()
        overview = build_score_overview(score, include_harmony=True)
        self.assertEqual(overview["measure_count"], 4)
        self.assertEqual(len(overview["measures"]), 4)
        self.assertIsNotNone(overview["key_hint"])
        self.assertIn("C", overview["measures"][0].get("chords", []))
        self.assertGreaterEqual(len(overview["repeat_sections_hint"]), 1)

        # Clean score has high musicality summary and no voice crossing
        clean_report = evaluate_musicality(score)
        clean_codes = {s["code"] for s in clean_report["suggestions"]}
        self.assertNotIn("voice_crossing", clean_codes)

        # Inject low_register_mud (F3 -> G3 within 1/2q) and voice_crossing (accomp > melody)
        muddy_events = list(score.events) + [
            NoteEvent(id="mud_b1", midi=53, onset_q=F(1), duration_q=F(1, 2), role="accompaniment", part="P2", velocity=95),
            NoteEvent(id="mud_b2", midi=55, onset_q=F(3, 2), duration_q=F(1, 2), role="accompaniment", part="P2", velocity=95),
            NoteEvent(id="cross_a", midi=84, onset_q=F(0), duration_q=F(1), role="accompaniment", part="P2", velocity=98),
        ]
        muddy_score = ScoreIR(
            parts=score.parts,
            part_names=score.part_names,
            events=muddy_events,
            tempos=score.tempos,
            measures=score.measures,
            total_q=score.total_q,
        )
        muddy_report = evaluate_musicality(muddy_score)
        muddy_codes = {s["code"] for s in muddy_report["suggestions"]}
        self.assertIn("low_register_mud", muddy_codes)
        self.assertIn("voice_crossing", muddy_codes)

    def test_analyze_score_and_validate_include_musicality_http_endpoints(self) -> None:
        app = create_app()
        client = TestClient(app)
        wire = score_to_wire(_make_sample_score())

        resp = client.post(
            "/api/v1/analyze-score",
            json={
                "score": wire,
                "include_overview": True,
                "include_musicality": True,
                "from_measure": 1,
                "to_measure": 2,
                "include_harmony": True,
            },
        )
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertIn("overview", body)
        self.assertIn("musicality", body)
        self.assertEqual(len(body["overview"]["measures"]), 2)

        # validate with include_musicality=True attaches musicality without altering passed
        val_resp = client.post(
            "/api/v1/validate",
            json={"revision_id": "rev_p1", "score": wire, "include_musicality": True},
        )
        self.assertEqual(val_resp.status_code, 200)
        val_body = val_resp.json()
        self.assertTrue(val_body["passed"])
        self.assertIn("musicality", val_body)

        # Default validate omits musicality for backward compatibility
        val_default = client.post(
            "/api/v1/validate",
            json={"revision_id": "rev_p1_default", "score": wire},
        )
        self.assertEqual(val_default.status_code, 200)
        self.assertNotIn("musicality", val_default.json())

    def test_bridge_phase1_quotas_dry_run_and_new_tools(self) -> None:
        self.assertEqual(MAX_BATCH_OPS, 128)
        self.assertEqual(MAX_INSPECT_SPAN, 16)

        now = [1000.0]
        mgr = AgentBridgeManager(clock=lambda: now[0])
        sc, opened = mgr.open_window_session(
            window_id="win_p1",
            project_id="proj_p1",
            slot_key="target",
            slot_label="盒谱编辑",
            editable=True,
            allow_source_read=False,
            collab_revision="rev_init",
            auth_epoch=1,
        )
        self.assertEqual(sc, 200)
        wt = opened["data"]["window_token"]
        sc_c, conn = mgr.connect_with_pair_code(opened["data"]["pair_code"])
        self.assertEqual(sc_c, 200)
        at = conn["data"]["agent_token"]

        async def _drive() -> None:
            # 1. dry_run=True succeeds without write lease and does NOT overwrite collab_revision
            t_dry = asyncio.create_task(
                mgr.invoke_agent_tool(
                    at,
                    "apply_batch",
                    {
                        "request_id": "req_dry_1",
                        "expected_revision": "rev_init",
                        "reason": "预演测试",
                        "operations": [{"op": "append_measures", "count": 1}],
                        "dry_run": True,
                    },
                    wait_timeout_s=5.0,
                )
            )
            _, polled = await mgr.poll_next_command(wt, timeout_ms=2000)
            cmd = polled["data"]["commands"][0]
            self.assertEqual(cmd["kind"], "apply_batch")
            self.assertTrue(cmd["payload"]["dry_run"])
            sc_sub, _ = mgr.submit_window_result(
                wt,
                command_id=cmd["command_id"],
                result_payload={
                    "ok": True,
                    "data": {"dry_run": True, "revision": "should_not_overwrite"},
                },
            )
            self.assertEqual(sc_sub, 200)
            sc_dry, dry_body = await t_dry
            self.assertEqual(sc_dry, 200)
            self.assertTrue(dry_body["ok"])
            self.assertEqual(mgr._session.collab_revision, "rev_init")  # type: ignore[union-attr]

            # 2. get_overview & arrange_preview dispatch cleanly
            t_ov = asyncio.create_task(
                mgr.invoke_agent_tool(at, "get_overview", {"target": "working", "include_harmony": True}, wait_timeout_s=5.0)
            )
            _, polled_ov = await mgr.poll_next_command(wt, timeout_ms=2000)
            cmd_ov = polled_ov["data"]["commands"][0]
            self.assertEqual(cmd_ov["kind"], "get_overview")
            mgr.submit_window_result(wt, command_id=cmd_ov["command_id"], result_payload={"ok": True, "data": {"total_measures": 4}})
            sc_ov, ov_body = await t_ov
            self.assertEqual(sc_ov, 200)
            self.assertEqual(ov_body["data"]["total_measures"], 4)

            # 3. get_overview(target='source') rejected when allow_source_read=False
            sc_src_ov, src_ov_body = await mgr.invoke_agent_tool(at, "get_overview", {"target": "source"}, wait_timeout_s=2.0)
            self.assertEqual(sc_src_ov, 200)
            self.assertFalse(src_ov_body["ok"])
            self.assertEqual(src_ov_body["error"]["code"], "SOURCE_READ_NOT_ALLOWED")

            # 4. arrange_preview(mode='status') dispatches without touching collab_revision
            t_ap = asyncio.create_task(
                mgr.invoke_agent_tool(at, "arrange_preview", {"mode": "status", "commit_as_group": False}, wait_timeout_s=5.0)
            )
            _, polled_ap = await mgr.poll_next_command(wt, timeout_ms=2000)
            cmd_ap = polled_ap["data"]["commands"][0]
            self.assertEqual(cmd_ap["kind"], "arrange_preview")
            mgr.submit_window_result(
                wt,
                command_id=cmd_ap["command_id"],
                result_payload={"ok": True, "data": {"mode": "status", "revision": "ignored_rev"}},
            )
            sc_ap, ap_body = await t_ap
            self.assertEqual(sc_ap, 200)
            self.assertTrue(ap_body["ok"])
            self.assertEqual(mgr._session.collab_revision, "rev_init")  # type: ignore[union-attr]

            # 5. inspect_score allows 16 measures and rejects 17
            sc_17, body_17 = await mgr.invoke_agent_tool(
                at, "inspect_score", {"target": "working", "from_measure": 1, "to_measure": 17}, wait_timeout_s=2.0
            )
            self.assertEqual(sc_17, 200)
            self.assertFalse(body_17["ok"])
            self.assertEqual(body_17["error"]["code"], "INVALID_OPERATION")

        asyncio.run(_drive())


if __name__ == "__main__":
    unittest.main()
