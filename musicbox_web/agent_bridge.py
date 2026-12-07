"""Loopback-only HTTP collaboration bridge between external local AI agents and active workbench window."""
from __future__ import annotations

import asyncio
from collections import OrderedDict, deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
import hashlib
import hmac
import ipaddress
import json
import logging
import secrets
import threading
import time
from typing import Any, Callable
from urllib.parse import urlsplit

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

API_VERSION = 1
DEFAULT_PAIR_TTL_S = 180.0
DEFAULT_HEARTBEAT_TTL_S = 12.0
DEFAULT_RECOVERY_GRACE_S = 180.0
DEFAULT_COMMAND_TTL_S = 15.0
MIN_COMMIT_LEASE_REMAINING_S = 0.25
MAX_COMMIT_LEASE_TTL_S = 2.0
LEASE_RECEIPT_GRACE_S = 12.0
MAX_QUEUE_DEPTH = 16
MAX_REQUEST_RECORDS = 256
MAX_DIAGNOSTIC_EVENTS = 200
MAX_CONNECT_FAILURES = 5
CONNECT_RATE_WINDOW_S = 60.0
CONNECT_RATE_MAX_FAILURES = 8
MAX_BATCH_OPS = 128
MAX_INSPECT_SPAN = 16
MAX_INSPECT_PAGE_NOTES = 256

_LOGGER = logging.getLogger("musicbox_web.agent_bridge")

_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
_FORBIDDEN_RESULT_KEYS = frozenset({"__proto__", "constructor", "prototype", "source_path", "file_path"})


def _is_loopback_ip(raw_ip: str | None) -> bool:
    if not raw_ip:
        return False
    cleaned = raw_ip.split("%", 1)[0].strip()
    if not cleaned:
        return False
    try:
        ip = ipaddress.ip_address(cleaned)
        if ip.is_loopback:
            return True
        if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
            return ip.ipv4_mapped.is_loopback
        return False
    except ValueError:
        return cleaned.lower() == "localhost"


def _parse_host_header(raw_host: str | None) -> tuple[str, int | None] | None:
    if not raw_host:
        return None
    val = raw_host.strip()
    if not val or "/" in val or "@" in val:
        return None
    if val.startswith("["):
        end_bracket = val.find("]")
        if end_bracket == -1:
            return None
        host = val[1:end_bracket].lower()
        rest = val[end_bracket + 1 :]
        if rest:
            if not rest.startswith(":") or not rest[1:].isdigit():
                return None
            port = int(rest[1:])
        else:
            port = None
    else:
        if ":" in val:
            host_part, port_part = val.rsplit(":", 1)
            if not port_part.isdigit():
                return None
            host = host_part.lower()
            port = int(port_part)
        else:
            host = val.lower()
            port = None
    if host not in _LOOPBACK_HOSTS:
        return None
    if port is not None and not (1 <= port <= 65535):
        return None
    return host, port


def _validate_loopback_and_origin(request: Request) -> JSONResponse | None:
    client_host = request.client.host if request.client else None
    if not _is_loopback_ip(client_host):
        return _err_response(
            403,
            "FORBIDDEN_CLIENT",
            f"Only local loopback clients may access agent collaboration endpoints (got {client_host!r}).",
        )

    parsed_host = _parse_host_header(request.headers.get("host"))
    if parsed_host is None:
        return _err_response(
            403,
            "FORBIDDEN_HOST",
            "Rejected non-loopback or malformed Host header.",
        )

    origin = request.headers.get("origin")
    if origin is not None:
        if origin.strip().lower() == "null":
            return _err_response(403, "FORBIDDEN_ORIGIN", "Rejected null Origin header.")
        try:
            parts = urlsplit(origin.strip())
        except ValueError:
            return _err_response(403, "FORBIDDEN_ORIGIN", "Malformed Origin header.")
        origin_host = (parts.hostname or "").lower()
        try:
            origin_port = parts.port
        except ValueError:
            return _err_response(403, "FORBIDDEN_ORIGIN", "Malformed Origin port.")
        if (
            parts.scheme != "http"
            or origin_host not in _LOOPBACK_HOSTS
            or origin_host != parsed_host[0]
            or (origin_port or 80) != (parsed_host[1] or 80)
        ):
            return _err_response(
                403,
                "FORBIDDEN_ORIGIN",
                f"Rejected cross-origin request from {origin!r}.",
            )

    sec_fetch_site = (request.headers.get("sec-fetch-site") or "").strip().lower()
    if sec_fetch_site and sec_fetch_site not in {"same-origin", "none"}:
        return _err_response(
            403,
            "FORBIDDEN_ORIGIN",
            f"Rejected request with Sec-Fetch-Site={sec_fetch_site!r}.",
        )
    return None


def _ok_payload(data: dict[str, Any]) -> dict[str, Any]:
    return {
        "api_version": API_VERSION,
        "ok": True,
        "data": data,
    }


def _err_payload(
    code: str,
    message: str,
    *,
    op_index: int | None = None,
    revision: str | None = None,
) -> dict[str, Any]:
    err: dict[str, Any] = {
        "code": code,
        "message": message,
    }
    if op_index is not None:
        err["op_index"] = op_index
    if revision is not None:
        err["revision"] = revision
    return {
        "api_version": API_VERSION,
        "ok": False,
        "error": err,
    }


def _err_response(
    status_code: int,
    code: str,
    message: str,
    *,
    op_index: int | None = None,
    revision: str | None = None,
) -> JSONResponse:
    return JSONResponse(
        status_code=status_code,
        content=_err_payload(code, message, op_index=op_index, revision=revision),
        headers={"Cache-Control": "no-store"},
    )


def _ok_response(data: dict[str, Any], status_code: int = 200) -> JSONResponse:
    return JSONResponse(
        status_code=status_code,
        content=_ok_payload(data),
        headers={"Cache-Control": "no-store"},
    )


def _sanitize_plain(value: Any) -> Any:
    if isinstance(value, dict):
        return {
            str(k): _sanitize_plain(v)
            for k, v in value.items()
            if str(k) not in _FORBIDDEN_RESULT_KEYS
        }
    if isinstance(value, list):
        return [_sanitize_plain(item) for item in value]
    return value


def _mint_pair_code() -> str:
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    chars = [secrets.choice(alphabet) for _ in range(10)]
    return f"{''.join(chars[:5])}-{''.join(chars[5:])}"


@dataclass
class PendingCommand:
    command_id: str
    kind: str
    auth_epoch: int
    allow_source_read: bool
    payload: dict[str, Any]
    created_at: float
    expires_at: float
    delivered: bool = False
    finished: bool = False
    request_id: str | None = None
    lease_token: str | None = None
    lease_auth_epoch: int | None = None
    lease_expected_revision: str | None = None
    lease_expires_at: float | None = None
    receipt_grace_until: float | None = None
    response_payload: dict[str, Any] | None = None
    done_event: asyncio.Event | None = None
    done_loop: asyncio.AbstractEventLoop | None = None

    def to_wire(self, now: float | None = None) -> dict[str, Any]:
        cur = self.created_at if now is None else now
        expires_in_ms = max(0, int((self.expires_at - cur) * 1000))
        command_ttl_ms = max(0, int((self.expires_at - self.created_at) * 1000))
        return {
            "command_id": self.command_id,
            "kind": self.kind,
            "auth_epoch": self.auth_epoch,
            "allow_source_read": self.allow_source_read,
            "expires_at": self.expires_at,
            "expires_in_ms": expires_in_ms,
            "command_ttl_ms": command_ttl_ms,
            "payload": self.payload,
        }


@dataclass
class RequestRecord:
    request_id: str
    fingerprint: str
    command_id: str
    status: str  # "pending" | "completed" | "rejected" | "expired"
    receipt: dict[str, Any] | None = None
    done_event: asyncio.Event | None = None
    done_loop: asyncio.AbstractEventLoop | None = None


@dataclass
class AgentSession:
    window_id: str
    window_token: str
    pair_code: str | None
    pair_created_at: float
    pair_expires_at: float
    pair_failed_attempts: int = 0
    pair_used: bool = False
    agent_token: str | None = None
    connected_at: float | None = None
    project_id: str = ""
    slot_key: str = ""
    slot_label: str = "target"
    editable: bool = False
    allow_source_read: bool = False
    paused: bool = False
    auth_epoch: int = 1
    collab_revision: str = ""
    last_seen_at: float = 0.0
    active_polls: int = 0
    closed: bool = False
    suspended_at: float | None = None
    recovery_expires_at: float | None = None
    recovery_count: int = 0
    queue: list[PendingCommand] = field(default_factory=list)
    commands_by_id: dict[str, PendingCommand] = field(default_factory=dict)
    requests_by_id: OrderedDict[str, RequestRecord] = field(default_factory=OrderedDict)
    poll_waiters: list[tuple[asyncio.AbstractEventLoop, asyncio.Event]] = field(default_factory=list)


def _utc_iso_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _token_digest(token: str | None) -> str | None:
    if not token:
        return None
    return hashlib.sha256(token.encode("utf-8")).hexdigest()[:16]


def _session_state_label(sess: AgentSession) -> str:
    if sess.closed:
        return "closed"
    if sess.suspended_at is not None:
        return "suspended"
    if sess.paused:
        return "paused"
    if sess.agent_token is not None:
        return "connected"
    return "pairing"


def _signal_event(loop: asyncio.AbstractEventLoop | None, evt: asyncio.Event | None) -> None:
    if loop is None or evt is None or loop.is_closed():
        return
    try:
        running = asyncio.get_running_loop()
    except RuntimeError:
        running = None
    if running is loop:
        evt.set()
    else:
        loop.call_soon_threadsafe(evt.set)


class AgentBridgeManager:
    """Thread-safe / asyncio-safe single-window loopback collaboration coordinator."""

    def __init__(
        self,
        *,
        clock: Callable[[], float] | None = None,
        pair_ttl_s: float = DEFAULT_PAIR_TTL_S,
        heartbeat_ttl_s: float = DEFAULT_HEARTBEAT_TTL_S,
        recovery_grace_s: float = DEFAULT_RECOVERY_GRACE_S,
        command_ttl_s: float = DEFAULT_COMMAND_TTL_S,
    ) -> None:
        self._clock = clock or time.monotonic
        self._pair_ttl_s = pair_ttl_s
        self._heartbeat_ttl_s = heartbeat_ttl_s
        self._recovery_grace_s = max(0.0, float(recovery_grace_s))
        self._command_ttl_s = command_ttl_s
        self._boot_id = secrets.token_hex(8)
        self._started_at = self._clock()
        self._lock = threading.RLock()
        self._session: AgentSession | None = None
        self._suspended: AgentSession | None = None
        self._last_termination: dict[str, Any] | None = None
        self._diag_seq = 0
        self._diagnostics: deque[dict[str, Any]] = deque(maxlen=MAX_DIAGNOSTIC_EVENTS)
        self._connect_failure_timestamps: list[float] = []

    @property
    def boot_id(self) -> str:
        return self._boot_id

    def _record_diag_locked(
        self,
        *,
        now: float,
        reason_code: str,
        from_state: str,
        to_state: str,
        message: str,
        sess: AgentSession | None = None,
    ) -> dict[str, Any]:
        self._diag_seq += 1
        entry = {
            "seq": self._diag_seq,
            "ts_utc": _utc_iso_now(),
            "elapsed_s": round(max(0.0, now - self._started_at), 3),
            "reason_code": reason_code,
            "from_state": from_state,
            "to_state": to_state,
            "window_id": sess.window_id if sess else "",
            "project_id": sess.project_id if sess else "",
            "slot_key": sess.slot_key if sess else "",
            "auth_epoch": sess.auth_epoch if sess else 0,
            "message": message,
        }
        self._diagnostics.append(entry)
        _LOGGER.info(
            "agent_bridge transition seq=%s code=%s %s->%s win=%s proj=%s slot=%s epoch=%s msg=%s",
            entry["seq"],
            reason_code,
            from_state,
            to_state,
            entry["window_id"] or "-",
            entry["project_id"] or "-",
            entry["slot_key"] or "-",
            entry["auth_epoch"],
            message,
        )
        return entry

    def _record_termination_locked(
        self,
        sess: AgentSession,
        *,
        now: float,
        reason_code: str,
        message: str,
    ) -> None:
        self._last_termination = {
            "ts_utc": _utc_iso_now(),
            "reason_code": reason_code,
            "message": message,
            "window_id": sess.window_id,
            "project_id": sess.project_id,
            "slot_key": sess.slot_key,
            "window_digest": _token_digest(sess.window_token),
            "agent_digest": _token_digest(sess.agent_token),
            "server_boot_id": self._boot_id,
        }

    def _expire_suspended_if_needed_locked(self, now: float) -> AgentSession | None:
        susp = self._suspended
        if susp is None:
            return None
        if susp.closed:
            self._suspended = None
            return None
        deadline = susp.recovery_expires_at if susp.recovery_expires_at is not None else 0.0
        if now > deadline:
            self._record_termination_locked(
                susp,
                now=now,
                reason_code="RECOVERY_GRACE_EXPIRED",
                message="超过恢复窗口期（工作台通信长期中断），原 AI 协作连接已超时回收。",
            )
            self._terminate_session_locked(
                susp,
                code="SESSION_CLOSED",
                message="超过恢复窗口期，原 AI 协作会话已超时回收。",
            )
            self._record_diag_locked(
                now=now,
                reason_code="RECOVERY_GRACE_EXPIRED",
                from_state="suspended",
                to_state="closed",
                message="恢复窗口期已到期，会话彻底回收。",
                sess=susp,
            )
            self._suspended = None
            return None
        self._expire_stale_commands_locked(susp, now)
        return susp

    def _wake_pollers(self, sess: AgentSession) -> None:
        waiters = list(sess.poll_waiters)
        sess.poll_waiters.clear()
        for loop, evt in waiters:
            _signal_event(loop, evt)

    def _finish_command_locked(
        self,
        sess: AgentSession,
        cmd: PendingCommand,
        payload: dict[str, Any],
        req_status: str,
    ) -> None:
        if cmd.finished:
            return
        cmd.finished = True
        cmd.response_payload = payload
        if cmd in sess.queue:
            sess.queue.remove(cmd)
        _signal_event(cmd.done_loop, cmd.done_event)

        if cmd.request_id and cmd.request_id in sess.requests_by_id:
            rec = sess.requests_by_id[cmd.request_id]
            rec.status = req_status
            rec.receipt = payload
            _signal_event(rec.done_loop, rec.done_event)

    def _expire_stale_commands_locked(self, sess: AgentSession, now: float) -> None:
        for cmd in list(sess.commands_by_id.values()):
            if cmd.finished:
                continue
            if cmd.lease_token is not None:
                grace_deadline = cmd.receipt_grace_until if cmd.receipt_grace_until is not None else cmd.expires_at
                if now >= grace_deadline:
                    err_body = _err_payload(
                        "RECEIPT_UNCONFIRMED",
                        "已授权写入命令未收到窗口回执，状态尚未确认，请调用 musicbox_get_context 核对最新谱面。",
                    )
                    self._finish_command_locked(sess, cmd, err_body, "rejected")
                continue
            if now >= cmd.expires_at:
                err_body = _err_payload(
                    "COMMAND_EXPIRED",
                    "工作台窗口未在有效期内授权并执行该命令，命令已过期失效。",
                )
                self._finish_command_locked(sess, cmd, err_body, "expired")

    def _evict_dead_session_if_needed_locked(self, now: float) -> AgentSession | None:
        self._expire_suspended_if_needed_locked(now)
        sess = self._session
        if sess is None:
            return None
        if sess.closed:
            self._session = None
            return None
        if sess.active_polls == 0 and (now - sess.last_seen_at) > self._heartbeat_ttl_s:
            if self._recovery_grace_s > 0.0:
                dead_at = sess.last_seen_at + self._heartbeat_ttl_s
                grace_deadline = dead_at + self._recovery_grace_s
                if now > grace_deadline:
                    self._record_termination_locked(
                        sess,
                        now=now,
                        reason_code="RECOVERY_GRACE_EXPIRED",
                        message="超过恢复窗口期（工作台通信长期中断），原 AI 协作连接已超时回收。",
                    )
                    self._terminate_session_locked(
                        sess,
                        code="SESSION_CLOSED",
                        message="超过恢复窗口期，原 AI 协作会话已超时回收。",
                    )
                    self._record_diag_locked(
                        now=now,
                        reason_code="RECOVERY_GRACE_EXPIRED",
                        from_state=_session_state_label(sess),
                        to_state="closed",
                        message="通信中断已超过心跳宽限与恢复窗口总上限，会话直接回收。",
                        sess=sess,
                    )
                    self._session = None
                    return None
                prev_state = _session_state_label(sess)
                sess.suspended_at = dead_at
                sess.recovery_expires_at = grace_deadline
                sess.paused = True
                for cmd in list(sess.commands_by_id.values()):
                    if cmd.finished:
                        continue
                    if cmd.lease_token is not None and cmd.kind == "apply_batch":
                        continue
                    self._finish_command_locked(
                        sess,
                        cmd,
                        _err_payload(
                            "WINDOW_OFFLINE",
                            "工作台窗口通信中断，已暂停写入并进入有限恢复期。",
                        ),
                        "rejected",
                    )
                self._wake_pollers(sess)
                self._record_diag_locked(
                    now=now,
                    reason_code="HEARTBEAT_TIMEOUT_SUSPECTED_SUSPEND",
                    from_state=prev_state,
                    to_state="suspended",
                    message=(
                        f"无活跃轮询且超过 {int(self._heartbeat_ttl_s)}s 未收到窗口通信，"
                        f"已暂停写入并保留 {int(self._recovery_grace_s)}s 恢复期。"
                    ),
                    sess=sess,
                )
                self._suspended = sess
                self._session = None
                return None

            self._record_termination_locked(
                sess,
                now=now,
                reason_code="HEARTBEAT_TIMEOUT_EVICTED",
                message="工作台窗口心跳超时且未启用恢复期，原 AI 协作会话已失效。",
            )
            self._terminate_session_locked(
                sess,
                code="WINDOW_OFFLINE",
                message="工作台窗口心跳超时或已关闭，原 AI 协作会话已失效。",
            )
            self._record_diag_locked(
                now=now,
                reason_code="HEARTBEAT_TIMEOUT_EVICTED",
                from_state="connected",
                to_state="closed",
                message="心跳超时回收会话。",
                sess=sess,
            )
            self._session = None
            return None
        self._expire_stale_commands_locked(sess, now)
        return sess

    def _terminate_session_locked(self, sess: AgentSession, *, code: str, message: str) -> None:
        sess.closed = True
        sess.pair_code = None
        sess.agent_token = None
        for cmd in list(sess.commands_by_id.values()):
            if not cmd.finished:
                self._finish_command_locked(sess, cmd, _err_payload(code, message), "rejected")
        self._wake_pollers(sess)

    def open_window_session(
        self,
        *,
        window_id: str,
        slot_label: str,
        editable: bool,
        allow_source_read: bool,
        collab_revision: str,
        auth_epoch: int,
        project_id: str = "",
        slot_key: str = "",
    ) -> tuple[int, dict[str, Any]]:
        now = self._clock()
        with self._lock:
            existing = self._evict_dead_session_if_needed_locked(now)
            if existing is not None:
                return (
                    409,
                    _err_payload(
                        "WINDOW_ALREADY_ACTIVE",
                        "本服务实例已有一个激活中的 AI 协作窗口，一次最多只允许一个配对窗口。",
                    ),
                )
            if self._suspended is not None:
                replaced = self._suspended
                self._record_termination_locked(
                    replaced,
                    now=now,
                    reason_code="WINDOW_REPLACED_BY_NEW_OPEN",
                    message="工作台已开启新窗口或新配对会话，原待恢复连接已终止。",
                )
                self._terminate_session_locked(
                    replaced,
                    code="SESSION_CLOSED",
                    message="工作台已启用新的协作配对窗口，原会话已终止。",
                )
                self._record_diag_locked(
                    now=now,
                    reason_code="WINDOW_REPLACED_BY_NEW_OPEN",
                    from_state="suspended",
                    to_state="closed",
                    message="新窗口或新配对取代了原待恢复会话。",
                    sess=replaced,
                )
                self._suspended = None

            pair_code = _mint_pair_code()
            sess = AgentSession(
                window_id=window_id,
                window_token=secrets.token_urlsafe(32),
                pair_code=pair_code,
                pair_created_at=now,
                pair_expires_at=now + self._pair_ttl_s,
                project_id=project_id,
                slot_key=slot_key,
                slot_label=slot_label,
                editable=editable,
                allow_source_read=allow_source_read,
                paused=False,
                auth_epoch=max(1, int(auth_epoch)),
                collab_revision=collab_revision,
                last_seen_at=now,
            )
            self._session = sess
            self._record_diag_locked(
                now=now,
                reason_code="SESSION_OPENED",
                from_state="idle",
                to_state="pairing",
                message="窗口开启单次 AI 配对会话。",
                sess=sess,
            )
            return (
                200,
                _ok_payload(
                    {
                        "window_id": sess.window_id,
                        "window_token": sess.window_token,
                        "pair_code": pair_code,
                        "pair_expires_in_s": int(self._pair_ttl_s),
                        "recovery_grace_s": int(self._recovery_grace_s),
                        "auth_epoch": sess.auth_epoch,
                        "paused": sess.paused,
                        "allow_source_read": sess.allow_source_read,
                        "server_boot_id": self._boot_id,
                    }
                ),
            )

    def _require_window_locked(self, window_token: str | None) -> AgentSession | None:
        now = self._clock()
        sess = self._evict_dead_session_if_needed_locked(now)
        if sess is None or not window_token:
            return None
        if not hmac.compare_digest(sess.window_token, window_token):
            return None
        return sess

    def regenerate_pair_code(self, window_token: str | None) -> tuple[int, dict[str, Any]]:
        now = self._clock()
        with self._lock:
            sess = self._require_window_locked(window_token)
            if sess is None:
                return self._window_error_response_locked(window_token, now)
            if sess.agent_token is not None:
                return 409, _err_payload("ALREADY_CONNECTED", "已连接外部 agent；如需重配请先断开当前会话。")
            pair_code = _mint_pair_code()
            sess.pair_code = pair_code
            sess.pair_created_at = now
            sess.pair_expires_at = now + self._pair_ttl_s
            sess.pair_failed_attempts = 0
            sess.pair_used = False
            sess.last_seen_at = now
            return (
                200,
                _ok_payload(
                    {
                        "pair_code": pair_code,
                        "pair_expires_in_s": int(self._pair_ttl_s),
                    }
                ),
            )

    def connect_with_pair_code(self, raw_pair_code: str) -> tuple[int, dict[str, Any]]:
        now = self._clock()
        candidate = raw_pair_code.strip().upper()
        with self._lock:
            self._connect_failure_timestamps = [
                ts for ts in self._connect_failure_timestamps if (now - ts) < CONNECT_RATE_WINDOW_S
            ]
            if len(self._connect_failure_timestamps) >= CONNECT_RATE_MAX_FAILURES:
                return (
                    429,
                    _err_payload("RATE_LIMITED", "配对失败次数过多，请稍后并在工作台刷新配对码后再试。"),
                )

            sess = self._evict_dead_session_if_needed_locked(now)
            if sess is None:
                self._connect_failure_timestamps.append(now)
                return 401, _err_payload("SESSION_NOT_OPEN", "工作台尚未开启 AI 协作配对。")

            if sess.pair_used or sess.agent_token is not None:
                self._connect_failure_timestamps.append(now)
                return 401, _err_payload("PAIR_CODE_USED", "该配对码已使用或会话已被其他适配器连接。")

            if not sess.pair_code:
                self._connect_failure_timestamps.append(now)
                return 401, _err_payload("PAIR_CODE_INVALID", "当前没有有效的配对码，请在工作台重新生成。")

            if now > sess.pair_expires_at:
                sess.pair_code = None
                self._connect_failure_timestamps.append(now)
                return 401, _err_payload("PAIR_CODE_EXPIRED", "配对码已过期，请在工作台重新生成。")

            if not candidate or not hmac.compare_digest(sess.pair_code, candidate):
                sess.pair_failed_attempts += 1
                self._connect_failure_timestamps.append(now)
                if sess.pair_failed_attempts >= MAX_CONNECT_FAILURES:
                    sess.pair_code = None
                    return (
                        429,
                        _err_payload("PAIR_CODE_LOCKED", "配对码连续错误过多已作废，请在工作台刷新配对码。"),
                    )
                return 401, _err_payload("PAIR_CODE_INVALID", "配对码不正确。")

            # Single-use burn and distinct adapter credential issuance
            sess.pair_code = None
            sess.pair_used = True
            sess.agent_token = secrets.token_urlsafe(32)
            sess.connected_at = now
            self._record_diag_locked(
                now=now,
                reason_code="AGENT_PAIRED",
                from_state="pairing",
                to_state="paused" if sess.paused else "connected",
                message="外部本机 AI 客户端完成单次配对连接。",
                sess=sess,
            )
            self._wake_pollers(sess)
            return (
                200,
                _ok_payload(
                    {
                        "agent_token": sess.agent_token,
                        "window_id": sess.window_id,
                        "slot_label": sess.slot_label,
                        "editable": sess.editable,
                        "allow_source_read": sess.allow_source_read,
                        "paused": sess.paused,
                        "auth_epoch": sess.auth_epoch,
                        "collab_revision": sess.collab_revision,
                        "server_boot_id": self._boot_id,
                        "capabilities": [
                            "musicbox_get_context",
                            "musicbox_inspect_score",
                            "musicbox_apply_batch",
                            "musicbox_validate",
                            "musicbox_request_status",
                        ],
                    }
                ),
            )

    def _window_error_response_locked(self, window_token: str | None, now: float) -> tuple[int, dict[str, Any]]:
        susp = self._expire_suspended_if_needed_locked(now)
        if susp is not None and window_token and hmac.compare_digest(susp.window_token, window_token):
            rem_s = max(0, int((susp.recovery_expires_at or now) - now))
            err = _err_payload(
                "SESSION_RECOVERY_REQUIRED",
                "工作台窗口通信曾中断超过心跳周期，请确认当前授权目标后恢复连接。",
            )
            err["error"]["reason_code"] = "HEARTBEAT_TIMEOUT_SUSPECTED_SUSPEND"
            err["error"]["recoverable"] = True
            err["error"]["recovery_remaining_s"] = rem_s
            err["error"]["server_boot_id"] = self._boot_id
            return 409, err

        digest = _token_digest(window_token)
        if (
            self._last_termination is not None
            and digest is not None
            and self._last_termination.get("window_digest") == digest
        ):
            reason_code = str(self._last_termination.get("reason_code") or "SESSION_CLOSED")
            msg = str(self._last_termination.get("message") or "窗口协作会话已失效。")
        else:
            reason_code = "SESSION_CLOSED"
            msg = "窗口协作会话无效、已关闭或后台服务已重启。"
        err = _err_payload("UNAUTHORIZED", msg)
        err["error"]["reason_code"] = reason_code
        err["error"]["server_boot_id"] = self._boot_id
        return 401, err

    def update_window_auth_and_state(
        self,
        window_token: str | None,
        *,
        paused: bool | None = None,
        auth_epoch: int | None = None,
        allow_source_read: bool | None = None,
        slot_label: str | None = None,
        editable: bool | None = None,
        collab_revision: str | None = None,
        reason_code: str | None = None,
        reason_note: str | None = None,
    ) -> tuple[int, dict[str, Any]]:
        now = self._clock()
        with self._lock:
            sess = self._require_window_locked(window_token)
            if sess is None:
                return self._window_error_response_locked(window_token, now)

            prev_state = _session_state_label(sess)
            sess.last_seen_at = now
            incoming_epoch = int(auth_epoch) if auth_epoch is not None else None
            if incoming_epoch is not None:
                if incoming_epoch < 1:
                    return 400, _err_payload("INVALID_OPERATION", "auth_epoch 必须为正整数。")
                epoch_reject_msg: str | None = None
                if incoming_epoch < sess.auth_epoch:
                    epoch_reject_msg = "授权请求已过期（传入代次低于当前会话代次），已保留最新状态。"
                elif incoming_epoch == sess.auth_epoch:
                    paused_conflict = paused is not None and bool(paused) != sess.paused
                    source_conflict = (
                        allow_source_read is not None and bool(allow_source_read) != sess.allow_source_read
                    )
                    if paused_conflict or source_conflict:
                        epoch_reject_msg = "当前授权代次已绑定其他状态，拒绝在同代次下反向修改暂停或原谱权限。"
                if epoch_reject_msg is not None:
                    err = _err_payload(
                        "AUTH_EPOCH_MISMATCH",
                        epoch_reject_msg,
                        revision=sess.collab_revision or None,
                    )
                    err["error"]["auth_epoch"] = sess.auth_epoch
                    err["error"]["paused"] = sess.paused
                    err["error"]["allow_source_read"] = sess.allow_source_read
                    err["error"]["slot_label"] = sess.slot_label
                    err["error"]["editable"] = sess.editable
                    err["error"]["collab_revision"] = sess.collab_revision
                    err["error"]["connected"] = sess.agent_token is not None
                    err["error"]["server_boot_id"] = self._boot_id
                    return 409, err
                if incoming_epoch == sess.auth_epoch:
                    if slot_label is not None:
                        sess.slot_label = slot_label
                    if editable is not None:
                        sess.editable = bool(editable)
                    if collab_revision is not None:
                        sess.collab_revision = collab_revision
                    return (
                        200,
                        _ok_payload(
                            {
                                "window_id": sess.window_id,
                                "connected": sess.agent_token is not None,
                                "paused": sess.paused,
                                "auth_epoch": sess.auth_epoch,
                                "allow_source_read": sess.allow_source_read,
                                "slot_label": sess.slot_label,
                                "editable": sess.editable,
                                "collab_revision": sess.collab_revision,
                                "server_boot_id": self._boot_id,
                            }
                        ),
                    )

            explicit_epoch_bumped = False
            epoch_advanced = False
            perm_changed = False

            if incoming_epoch is not None and incoming_epoch > sess.auth_epoch:
                sess.auth_epoch = incoming_epoch
                explicit_epoch_bumped = True
                epoch_advanced = True
            if paused is not None and bool(paused) != sess.paused:
                sess.paused = bool(paused)
                if not explicit_epoch_bumped:
                    sess.auth_epoch += 1
                    explicit_epoch_bumped = True
                epoch_advanced = True
            if allow_source_read is not None and bool(allow_source_read) != sess.allow_source_read:
                sess.allow_source_read = bool(allow_source_read)
                perm_changed = True
                if not explicit_epoch_bumped:
                    sess.auth_epoch += 1
                    explicit_epoch_bumped = True
                epoch_advanced = True
            if slot_label is not None:
                sess.slot_label = slot_label
            if editable is not None:
                sess.editable = bool(editable)
            if collab_revision is not None:
                sess.collab_revision = collab_revision

            if reason_code or epoch_advanced or perm_changed:
                eff_code = reason_code or (
                    "USER_PAUSED" if sess.paused else "USER_RESUMED" if paused is False else "AUTH_UPDATED"
                )
                eff_msg = reason_note or (
                    "协作状态或权限变更。"
                    if eff_code == "AUTH_UPDATED"
                    else f"协作状态迁移: {eff_code}"
                )
                self._record_diag_locked(
                    now=now,
                    reason_code=eff_code,
                    from_state=prev_state,
                    to_state=_session_state_label(sess),
                    message=eff_msg,
                    sess=sess,
                )

            if epoch_advanced or sess.paused or perm_changed:
                for cmd in list(sess.commands_by_id.values()):
                    if cmd.finished:
                        continue
                    if cmd.lease_token is not None and cmd.kind == "apply_batch":
                        continue
                    if cmd.auth_epoch != sess.auth_epoch:
                        code = "COLLAB_PAUSED" if sess.paused and cmd.kind == "apply_batch" else "AUTH_EPOCH_MISMATCH"
                        msg = (
                            "用户已暂停或撤销，待提交写入命令已作废。"
                            if code == "COLLAB_PAUSED"
                            else "授权代次或权限已变更，旧命令已失效。"
                        )
                        if cmd.kind == "apply_batch" or code == "AUTH_EPOCH_MISMATCH":
                            self._finish_command_locked(sess, cmd, _err_payload(code, msg), "rejected")

            return (
                200,
                _ok_payload(
                    {
                        "window_id": sess.window_id,
                        "connected": sess.agent_token is not None,
                        "paused": sess.paused,
                        "auth_epoch": sess.auth_epoch,
                        "allow_source_read": sess.allow_source_read,
                        "slot_label": sess.slot_label,
                        "editable": sess.editable,
                        "collab_revision": sess.collab_revision,
                        "server_boot_id": self._boot_id,
                    }
                ),
            )

    def window_heartbeat(
        self,
        window_token: str | None,
        *,
        slot_label: str | None = None,
        editable: bool | None = None,
        collab_revision: str | None = None,
    ) -> tuple[int, dict[str, Any]]:
        now = self._clock()
        with self._lock:
            sess = self._require_window_locked(window_token)
            if sess is None:
                return self._window_error_response_locked(window_token, now)
            sess.last_seen_at = now
            if slot_label is not None:
                sess.slot_label = slot_label
            if editable is not None:
                sess.editable = bool(editable)
            if collab_revision is not None:
                sess.collab_revision = collab_revision
            return (
                200,
                _ok_payload(
                    {
                        "connected": sess.agent_token is not None,
                        "paused": sess.paused,
                        "auth_epoch": sess.auth_epoch,
                        "allow_source_read": sess.allow_source_read,
                        "server_boot_id": self._boot_id,
                    }
                ),
            )

    def resume_window_session(
        self,
        window_token: str | None,
        *,
        window_id: str,
        project_id: str = "",
        authorized_slot_key: str = "",
        slot_label: str | None = None,
        editable: bool | None = None,
        allow_source_read: bool | None = None,
        paused: bool | None = None,
        auth_epoch: int | None = None,
        collab_revision: str | None = None,
        server_boot_id: str | None = None,
    ) -> tuple[int, dict[str, Any]]:
        now = self._clock()
        with self._lock:
            if server_boot_id and server_boot_id != self._boot_id:
                err = _err_payload("PROCESS_RESTARTED", "工作台后台服务已重启，原会话不可跨进程恢复。")
                err["error"]["reason_code"] = "PROCESS_RESTARTED"
                err["error"]["server_boot_id"] = self._boot_id
                return 401, err

            sess = self._require_window_locked(window_token)
            was_suspended = False
            if sess is None:
                susp = self._expire_suspended_if_needed_locked(now)
                if susp is not None and window_token and hmac.compare_digest(susp.window_token, window_token):
                    sess = susp
                    was_suspended = True
            if sess is None:
                return self._window_error_response_locked(window_token, now)

            if sess.window_id != window_id:
                return 409, _err_payload("WINDOW_MISMATCH", "恢复请求的窗口标识与原授权窗口不一致。")
            if sess.project_id and project_id != sess.project_id:
                self._record_termination_locked(
                    sess,
                    now=now,
                    reason_code="PROJECT_SWITCHED",
                    message="当前工程与原授权工程不一致，拒绝自动恢复并终止旧会话。",
                )
                self._terminate_session_locked(sess, code="SESSION_CLOSED", message="已切换工程，原会话终止。")
                if was_suspended:
                    self._suspended = None
                else:
                    self._session = None
                return 401, _err_payload("PROJECT_SWITCHED", "工程已变化，原 AI 协作会话已失效。")
            if sess.slot_key and authorized_slot_key != sess.slot_key:
                self._record_termination_locked(
                    sess,
                    now=now,
                    reason_code="VIEW_SWITCHED",
                    message="授权目标版本已变更，拒绝自动恢复并终止旧会话。",
                )
                self._terminate_session_locked(sess, code="SESSION_CLOSED", message="授权版本已切换，原会话终止。")
                if was_suspended:
                    self._suspended = None
                else:
                    self._session = None
                return 401, _err_payload("VIEW_SWITCHED", "授权版本已变化，原 AI 协作会话已失效。")
            if sess.agent_token is None and now > sess.pair_expires_at:
                self._record_termination_locked(
                    sess,
                    now=now,
                    reason_code="PAIR_CODE_EXPIRED",
                    message="恢复时未使用的配对码已超过有效期。",
                )
                self._terminate_session_locked(sess, code="SESSION_CLOSED", message="配对码已过期。")
                if was_suspended:
                    self._suspended = None
                else:
                    self._session = None
                return 401, _err_payload("PAIR_CODE_EXPIRED", "配对码已过期，请重新开启配对。")

            prev_state = _session_state_label(sess)
            sess.auth_epoch = max(sess.auth_epoch + 1, int(auth_epoch or 1))
            if paused is not None:
                sess.paused = bool(paused)
            if editable is not None:
                sess.editable = bool(editable)
            if allow_source_read is not None:
                sess.allow_source_read = bool(allow_source_read)
            if slot_label is not None:
                sess.slot_label = slot_label
            if collab_revision is not None:
                sess.collab_revision = collab_revision
            sess.last_seen_at = now
            sess.suspended_at = None
            sess.recovery_expires_at = None
            if was_suspended:
                sess.recovery_count += 1
                self._session = sess
                self._suspended = None

            # Invalidate stale pre-resume commands that have not obtained a write lease.
            for cmd in list(sess.commands_by_id.values()):
                if cmd.finished:
                    continue
                if cmd.lease_token is not None and cmd.kind == "apply_batch":
                    continue
                if cmd.auth_epoch != sess.auth_epoch:
                    code = "COLLAB_PAUSED" if sess.paused and cmd.kind == "apply_batch" else "AUTH_EPOCH_MISMATCH"
                    msg = (
                        "用户已暂停或撤销，待提交写入命令已作废。"
                        if code == "COLLAB_PAUSED"
                        else "授权代次或权限已变更，旧命令已失效。"
                    )
                    self._finish_command_locked(sess, cmd, _err_payload(code, msg), "rejected")

            self._record_diag_locked(
                now=now,
                reason_code="WINDOW_RECOVERED",
                from_state=prev_state,
                to_state=_session_state_label(sess),
                message=f"同一活动窗口在同一授权工程与目标内恢复连接（第 {sess.recovery_count} 次恢复）。",
                sess=sess,
            )
            return (
                200,
                _ok_payload(
                    {
                        "recovered": True,
                        "was_suspended": was_suspended,
                        "recovery_count": sess.recovery_count,
                        "connected": sess.agent_token is not None,
                        "paused": sess.paused,
                        "auth_epoch": sess.auth_epoch,
                        "allow_source_read": sess.allow_source_read,
                        "collab_revision": sess.collab_revision,
                        "server_boot_id": self._boot_id,
                    }
                ),
            )

    def close_window_session(
        self,
        window_token: str | None,
        *,
        reason: str = "会话已由工作台断开或关闭。",
        reason_code: str = "USER_DISCONNECTED",
    ) -> tuple[int, dict[str, Any]]:
        now = self._clock()
        with self._lock:
            target = None
            if (
                self._session is not None
                and window_token
                and hmac.compare_digest(self._session.window_token, window_token)
            ):
                target = self._session
                self._session = None
            elif (
                self._suspended is not None
                and window_token
                and hmac.compare_digest(self._suspended.window_token, window_token)
            ):
                target = self._suspended
                self._suspended = None
            if target is None:
                return 200, _ok_payload({"closed": True})
            prev_state = _session_state_label(target)
            self._record_termination_locked(target, now=now, reason_code=reason_code, message=reason)
            self._terminate_session_locked(target, code="SESSION_CLOSED", message=reason)
            self._record_diag_locked(
                now=now,
                reason_code=reason_code,
                from_state=prev_state,
                to_state="closed",
                message=reason,
                sess=target,
            )
            return 200, _ok_payload({"closed": True, "reason_code": reason_code})

    async def poll_next_command(
        self,
        window_token: str | None,
        timeout_ms: int = 8000,
    ) -> tuple[int, dict[str, Any]]:
        wait_s = max(0.05, min(10.0, float(timeout_ms) / 1000.0))
        loop = asyncio.get_running_loop()
        evt: asyncio.Event | None = None
        counted = False

        with self._lock:
            now = self._clock()
            sess = self._require_window_locked(window_token)
            if sess is None:
                return self._window_error_response_locked(window_token, now)
            sess.last_seen_at = now
            # Every accepted poll occupies exactly one active slot, released by the single finally below
            # (immediate delivery, normal wait, timeout, cancellation and failure all take the same path).
            sess.active_polls += 1
            counted = True

        try:
            with self._lock:
                if sess.closed or self._session is not sess:
                    return self._window_error_response_locked(window_token, self._clock())
                sess.last_seen_at = self._clock()
                queued = self._pop_next_deliverable_locked(sess)
                if queued is not None:
                    now_wire = self._clock()
                    return (
                        200,
                        _ok_payload(
                            {
                                "commands": [queued.to_wire(now_wire)],
                                "connected": sess.agent_token is not None,
                                "paused": sess.paused,
                                "auth_epoch": sess.auth_epoch,
                                "server_boot_id": self._boot_id,
                            }
                        ),
                    )
                evt = asyncio.Event()
                sess.poll_waiters.append((loop, evt))

            try:
                await asyncio.wait_for(evt.wait(), timeout=wait_s)
            except asyncio.TimeoutError:
                pass
            with self._lock:
                sess2 = self._session
                if sess2 is None or sess2 is not sess or sess2.closed:
                    return self._window_error_response_locked(window_token, self._clock())
                sess2.last_seen_at = self._clock()
                queued = self._pop_next_deliverable_locked(sess2)
                now_wire = self._clock()
                return (
                    200,
                    _ok_payload(
                        {
                            "commands": [queued.to_wire(now_wire)] if queued is not None else [],
                            "connected": sess2.agent_token is not None,
                            "paused": sess2.paused,
                            "auth_epoch": sess2.auth_epoch,
                            "server_boot_id": self._boot_id,
                        }
                    ),
                )
        finally:
            if counted:
                with self._lock:
                    sess.active_polls = max(0, sess.active_polls - 1)
                    if evt is not None:
                        sess.poll_waiters = [(l, e) for (l, e) in sess.poll_waiters if e is not evt]
                    if not sess.closed and self._session is sess:
                        sess.last_seen_at = self._clock()

    def _pop_next_deliverable_locked(self, sess: AgentSession) -> PendingCommand | None:
        self._expire_stale_commands_locked(sess, self._clock())
        for cmd in sess.queue:
            if not cmd.delivered and not cmd.finished:
                cmd.delivered = True
                return cmd
        return None

    def authorize_window_command(
        self,
        window_token: str | None,
        *,
        command_id: str,
        auth_epoch: int,
        expected_revision: str | None = None,
    ) -> tuple[int, dict[str, Any]]:
        now = self._clock()
        with self._lock:
            sess = self._require_window_locked(window_token)
            if sess is None:
                return self._window_error_response_locked(window_token, now)
            sess.last_seen_at = now
            if sess.agent_token is None:
                return 409, _err_payload("UNAUTHORIZED", "外部 agent 连接已断开。")

            cmd = sess.commands_by_id.get(command_id)
            if cmd is None:
                return 404, _err_payload("UNKNOWN_COMMAND", f"未找到命令 '{command_id}' 或已不属于当前会话。")
            if cmd.finished:
                existing_code = str(((cmd.response_payload or {}).get("error") or {}).get("code") or "COMMAND_ALREADY_FINISHED")
                err_code = "COMMAND_EXPIRED" if existing_code == "COMMAND_EXPIRED" else "COMMAND_ALREADY_FINISHED"
                return 409, _err_payload(err_code, "该命令已结束（过期、取消或已执行），不可再修改谱面。")
            if cmd.lease_token is not None:
                return 409, _err_payload("COMMAND_ALREADY_LEASED", "该命令已领取一次性写入授权，禁止重复执行。")

            remaining_s = cmd.expires_at - now
            if remaining_s < MIN_COMMIT_LEASE_REMAINING_S:
                err_body = _err_payload(
                    "COMMAND_EXPIRED",
                    "工作台命令已超过有效期限，拒绝授出写入许可。",
                )
                self._finish_command_locked(sess, cmd, err_body, "expired")
                return 409, err_body

            if sess.paused:
                err_body = _err_payload(
                    "COLLAB_PAUSED",
                    "AI 协作当前处于暂停状态，未执行本次写入。",
                    revision=sess.collab_revision or None,
                )
                self._finish_command_locked(sess, cmd, err_body, "rejected")
                return 409, err_body

            if int(auth_epoch) != sess.auth_epoch or cmd.auth_epoch != sess.auth_epoch:
                err_body = _err_payload(
                    "AUTH_EPOCH_MISMATCH",
                    "授权代次已变更（如暂停/撤销/切版），命令已作废。",
                    revision=sess.collab_revision or None,
                )
                self._finish_command_locked(sess, cmd, err_body, "rejected")
                return 409, err_body

            cmd_exp_rev = cmd.payload.get("expected_revision")
            if expected_revision is not None and isinstance(cmd_exp_rev, str) and cmd_exp_rev != expected_revision:
                err_body = _err_payload(
                    "REVISION_CONFLICT",
                    "协作版本已变更，已拒绝提交。",
                    revision=expected_revision,
                )
                self._finish_command_locked(sess, cmd, err_body, "rejected")
                return 409, err_body

            if sess.collab_revision and isinstance(cmd_exp_rev, str) and sess.collab_revision != cmd_exp_rev:
                err_body = _err_payload(
                    "REVISION_CONFLICT",
                    "工作台最新修订已变更，请先重新读取上下文。",
                    revision=sess.collab_revision,
                )
                self._finish_command_locked(sess, cmd, err_body, "rejected")
                return 409, err_body

            grant_s = min(MAX_COMMIT_LEASE_TTL_S, remaining_s)
            cmd.lease_token = secrets.token_urlsafe(24)
            cmd.lease_auth_epoch = sess.auth_epoch
            cmd.lease_expected_revision = cmd_exp_rev if isinstance(cmd_exp_rev, str) else expected_revision
            cmd.lease_expires_at = now + grant_s
            cmd.receipt_grace_until = max(cmd.expires_at, cmd.lease_expires_at) + LEASE_RECEIPT_GRACE_S
            return (
                200,
                _ok_payload(
                    {
                        "authorized": True,
                        "command_id": cmd.command_id,
                        "lease_token": cmd.lease_token,
                        "auth_epoch": sess.auth_epoch,
                        "expected_revision": cmd.lease_expected_revision,
                        "grant_ttl_ms": int(grant_s * 1000),
                    }
                ),
            )

    def submit_window_result(
        self,
        window_token: str | None,
        *,
        command_id: str,
        result_payload: dict[str, Any],
        commit_lease_token: str | None = None,
    ) -> tuple[int, dict[str, Any]]:
        now = self._clock()
        with self._lock:
            sess = self._require_window_locked(window_token)
            if sess is None:
                return self._window_error_response_locked(window_token, now)
            sess.last_seen_at = now
            cmd = sess.commands_by_id.get(command_id)
            if cmd is None:
                return 404, _err_payload("UNKNOWN_COMMAND", f"未找到命令 '{command_id}'。")
            if cmd.finished:
                return 200, _ok_payload({"accepted": False, "already_finished": True})

            clean_result = _sanitize_plain(result_payload)
            ok_flag = bool(clean_result.get("ok"))
            is_dry_run_batch = cmd.kind == "apply_batch" and bool(cmd.payload.get("dry_run"))
            if cmd.kind == "apply_batch" and ok_flag and not is_dry_run_batch:
                if (
                    not cmd.lease_token
                    or not commit_lease_token
                    or not hmac.compare_digest(cmd.lease_token, commit_lease_token)
                ):
                    return 409, _err_payload(
                        "MISSING_WRITE_LEASE",
                        "写入回执缺少有效的一次性写入授权令牌，拒绝确认。",
                    )

            data_obj = clean_result.get("data", {}) if ok_flag and isinstance(clean_result.get("data"), dict) else {}
            skip_revision_update = (
                is_dry_run_batch
                or cmd.kind == "arrange_preview"
                or (
                    cmd.kind in ("inspect_score", "get_overview")
                    and (cmd.payload.get("target") == "source" or data_obj.get("target") == "source")
                )
            )
            if ok_flag and not skip_revision_update and isinstance(data_obj.get("revision"), str):
                epoch_matches = (
                    cmd.lease_auth_epoch == sess.auth_epoch
                    if cmd.kind == "apply_batch"
                    else cmd.auth_epoch == sess.auth_epoch
                )
                if epoch_matches:
                    sess.collab_revision = data_obj["revision"]
            wrapped = {
                "api_version": API_VERSION,
                "ok": ok_flag,
                **({"data": data_obj} if ok_flag else {"error": clean_result.get("error", {"code": "UNKNOWN_ERROR", "message": "操作失败"})}),
            }
            self._finish_command_locked(sess, cmd, wrapped, "completed" if ok_flag else "rejected")
            return 200, _ok_payload({"accepted": True, "already_finished": False})

    def _require_agent_locked(
        self,
        bearer_token: str | None,
        *,
        allow_suspended: bool = False,
    ) -> tuple[AgentSession | None, tuple[int, dict[str, Any]] | None, bool]:
        now = self._clock()
        sess = self._evict_dead_session_if_needed_locked(now)
        if sess is not None:
            if not sess.agent_token or not bearer_token or not hmac.compare_digest(sess.agent_token, bearer_token):
                return None, (401, _err_payload("UNAUTHORIZED", "无效或已失效的 AI 会话凭据。")), False
            return sess, None, False

        susp = self._suspended
        if susp is not None and susp.agent_token and bearer_token and hmac.compare_digest(susp.agent_token, bearer_token):
            if allow_suspended:
                return susp, None, True
            rem_s = max(0, int((susp.recovery_expires_at or now) - now))
            err = _err_payload(
                "SESSION_SUSPENDED",
                "工作台窗口暂时休眠或通信中断（恢复期内已暂停写入），等待窗口恢复可见后可继续或先用 musicbox_request_status 核实上一批次。",
            )
            err["error"]["recoverable"] = True
            err["error"]["recovery_remaining_s"] = rem_s
            return None, (409, err), True

        digest = _token_digest(bearer_token)
        if (
            self._last_termination is not None
            and digest is not None
            and self._last_termination.get("agent_digest") == digest
        ):
            reason_code = str(self._last_termination.get("reason_code") or "SESSION_CLOSED")
            msg = str(self._last_termination.get("message") or "工作台协作会话已关闭。")
            err = _err_payload("SESSION_CLOSED", msg)
            err["error"]["reason_code"] = reason_code
            err["error"]["server_boot_id"] = self._boot_id
            return None, (401, err), False
        return None, (401, _err_payload("SESSION_CLOSED", "工作台协作会话未开启、已断开或已超时失效。")), False

    def get_diagnostics(self) -> dict[str, Any]:
        now = self._clock()
        with self._lock:
            self._evict_dead_session_if_needed_locked(now)
            state = "idle"
            if self._session is not None:
                state = _session_state_label(self._session)
            elif self._suspended is not None:
                state = "suspended"
            last_reason_code = (
                self._diagnostics[-1]["reason_code"]
                if self._diagnostics
                else (self._last_termination["reason_code"] if self._last_termination else None)
            )
            return _ok_payload(
                {
                    "server_boot_id": self._boot_id,
                    "state": state,
                    "last_reason_code": last_reason_code,
                    "last_termination": (
                        {
                            "ts_utc": self._last_termination["ts_utc"],
                            "reason_code": self._last_termination["reason_code"],
                            "message": self._last_termination["message"],
                            "window_id": self._last_termination["window_id"],
                            "project_id": self._last_termination["project_id"],
                            "slot_key": self._last_termination["slot_key"],
                        }
                        if self._last_termination is not None
                        else None
                    ),
                    "recent_events": list(self._diagnostics),
                }
            )

    async def invoke_agent_tool(
        self,
        bearer_token: str | None,
        tool_kind: str,
        args: dict[str, Any],
        *,
        wait_timeout_s: float = 10.0,
    ) -> tuple[int, dict[str, Any]]:
        if tool_kind == "request_status":
            req_id = str(args.get("request_id") or "").strip()
            if not req_id or len(req_id) > 128:
                return 400, _err_payload("INVALID_OPERATION", "request_status 需要有效的 request_id。")
            with self._lock:
                sess, auth_err, is_suspended = self._require_agent_locked(bearer_token, allow_suspended=True)
                if auth_err is not None or sess is None:
                    return auth_err  # type: ignore[return-value]
                rec = sess.requests_by_id.get(req_id)
                if rec is None:
                    return 200, _err_payload("UNKNOWN_REQUEST", f"未查询到请求 '{req_id}'。")
                cmd_obj = sess.commands_by_id.get(rec.command_id)
                data: dict[str, Any] = {
                    "request_id": rec.request_id,
                    "status": rec.status,
                    "window_suspended": is_suspended,
                }
                if rec.status == "pending":
                    is_leased = bool(cmd_obj is not None and cmd_obj.lease_token is not None)
                    data["unconfirmed"] = True
                    data["authorized"] = is_leased
                    data["delivery_state"] = (
                        "authorized_awaiting_receipt" if is_leased else "queued_or_in_flight"
                    )
                if rec.receipt is not None:
                    data["receipt"] = rec.receipt
                return 200, _ok_payload(data)

        loop = asyncio.get_running_loop()
        wait_cmd: PendingCommand | None = None
        wait_rec: RequestRecord | None = None

        with self._lock:
            sess, auth_err, _ = self._require_agent_locked(bearer_token)
            if auth_err is not None or sess is None:
                return auth_err  # type: ignore[return-value]
            now = self._clock()

            if tool_kind == "apply_batch":
                req_id = args.get("request_id")
                exp_rev = args.get("expected_revision")
                reason = args.get("reason")
                ops = args.get("operations")
                dry_run = bool(args.get("dry_run", False))
                if not isinstance(req_id, str) or not req_id.strip() or len(req_id.strip()) > 128:
                    return 400, _err_payload("INVALID_OPERATION", "apply_batch 需要 1..128 字符的 request_id。")
                req_id = req_id.strip()
                if not isinstance(exp_rev, str) or not exp_rev.strip():
                    return 400, _err_payload("INVALID_OPERATION", "apply_batch 需要 expected_revision。")
                if not isinstance(reason, str):
                    return 400, _err_payload("INVALID_OPERATION", "apply_batch 需要字符串 reason。")
                if not isinstance(ops, list):
                    return 400, _err_payload("INVALID_OPERATION", "apply_batch.operations 必须是数组。")
                if len(ops) > MAX_BATCH_OPS:
                    return 200, _err_payload("TOO_MANY_OPERATIONS", f"单批最多 {MAX_BATCH_OPS} 条操作。")

                clean_reason = reason.strip()[:200]
                payload_obj = {
                    "request_id": req_id,
                    "expected_revision": exp_rev,
                    "reason": clean_reason,
                    "operations": ops,
                    **({"dry_run": True} if dry_run else {}),
                }
                fingerprint = hashlib.sha256(
                    json.dumps(payload_obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
                ).hexdigest()

                if not dry_run:
                    existing_rec = sess.requests_by_id.get(req_id)
                    if existing_rec is not None:
                        if existing_rec.fingerprint != fingerprint:
                            return (
                                409,
                                _err_payload(
                                    "REQUEST_ID_CONFLICT",
                                    f"request_id '{req_id}' 已被用于不同的编辑内容，请更换新 ID。",
                                ),
                            )
                        sess.requests_by_id.move_to_end(req_id)
                        if existing_rec.status != "pending" and existing_rec.receipt is not None:
                            return 200, existing_rec.receipt
                        wait_rec = existing_rec
                        if existing_rec.done_event is None:
                            existing_rec.done_event = asyncio.Event()
                            existing_rec.done_loop = loop
                    elif sess.paused:
                        return (
                            200,
                            _err_payload(
                                "COLLAB_PAUSED",
                                "AI 协作当前处于暂停状态，需用户在工作台点击「恢复」后再读取最新版本并提交。",
                                revision=sess.collab_revision or None,
                            ),
                        )
            elif tool_kind == "inspect_score":
                target = str(args.get("target") or "working")
                if target not in ("working", "source"):
                    return 200, _err_payload("INVALID_OPERATION", "inspect_score.target 必须是 'working' 或 'source'。")
                if target == "source" and not sess.allow_source_read:
                    return (
                        200,
                        _err_payload(
                            "SOURCE_READ_NOT_ALLOWED",
                            "当前协作连接未授权读取关联原谱，请在工作台勾选「允许读取关联原谱」。",
                        ),
                    )
                from_m = args.get("from_measure")
                to_m = args.get("to_measure")
                if not isinstance(from_m, int) or isinstance(from_m, bool) or from_m < 1:
                    return 200, _err_payload("INVALID_OPERATION", "from_measure 必须是 >= 1 的整数。")
                if not isinstance(to_m, int) or isinstance(to_m, bool) or to_m < from_m:
                    return 200, _err_payload("INVALID_OPERATION", "to_measure 必须是 >= from_measure 的整数。")
                if (to_m - from_m + 1) > MAX_INSPECT_SPAN:
                    return 200, _err_payload("INVALID_OPERATION", f"单次最多查询 {MAX_INSPECT_SPAN} 小节。")
                track_id = args.get("track_id")
                if track_id is not None and (not isinstance(track_id, str) or not track_id.strip() or len(track_id) > 64):
                    return 200, _err_payload("INVALID_OPERATION", "track_id 必须是非空字符串（<=64字符）。")
                cursor = args.get("cursor")
                if cursor is not None and (not isinstance(cursor, str) or len(cursor) > 256):
                    return 200, _err_payload("INVALID_OPERATION", "cursor 必须是有效分页令牌。")
                include_source_refs = bool(args.get("include_source_refs", False))
                include_occupancy = bool(args.get("include_occupancy", False))
                payload_obj = {
                    "target": target,
                    "from_measure": from_m,
                    "to_measure": to_m,
                    **({"track_id": track_id.strip()} if isinstance(track_id, str) else {}),
                    **({"cursor": cursor} if isinstance(cursor, str) else {}),
                    **({"include_source_refs": True} if include_source_refs else {}),
                    **({"include_occupancy": True} if include_occupancy else {}),
                    "page_limit": MAX_INSPECT_PAGE_NOTES,
                }
            elif tool_kind == "get_overview":
                target = str(args.get("target") or "working")
                if target not in ("working", "source"):
                    return 200, _err_payload("INVALID_OPERATION", "get_overview.target 必须是 'working' 或 'source'。")
                if target == "source" and not sess.allow_source_read:
                    return (
                        200,
                        _err_payload(
                            "SOURCE_READ_NOT_ALLOWED",
                            "当前协作连接未授权读取关联原谱，请在工作台勾选「允许读取关联原谱」。",
                        ),
                    )
                from_m = args.get("from_measure")
                to_m = args.get("to_measure")
                if from_m is not None and (not isinstance(from_m, int) or isinstance(from_m, bool) or from_m < 1):
                    return 200, _err_payload("INVALID_OPERATION", "from_measure 必须是 >= 1 的整数。")
                if to_m is not None and (not isinstance(to_m, int) or isinstance(to_m, bool) or to_m < 1):
                    return 200, _err_payload("INVALID_OPERATION", "to_measure 必须是 >= 1 的整数。")
                if from_m is not None and to_m is not None and to_m < from_m:
                    return 200, _err_payload("INVALID_OPERATION", "to_measure 必须 >= from_measure。")
                include_harmony = bool(args.get("include_harmony", True))
                payload_obj = {
                    "target": target,
                    "include_harmony": include_harmony,
                    **({"from_measure": from_m} if from_m is not None else {}),
                    **({"to_measure": to_m} if to_m is not None else {}),
                }
            elif tool_kind == "arrange_preview":
                mode = str(args.get("mode") or "status")
                if mode not in ("status", "suggest_roles", "preview"):
                    return 200, _err_payload("INVALID_OPERATION", "arrange_preview.mode 必须是 'status'、'suggest_roles' 或 'preview'。")
                commit_as_group = bool(args.get("commit_as_group", False))
                if mode != "status" and not sess.allow_source_read:
                    return (
                        200,
                        _err_payload(
                            "SOURCE_READ_NOT_ALLOWED",
                            "读取原谱声部角色或基于原谱预览编曲需要先在工作台勾选「允许读取关联原谱」。",
                        ),
                    )
                if commit_as_group and sess.paused:
                    return (
                        200,
                        _err_payload(
                            "COLLAB_PAUSED",
                            "AI 协作当前处于暂停状态，暂停期间不可新增方案组。",
                            revision=sess.collab_revision or None,
                        ),
                    )
                raw_opts = args.get("options")
                if raw_opts is not None and not isinstance(raw_opts, dict):
                    return 200, _err_payload("INVALID_OPERATION", "arrange_preview.options 必须是对象。")
                payload_obj = {
                    "mode": mode,
                    "commit_as_group": commit_as_group,
                    **({"options": raw_opts} if isinstance(raw_opts, dict) else {}),
                }
            elif tool_kind == "validate":
                exp_rev = args.get("expected_revision")
                if not isinstance(exp_rev, str) or not exp_rev.strip():
                    return 200, _err_payload("INVALID_OPERATION", "validate 需要 expected_revision。")
                include_musicality = bool(args.get("include_musicality", True))
                payload_obj = {
                    "expected_revision": exp_rev,
                    "include_musicality": include_musicality,
                }
            elif tool_kind == "get_context":
                payload_obj = {}
            else:
                return 404, _err_payload("UNKNOWN_TOOL", f"不支持的协作工具 '{tool_kind}'。")

            if wait_rec is None:
                active_pending = sum(1 for c in sess.queue if not c.finished)
                if active_pending >= MAX_QUEUE_DEPTH:
                    return 429, _err_payload("QUEUE_FULL", "工作台待处理 AI 命令队列已满，请稍后重试。")

                cmd_id = f"cmd_{secrets.token_hex(8)}"
                is_tracked_batch = tool_kind == "apply_batch" and not bool(payload_obj.get("dry_run"))
                req_id_opt = payload_obj.get("request_id") if is_tracked_batch else None
                cmd = PendingCommand(
                    command_id=cmd_id,
                    kind=tool_kind,
                    auth_epoch=sess.auth_epoch,
                    allow_source_read=sess.allow_source_read,
                    payload=payload_obj,
                    created_at=now,
                    expires_at=now + self._command_ttl_s,
                    request_id=req_id_opt,
                    done_event=asyncio.Event(),
                    done_loop=loop,
                )
                sess.queue.append(cmd)
                sess.commands_by_id[cmd_id] = cmd
                # Trim old finished commands outside bounded window to avoid memory growth
                if len(sess.commands_by_id) > MAX_REQUEST_RECORDS * 2:
                    finished_ids = [cid for cid, c in sess.commands_by_id.items() if c.finished]
                    for cid in finished_ids[: len(finished_ids) // 2]:
                        sess.commands_by_id.pop(cid, None)

                if is_tracked_batch and req_id_opt:
                    rec = RequestRecord(
                        request_id=req_id_opt,
                        fingerprint=fingerprint,
                        command_id=cmd_id,
                        status="pending",
                        done_event=cmd.done_event,
                        done_loop=loop,
                    )
                    sess.requests_by_id[req_id_opt] = rec
                    while len(sess.requests_by_id) > MAX_REQUEST_RECORDS:
                        sess.requests_by_id.popitem(last=False)

                wait_cmd = cmd
                self._wake_pollers(sess)

        evt_to_wait = wait_rec.done_event if wait_rec is not None else wait_cmd.done_event  # type: ignore[union-attr]
        assert evt_to_wait is not None
        try:
            await asyncio.wait_for(evt_to_wait.wait(), timeout=max(0.1, min(20.0, float(wait_timeout_s))))
        except asyncio.TimeoutError:
            with self._lock:
                self._evict_dead_session_if_needed_locked(self._clock())
            return (
                200,
                _err_payload(
                    "COMMAND_TIMEOUT",
                    "等待工作台窗口执行超时，可用 musicbox_request_status 查询最终结果。",
                ),
            )

        with self._lock:
            if wait_rec is not None:
                if wait_rec.receipt is not None:
                    return 200, wait_rec.receipt
                return 200, _err_payload("COMMAND_TIMEOUT", "尚未收到工作台回执。")
            assert wait_cmd is not None
            if wait_cmd.response_payload is not None:
                return 200, wait_cmd.response_payload
            return 200, _err_payload("SESSION_CLOSED", "协作会话已结束。")


def _extract_bearer_token(request: Request) -> str | None:
    auth = request.headers.get("authorization")
    if not auth:
        return None
    parts = auth.strip().split(" ", 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        return None
    tok = parts[1].strip()
    return tok or None


def create_agent_router(manager: AgentBridgeManager) -> APIRouter:
    """Create FastAPI router mounted under /api/v1/agent with strict loopback/origin enforcement."""
    router = APIRouter(prefix="/api/v1/agent", tags=["agent"])

    @router.post("/window/open")
    async def window_open(request: Request) -> JSONResponse:
        guard = _validate_loopback_and_origin(request)
        if guard is not None:
            return guard
        try:
            body = await request.json()
        except Exception:
            return _err_response(400, "INVALID_OPERATION", "Expected JSON request body.")
        if not isinstance(body, dict):
            return _err_response(400, "INVALID_OPERATION", "Request body must be an object.")
        raw_open_epoch = body.get("auth_epoch", 1)
        if raw_open_epoch is None:
            raw_open_epoch = 1
        if not isinstance(raw_open_epoch, int) or isinstance(raw_open_epoch, bool) or raw_open_epoch < 1:
            return _err_response(400, "INVALID_OPERATION", "window/open auth_epoch must be a positive integer.")
        status_code, payload = manager.open_window_session(
            window_id=str(body.get("window_id") or "").strip() or f"win_{secrets.token_hex(6)}",
            slot_label=str(body.get("slot_label") or "target"),
            editable=bool(body.get("editable", False)),
            allow_source_read=bool(body.get("allow_source_read", False)),
            collab_revision=str(body.get("collab_revision") or ""),
            auth_epoch=raw_open_epoch,
            project_id=str(body.get("project_id") or ""),
            slot_key=str(body.get("slot_key") or ""),
        )
        return JSONResponse(status_code=status_code, content=payload, headers={"Cache-Control": "no-store"})

    @router.post("/window/regenerate-code")
    async def window_regenerate_code(request: Request) -> JSONResponse:
        guard = _validate_loopback_and_origin(request)
        if guard is not None:
            return guard
        status_code, payload = manager.regenerate_pair_code(request.headers.get("x-musicbox-window-token"))
        return JSONResponse(status_code=status_code, content=payload, headers={"Cache-Control": "no-store"})

    @router.get("/window/poll")
    async def window_poll(request: Request, timeout_ms: int = 8000) -> JSONResponse:
        guard = _validate_loopback_and_origin(request)
        if guard is not None:
            return guard
        status_code, payload = await manager.poll_next_command(
            request.headers.get("x-musicbox-window-token"),
            timeout_ms=timeout_ms,
        )
        return JSONResponse(status_code=status_code, content=payload, headers={"Cache-Control": "no-store"})

    @router.post("/window/heartbeat")
    async def window_heartbeat(request: Request) -> JSONResponse:
        guard = _validate_loopback_and_origin(request)
        if guard is not None:
            return guard
        try:
            body = await request.json()
        except Exception:
            body = {}
        if not isinstance(body, dict):
            body = {}
        status_code, payload = manager.window_heartbeat(
            request.headers.get("x-musicbox-window-token"),
            slot_label=str(body["slot_label"]) if "slot_label" in body else None,
            editable=bool(body["editable"]) if "editable" in body else None,
            collab_revision=str(body["collab_revision"]) if "collab_revision" in body else None,
        )
        return JSONResponse(status_code=status_code, content=payload, headers={"Cache-Control": "no-store"})

    @router.post("/window/auth")
    async def window_auth(request: Request) -> JSONResponse:
        guard = _validate_loopback_and_origin(request)
        if guard is not None:
            return guard
        try:
            body = await request.json()
        except Exception:
            return _err_response(400, "INVALID_OPERATION", "Expected JSON request body.")
        if not isinstance(body, dict):
            return _err_response(400, "INVALID_OPERATION", "Request body must be an object.")
        auth_epoch_param: int | None = None
        if "auth_epoch" in body and body["auth_epoch"] is not None:
            raw_epoch = body["auth_epoch"]
            if not isinstance(raw_epoch, int) or isinstance(raw_epoch, bool) or raw_epoch < 1:
                return _err_response(400, "INVALID_OPERATION", "window/auth auth_epoch must be a positive integer.")
            auth_epoch_param = raw_epoch
        status_code, payload = manager.update_window_auth_and_state(
            request.headers.get("x-musicbox-window-token"),
            paused=bool(body["paused"]) if "paused" in body and body["paused"] is not None else None,
            auth_epoch=auth_epoch_param,
            allow_source_read=(
                bool(body["allow_source_read"])
                if "allow_source_read" in body and body["allow_source_read"] is not None
                else None
            ),
            slot_label=str(body["slot_label"]) if "slot_label" in body else None,
            editable=bool(body["editable"]) if "editable" in body else None,
            collab_revision=str(body["collab_revision"]) if "collab_revision" in body else None,
            reason_code=str(body["reason_code"])[:64] if "reason_code" in body and body["reason_code"] else None,
            reason_note=str(body["reason_note"])[:200] if "reason_note" in body and body["reason_note"] else None,
        )
        return JSONResponse(status_code=status_code, content=payload, headers={"Cache-Control": "no-store"})

    @router.post("/window/resume")
    async def window_resume(request: Request) -> JSONResponse:
        guard = _validate_loopback_and_origin(request)
        if guard is not None:
            return guard
        try:
            body = await request.json()
        except Exception:
            return _err_response(400, "INVALID_OPERATION", "Expected JSON request body.")
        if not isinstance(body, dict):
            return _err_response(400, "INVALID_OPERATION", "Request body must be an object.")
        resume_epoch_param: int | None = None
        if "auth_epoch" in body and body["auth_epoch"] is not None:
            raw_resume_epoch = body["auth_epoch"]
            if not isinstance(raw_resume_epoch, int) or isinstance(raw_resume_epoch, bool) or raw_resume_epoch < 1:
                return _err_response(400, "INVALID_OPERATION", "window/resume auth_epoch must be a positive integer.")
            resume_epoch_param = raw_resume_epoch
        status_code, payload = manager.resume_window_session(
            request.headers.get("x-musicbox-window-token"),
            window_id=str(body.get("window_id") or "").strip(),
            project_id=str(body.get("project_id") or ""),
            authorized_slot_key=str(body.get("authorized_slot_key") or ""),
            slot_label=str(body["slot_label"]) if "slot_label" in body else None,
            editable=bool(body["editable"]) if "editable" in body else None,
            allow_source_read=bool(body["allow_source_read"]) if "allow_source_read" in body else None,
            paused=bool(body["paused"]) if "paused" in body else None,
            auth_epoch=resume_epoch_param,
            collab_revision=str(body["collab_revision"]) if "collab_revision" in body else None,
            server_boot_id=str(body["server_boot_id"]) if "server_boot_id" in body and body["server_boot_id"] else None,
        )
        return JSONResponse(status_code=status_code, content=payload, headers={"Cache-Control": "no-store"})

    @router.post("/window/authorize")
    async def window_authorize(request: Request) -> JSONResponse:
        guard = _validate_loopback_and_origin(request)
        if guard is not None:
            return guard
        try:
            body = await request.json()
        except Exception:
            return _err_response(400, "INVALID_OPERATION", "Expected JSON request body.")
        if not isinstance(body, dict) or not isinstance(body.get("command_id"), str):
            return _err_response(400, "INVALID_OPERATION", "window/authorize requires command_id string.")
        auth_epoch_raw = body.get("auth_epoch")
        if not isinstance(auth_epoch_raw, int) or isinstance(auth_epoch_raw, bool):
            return _err_response(400, "INVALID_OPERATION", "window/authorize requires integer auth_epoch.")
        exp_rev = body.get("expected_revision")
        status_code, payload = manager.authorize_window_command(
            request.headers.get("x-musicbox-window-token"),
            command_id=body["command_id"],
            auth_epoch=auth_epoch_raw,
            expected_revision=str(exp_rev) if isinstance(exp_rev, str) else None,
        )
        return JSONResponse(status_code=status_code, content=payload, headers={"Cache-Control": "no-store"})

    @router.post("/window/result")
    async def window_result(request: Request) -> JSONResponse:
        guard = _validate_loopback_and_origin(request)
        if guard is not None:
            return guard
        try:
            body = await request.json()
        except Exception:
            return _err_response(400, "INVALID_OPERATION", "Expected JSON request body.")
        if not isinstance(body, dict) or not isinstance(body.get("command_id"), str):
            return _err_response(400, "INVALID_OPERATION", "window/result requires command_id string.")
        lease_raw = body.get("commit_lease_token")
        status_code, payload = manager.submit_window_result(
            request.headers.get("x-musicbox-window-token"),
            command_id=body["command_id"],
            result_payload=body.get("result") if isinstance(body.get("result"), dict) else body,
            commit_lease_token=str(lease_raw) if isinstance(lease_raw, str) else None,
        )
        return JSONResponse(status_code=status_code, content=payload, headers={"Cache-Control": "no-store"})

    @router.post("/window/close")
    async def window_close(request: Request) -> JSONResponse:
        guard = _validate_loopback_and_origin(request)
        if guard is not None:
            return guard
        win_tok = request.headers.get("x-musicbox-window-token")
        reason = "会话已由工作台断开或关闭。"
        reason_code = "USER_DISCONNECTED"
        try:
            raw_bytes = await request.body()
            if raw_bytes:
                body = json.loads(raw_bytes.decode("utf-8"))
                if isinstance(body, dict):
                    if not win_tok and isinstance(body.get("window_token"), str):
                        win_tok = body["window_token"]
                    if isinstance(body.get("reason"), str) and body["reason"].strip():
                        reason = body["reason"].strip()[:200]
                    if isinstance(body.get("reason_code"), str) and body["reason_code"].strip():
                        reason_code = body["reason_code"].strip()[:64]
        except Exception:
            pass
        status_code, payload = manager.close_window_session(win_tok, reason=reason, reason_code=reason_code)
        return JSONResponse(status_code=status_code, content=payload, headers={"Cache-Control": "no-store"})

    @router.get("/diagnostics")
    async def agent_diagnostics(request: Request) -> JSONResponse:
        guard = _validate_loopback_and_origin(request)
        if guard is not None:
            return guard
        return JSONResponse(status_code=200, content=manager.get_diagnostics(), headers={"Cache-Control": "no-store"})

    @router.post("/connect")
    async def agent_connect(request: Request) -> JSONResponse:
        guard = _validate_loopback_and_origin(request)
        if guard is not None:
            return guard
        try:
            body = await request.json()
        except Exception:
            return _err_response(400, "INVALID_OPERATION", "Expected JSON request body.")
        if not isinstance(body, dict) or not isinstance(body.get("pair_code"), str):
            return _err_response(400, "INVALID_OPERATION", "connect requires pair_code string.")
        status_code, payload = manager.connect_with_pair_code(body["pair_code"])
        return JSONResponse(status_code=status_code, content=payload, headers={"Cache-Control": "no-store"})

    @router.post("/tools/{tool_name}")
    async def agent_tool(tool_name: str, request: Request) -> JSONResponse:
        guard = _validate_loopback_and_origin(request)
        if guard is not None:
            return guard
        try:
            body = await request.json()
        except Exception:
            body = {}
        if not isinstance(body, dict):
            return _err_response(400, "INVALID_OPERATION", "Tool payload must be a JSON object.")
        wait_timeout_s = 12.0 if tool_kind_long(tool_name) else 10.0
        status_code, payload = await manager.invoke_agent_tool(
            _extract_bearer_token(request),
            tool_name.strip(),
            body,
            wait_timeout_s=wait_timeout_s,
        )
        return JSONResponse(status_code=status_code, content=payload, headers={"Cache-Control": "no-store"})

    return router


def tool_kind_long(tool_name: str) -> bool:
    return tool_name.strip() in ("validate", "get_overview", "arrange_preview")
