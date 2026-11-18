"""Loopback HTTP client connecting the MCP stdio adapter to the local workbench bridge."""
from __future__ import annotations

from datetime import datetime, timezone
import logging
import os
from typing import Any
from urllib.parse import urlsplit, urlunsplit

import httpx

_LOGGER = logging.getLogger("musicbox_agent_mcp.client")

DEFAULT_WORKBENCH_URL = "http://127.0.0.1:41745"
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})


def validate_loopback_workbench_url(raw_url: str) -> str:
    """Normalize and enforce a strict local HTTP loopback URL (no proxies, auth, or remote hosts)."""
    candidate = str(raw_url or "").strip()
    if not candidate:
        raise ValueError("Workbench URL must not be empty.")
    try:
        parts = urlsplit(candidate)
    except ValueError as exc:
        raise ValueError(f"Malformed workbench URL {raw_url!r}: {exc}") from exc

    scheme = (parts.scheme or "").lower()
    if scheme != "http":
        raise ValueError(
            f"Workbench URL must use loopback http:// (got scheme {parts.scheme!r} in {raw_url!r})."
        )
    if parts.username or parts.password:
        raise ValueError("Workbench URL must not contain userinfo credentials.")
    if parts.query or parts.fragment:
        raise ValueError("Workbench URL must not contain query parameters or fragments.")
    if parts.path not in ("", "/"):
        raise ValueError(
            f"Workbench URL must be a bare base URL like http://127.0.0.1:41745 (got path {parts.path!r})."
        )

    host = (parts.hostname or "").lower()
    if host not in _LOOPBACK_HOSTS:
        raise ValueError(
            f"Refusing non-loopback workbench host {host!r}; only 127.0.0.1, localhost, or [::1] are permitted."
        )

    try:
        port = parts.port
    except ValueError as exc:
        raise ValueError(f"Malformed port in workbench URL {raw_url!r}: {exc}") from exc
    if port is not None and not (1 <= port <= 65535):
        raise ValueError(f"Invalid port {port} in workbench URL {raw_url!r}.")

    netloc_host = f"[{host}]" if host == "::1" else host
    netloc = f"{netloc_host}:{port}" if port is not None else netloc_host
    return urlunsplit(("http", netloc, "", "", ""))


def resolve_workbench_url(explicit_url: str | None = None) -> str:
    """Resolve and validate the target workbench URL from CLI flag or environment variable."""
    raw = explicit_url if explicit_url is not None else os.environ.get("MUSICBOX_WORKBENCH_URL", DEFAULT_WORKBENCH_URL)
    return validate_loopback_workbench_url(raw)


def _bridge_error(code: str, message: str) -> dict[str, Any]:
    return {
        "api_version": 1,
        "ok": False,
        "error": {
            "code": code,
            "message": message,
        },
    }


def _strip_sensitive_connect_fields(payload: dict[str, Any]) -> dict[str, Any]:
    """Never echo agent_token back to LLM/MCP conversation history."""
    if not isinstance(payload, dict) or not payload.get("ok"):
        return payload
    data = payload.get("data")
    if not isinstance(data, dict):
        return payload
    sanitized_data = {k: v for k, v in data.items() if k != "agent_token"}
    sanitized_data["connected"] = True
    return {
        **payload,
        "data": sanitized_data,
    }


class LoopbackAgentClient:
    """In-memory credentialed client bound strictly to one local workbench loopback URL."""

    def __init__(
        self,
        workbench_url: str = DEFAULT_WORKBENCH_URL,
        *,
        timeout_s: float = 20.0,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.base_url = validate_loopback_workbench_url(workbench_url)
        self._timeout_s = float(timeout_s)
        self._transport = transport
        # Token lives exclusively in this adapter instance's process memory; never persisted or echoed.
        self._agent_token: str | None = None
        self._window_id: str | None = None
        self._server_boot_id: str | None = None
        self._last_reason_code: str | None = None
        self._last_reason_message: str | None = None
        self._transitions: list[dict[str, Any]] = []

    @property
    def is_connected(self) -> bool:
        return self._agent_token is not None

    @property
    def window_id(self) -> str | None:
        return self._window_id

    @property
    def last_reason_code(self) -> str | None:
        return self._last_reason_code

    def _record_transition(self, reason_code: str, state: str, message: str) -> None:
        self._last_reason_code = reason_code
        self._last_reason_message = message
        entry = {
            "ts_utc": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "reason_code": reason_code,
            "state": state,
            "window_id": self._window_id or "",
            "message": message,
        }
        self._transitions.append(entry)
        if len(self._transitions) > 50:
            self._transitions = self._transitions[-50:]
        _LOGGER.info(
            "mcp_client transition code=%s state=%s win=%s msg=%s",
            reason_code,
            state,
            self._window_id or "-",
            message,
        )

    def get_diagnostics(self) -> dict[str, Any]:
        return {
            "connected": self.is_connected,
            "window_id": self._window_id,
            "last_reason_code": self._last_reason_code,
            "last_reason_message": self._last_reason_message,
            "transitions": list(self._transitions),
        }

    def clear_session(self, reason_code: str = "SESSION_CLEARED", message: str = "已清除本地会话凭据。") -> None:
        self._agent_token = None
        self._window_id = None
        self._server_boot_id = None
        self._record_transition(reason_code, "disconnected", message)

    def _new_http_client(self) -> httpx.AsyncClient:
        # trust_env=False ensures proxy environment variables cannot intercept local loopback traffic.
        return httpx.AsyncClient(
            base_url=self.base_url,
            timeout=httpx.Timeout(self._timeout_s, connect=5.0),
            trust_env=False,
            headers={"Accept": "application/json"},
            transport=self._transport,
        )

    async def connect(self, pair_code: str) -> dict[str, Any]:
        cleaned_code = str(pair_code or "").strip()
        if not cleaned_code:
            return _bridge_error("PAIR_CODE_INVALID", "配对码不能为空，请向工作台获取当前一次性配对码。")

        try:
            async with self._new_http_client() as client:
                resp = await client.post("/api/v1/agent/connect", json={"pair_code": cleaned_code})
        except httpx.TimeoutException:
            return _bridge_error(
                "WORKBENCH_TIMEOUT",
                f"连接工作台 {self.base_url} 超时，请确认三十音八音盒工作台正在运行。",
            )
        except httpx.HTTPError as exc:
            return _bridge_error(
                "WORKBENCH_UNREACHABLE",
                f"无法连接到本地工作台 {self.base_url}：{exc}。请确认工作台窗口已打开并已启用「开启 AI 配对」。",
            )

        payload = self._decode_json_response(resp)
        if not payload.get("ok"):
            return payload

        data = payload.get("data")
        token = data.get("agent_token") if isinstance(data, dict) else None
        if not isinstance(token, str) or not token.strip():
            return _bridge_error("INVALID_BRIDGE_RESPONSE", "工作台未返回有效的会话凭据。")

        self._agent_token = token.strip()
        win_id = data.get("window_id") if isinstance(data, dict) else None
        self._window_id = str(win_id) if isinstance(win_id, str) and win_id else None
        boot_id = data.get("server_boot_id") if isinstance(data, dict) else None
        self._server_boot_id = str(boot_id) if isinstance(boot_id, str) and boot_id else None
        self._record_transition("AGENT_PAIRED", "connected", "单次配对成功，已在内存中建立本机工作台连接。")
        return _strip_sensitive_connect_fields(payload)

    async def invoke_tool(self, tool_name: str, body: dict[str, Any]) -> dict[str, Any]:
        if not self._agent_token:
            return _bridge_error(
                "NOT_CONNECTED",
                "尚未连接工作台窗口。请先让用户在工作台点击「开启 AI 配对」并提供配对码，然后调用 musicbox_connect。",
            )

        headers = {"Authorization": f"Bearer {self._agent_token}"}
        try:
            async with self._new_http_client() as client:
                resp = await client.post(f"/api/v1/agent/tools/{tool_name}", json=body, headers=headers)
        except httpx.TimeoutException:
            self._record_transition("TRANSIENT_COMM_DROP", "connected", f"调用 {tool_name} 请求超时。")
            return _bridge_error(
                "WORKBENCH_TIMEOUT",
                f"请求工作台工具 {tool_name} 超时，可稍后用 musicbox_request_status 检查或确认工作台是否仍在运行。",
            )
        except httpx.HTTPError as exc:
            self._record_transition("WORKBENCH_UNREACHABLE", "disconnected_transient", f"无法访问本地工作台: {exc}")
            return _bridge_error(
                "WORKBENCH_UNREACHABLE",
                f"访问本地工作台 {self.base_url} 失败：{exc}",
            )

        payload = self._decode_json_response(resp)
        err_obj = payload.get("error") if isinstance(payload.get("error"), dict) else {}
        err_code = str(err_obj.get("code") or "")
        if resp.status_code == 409 and err_code == "SESSION_SUSPENDED":
            self._record_transition(
                "SESSION_SUSPENDED",
                "suspended",
                "工作台窗口短暂休眠或通信中断（已暂停写入，有限恢复期内保留凭据等待恢复）。",
            )
            return payload

        if resp.status_code == 401:
            remote_boot = err_obj.get("server_boot_id")
            raw_reason = str(err_obj.get("reason_code") or err_code or "SESSION_CLOSED")
            if isinstance(remote_boot, str) and remote_boot and self._server_boot_id and remote_boot != self._server_boot_id:
                raw_reason = "PROCESS_RESTARTED"
                err_obj = dict(err_obj)
                err_obj["code"] = "PROCESS_RESTARTED"
                err_obj["reason_code"] = "PROCESS_RESTARTED"
                err_obj["message"] = "工作台后台进程已重启，原会话凭据已失效；请向工作台获取新的单次配对码重连。"
                payload = {**payload, "error": err_obj}
            # Drop stale in-memory token cleanly once session is permanently closed or restarted.
            self.clear_session(reason_code=raw_reason, message=str(err_obj.get("message") or "会话已断开。"))
        return payload

    @staticmethod
    def _decode_json_response(resp: httpx.Response) -> dict[str, Any]:
        try:
            parsed = resp.json()
        except ValueError:
            return _bridge_error(
                "INVALID_BRIDGE_RESPONSE",
                f"工作台返回非 JSON 响应（HTTP {resp.status_code}）。",
            )
        if not isinstance(parsed, dict):
            return _bridge_error(
                "INVALID_BRIDGE_RESPONSE",
                f"工作台响应格式异常（HTTP {resp.status_code}）。",
            )
        return parsed
