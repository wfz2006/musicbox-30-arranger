from __future__ import annotations

import asyncio
import contextlib
from io import StringIO
import json
import os
from pathlib import Path
import socket
import sys
import threading
import time
import unittest

import httpx
from mcp.client.session import ClientSession
from mcp.client.stdio import StdioServerParameters, stdio_client
import uvicorn

from musicbox_agent_mcp import (
    LoopbackAgentClient,
    build_mcp_server,
    configure_stderr_logging,
    validate_loopback_workbench_url,
)
from musicbox_agent_mcp.__main__ import main as cli_main
from musicbox_web.agent_bridge import AgentBridgeManager
from musicbox_web.app import create_app


def _find_free_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


class _FakeWindowDriver:
    """In-process simulated workbench window handler for full real-HTTP + real-stdio MCP tests."""

    def __init__(self, base_url: str) -> None:
        self.base_url = base_url
        self.stop_event = threading.Event()
        self.thread: threading.Thread | None = None
        self.window_token: str | None = None
        self.pair_code: str | None = None
        self.auth_epoch = 1
        self.revision = "win_w8mcp:target:0:1"
        self.paused = False
        self.allow_source_read = False
        self.notes: list[dict] = [
            # Bars 1-4 melody + accomp (should be preserved)
            {"id": "m1", "midi": 72, "onset_q": "0", "duration_q": "1", "velocity": 90, "track_id": "melody"},
            {"id": "a1", "midi": 60, "onset_q": "0", "duration_q": "1", "velocity": 72, "track_id": "accompaniment"},
            # Bars 5-8 melody + dense accomp (bars 5-8 start at 16q in 4/4)
            {"id": "m5", "midi": 74, "onset_q": "16", "duration_q": "1", "velocity": 92, "track_id": "melody"},
            {"id": "a5a", "midi": 62, "onset_q": "16", "duration_q": "1/2", "velocity": 70, "track_id": "accompaniment"},
            {"id": "a5b", "midi": 64, "onset_q": "33/2", "duration_q": "1/2", "velocity": 70, "track_id": "accompaniment"},
            {"id": "a6a", "midi": 65, "onset_q": "20", "duration_q": "1/2", "velocity": 68, "track_id": "accompaniment"},
        ]
        self.measure_count = 8
        self.rev_counter = 1
        self.history: list[list[dict]] = []

    def start(self) -> None:
        with httpx.Client(base_url=self.base_url, trust_env=False, timeout=5.0) as client:
            resp = client.post(
                "/api/v1/agent/window/open",
                json={
                    "window_id": "win_w8mcp",
                    "slot_label": "target",
                    "editable": True,
                    "allow_source_read": self.allow_source_read,
                    "collab_revision": self.revision,
                    "auth_epoch": self.auth_epoch,
                },
            )
            data = resp.json()["data"]
            self.window_token = data["window_token"]
            self.pair_code = data["pair_code"]

        self.thread = threading.Thread(target=self._run_loop, name="w8mcp-window-driver", daemon=True)
        self.thread.start()

    def stop(self) -> None:
        self.stop_event.set()
        if self.thread is not None:
            self.thread.join(timeout=3.0)
        if self.window_token:
            try:
                with httpx.Client(base_url=self.base_url, trust_env=False, timeout=2.0) as client:
                    client.post(
                        "/api/v1/agent/window/close",
                        headers={"x-musicbox-window-token": self.window_token},
                    )
            except Exception:
                pass

    def pause_and_undo_last(self) -> str:
        with httpx.Client(base_url=self.base_url, trust_env=False, timeout=5.0) as client:
            self.paused = True
            self.auth_epoch += 1
            if self.history:
                self.notes = self.history.pop()
                self.rev_counter += 1
                self.revision = f"win_w8mcp:target:0:{self.rev_counter}"
            resp = client.post(
                "/api/v1/agent/window/auth",
                headers={"x-musicbox-window-token": self.window_token or ""},
                json={
                    "paused": True,
                    "auth_epoch": self.auth_epoch,
                    "collab_revision": self.revision,
                },
            )
            assert resp.status_code == 200
            return self.revision

    def resume(self) -> None:
        with httpx.Client(base_url=self.base_url, trust_env=False, timeout=5.0) as client:
            self.paused = False
            resp = client.post(
                "/api/v1/agent/window/auth",
                headers={"x-musicbox-window-token": self.window_token or ""},
                json={"paused": False, "collab_revision": self.revision},
            )
            assert resp.status_code == 200

    def _run_loop(self) -> None:
        assert self.window_token is not None
        headers = {"x-musicbox-window-token": self.window_token}
        with httpx.Client(base_url=self.base_url, trust_env=False, timeout=6.0) as client:
            while not self.stop_event.is_set():
                try:
                    poll_resp = client.get("/api/v1/agent/window/poll", params={"timeout_ms": 500}, headers=headers)
                    commands = poll_resp.json().get("data", {}).get("commands") or []
                except Exception:
                    continue
                for cmd in commands:
                    lease_token: str | None = None
                    if cmd["kind"] == "apply_batch":
                        auth_resp = client.post(
                            "/api/v1/agent/window/authorize",
                            headers=headers,
                            json={
                                "command_id": cmd["command_id"],
                                "auth_epoch": cmd["auth_epoch"],
                                "expected_revision": (cmd.get("payload") or {}).get("expected_revision"),
                            },
                        )
                        auth_body = auth_resp.json()
                        if auth_resp.status_code != 200 or not auth_body.get("ok"):
                            client.post(
                                "/api/v1/agent/window/result",
                                headers=headers,
                                json={"command_id": cmd["command_id"], "result": auth_body},
                            )
                            continue
                        lease_token = auth_body["data"]["lease_token"]
                    result = self._handle_command(cmd)
                    client.post(
                        "/api/v1/agent/window/result",
                        headers=headers,
                        json={
                            "command_id": cmd["command_id"],
                            "result": result,
                            **({"commit_lease_token": lease_token} if lease_token else {}),
                        },
                    )

    def _handle_command(self, cmd: dict) -> dict:
        kind = cmd["kind"]
        payload = cmd.get("payload") or {}
        if kind == "get_context":
            return {
                "ok": True,
                "data": {
                    "revision": self.revision,
                    "slot_label": "target",
                    "editable": True,
                    "paused": self.paused,
                    "allow_source_read": self.allow_source_read,
                    "auth_epoch": self.auth_epoch,
                    "measure_count": self.measure_count,
                    "time_signature": "4/4",
                    "tempo_bpm": 120,
                    "note_count": len(self.notes),
                    "tracks": [{"id": "melody", "name": "主旋律"}, {"id": "accompaniment", "name": "伴奏"}],
                },
            }
        if kind == "inspect_score":
            from_m = int(payload["from_measure"])
            to_m = int(payload["to_measure"])
            track_filter = payload.get("track_id")
            lo_q = (from_m - 1) * 4
            hi_q = to_m * 4
            matched = []
            for n in self.notes:
                onset_parts = [int(p) for p in str(n["onset_q"]).split("/")]
                onset_val = onset_parts[0] / (onset_parts[1] if len(onset_parts) > 1 else 1)
                if lo_q <= onset_val < hi_q and (track_filter is None or n["track_id"] == track_filter):
                    matched.append(dict(n))
            return {
                "ok": True,
                "data": {
                    "revision": self.revision,
                    "target": payload.get("target", "working"),
                    "from_measure": from_m,
                    "to_measure": to_m,
                    "total_notes": len(matched),
                    "returned_count": len(matched),
                    "has_more": False,
                    "next_cursor": None,
                    "notes": matched,
                },
            }
        if kind == "apply_batch":
            if self.paused:
                return {"ok": False, "error": {"code": "COLLAB_PAUSED", "message": "已暂停"}}
            if payload.get("expected_revision") != self.revision:
                return {
                    "ok": False,
                    "error": {
                        "code": "REVISION_CONFLICT",
                        "message": "revision 已过期",
                        "revision": self.revision,
                    },
                }
            working = [dict(n) for n in self.notes]
            created_ids: list[str] = []
            for idx, op in enumerate(payload.get("operations", [])):
                op_kind = op["op"]
                if op_kind == "delete_note":
                    before = len(working)
                    working = [n for n in working if n["id"] != op["note_id"]]
                    if len(working) == before:
                        return {
                            "ok": False,
                            "error": {"code": "UNKNOWN_NOTE", "message": "音符不存在", "op_index": idx},
                        }
                elif op_kind == "update_note":
                    hit = next((n for n in working if n["id"] == op["note_id"]), None)
                    if hit is None:
                        return {
                            "ok": False,
                            "error": {"code": "UNKNOWN_NOTE", "message": "音符不存在", "op_index": idx},
                        }
                    hit.update({k: v for k, v in op["changes"].items() if v is not None})
                elif op_kind == "add_note":
                    nid = f"gen_{self.rev_counter}_{idx}"
                    working.append(
                        {
                            "id": nid,
                            "midi": op["midi"],
                            "onset_q": op["onset_q"],
                            "duration_q": op["duration_q"],
                            "velocity": op.get("velocity") or 80,
                            "track_id": op.get("track_id") or "accompaniment",
                        }
                    )
                    created_ids.append(nid)
                elif op_kind == "assign_track":
                    hit = next((n for n in working if n["id"] == op["note_id"]), None)
                    if hit is None:
                        return {
                            "ok": False,
                            "error": {"code": "UNKNOWN_NOTE", "message": "音符不存在", "op_index": idx},
                        }
                    hit["track_id"] = op["track_id"]
                elif op_kind == "append_measures":
                    self.measure_count += int(op["count"])
            self.history.append([dict(n) for n in self.notes])
            self.notes = working
            self.rev_counter += 1
            self.revision = f"win_w8mcp:target:{self.rev_counter}:1"
            return {
                "ok": True,
                "data": {
                    "status": "applied",
                    "revision": self.revision,
                    "created_note_ids": created_ids,
                },
            }
        if kind == "validate":
            return {
                "ok": True,
                "data": {
                    "revision": self.revision,
                    "issue_count": 0,
                    "issues": [],
                    "valid_for_export": True,
                },
            }
        return {"ok": False, "error": {"code": "UNKNOWN_TOOL", "message": kind}}


class W8McpAdapterTests(unittest.TestCase):
    def test_loopback_url_validation_rejects_external_and_unsafe_urls(self) -> None:
        self.assertEqual(validate_loopback_workbench_url("http://127.0.0.1:41745/"), "http://127.0.0.1:41745")
        self.assertEqual(validate_loopback_workbench_url("http://localhost:41735"), "http://localhost:41735")
        self.assertEqual(validate_loopback_workbench_url("http://[::1]:41745"), "http://[::1]:41745")

        bad_urls = [
            "",
            "https://127.0.0.1:41745",
            "http://example.com:41745",
            "http://192.168.1.50:41745",
            "http://user:pass@127.0.0.1:41745",
            "http://127.0.0.1:41745/api",
            "http://127.0.0.1:41745?token=abc",
        ]
        for bad in bad_urls:
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    validate_loopback_workbench_url(bad)

        stdout_buf = StringIO()
        stderr_buf = StringIO()
        with contextlib.redirect_stdout(stdout_buf), contextlib.redirect_stderr(stderr_buf):
            code = cli_main(["--workbench-url", "https://example.com"])
        self.assertEqual(code, 2)
        self.assertEqual(stdout_buf.getvalue(), "")
        self.assertIn("Invalid --workbench-url", stderr_buf.getvalue())

    def test_in_memory_token_not_leaked_and_proxy_env_ignored(self) -> None:
        async def _run() -> None:
            manager = AgentBridgeManager(clock=time.monotonic)
            app = create_app(agent_bridge=manager)
            transport = httpx.ASGITransport(app=app)
            client = LoopbackAgentClient("http://127.0.0.1:41745", transport=transport)

            # Must refuse before connect
            before = await client.invoke_tool("get_context", {})
            self.assertFalse(before["ok"])
            self.assertEqual(before["error"]["code"], "NOT_CONNECTED")

            opened_code, opened = manager.open_window_session(
                window_id="win_sec",
                slot_label="target",
                editable=True,
                allow_source_read=False,
                collab_revision="win_sec:target:0:1",
                auth_epoch=1,
            )
            self.assertEqual(opened_code, 200)
            pair_code = opened["data"]["pair_code"]

            old_http_proxy = os.environ.get("HTTP_PROXY")
            old_https_proxy = os.environ.get("HTTPS_PROXY")
            os.environ["HTTP_PROXY"] = "http://127.0.0.1:9"
            os.environ["HTTPS_PROXY"] = "http://127.0.0.1:9"
            try:
                res = await client.connect(pair_code)
            finally:
                if old_http_proxy is None:
                    os.environ.pop("HTTP_PROXY", None)
                else:
                    os.environ["HTTP_PROXY"] = old_http_proxy
                if old_https_proxy is None:
                    os.environ.pop("HTTPS_PROXY", None)
                else:
                    os.environ["HTTPS_PROXY"] = old_https_proxy

            self.assertTrue(res["ok"])
            self.assertTrue(res["data"]["connected"])
            self.assertNotIn("agent_token", res["data"])
            self.assertNotIn("agent_token", json.dumps(res))
            self.assertTrue(client.is_connected)

            # Force disconnect at server -> next 401 drops in-memory credential cleanly
            manager.close_window_session(opened["data"]["window_token"], reason="closed")
            after_close = await client.invoke_tool("get_context", {})
            self.assertFalse(after_close["ok"])
            self.assertEqual(after_close["error"]["code"], "SESSION_CLOSED")
            self.assertFalse(client.is_connected)

            after_cleared = await client.invoke_tool("get_context", {})
            self.assertEqual(after_cleared["error"]["code"], "NOT_CONNECTED")

            # Verify logging configuration attaches only to stderr (never stdout)
            configure_stderr_logging()
            for handler in __import__("logging").getLogger().handlers:
                stream = getattr(handler, "stream", None)
                self.assertIs(stream, sys.stderr)

        asyncio.run(_run())

    def test_real_stdio_mcp_subprocess_offline_roundtrip(self) -> None:
        manager = AgentBridgeManager(clock=time.monotonic)
        app = create_app(agent_bridge=manager)
        port = _find_free_loopback_port()
        config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
        server = uvicorn.Server(config)
        srv_thread = threading.Thread(target=server.run, name="w8mcp-uvicorn", daemon=True)
        srv_thread.start()

        base_url = f"http://127.0.0.1:{port}"
        deadline = time.monotonic() + 10.0
        while time.monotonic() < deadline:
            try:
                r = httpx.get(f"{base_url}/api/v1/health", trust_env=False, timeout=0.5)
                if r.status_code == 200:
                    break
            except Exception:
                time.sleep(0.05)
        else:
            server.should_exit = True
            self.fail("Loopback test server did not start cleanly.")

        driver = _FakeWindowDriver(base_url)
        diag_dir = Path(__file__).resolve().parents[1] / "verification" / "web-w8-c"
        diag_dir.mkdir(parents=True, exist_ok=True)
        stderr_path = diag_dir / "test_w8_mcp_stderr.log"

        async def _drive_mcp() -> None:
            driver.start()
            assert driver.pair_code is not None
            # Explicitly break internet/proxy env vars to guarantee pure offline loopback operation
            child_env = {
                **os.environ,
                "HTTP_PROXY": "http://127.0.0.1:9",
                "HTTPS_PROXY": "http://127.0.0.1:9",
                "ALL_PROXY": "http://127.0.0.1:9",
                "NO_PROXY": "",
                "PYTHONUNBUFFERED": "1",
            }
            params = StdioServerParameters(
                command=sys.executable,
                args=["-B", "-m", "musicbox_agent_mcp", "--workbench-url", base_url],
                env=child_env,
            )
            with stderr_path.open("w", encoding="utf-8") as errlog:
                async with stdio_client(params, errlog=errlog) as (read_stream, write_stream):
                    async with ClientSession(read_stream, write_stream) as session:
                        init = await session.initialize()
                        self.assertEqual(init.server_info.name, "musicbox-workbench")

                        tools_res = await session.list_tools()
                        tool_names = [t.name for t in tools_res.tools]
                        self.assertEqual(
                            tool_names,
                            [
                                "musicbox_connect",
                                "musicbox_get_context",
                                "musicbox_get_overview",
                                "musicbox_inspect_score",
                                "musicbox_apply_batch",
                                "musicbox_validate",
                                "musicbox_arrange_preview",
                                "musicbox_request_status",
                            ],
                        )

                        resources_res = await session.list_resources()
                        resource_uris = {str(r.uri) for r in resources_res.resources}
                        self.assertIn("musicbox://guide/30-note-arranging", resource_uris)
                        self.assertIn("musicbox://profile/30-note", resource_uris)

                        prompts_res = await session.list_prompts()
                        prompt_names = {p.name for p in prompts_res.prompts}
                        self.assertEqual(
                            prompt_names,
                            {"arrange_from_piano", "reharmonize_section", "polish_and_fix"},
                        )

                        # 1. Pair using single-use code (token never returned in MCP output)
                        conn_res = await session.call_tool("musicbox_connect", {"pair_code": driver.pair_code})
                        conn_json = json.loads(conn_res.content[0].text)
                        self.assertTrue(conn_json["ok"])
                        self.assertTrue(conn_json["data"]["connected"])
                        self.assertNotIn("agent_token", json.dumps(conn_json))

                        # 2. Read context
                        ctx_res = await session.call_tool("musicbox_get_context", {})
                        ctx_json = json.loads(ctx_res.content[0].text)
                        self.assertTrue(ctx_json["ok"])
                        rev1 = ctx_json["data"]["revision"]
                        self.assertEqual(ctx_json["data"]["measure_count"], 8)

                        # 3. Inspect bars 5-8
                        insp_res = await session.call_tool(
                            "musicbox_inspect_score",
                            {"target": "working", "from_measure": 5, "to_measure": 8},
                        )
                        insp_json = json.loads(insp_res.content[0].text)
                        self.assertTrue(insp_json["ok"])
                        self.assertEqual([n["id"] for n in insp_json["data"]["notes"]], ["m5", "a5a", "a5b", "a6a"])

                        # 4. Batch 1: sparsify bars 5-8 accompaniment + test update/add/assign/append
                        batch1_res = await session.call_tool(
                            "musicbox_apply_batch",
                            {
                                "request_id": "req_w8mcp_batch1",
                                "expected_revision": rev1,
                                "reason": "缩减第5-8小节伴奏密度并保留主旋律",
                                "operations": [
                                    {"op": "delete_note", "note_id": "a5b"},
                                    {"op": "update_note", "note_id": "a5a", "changes": {"duration_q": "3/4"}},
                                    {"op": "assign_track", "note_id": "a6a", "track_id": "accompaniment"},
                                ],
                            },
                        )
                        batch1_json = json.loads(batch1_res.content[0].text)
                        self.assertTrue(batch1_json["ok"])
                        rev2 = batch1_json["data"]["revision"]
                        self.assertNotEqual(rev1, rev2)

                        # 5. request_status query works
                        status_res = await session.call_tool(
                            "musicbox_request_status", {"request_id": "req_w8mcp_batch1"}
                        )
                        status_json = json.loads(status_res.content[0].text)
                        self.assertTrue(status_json["ok"])
                        self.assertEqual(status_json["data"]["status"], "completed")

                        # 6. Validate updated revision
                        val_res = await session.call_tool("musicbox_validate", {"expected_revision": rev2})
                        val_json = json.loads(val_res.content[0].text)
                        self.assertTrue(val_json["ok"])
                        self.assertTrue(val_json["data"]["valid_for_export"])

                        # 7. Simulate workbench Pause + Undo -> new revision rev3, paused write rejected
                        rev3 = await asyncio.to_thread(driver.pause_and_undo_last)
                        paused_res = await session.call_tool(
                            "musicbox_apply_batch",
                            {
                                "request_id": "req_w8mcp_while_paused",
                                "expected_revision": rev2,
                                "reason": "暂停时尝试写入",
                                "operations": [{"op": "append_measures", "count": 1}],
                            },
                        )
                        paused_json = json.loads(paused_res.content[0].text)
                        self.assertFalse(paused_json["ok"])
                        self.assertEqual(paused_json["error"]["code"], "COLLAB_PAUSED")

                        # 8. Resume + inspect updated revision + apply Batch 2 cleanly on rev3
                        await asyncio.to_thread(driver.resume)
                        ctx2_res = await session.call_tool("musicbox_get_context", {})
                        rev_resumed = json.loads(ctx2_res.content[0].text)["data"]["revision"]
                        self.assertEqual(rev_resumed, rev3)

                        batch2_res = await session.call_tool(
                            "musicbox_apply_batch",
                            {
                                "request_id": "req_w8mcp_batch2",
                                "expected_revision": rev_resumed,
                                "reason": "恢复后重新清理第5-8小节伴奏",
                                "operations": [
                                    {"op": "delete_note", "note_id": "a5b"},
                                    {"op": "add_note", "midi": 64, "onset_q": "18", "duration_q": "1", "track_id": "accompaniment"},
                                ],
                            },
                        )
                        batch2_json = json.loads(batch2_res.content[0].text)
                        self.assertTrue(batch2_json["ok"])
                        self.assertEqual(len(batch2_json["data"]["created_note_ids"]), 1)

        try:
            asyncio.run(_drive_mcp())
        finally:
            driver.stop()
            server.should_exit = True
            srv_thread.join(timeout=3.0)

        stderr_text = stderr_path.read_text(encoding="utf-8", errors="replace")
        self.assertNotIn("agent_token", stderr_text)

    def test_w9_client_suspend_recovery_process_restart_and_server_instructions(self) -> None:
        from musicbox_agent_mcp.server import _SERVER_INSTRUCTIONS

        for kw in ("live_hints", "musicbox_validate", "REVISION_CONFLICT", "musicbox_request_status", "melody" if False else "主旋律"):
            self.assertIn(kw, _SERVER_INSTRUCTIONS)

        async def _run() -> None:
            now = [500.0]
            manager = AgentBridgeManager(clock=lambda: now[0], heartbeat_ttl_s=12.0, recovery_grace_s=60.0)
            app = create_app(agent_bridge=manager)
            client = LoopbackAgentClient("http://127.0.0.1:41745", transport=httpx.ASGITransport(app=app))

            _, opened = manager.open_window_session(
                window_id="win_mcp_rec",
                project_id="proj_1",
                slot_key="flowing:grp1",
                slot_label="流动版",
                editable=True,
                allow_source_read=False,
                collab_revision="rev1",
                auth_epoch=1,
            )
            wt = opened["data"]["window_token"]
            boot_id = opened["data"]["server_boot_id"]
            conn = await client.connect(opened["data"]["pair_code"])
            self.assertTrue(conn["ok"])
            self.assertTrue(client.is_connected)

            # 13s blackout -> client keeps credential during SESSION_SUSPENDED
            now[0] += 13.0
            susp_res = await client.invoke_tool("get_context", {})
            self.assertFalse(susp_res["ok"])
            self.assertEqual(susp_res["error"]["code"], "SESSION_SUSPENDED")
            self.assertTrue(client.is_connected, "Temporary suspend must not drop in-memory MCP token")
            self.assertEqual(client.last_reason_code, "SESSION_SUSPENDED")

            # Recover same window & project & slot -> adapter immediately invokes without re-pairing
            r_status, r_data = manager.resume_window_session(
                wt,
                window_id="win_mcp_rec",
                project_id="proj_1",
                authorized_slot_key="flowing:grp1",
                slot_label="流动版",
                editable=True,
                paused=False,
                auth_epoch=2,
                collab_revision="rev2",
                server_boot_id=boot_id,
            )
            self.assertEqual(r_status, 200)
            self.assertTrue(r_data["ok"])

            async def _answer() -> None:
                p_code, poll = await manager.poll_next_command(wt, timeout_ms=2000)
                self.assertEqual(p_code, 200)
                cmd = poll["data"]["commands"][0]
                manager.submit_window_result(
                    wt,
                    command_id=cmd["command_id"],
                    result_payload={"ok": True, "data": {"revision": "rev2"}},
                )

            ctx_res, _ = await asyncio.gather(client.invoke_tool("get_context", {}), _answer())
            self.assertTrue(ctx_res["ok"])
            self.assertEqual(ctx_res["data"]["revision"], "rev2")

            # Simulated process restart (new manager instance) -> 401 clears credential cleanly
            restarted_app = create_app(agent_bridge=AgentBridgeManager(clock=lambda: now[0]))
            client._transport = httpx.ASGITransport(app=restarted_app)
            after_restart = await client.invoke_tool("get_context", {})
            self.assertFalse(after_restart["ok"])
            self.assertFalse(client.is_connected)
            diag = client.get_diagnostics()
            self.assertGreaterEqual(len(diag["transitions"]), 2)
            self.assertNotIn("agent_token", json.dumps(diag))

        asyncio.run(_run())


if __name__ == "__main__":
    unittest.main()
