"""Store an opted-in adapter's credentials for the current Windows sign-in."""
from __future__ import annotations

from dataclasses import dataclass, field
import json
import logging
import re
import sys
from typing import Any

_LOGGER = logging.getLogger("musicbox_agent_mcp.session")
_ERROR_NOT_FOUND = 1168


@dataclass(frozen=True)
class SessionCredentials:
    token: str = field(repr=False)
    window_id: str | None
    boot_id: str | None

    @classmethod
    def from_bridge(cls, data: Any) -> SessionCredentials | None:
        if not isinstance(data, dict):
            return None
        token = data.get("agent_token")
        if not isinstance(token, str) or not token.strip():
            return None
        window_id = data.get("window_id")
        boot_id = data.get("server_boot_id")
        return cls(
            token.strip(),
            window_id if isinstance(window_id, str) and window_id else None,
            boot_id if isinstance(boot_id, str) and boot_id else None,
        )


class WindowsSessionStore:
    def __init__(self, base_url: str, profile: str) -> None:
        if sys.platform != "win32":
            raise ValueError("--remember-session is available only on Windows.")
        if not re.fullmatch(r"[a-z0-9_-]{1,64}", profile):
            raise ValueError("--remember-session requires a short lowercase profile name (a–z, 0–9, _ or -).")
        self._target = f"MusicBoxWorkbench:MCP:v1:{profile}:{base_url}"

    def load(self) -> SessionCredentials | None:
        from win32ctypes.pywin32 import pywintypes, win32cred

        try:
            entry = win32cred.CredRead(self._target, win32cred.CRED_TYPE_GENERIC)
        except pywintypes.error as exc:
            if exc.winerror != _ERROR_NOT_FOUND:
                _LOGGER.warning("Windows sign-in session store could not be read.")
            return None

        if entry["Persist"] != win32cred.CRED_PERSIST_SESSION:
            return None
        try:
            data = json.loads(entry["CredentialBlob"].decode("utf-16-le"))
        except ValueError:
            return None
        session = SessionCredentials.from_bridge(data)
        return session if session and session.window_id and session.boot_id else None

    def remember(self, session: SessionCredentials) -> None:
        from win32ctypes.pywin32 import pywintypes, win32cred

        if not session.boot_id or not session.window_id:
            return
        entry = {
            "TargetName": self._target,
            "Type": win32cred.CRED_TYPE_GENERIC,
            "Persist": win32cred.CRED_PERSIST_SESSION,
            "UserName": "MusicBoxWorkbench",
            "CredentialBlob": json.dumps({
                "agent_token": session.token,
                "server_boot_id": session.boot_id,
                "window_id": session.window_id,
            }),
        }
        try:
            win32cred.CredWrite(entry, 0)
        except pywintypes.error:
            _LOGGER.warning("Windows sign-in session store unavailable. Pairing is usable within this adapter process.")
