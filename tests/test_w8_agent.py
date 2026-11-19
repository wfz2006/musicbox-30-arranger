#!/usr/bin/env python3
"""W8 agent transaction, cross-track rule enforcement, and loopback bridge tests."""
from __future__ import annotations

import asyncio
from fractions import Fraction as F
import io
import json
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
from musicbox_web.agent_bridge import AgentBridgeManager, DEFAULT_HEARTBEAT_TTL_S  # noqa: E402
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

    def test_poll_active_count_released_on_all_paths_and_lost_window_recovers(self) -> None:
        """W8-R2: every accepted poll must release its active slot; a crashed window must not block re-pairing."""

        async def run() -> None:
            now = [400.0]
            mgr = AgentBridgeManager(clock=lambda: now[0])

            def open_win(window_id: str):
                return mgr.open_window_session(
                    window_id=window_id,
                    slot_label="盒谱编辑",
                    editable=True,
                    allow_source_read=False,
                    collab_revision="rev0",
                    auth_epoch=1,
                )

            # --- A) Command placed in the queue BEFORE the poll: immediate delivery must still release the slot.
            status, opened = open_win("win_queued_first")
            self.assertEqual(status, 200)
            win_tok = opened["data"]["window_token"]
            pair_code = opened["data"]["pair_code"]
            conn_status, conn = mgr.connect_with_pair_code(pair_code)
            self.assertEqual(conn_status, 200)
            agent_tok = conn["data"]["agent_token"]

            queued_task = asyncio.create_task(mgr.invoke_agent_tool(agent_tok, "get_context", {}, wait_timeout_s=5.0))
            await asyncio.sleep(0)
            poll_status, poll = await mgr.poll_next_command(win_tok, timeout_ms=200)
            self.assertEqual(poll_status, 200)
            commands = poll["data"]["commands"]
            self.assertEqual(len(commands), 1, "Already-queued command must be delivered immediately")
            self.assertFalse(mgr._session.active_polls, "Immediate-delivery poll leaked an active slot")
            mgr.submit_window_result(
                win_tok,
                command_id=commands[0]["command_id"],
                result_payload={"ok": True, "data": {"revision": "rev0"}},
            )
            self.assertEqual((await queued_task)[0], 200)
            self.assertEqual(mgr._session.active_polls, 0)

            # --- B) Control: a genuinely waiting poll DOES occupy the slot, and a truly live window cannot be replaced.
            waiting_poll = asyncio.create_task(mgr.poll_next_command(win_tok, timeout_ms=5000))
            await asyncio.sleep(0.05)
            self.assertEqual(mgr._session.active_polls, 1, "Waiting poll must count as one active poll")
            busy_status, busy = open_win("win_while_polling")
            self.assertEqual(busy_status, 409)
            self.assertEqual(busy["error"]["code"], "WINDOW_ALREADY_ACTIVE")
            waiting_poll.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await waiting_poll
            self.assertEqual(mgr._session.active_polls, 0, "Cancelled poll must release its active slot")

            # Normal timeout path also releases the slot and returns an empty command list.
            timeout_status, timeout_poll = await mgr.poll_next_command(win_tok, timeout_ms=60)
            self.assertEqual(timeout_status, 200)
            self.assertEqual(timeout_poll["data"]["commands"], [])
            self.assertEqual(mgr._session.active_polls, 0, "Timed-out poll must release its active slot")

            mgr.close_window_session(win_tok, reason="normal close after control checks")

            # --- C) Crashed window (no close notification, no heartbeat) must not block a fresh pairing.
            now[0] += 10.0
            status, crashed = open_win("win_crash_old")
            self.assertEqual(status, 200)
            old_tok = crashed["data"]["window_token"]
            conn_status, conn2 = mgr.connect_with_pair_code(crashed["data"]["pair_code"])
            self.assertEqual(conn_status, 200)
            old_agent_tok = conn2["data"]["agent_token"]

            pending_write = asyncio.create_task(
                mgr.invoke_agent_tool(
                    old_agent_tok,
                    "apply_batch",
                    {
                        "request_id": "w8r2-old-window-write",
                        "expected_revision": "rev0",
                        "reason": "old crashed window write",
                        "operations": [{"op": "append_measures", "count": 1}],
                    },
                    wait_timeout_s=5.0,
                )
            )
            await asyncio.sleep(0)
            # Deliver immediately from an already queued command (the exact timing that used to leak a slot).
            poll_status, old_poll = await mgr.poll_next_command(old_tok, timeout_ms=200)
            self.assertEqual(poll_status, 200)
            self.assertEqual(len(old_poll["data"]["commands"]), 1)
            self.assertEqual(mgr._session.active_polls, 0, "Immediate delivery from queued command must not leak")

            # Renderer dies: no window/close, no heartbeat, no result.
            now[0] += DEFAULT_HEARTBEAT_TTL_S + 1.0
            new_status, new_win = open_win("win_crash_new")
            self.assertEqual(new_status, 200, f"New window could not re-open after crash: {new_win}")
            new_tok = new_win["data"]["window_token"]
            new_pair_code = new_win["data"]["pair_code"]
            self.assertNotEqual(new_tok, old_tok)
            self.assertEqual(mgr._session.window_id, "win_crash_new")

            # Old window token and old agent credential are both dead.
            stale_poll_status, _ = await mgr.poll_next_command(old_tok, timeout_ms=60)
            self.assertEqual(stale_poll_status, 401)
            dead_agent_status, dead_agent = await mgr.invoke_agent_tool(old_agent_tok, "get_context", {})
            self.assertEqual(dead_agent_status, 401)
            self.assertFalse(dead_agent["ok"])

            # The stale write never reaches the new score; its caller got a terminal rejection.
            stale_write_status, stale_write = await pending_write
            self.assertFalse(stale_write["ok"])
            self.assertIn(stale_write["error"]["code"], {"WINDOW_OFFLINE", "SESSION_CLOSED"})
            self.assertEqual(stale_write_status, 200)

            # New window pairs normally and the old queued command is not handed over.
            new_conn_status, new_conn = mgr.connect_with_pair_code(new_pair_code)
            self.assertEqual(new_conn_status, 200)
            new_agent_tok = new_conn["data"]["agent_token"]
            fresh_poll_status, fresh_poll = await mgr.poll_next_command(new_tok, timeout_ms=60)
            self.assertEqual(fresh_poll_status, 200)
            self.assertEqual(fresh_poll["data"]["commands"], [], "Old window's command leaked into the new score")

            # Replacement window performs a real round-trip on the new session only.
            new_ctx_task = asyncio.create_task(mgr.invoke_agent_tool(new_agent_tok, "get_context", {}, wait_timeout_s=5.0))
            await asyncio.sleep(0)
            ctx_poll_status, ctx_poll = await mgr.poll_next_command(new_tok, timeout_ms=200)
            self.assertEqual(ctx_poll_status, 200)
            self.assertEqual(len(ctx_poll["data"]["commands"]), 1)
            self.assertEqual(mgr._session.active_polls, 0, "Round-trip poll must not leak an active slot")
            mgr.submit_window_result(
                new_tok,
                command_id=ctx_poll["data"]["commands"][0]["command_id"],
                result_payload={"ok": True, "data": {"revision": "rev0"}},
            )
            ctx_status, ctx = await new_ctx_task
            self.assertEqual(ctx_status, 200)
            self.assertTrue(ctx["ok"])
            self.assertEqual(mgr._session.active_polls, 0)

            # Healthy single-window rule still holds for the live replacement window.
            blocked_status, blocked = open_win("win_third")
            self.assertEqual(blocked_status, 409)
            self.assertEqual(blocked["error"]["code"], "WINDOW_ALREADY_ACTIVE")

        asyncio.run(run())

    def test_w9_13s_blackout_bounded_recovery_target_guards_and_diagnostics(self) -> None:
        async def run() -> None:
            now = [1000.0]
            mgr = AgentBridgeManager(
                clock=lambda: now[0],
                heartbeat_ttl_s=12.0,
                recovery_grace_s=60.0,
            )
            app = create_app(agent_bridge=mgr)

            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app, client=("127.0.0.1", 50002)),
                base_url="http://127.0.0.1:41745",
            ) as client:
                opened = (
                    await client.post(
                        "/api/v1/agent/window/open",
                        headers={"origin": "http://127.0.0.1:41745"},
                        json={
                            "window_id": "win_w9",
                            "project_id": "proj_dfp",
                            "slot_key": "flowing:grp1",
                            "slot_label": "流动版",
                            "editable": True,
                            "collab_revision": "rev1",
                            "auth_epoch": 1,
                        },
                    )
                ).json()["data"]
                wt = opened["window_token"]
                pc = opened["pair_code"]
                boot_id = opened["server_boot_id"]
                agent_tok = (await client.post("/api/v1/agent/connect", json={"pair_code": pc})).json()["data"]["agent_token"]
                win_hdr = {"x-musicbox-window-token": wt}
                auth_hdr = {"authorization": f"Bearer {agent_tok}"}

                # Complete 1 request before blackout
                async def complete_req() -> None:
                    p = await client.get("/api/v1/agent/window/poll?timeout_ms=2000", headers=win_hdr)
                    cmd = p.json()["data"]["commands"][0]
                    au = await client.post(
                        "/api/v1/agent/window/authorize",
                        headers=win_hdr,
                        json={"command_id": cmd["command_id"], "auth_epoch": 1, "expected_revision": "rev1"},
                    )
                    lease = au.json()["data"]["lease_token"]
                    await client.post(
                        "/api/v1/agent/window/result",
                        headers=win_hdr,
                        json={
                            "command_id": cmd["command_id"],
                            "commit_lease_token": lease,
                            "result": {"ok": True, "data": {"status": "applied", "revision": "rev2"}},
                        },
                    )

                batch_resp, _ = await asyncio.gather(
                    client.post(
                        "/api/v1/agent/tools/apply_batch",
                        headers=auth_hdr,
                        json={
                            "request_id": "req-w9-pre",
                            "expected_revision": "rev1",
                            "reason": "前置批次",
                            "operations": [{"op": "append_measures", "count": 1}],
                        },
                    ),
                    complete_req(),
                )
                self.assertEqual(batch_resp.json()["data"]["revision"], "rev2")

                # Simulate 13s window sleep / blackout (no poll, no heartbeat)
                now[0] += 13.0

                # During recovery grace: writes/tools pause cleanly (409 SESSION_SUSPENDED, not 401 teardown),
                # while request_status continues answering for uncertain in-flight batches.
                susp_ctx = await client.post("/api/v1/agent/tools/get_context", headers=auth_hdr, json={})
                self.assertEqual(susp_ctx.status_code, 409)
                self.assertEqual(susp_ctx.json()["error"]["code"], "SESSION_SUSPENDED")

                st_during = await client.post(
                    "/api/v1/agent/tools/request_status",
                    headers=auth_hdr,
                    json={"request_id": "req-w9-pre"},
                )
                self.assertEqual(st_during.status_code, 200)
                self.assertEqual(st_during.json()["data"]["status"], "completed")
                self.assertTrue(st_during.json()["data"]["window_suspended"])

                # Same window wakes up with matching project & authorized slot -> recovers seamlessly!
                hb_gap = await client.post("/api/v1/agent/window/heartbeat", headers=win_hdr, json={})
                self.assertEqual(hb_gap.status_code, 409)
                self.assertEqual(hb_gap.json()["error"]["code"], "SESSION_RECOVERY_REQUIRED")

                resumed = await client.post(
                    "/api/v1/agent/window/resume",
                    headers=win_hdr,
                    json={
                        "window_id": "win_w9",
                        "project_id": "proj_dfp",
                        "authorized_slot_key": "flowing:grp1",
                        "slot_label": "流动版",
                        "editable": True,
                        "allow_source_read": False,
                        "paused": False,
                        "auth_epoch": 2,
                        "collab_revision": "rev2_rec",
                        "server_boot_id": boot_id,
                    },
                )
                self.assertEqual(resumed.status_code, 200)
                self.assertTrue(resumed.json()["data"]["recovered"])
                self.assertTrue(resumed.json()["data"]["was_suspended"])
                self.assertFalse(resumed.json()["data"]["paused"])

                # Same agent token works immediately without re-pairing!
                async def answer_ctx() -> None:
                    p = await client.get("/api/v1/agent/window/poll?timeout_ms=2000", headers=win_hdr)
                    cmd = p.json()["data"]["commands"][0]
                    await client.post(
                        "/api/v1/agent/window/result",
                        headers=win_hdr,
                        json={"command_id": cmd["command_id"], "result": {"ok": True, "data": {"revision": "rev2_rec"}}},
                    )

                post_rec_ctx, _ = await asyncio.gather(
                    client.post("/api/v1/agent/tools/get_context", headers=auth_hdr, json={}),
                    answer_ctx(),
                )
                self.assertEqual(post_rec_ctx.status_code, 200)
                self.assertEqual(post_rec_ctx.json()["data"]["revision"], "rev2_rec")

                # Wrong target during resume (project switched) is rejected cleanly and terminates session.
                now[0] += 13.0
                bad_resume = await client.post(
                    "/api/v1/agent/window/resume",
                    headers=win_hdr,
                    json={
                        "window_id": "win_w9",
                        "project_id": "proj_other",
                        "authorized_slot_key": "flowing:grp1",
                        "server_boot_id": boot_id,
                    },
                )
                self.assertEqual(bad_resume.status_code, 401)
                self.assertEqual(bad_resume.json()["error"]["code"], "PROJECT_SWITCHED")

                # Diagnostics log records transitions cleanly with zero secrets.
                diag_res = await client.get("/api/v1/agent/diagnostics")
                self.assertEqual(diag_res.status_code, 200)
                diag_text = json.dumps(diag_res.json(), ensure_ascii=False)
                codes = [e["reason_code"] for e in diag_res.json()["data"]["recent_events"]]
                self.assertIn("HEARTBEAT_TIMEOUT_SUSPECTED_SUSPEND", codes)
                self.assertIn("WINDOW_RECOVERED", codes)
                self.assertNotIn(agent_tok, diag_text)
                self.assertNotIn(wt, diag_text)
                self.assertNotIn(pc, diag_text)

                # Finite grace expiration test -> RECOVERY_GRACE_EXPIRED
                opened2 = (
                    await client.post(
                        "/api/v1/agent/window/open",
                        headers={"origin": "http://127.0.0.1:41745"},
                        json={
                            "window_id": "win_w9_exp",
                            "project_id": "proj_dfp",
                            "slot_key": "flowing:grp1",
                            "slot_label": "流动版",
                            "editable": True,
                            "collab_revision": "revX",
                            "auth_epoch": 1,
                        },
                    )
                ).json()["data"]
                wt2 = opened2["window_token"]
                agent_tok2 = (await client.post("/api/v1/agent/connect", json={"pair_code": opened2["pair_code"]})).json()["data"]["agent_token"]
                now[0] += 75.0  # > 12s + 60s grace
                expired_call = await client.post(
                    "/api/v1/agent/tools/get_context",
                    headers={"authorization": f"Bearer {agent_tok2}"},
                    json={},
                )
                self.assertEqual(expired_call.status_code, 401)
                self.assertEqual(expired_call.json()["error"]["reason_code"], "RECOVERY_GRACE_EXPIRED")
                hb_after_exp = await client.post("/api/v1/agent/window/heartbeat", headers={"x-musicbox-window-token": wt2}, json={})
                self.assertEqual(hb_after_exp.status_code, 401)
                self.assertEqual(hb_after_exp.json()["error"]["reason_code"], "RECOVERY_GRACE_EXPIRED")

        asyncio.run(run())

    def test_w9_r1_resume_paused_and_post_recovery_auth_sync_returns_collab_revision(self) -> None:
        now = [2000.0]
        mgr = AgentBridgeManager(clock=lambda: now[0], heartbeat_ttl_s=12.0, recovery_grace_s=60.0)
        app = create_app(agent_bridge=mgr)

        async def run() -> None:
            transport = httpx.ASGITransport(app=app, client=("127.0.0.1", 50003))
            async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1:41745") as client:
                opened = (
                    await client.post(
                        "/api/v1/agent/window/open",
                        headers={"origin": "http://127.0.0.1:41745"},
                        json={
                            "window_id": "win_w9r1",
                            "project_id": "proj_w9r1",
                            "slot_key": "target:blank",
                            "slot_label": "盒谱编辑",
                            "editable": True,
                            "collab_revision": "rev_1",
                            "auth_epoch": 1,
                        },
                    )
                ).json()["data"]
                wt = opened["window_token"]
                boot_id = opened["server_boot_id"]
                win_hdr = {"x-musicbox-window-token": wt}
                agent_tok = (
                    await client.post("/api/v1/agent/connect", json={"pair_code": opened["pair_code"]})
                ).json()["data"]["agent_token"]
                auth_hdr = {"authorization": f"Bearer {agent_tok}"}

                # Suspend after 13s blackout
                now[0] += 13.0
                auth_during_susp = await client.post(
                    "/api/v1/agent/window/auth",
                    headers=win_hdr,
                    json={"paused": True, "auth_epoch": 3, "collab_revision": "rev_after_undo"},
                )
                self.assertEqual(auth_during_susp.status_code, 409)
                self.assertEqual(auth_during_susp.json()["error"]["code"], "SESSION_RECOVERY_REQUIRED")

                # Resume keeps writes paused (paused=True) until browser reconciles latest auth_epoch + revision
                res = await client.post(
                    "/api/v1/agent/window/resume",
                    headers=win_hdr,
                    json={
                        "window_id": "win_w9r1",
                        "project_id": "proj_w9r1",
                        "authorized_slot_key": "target:blank",
                        "paused": True,
                        "auth_epoch": 2,
                        "collab_revision": "rev_1",
                        "server_boot_id": boot_id,
                    },
                )
                self.assertEqual(res.status_code, 200)
                self.assertTrue(res.json()["data"]["paused"])
                self.assertEqual(res.json()["data"]["auth_epoch"], 2)

                # Writes are blocked while paused during recovery
                blocked_write = await client.post(
                    "/api/v1/agent/tools/apply_batch",
                    headers=auth_hdr,
                    json={
                        "request_id": "req_blocked_during_rec",
                        "expected_revision": "rev_1",
                        "reason": "恢复期写入应被暂停拦截",
                        "operations": [{"op": "add_note", "midi": 72, "onset_q": "0", "duration_q": "1"}],
                    },
                )
                self.assertEqual(blocked_write.status_code, 200)
                self.assertFalse(blocked_write.json()["ok"])
                self.assertEqual(blocked_write.json()["error"]["code"], "COLLAB_PAUSED")

                # Post-recovery auth reconciliation confirms paused=True, auth_epoch=3, collab_revision="rev_after_undo"
                reconciled = await client.post(
                    "/api/v1/agent/window/auth",
                    headers=win_hdr,
                    json={
                        "paused": True,
                        "auth_epoch": 3,
                        "collab_revision": "rev_after_undo",
                        "reason_code": "RECOVERY_PAUSE_CONFIRMED",
                    },
                )
                self.assertEqual(reconciled.status_code, 200)
                rec_data = reconciled.json()["data"]
                self.assertTrue(rec_data["paused"])
                self.assertEqual(rec_data["auth_epoch"], 3)
                self.assertEqual(rec_data["collab_revision"], "rev_after_undo")

                # Idempotent re-sync (Sequence B delayed resume reconciliation) keeps exact state
                reconciled_again = await client.post(
                    "/api/v1/agent/window/auth",
                    headers=win_hdr,
                    json={
                        "paused": True,
                        "auth_epoch": 3,
                        "collab_revision": "rev_after_undo",
                    },
                )
                self.assertEqual(reconciled_again.status_code, 200)
                self.assertEqual(reconciled_again.json()["data"]["auth_epoch"], 3)
                self.assertTrue(reconciled_again.json()["data"]["paused"])
                self.assertEqual(reconciled_again.json()["data"]["collab_revision"], "rev_after_undo")

        asyncio.run(run())

    def test_w9_r2_rejects_out_of_order_auth_epoch_and_preserves_pause_and_idempotent_retry(self) -> None:
        now = [3000.0]
        mgr = AgentBridgeManager(clock=lambda: now[0], heartbeat_ttl_s=12.0, recovery_grace_s=60.0)
        app = create_app(agent_bridge=mgr)

        async def run() -> None:
            transport = httpx.ASGITransport(app=app, client=("127.0.0.1", 50004))
            async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1:41745") as client:
                opened = (
                    await client.post(
                        "/api/v1/agent/window/open",
                        headers={"origin": "http://127.0.0.1:41745"},
                        json={
                            "window_id": "win_w9r2",
                            "project_id": "proj_w9r2",
                            "slot_key": "target:blank",
                            "slot_label": "盒谱编辑",
                            "editable": True,
                            "collab_revision": "rev_init",
                            "auth_epoch": 6,
                        },
                    )
                ).json()["data"]
                wt = opened["window_token"]
                win_hdr = {"x-musicbox-window-token": wt}
                agent_tok = (
                    await client.post("/api/v1/agent/connect", json={"pair_code": opened["pair_code"]})
                ).json()["data"]["agent_token"]
                auth_hdr = {"authorization": f"Bearer {agent_tok}"}

                # 1) Newer pause & undo arrives FIRST at auth_epoch=8 with post-undo collab_revision
                undo_ack = await client.post(
                    "/api/v1/agent/window/auth",
                    headers=win_hdr,
                    json={
                        "paused": True,
                        "auth_epoch": 8,
                        "allow_source_read": False,
                        "collab_revision": "rev_after_undo",
                        "reason_code": "UNDO_PAUSED",
                    },
                )
                self.assertEqual(undo_ack.status_code, 200)
                self.assertTrue(undo_ack.json()["data"]["paused"])
                self.assertEqual(undo_ack.json()["data"]["auth_epoch"], 8)
                self.assertEqual(undo_ack.json()["data"]["collab_revision"], "rev_after_undo")

                # 2) Older delayed resume request (auth_epoch=7, paused=False, stale rev) arrives late -> rejected 409!
                stale_resume = await client.post(
                    "/api/v1/agent/window/auth",
                    headers=win_hdr,
                    json={
                        "paused": False,
                        "auth_epoch": 7,
                        "allow_source_read": True,
                        "slot_label": "旧标签",
                        "editable": False,
                        "collab_revision": "rev_stale_pre_undo",
                        "reason_code": "USER_RESUMED",
                    },
                )
                self.assertEqual(stale_resume.status_code, 409)
                stale_err = stale_resume.json()["error"]
                self.assertEqual(stale_err["code"], "AUTH_EPOCH_MISMATCH")
                self.assertEqual(stale_err["revision"], "rev_after_undo")
                self.assertEqual(stale_err["auth_epoch"], 8)
                self.assertTrue(stale_err["paused"])
                self.assertEqual(stale_err["collab_revision"], "rev_after_undo")

                # Same-epoch conflicting flip (auth_epoch=8, paused=False) must also be rejected 409 without bumping epoch!
                same_epoch_conflict = await client.post(
                    "/api/v1/agent/window/auth",
                    headers=win_hdr,
                    json={
                        "paused": False,
                        "auth_epoch": 8,
                        "collab_revision": "rev_after_undo",
                    },
                )
                self.assertEqual(same_epoch_conflict.status_code, 409)
                self.assertEqual(same_epoch_conflict.json()["error"]["code"], "AUTH_EPOCH_MISMATCH")
                self.assertEqual(same_epoch_conflict.json()["error"]["auth_epoch"], 8)
                self.assertTrue(same_epoch_conflict.json()["error"]["paused"])

                # Session state stayed intact: paused=True, auth_epoch=8, collab_revision="rev_after_undo", writes blocked
                hb = await client.post("/api/v1/agent/window/heartbeat", headers=win_hdr, json={})
                self.assertEqual(hb.status_code, 200)
                self.assertTrue(hb.json()["data"]["paused"])
                self.assertEqual(hb.json()["data"]["auth_epoch"], 8)

                blocked_write = await client.post(
                    "/api/v1/agent/tools/apply_batch",
                    headers=auth_hdr,
                    json={
                        "request_id": "req_w9r2_blocked_after_stale",
                        "expected_revision": "rev_after_undo",
                        "reason": "过期恢复写入请求不能解开暂停",
                        "operations": [{"op": "add_note", "midi": 72, "onset_q": "0", "duration_q": "1"}],
                    },
                )
                self.assertEqual(blocked_write.status_code, 200)
                self.assertFalse(blocked_write.json()["ok"])
                self.assertEqual(blocked_write.json()["error"]["code"], "COLLAB_PAUSED")

                # 3) Idempotent retry at current auth_epoch=8 succeeds and keeps epoch=8 unchanged
                retry_same = await client.post(
                    "/api/v1/agent/window/auth",
                    headers=win_hdr,
                    json={
                        "paused": True,
                        "auth_epoch": 8,
                        "allow_source_read": False,
                        "collab_revision": "rev_after_undo",
                        "reason_code": "UNDO_PAUSED",
                    },
                )
                self.assertEqual(retry_same.status_code, 200)
                self.assertEqual(retry_same.json()["data"]["auth_epoch"], 8)
                self.assertTrue(retry_same.json()["data"]["paused"])
                self.assertEqual(retry_same.json()["data"]["collab_revision"], "rev_after_undo")

                # 4) Higher auth_epoch=9 cleanly updates pause=False and revision
                resumed_higher = await client.post(
                    "/api/v1/agent/window/auth",
                    headers=win_hdr,
                    json={
                        "paused": False,
                        "auth_epoch": 9,
                        "allow_source_read": True,
                        "collab_revision": "rev_resumed_9",
                        "reason_code": "USER_RESUMED",
                    },
                )
                self.assertEqual(resumed_higher.status_code, 200)
                r9 = resumed_higher.json()["data"]
                self.assertFalse(r9["paused"])
                self.assertEqual(r9["auth_epoch"], 9)
                self.assertTrue(r9["allow_source_read"])
                self.assertEqual(r9["collab_revision"], "rev_resumed_9")

                # Agent tool call works cleanly under new epoch=9
                async def answer_ctx() -> None:
                    p = await client.get("/api/v1/agent/window/poll?timeout_ms=2000", headers=win_hdr)
                    cmd = p.json()["data"]["commands"][0]
                    self.assertEqual(cmd["auth_epoch"], 9)
                    await client.post(
                        "/api/v1/agent/window/result",
                        headers=win_hdr,
                        json={
                            "command_id": cmd["command_id"],
                            "result": {"ok": True, "data": {"revision": "rev_resumed_9", "paused": False}},
                        },
                    )

                ctx_ok, _ = await asyncio.gather(
                    client.post("/api/v1/agent/tools/get_context", headers=auth_hdr, json={}),
                    answer_ctx(),
                )
                self.assertEqual(ctx_ok.status_code, 200)
                self.assertEqual(ctx_ok.json()["data"]["revision"], "rev_resumed_9")
                self.assertFalse(ctx_ok.json()["data"]["paused"])

        asyncio.run(run())


if __name__ == "__main__":
    unittest.main()
