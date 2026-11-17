#!/usr/bin/env python3
"""W8 agent transaction, cross-track rule enforcement, and loopback bridge tests."""
from __future__ import annotations

import asyncio
from fractions import Fraction as F
import io
from pathlib import Path
import sys
import unittest

sys.dont_write_bytecode = True

PROJECT_ROOT = Path(__file__).resolve().parents[1]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

import httpx  # noqa: E402
import mido  # noqa: E402

from musicbox_core import MeasureSpan, NoteEvent, ScoreIR, TempoEvent  # noqa: E402
from musicbox_web.agent_bridge import AgentBridgeManager  # noqa: E402
from musicbox_web.app import create_app  # noqa: E402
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


class TestW8AgentBridgeSecurityAndQueue(unittest.TestCase):
    def test_rejects_non_loopback_host_and_cross_origin_and_enforces_single_window(self) -> None:
        async def run() -> None:
            now = [100.0]
            mgr = AgentBridgeManager(clock=lambda: now[0], pair_ttl_s=30.0, heartbeat_ttl_s=5.0)
            app = create_app(agent_bridge=mgr)

            # Non-loopback client IP rejected
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app, client=("192.168.1.25", 50000)),
                base_url="http://127.0.0.1:41745",
            ) as remote_client:
                r = await remote_client.post("/api/v1/agent/window/open", json={"window_id": "w1"})
                self.assertEqual(r.status_code, 403)
                self.assertEqual(r.json()["error"]["code"], "FORBIDDEN_CLIENT")

            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app, client=("127.0.0.1", 50000)),
                base_url="http://127.0.0.1:41745",
            ) as client:
                # Bad Host rejected
                r_host = await client.post(
                    "/api/v1/agent/window/open",
                    headers={"host": "evil.example:41745"},
                    json={"window_id": "w1"},
                )
                self.assertEqual(r_host.status_code, 403)
                self.assertEqual(r_host.json()["error"]["code"], "FORBIDDEN_HOST")

                # Cross-origin rejected (external domain & wrong local port)
                r_origin = await client.post(
                    "/api/v1/agent/window/open",
                    headers={"origin": "https://evil.example"},
                    json={"window_id": "w1"},
                )
                self.assertEqual(r_origin.status_code, 403)
                self.assertEqual(r_origin.json()["error"]["code"], "FORBIDDEN_ORIGIN")

                r_port = await client.post(
                    "/api/v1/agent/window/open",
                    headers={"origin": "http://127.0.0.1:9999"},
                    json={"window_id": "w1"},
                )
                self.assertEqual(r_port.status_code, 403)

                # Unpaired tool calls fail
                r_unauth = await client.post("/api/v1/agent/tools/get_context", json={})
                self.assertEqual(r_unauth.status_code, 401)

                # Window 1 opens cleanly with same-origin
                open1 = await client.post(
                    "/api/v1/agent/window/open",
                    headers={"origin": "http://127.0.0.1:41745"},
                    json={"window_id": "w1", "slot_label": "简洁版", "editable": True, "collab_revision": "r1"},
                )
                self.assertEqual(open1.status_code, 200)
                w1_data = open1.json()["data"]
                pair_code = w1_data["pair_code"]
                win_token = w1_data["window_token"]

                # Second window rejected while Window 1 active
                open2 = await client.post(
                    "/api/v1/agent/window/open",
                    headers={"origin": "http://127.0.0.1:41745"},
                    json={"window_id": "w2", "slot_label": "简洁版", "editable": True},
                )
                self.assertEqual(open2.status_code, 409)
                self.assertEqual(open2.json()["error"]["code"], "WINDOW_ALREADY_ACTIVE")

                # Window 1 token cannot act as agent Bearer token
                bad_bearer = await client.post(
                    "/api/v1/agent/tools/get_context",
                    headers={"authorization": f"Bearer {win_token}"},
                    json={},
                )
                self.assertEqual(bad_bearer.status_code, 401)

                # Wrong pair code burned/rate-limited cleanly; expired pair code fails
                wrong_conn = await client.post("/api/v1/agent/connect", json={"pair_code": "WRONG-CODE1"})
                self.assertEqual(wrong_conn.status_code, 401)

                now[0] += 31.0  # past pair TTL + heartbeat TTL -> lease expires & pair code invalid
                expired_conn = await client.post("/api/v1/agent/connect", json={"pair_code": pair_code})
                self.assertEqual(expired_conn.status_code, 401)

                # Open again and verify single-use burn + rate lock on repeated bad attempts
                open_fresh = await client.post(
                    "/api/v1/agent/window/open",
                    headers={"origin": "http://127.0.0.1:41745"},
                    json={"window_id": "w1", "slot_label": "盒谱编辑", "editable": True},
                )
                self.assertEqual(open_fresh.status_code, 200)
                d2 = open_fresh.json()["data"]
                pc2 = d2["pair_code"]
                wt2 = d2["window_token"]

                conn_ok = await client.post("/api/v1/agent/connect", json={"pair_code": pc2})
                self.assertEqual(conn_ok.status_code, 200)
                agent_tok = conn_ok.json()["data"]["agent_token"]
                self.assertNotEqual(agent_tok, wt2)

                # Reusing same pair code fails
                conn_reuse = await client.post("/api/v1/agent/connect", json={"pair_code": pc2})
                self.assertEqual(conn_reuse.status_code, 401)
                self.assertEqual(conn_reuse.json()["error"]["code"], "PAIR_CODE_USED")

                # Closing invalidates both agent_token and unknown commands
                await client.post("/api/v1/agent/window/close", headers={"x-musicbox-window-token": wt2}, json={})
                after_close = await client.post(
                    "/api/v1/agent/tools/get_context",
                    headers={"authorization": f"Bearer {agent_tok}"},
                    json={},
                )
                self.assertEqual(after_close.status_code, 401)

        asyncio.run(run())

    def test_idempotency_auth_epoch_invalidation_and_unknown_tool_rejection(self) -> None:
        async def run() -> None:
            now = [200.0]
            mgr = AgentBridgeManager(clock=lambda: now[0], pair_ttl_s=60.0, heartbeat_ttl_s=15.0)
            app = create_app(agent_bridge=mgr)

            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app, client=("127.0.0.1", 50000)),
                base_url="http://127.0.0.1:41745",
            ) as client:
                open_res = await client.post(
                    "/api/v1/agent/window/open",
                    headers={"origin": "http://127.0.0.1:41745"},
                    json={"window_id": "w1", "slot_label": "简洁版", "editable": True, "collab_revision": "r1", "auth_epoch": 1},
                )
                d = open_res.json()["data"]
                wt, pc = d["window_token"], d["pair_code"]

                conn = await client.post("/api/v1/agent/connect", json={"pair_code": pc})
                agent_tok = conn.json()["data"]["agent_token"]
                auth_hdr = {"authorization": f"Bearer {agent_tok}"}

                # Unknown tool / path rejected cleanly
                unk = await client.post("/api/v1/agent/tools/eval_js", headers=auth_hdr, json={})
                self.assertEqual(unk.status_code, 404)
                self.assertEqual(unk.json()["error"]["code"], "UNKNOWN_TOOL")

                # source inspect without permission fails immediately
                src_denied = await client.post(
                    "/api/v1/agent/tools/inspect_score",
                    headers=auth_hdr,
                    json={"target": "source", "from_measure": 1, "to_measure": 1},
                )
                self.assertEqual(src_denied.status_code, 200)
                self.assertFalse(src_denied.json()["ok"])
                self.assertEqual(src_denied.json()["error"]["code"], "SOURCE_READ_NOT_ALLOWED")

                # Dispatch apply_batch while window polls and completes it
                batch_payload = {
                    "request_id": "req-001",
                    "expected_revision": "r1",
                    "reason": "test add",
                    "operations": [{"op": "append_measures", "count": 1}],
                }

                async def simulate_window_once() -> str:
                    p = await client.get("/api/v1/agent/window/poll?timeout_ms=2000", headers={"x-musicbox-window-token": wt})
                    cmds = p.json()["data"]["commands"]
                    self.assertEqual(len(cmds), 1)
                    cmd = cmds[0]
                    auth = await client.post(
                        "/api/v1/agent/window/authorize",
                        headers={"x-musicbox-window-token": wt},
                        json={
                            "command_id": cmd["command_id"],
                            "auth_epoch": cmd["auth_epoch"],
                            "expected_revision": cmd["payload"]["expected_revision"],
                        },
                    )
                    self.assertEqual(auth.status_code, 200)
                    lease_tok = auth.json()["data"]["lease_token"]
                    await client.post(
                        "/api/v1/agent/window/result",
                        headers={"x-musicbox-window-token": wt},
                        json={
                            "command_id": cmd["command_id"],
                            "commit_lease_token": lease_tok,
                            "result": {"ok": True, "data": {"status": "applied", "revision": "r2"}},
                        },
                    )
                    return cmd["command_id"]

                res_batch, delivered_cmd_id = await asyncio.gather(
                    client.post("/api/v1/agent/tools/apply_batch", headers=auth_hdr, json=batch_payload),
                    simulate_window_once(),
                )
                self.assertTrue(delivered_cmd_id.startswith("cmd_"))
                self.assertEqual(res_batch.status_code, 200)
                self.assertTrue(res_batch.json()["ok"])
                self.assertEqual(res_batch.json()["data"]["revision"], "r2")

                # Retrying exact same request_id + payload returns cached receipt WITHOUT queuing another poll command
                retry_res = await client.post("/api/v1/agent/tools/apply_batch", headers=auth_hdr, json=batch_payload)
                self.assertEqual(retry_res.status_code, 200)
                self.assertEqual(retry_res.json(), res_batch.json())
                poll_empty = await client.get("/api/v1/agent/window/poll?timeout_ms=100", headers={"x-musicbox-window-token": wt})
                self.assertEqual(poll_empty.json()["data"]["commands"], [])

                # Same request_id with DIFFERENT payload raises 409 REQUEST_ID_CONFLICT
                conflict_payload = {**batch_payload, "reason": "different reason"}
                conflict_res = await client.post("/api/v1/agent/tools/apply_batch", headers=auth_hdr, json=conflict_payload)
                self.assertEqual(conflict_res.status_code, 409)
                self.assertEqual(conflict_res.json()["error"]["code"], "REQUEST_ID_CONFLICT")

                # Pre-issued queued command is invalidated immediately when window pauses/rotates auth_epoch
                pending_req = {
                    "request_id": "req-002",
                    "expected_revision": "r2",
                    "reason": "pre-issued write",
                    "operations": [{"op": "append_measures", "count": 1}],
                }

                async def pause_after_enqueue() -> None:
                    await asyncio.sleep(0.05)
                    await client.post(
                        "/api/v1/agent/window/auth",
                        headers={"x-musicbox-window-token": wt},
                        json={"paused": True, "auth_epoch": 2},
                    )

                pre_res, _ = await asyncio.gather(
                    client.post("/api/v1/agent/tools/apply_batch", headers=auth_hdr, json=pending_req),
                    pause_after_enqueue(),
                )
                self.assertEqual(pre_res.status_code, 200)
                self.assertFalse(pre_res.json()["ok"])
                self.assertEqual(pre_res.json()["error"]["code"], "COLLAB_PAUSED")

        asyncio.run(run())

    def test_write_lease_expiry_late_result_and_pause_after_delivery(self) -> None:
        async def run() -> None:
            now = [300.0]
            mgr = AgentBridgeManager(
                clock=lambda: now[0],
                pair_ttl_s=60.0,
                heartbeat_ttl_s=12.0,
                command_ttl_s=15.0,
            )
            app = create_app(agent_bridge=mgr)

            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app, client=("127.0.0.1", 50001)),
                base_url="http://127.0.0.1:41745",
            ) as client:
                opened = (
                    await client.post(
                        "/api/v1/agent/window/open",
                        headers={"origin": "http://127.0.0.1:41745"},
                        json={"window_id": "w_r1", "slot_label": "盒谱编辑", "editable": True, "collab_revision": "rev0", "auth_epoch": 1},
                    )
                ).json()["data"]
                wt, pc = opened["window_token"], opened["pair_code"]
                agent_tok = (await client.post("/api/v1/agent/connect", json={"pair_code": pc})).json()["data"]["agent_token"]
                auth_hdr = {"authorization": f"Bearer {agent_tok}"}
                win_hdr = {"x-musicbox-window-token": wt}

                # 1) Deliver command, keep heartbeat alive, expire command TTL -> authorize MUST reject COMMAND_EXPIRED
                req_exp = {
                    "request_id": "req-exp-1",
                    "expected_revision": "rev0",
                    "reason": "expiry test",
                    "operations": [{"op": "append_measures", "count": 1}],
                }
                batch_task = asyncio.create_task(
                    client.post("/api/v1/agent/tools/apply_batch", headers=auth_hdr, json=req_exp)
                )
                poll1 = await client.get("/api/v1/agent/window/poll?timeout_ms=2000", headers=win_hdr)
                cmd1 = poll1.json()["data"]["commands"][0]
                self.assertEqual(cmd1["expires_in_ms"], 15000)

                now[0] += 8.0
                await client.post("/api/v1/agent/window/heartbeat", headers=win_hdr, json={"collab_revision": "rev0"})
                now[0] += 8.0  # t=16s past command 15s TTL while session still alive
                await client.post("/api/v1/agent/window/heartbeat", headers=win_hdr, json={"collab_revision": "rev0"})

                auth_expired = await client.post(
                    "/api/v1/agent/window/authorize",
                    headers=win_hdr,
                    json={"command_id": cmd1["command_id"], "auth_epoch": 1, "expected_revision": "rev0"},
                )
                self.assertEqual(auth_expired.status_code, 409)
                self.assertEqual(auth_expired.json()["error"]["code"], "COMMAND_EXPIRED")

                st_exp = await client.post("/api/v1/agent/tools/request_status", headers=auth_hdr, json={"request_id": "req-exp-1"})
                self.assertEqual(st_exp.json()["data"]["status"], "expired")
                batch_res1 = await batch_task
                self.assertEqual(batch_res1.json()["error"]["code"], "COMMAND_EXPIRED")

                # 2) Authorized write lease cannot be replayed, refuses unleased result, and delayed receipt stays pending/unconfirmed (not expired)
                req_late_res = {
                    "request_id": "req-late-res",
                    "expected_revision": "rev0",
                    "reason": "delayed receipt",
                    "operations": [{"op": "append_measures", "count": 1}],
                }
                batch_task2 = asyncio.create_task(
                    client.post("/api/v1/agent/tools/apply_batch", headers=auth_hdr, json=req_late_res)
                )
                poll2 = await client.get("/api/v1/agent/window/poll?timeout_ms=2000", headers=win_hdr)
                cmd2 = poll2.json()["data"]["commands"][0]

                auth_ok = await client.post(
                    "/api/v1/agent/window/authorize",
                    headers=win_hdr,
                    json={"command_id": cmd2["command_id"], "auth_epoch": 1, "expected_revision": "rev0"},
                )
                self.assertEqual(auth_ok.status_code, 200)
                lease2 = auth_ok.json()["data"]["lease_token"]
                self.assertLessEqual(auth_ok.json()["data"]["grant_ttl_ms"], 2000)

                auth_replay = await client.post(
                    "/api/v1/agent/window/authorize",
                    headers=win_hdr,
                    json={"command_id": cmd2["command_id"], "auth_epoch": 1, "expected_revision": "rev0"},
                )
                self.assertEqual(auth_replay.status_code, 409)
                self.assertEqual(auth_replay.json()["error"]["code"], "COMMAND_ALREADY_LEASED")

                bad_res = await client.post(
                    "/api/v1/agent/window/result",
                    headers=win_hdr,
                    json={"command_id": cmd2["command_id"], "result": {"ok": True, "data": {"status": "applied", "revision": "rev1"}}},
                )
                self.assertEqual(bad_res.status_code, 409)
                self.assertEqual(bad_res.json()["error"]["code"], "MISSING_WRITE_LEASE")

                # Advance past command 15s TTL (still inside receipt grace) -> MUST remain pending+unconfirmed, NEVER expired!
                now[0] += 8.0
                await client.post("/api/v1/agent/window/heartbeat", headers=win_hdr, json={})
                now[0] += 8.0
                await client.post("/api/v1/agent/window/heartbeat", headers=win_hdr, json={})
                st_unconfirmed = await client.post("/api/v1/agent/tools/request_status", headers=auth_hdr, json={"request_id": "req-late-res"})
                st_data = st_unconfirmed.json()["data"]
                self.assertEqual(st_data["status"], "pending")
                self.assertTrue(st_data["unconfirmed"])
                self.assertTrue(st_data["authorized"])

                # Same-ID retry attaches to existing leased command instead of creating duplicate, then completes cleanly when late result arrives
                async def send_delayed_receipt() -> None:
                    await asyncio.sleep(0.05)
                    r = await client.post(
                        "/api/v1/agent/window/result",
                        headers=win_hdr,
                        json={
                            "command_id": cmd2["command_id"],
                            "commit_lease_token": lease2,
                            "result": {"ok": True, "data": {"status": "applied", "revision": "rev1"}},
                        },
                    )
                    self.assertEqual(r.status_code, 200)
                    self.assertTrue(r.json()["data"]["accepted"])

                retry_res, _ = await asyncio.gather(
                    client.post("/api/v1/agent/tools/apply_batch", headers=auth_hdr, json=req_late_res),
                    send_delayed_receipt(),
                )
                self.assertTrue(retry_res.json()["ok"])
                self.assertEqual(retry_res.json()["data"]["status"], "applied")
                self.assertEqual(retry_res.json()["data"]["revision"], "rev1")
                batch_res2 = await batch_task2
                self.assertEqual(batch_res2.json()["data"]["revision"], "rev1")

                # 3) Command delivered -> paused before authorize -> authorize rejects COLLAB_PAUSED
                req_pause = {
                    "request_id": "req-delivered-pause",
                    "expected_revision": "rev1",
                    "reason": "pause after deliver",
                    "operations": [{"op": "append_measures", "count": 1}],
                }
                batch_task3 = asyncio.create_task(
                    client.post("/api/v1/agent/tools/apply_batch", headers=auth_hdr, json=req_pause)
                )
                poll3 = await client.get("/api/v1/agent/window/poll?timeout_ms=2000", headers=win_hdr)
                cmd3 = poll3.json()["data"]["commands"][0]
                await client.post("/api/v1/agent/window/auth", headers=win_hdr, json={"paused": True, "auth_epoch": 2})

                auth_paused = await client.post(
                    "/api/v1/agent/window/authorize",
                    headers=win_hdr,
                    json={"command_id": cmd3["command_id"], "auth_epoch": 1, "expected_revision": "rev1"},
                )
                self.assertEqual(auth_paused.status_code, 409)
                res3 = await batch_task3
                self.assertFalse(res3.json()["ok"])
                self.assertEqual(res3.json()["error"]["code"], "COLLAB_PAUSED")

        asyncio.run(run())


if __name__ == "__main__":
    unittest.main()
