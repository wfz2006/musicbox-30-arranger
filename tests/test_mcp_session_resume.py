from __future__ import annotations

import asyncio
import json
import sys
from tempfile import TemporaryFile
import threading
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
import uvicorn
from mcp.client.session import ClientSession
from mcp.client.stdio import StdioServerParameters, stdio_client

from musicbox_agent_mcp.client import LoopbackAgentClient
from musicbox_agent_mcp.session import SessionCredentials
from musicbox_web.agent_bridge import AgentBridgeManager
from musicbox_web.app import create_app
from test_w8_mcp import _FakeWindowDriver, _find_free_loopback_port


def test_resume_verifies_the_backend_boot_before_using_a_cached_bearer():
    routes = []

    def respond(request):
        routes.append(request.url.path)
        assert "authorization" not in request.headers
        return httpx.Response(200, json={"ok": True, "data": {"server_boot_id": "new-boot"}})

    client = LoopbackAgentClient(transport=httpx.MockTransport(respond))
    client._store = SimpleNamespace(load=lambda: SessionCredentials("test-token", "test-window", "old-boot"))
    result = asyncio.run(client.invoke_tool("get_context", {}))
    assert result["error"]["code"] == "PROCESS_RESTARTED"
    assert not client.is_connected
    assert routes == ["/api/v1/agent/diagnostics"]


def test_temporary_workbench_outage_preserves_cached_resume():
    available = False

    def respond(request):
        if not available:
            raise httpx.ConnectError("Test workbench unavailable", request=request)
        if request.url.path == "/api/v1/agent/diagnostics":
            assert "authorization" not in request.headers
            return httpx.Response(200, json={"ok": True, "data": {"server_boot_id": "boot"}})
        assert request.headers["authorization"] == "Bearer test-token"
        return httpx.Response(200, json={"ok": True})

    async def exercise():
        nonlocal available
        client = LoopbackAgentClient(transport=httpx.MockTransport(respond))
        client._store = SimpleNamespace(load=lambda: SessionCredentials("test-token", "test-window", "boot"))
        unavailable = await client.invoke_tool("get_context", {})
        assert unavailable["error"]["code"] == "WORKBENCH_UNREACHABLE"
        available = True
        assert (await client.invoke_tool("get_context", {}))["ok"]

    asyncio.run(exercise())


@pytest.mark.skipif(sys.platform != "win32", reason="Windows sign-in credential store")
def test_replacement_stdio_process_reuses_the_active_window_authorization():
    from win32ctypes.pywin32 import pywintypes, win32cred

    manager = AgentBridgeManager()
    port = _find_free_loopback_port()
    base_url = f"http://127.0.0.1:{port}"
    profile = f"test-{uuid4().hex}"
    target = f"MusicBoxWorkbench:MCP:v1:{profile}:{base_url}"
    server = uvicorn.Server(
        uvicorn.Config(create_app(agent_bridge=manager), host="127.0.0.1", port=port, log_level="warning")
    )
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    driver = _FakeWindowDriver(base_url)

    async def exercise():
        params = StdioServerParameters(command=sys.executable, args=[
            "-B", "-m", "musicbox_agent_mcp", "--workbench-url", base_url, "--remember-session", profile
        ])
        with TemporaryFile(mode="w+", encoding="utf-8") as errlog:
            for step in ("pair", "replace", "paused", "closed"):
                if step == "paused":
                    await asyncio.to_thread(driver.pause_and_undo_last)
                if step == "closed":
                    await asyncio.to_thread(driver.stop)
                async with (
                    stdio_client(params, errlog=errlog) as (read, write),
                    ClientSession(read, write) as session,
                ):
                    await session.initialize()

                    async def call(name, **arguments):
                        result = await session.call_tool(f"musicbox_{name}", arguments)
                        return json.loads(result.content[0].text)

                    if step == "pair":
                        assert (await call("get_context"))["error"]["code"] == "NOT_CONNECTED"
                        paired = await call("connect", pair_code=driver.pair_code)
                        assert paired["ok"] and "agent_token" not in paired["data"]
                        entry = win32cred.CredRead(target, win32cred.CRED_TYPE_GENERIC)
                        assert entry["Persist"] == win32cred.CRED_PERSIST_SESSION

                    context = await call("get_context")
                    if step == "closed":
                        assert context["error"]["code"] == "SESSION_CLOSED"
                        continue
                    assert context["ok"]
                    assert context["data"]["paused"] == (step == "paused")
                    if step in {"replace", "paused"}:
                        result = await call(
                            "apply_batch", request_id=f"resume-{step}",
                            expected_revision=context["data"]["revision"],
                            reason="验证同一窗口的写入授权",
                            operations=[{"op": "append_measures", "count": 1}],
                        )
                        if step == "paused":
                            assert result["error"]["code"] == "COLLAB_PAUSED"
                        else:
                            assert result["ok"]
        assert manager.get_diagnostics()["data"]["state"] == "idle"

    try:
        with httpx.Client(base_url=base_url, trust_env=False, timeout=0.5) as http:
            for _ in range(100):
                if server.started:
                    assert http.get("/api/v1/health").is_success
                    break
                threading.Event().wait(0.05)
            else:
                pytest.fail("Loopback test server did not start")
        driver.start()
        asyncio.run(exercise())
    finally:
        if not driver.stop_event.is_set():
            driver.stop()
        server.should_exit = True
        thread.join(timeout=5)
        try:
            win32cred.CredDelete(target, win32cred.CRED_TYPE_GENERIC)
        except pywintypes.error as exc:
            if exc.winerror != 1168:
                raise
