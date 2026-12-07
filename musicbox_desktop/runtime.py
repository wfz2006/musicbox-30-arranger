"""Runtime discovery, WebView2 verification, single-instance locking, and path helpers."""
from __future__ import annotations

from collections.abc import Mapping
import ctypes
from ctypes import wintypes
from dataclasses import dataclass
import json
import logging
from logging.handlers import RotatingFileHandler
import os
from pathlib import Path
import re
import socket
import sys
import time
from typing import Any, Callable
import urllib.error
import urllib.request

from musicbox_desktop import APP_NAME, DESKTOP_HOST, DESKTOP_PORT, WEBVIEW2_MIN_VERSION

logger = logging.getLogger("musicbox_desktop")

INVALID_WIN_FILENAME_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]+')
MIN_DOTNET_RELEASE = 394802  # .NET Framework 4.6.2

WEBVIEW2_CLIENT_KEYS = (
    ("{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}", "Microsoft Edge WebView2 Runtime"),
    ("{2CD8A007-E189-409D-A2C8-9AF4EF3C72AA}", "Microsoft Edge WebView2 Beta"),
    ("{0D50BFEC-CD6A-4F9A-964C-C7416E3ACB10}", "Microsoft Edge WebView2 Dev"),
    ("{65C35B14-6C1D-4122-AC46-7148CC9D6497}", "Microsoft Edge WebView2 Canary"),
)


@dataclass(frozen=True)
class WebView2CheckResult:
    available: bool
    version: str | None
    source: str | None
    dotnet_release: int | None
    reason: str | None = None


def resolve_bundle_root() -> Path:
    """Return frozen bundle resource root (_MEIPASS) or repository root in dev runs."""
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        return Path(meipass).resolve()
    return Path(__file__).resolve().parents[1]


def ensure_frozen_paths(bundle_root: Path | None = None) -> Path:
    """Ensure bundled root and tools/ directory are importable when frozen."""
    root = bundle_root or resolve_bundle_root()
    for candidate in (root, root / "tools"):
        candidate_str = str(candidate)
        if candidate.is_dir() and candidate_str not in sys.path:
            sys.path.insert(0, candidate_str)
    return root


def resolve_dist_dir(bundle_root: Path | None = None) -> Path:
    """Resolve built frontend static bundle directory."""
    root = bundle_root or resolve_bundle_root()
    return root / "web" / "dist"


def resolve_app_data_dir(env: Mapping[str, str] | None = None) -> Path:
    """Resolve per-user persistent desktop storage under %LOCALAPPDATA%\\MusicBoxWorkbench."""
    src_env = os.environ if env is None else env
    override = (src_env.get("MUSICBOX_DESKTOP_DATA_DIR") or "").strip()
    if override:
        return Path(override).expanduser().resolve()
    local_app_data = (src_env.get("LOCALAPPDATA") or "").strip()
    if local_app_data:
        return Path(local_app_data).expanduser().resolve() / APP_NAME
    return Path.home().resolve() / "AppData" / "Local" / APP_NAME


def configure_windowed_stdio_and_logging(log_dir: Path) -> Path:
    """Ensure stdio streams exist in --windowed mode and configure bounded log output."""
    log_dir.mkdir(parents=True, exist_ok=True)
    log_file = log_dir / "desktop.log"

    if sys.stdout is None:
        sys.stdout = open(os.devnull, "w", encoding="utf-8")
    if sys.stderr is None:
        sys.stderr = open(os.devnull, "w", encoding="utf-8")

    root_logger = logging.getLogger("musicbox_desktop")
    root_logger.setLevel(logging.INFO)
    if not any(isinstance(h, RotatingFileHandler) for h in root_logger.handlers):
        handler = RotatingFileHandler(log_file, maxBytes=1_000_000, backupCount=2, encoding="utf-8")
        handler.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] %(message)s"))
        root_logger.addHandler(handler)
    return log_file


def _parse_version_tuple(raw: str | None) -> tuple[int, ...] | None:
    if not raw:
        return None
    parts = []
    for piece in str(raw).strip().split("."):
        if not piece.isdigit():
            return None
        parts.append(int(piece))
    return tuple(parts) if parts else None


def is_version_at_least(found: str | None, minimum: str = WEBVIEW2_MIN_VERSION) -> bool:
    """Compare dotted numeric versions cleanly across all segments."""
    found_t = _parse_version_tuple(found)
    min_t = _parse_version_tuple(minimum)
    if found_t is None or min_t is None:
        return False
    max_len = max(len(found_t), len(min_t))
    padded_found = found_t + (0,) * (max_len - len(found_t))
    padded_min = min_t + (0,) * (max_len - len(min_t))
    return padded_found >= padded_min


def _read_registry_value(hive_name: str, subkey: str, value_name: str, wow64_32: bool = False) -> Any:
    import winreg

    hive = getattr(winreg, hive_name)
    access = winreg.KEY_READ | (winreg.KEY_WOW64_32KEY if wow64_32 else winreg.KEY_WOW64_64KEY)
    with winreg.OpenKey(hive, subkey, 0, access) as key:
        val, _ = winreg.QueryValueEx(key, value_name)
        return val


def detect_webview2_runtime(
    reg_reader: Callable[[str, str, str, bool], Any] | None = None,
    custom_runtime_path: str | None = None,
) -> WebView2CheckResult:
    """Detect Windows WebView2 Runtime (>= 86.0.622.0) and .NET Framework (>= 4.6.2) without falling back to MSHTML."""
    reader = reg_reader or _read_registry_value

    if custom_runtime_path:
        custom_dir = Path(custom_runtime_path)
        if custom_dir.exists():
            return WebView2CheckResult(
                available=True,
                version="custom",
                source=str(custom_dir),
                dotnet_release=None,
            )

    dotnet_release: int | None = None
    try:
        raw_rel = reader("HKEY_LOCAL_MACHINE", r"SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full", "Release", False)
        dotnet_release = int(raw_rel)
    except Exception:
        dotnet_release = None

    if dotnet_release is None or dotnet_release < MIN_DOTNET_RELEASE:
        return WebView2CheckResult(
            available=False,
            version=None,
            source=None,
            dotnet_release=dotnet_release,
            reason="缺少 .NET Framework 4.6.2 或更高版本，无法承载 WebView2 窗口。",
        )

    for client_guid, label in WEBVIEW2_CLIENT_KEYS:
        lookups = (
            ("HKEY_LOCAL_MACHINE", rf"SOFTWARE\Microsoft\EdgeUpdate\Clients\{client_guid}", True),
            ("HKEY_LOCAL_MACHINE", rf"SOFTWARE\Microsoft\EdgeUpdate\Clients\{client_guid}", False),
            ("HKEY_CURRENT_USER", rf"Software\Microsoft\EdgeUpdate\Clients\{client_guid}", False),
        )
        for hive_name, subkey, wow64_32 in lookups:
            try:
                pv = reader(hive_name, subkey, "pv", wow64_32)
            except Exception:
                continue
            pv_str = str(pv).strip() if pv is not None else ""
            if is_version_at_least(pv_str, WEBVIEW2_MIN_VERSION):
                return WebView2CheckResult(
                    available=True,
                    version=pv_str,
                    source=f"{label} ({hive_name})",
                    dotnet_release=dotnet_release,
                )

    return WebView2CheckResult(
        available=False,
        version=None,
        source=None,
        dotnet_release=dotnet_release,
        reason="未检测到 Microsoft Edge WebView2 Runtime（版本需 >= 86.0.622.0）。",
    )


def probe_port_available(host: str = DESKTOP_HOST, port: int = DESKTOP_PORT) -> bool:
    """Return True if host:port can be bound exclusively right now."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        sock.bind((host, port))
        return True
    except OSError:
        return False
    finally:
        sock.close()


_NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _default_http_get(url: str, timeout: float = 1.5) -> tuple[int, dict[str, str], str]:
    req = urllib.request.Request(url, method="GET")
    with _NO_PROXY_OPENER.open(req, timeout=timeout) as resp:
        headers = {k.lower(): v for k, v in resp.headers.items()}
        body = resp.read().decode("utf-8", errors="replace")
        return int(resp.status), headers, body


def verify_self_server(
    base_url: str,
    expected_instance_id: str,
    expected_title_marker: str = "八音盒工作台",
    http_get: Callable[[str, float], tuple[int, dict[str, str], str]] | None = None,
) -> tuple[bool, str]:
    """Verify both /api/v1/health instance header and served frontend HTML belong to this instance."""
    getter = http_get or _default_http_get
    clean_base = base_url.rstrip("/")

    try:
        status_h, headers_h, body_h = getter(f"{clean_base}/api/v1/health", 1.5)
    except Exception as exc:
        return False, f"health probe failed: {exc}"

    if status_h != 200:
        return False, f"unexpected health status: {status_h}"
    norm_headers = {k.lower(): v for k, v in headers_h.items()}
    if norm_headers.get("x-musicbox-instance-id", "").strip() != expected_instance_id:
        return False, "X-Musicbox-Instance-Id mismatch"
    try:
        health_json = json.loads(body_h)
    except Exception:
        return False, "invalid health JSON"
    if health_json.get("status") != "ok":
        return False, f"health status not ok: {health_json}"

    try:
        status_r, _, body_r = getter(f"{clean_base}/", 1.5)
    except Exception as exc:
        return False, f"root page probe failed: {exc}"

    if status_r != 200 or expected_title_marker not in body_r:
        return False, "root HTML missing workbench marker"
    return True, "ok"


def is_desktop_origin(url: str | None, host: str = DESKTOP_HOST, port: int = DESKTOP_PORT) -> bool:
    """Verify JS bridge caller belongs strictly to the desktop loopback origin."""
    if not url:
        return False
    expected = f"http://{host}:{port}"
    return url == expected or url.startswith(f"{expected}/")


def sanitize_save_filename(raw_name: str, kind: str) -> str:
    """Sanitize suggested filename and enforce canonical workbench file extension."""
    stem_base = Path(raw_name or "musicbox_output").name
    cleaned = INVALID_WIN_FILENAME_RE.sub("_", stem_base).strip(" .") or "musicbox_output"
    lower = cleaned.lower()

    if kind == "project":
        for suffix in (".musicbox.json", ".json"):
            if lower.endswith(suffix):
                cleaned = cleaned[: -len(suffix)]
                break
        cleaned = (cleaned.strip(" .") or "musicbox_project")
        return f"{cleaned}.musicbox.json"

    if kind in ("midi", "arrangement_midi"):
        for suffix in (".midi", ".mid"):
            if lower.endswith(suffix):
                cleaned = cleaned[: -len(suffix)]
                break
        cleaned = (cleaned.strip(" .") or "musicbox_export")
        return f"{cleaned}.mid"

    if kind == "wav":
        if lower.endswith(".wav"):
            cleaned = cleaned[:-4]
        return f"{cleaned.strip(' .') or 'musicbox_audio'}.wav"

    if kind == "musicxml":
        for suffix in (".musicxml", ".xml", ".mxl"):
            if lower.endswith(suffix):
                cleaned = cleaned[: -len(suffix)]
                break
        cleaned = (cleaned.strip(" .") or "musicbox_export")
        return f"{cleaned}.musicxml"

    raise ValueError(f"Unsupported workbench save kind: {kind!r}")


class SingleInstanceGuard:
    """Windows named mutex guard preventing multiple instances on fixed port 41745."""

    ERROR_ALREADY_EXISTS = 183

    def __init__(self, name: str = r"Local\MusicBoxWorkbench.Desktop.41745") -> None:
        self._name = name
        self._handle: int | None = None
        self.already_running = False

    def acquire(self) -> bool:
        if sys.platform != "win32":
            return True
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateMutexW.argtypes = [ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR]
        kernel32.CreateMutexW.restype = wintypes.HANDLE
        handle = kernel32.CreateMutexW(None, False, self._name)
        err = ctypes.get_last_error()
        if not handle:
            return False
        self._handle = int(handle)
        if err == self.ERROR_ALREADY_EXISTS:
            self.already_running = True
            return False
        return True

    def release(self) -> None:
        if sys.platform == "win32" and self._handle:
            ctypes.windll.kernel32.CloseHandle(wintypes.HANDLE(self._handle))
            self._handle = None


def instance_state_path(data_dir: Path) -> Path:
    return data_dir / "desktop-instance.json"


def write_instance_state(data_dir: Path, payload: dict[str, Any]) -> None:
    data_dir.mkdir(parents=True, exist_ok=True)
    tmp = instance_state_path(data_dir).with_suffix(".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(instance_state_path(data_dir))


def read_instance_state(data_dir: Path) -> dict[str, Any] | None:
    p = instance_state_path(data_dir)
    if not p.is_file():
        return None
    try:
        raw = json.loads(p.read_text(encoding="utf-8"))
        return raw if isinstance(raw, dict) else None
    except Exception:
        return None


def clear_instance_state(data_dir: Path, instance_id: str) -> None:
    p = instance_state_path(data_dir)
    current = read_instance_state(data_dir)
    if current and current.get("instance_id") != instance_id:
        return
    try:
        p.unlink(missing_ok=True)
    except Exception:
        pass


def focus_existing_window(hwnd: int) -> bool:
    """Restore and focus an existing desktop workbench window if valid."""
    if sys.platform != "win32" or not hwnd:
        return False
    try:
        user32 = ctypes.windll.user32
        if not user32.IsWindow(wintypes.HWND(hwnd)):
            return False
        sw_restore = 9
        user32.ShowWindow(wintypes.HWND(hwnd), sw_restore)
        user32.SetForegroundWindow(wintypes.HWND(hwnd))
        return True
    except Exception:
        return False


def wait_for_existing_instance(data_dir: Path, base_url: str, timeout_s: float = 4.0) -> dict[str, Any] | None:
    """Wait briefly for an already-starting instance to publish and pass health verification."""
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        state = read_instance_state(data_dir)
        if state and state.get("instance_id"):
            ok, _ = verify_self_server(base_url, str(state["instance_id"]))
            if ok:
                return state
        time.sleep(0.15)
    return None


def show_native_error(title: str, message: str, yes_no: bool = False) -> int:
    """Show native Windows MessageBox without requiring WinForms or console."""
    if sys.platform != "win32":
        return 0
    flags = 0x00000010 | 0x00040000  # MB_ICONERROR | MB_TOPMOST
    if yes_no:
        flags |= 0x00000004  # MB_YESNO
    return int(ctypes.windll.user32.MessageBoxW(None, message, title, flags))


def show_native_info(title: str, message: str) -> int:
    if sys.platform != "win32":
        return 0
    flags = 0x00000040 | 0x00040000  # MB_ICONINFORMATION | MB_TOPMOST
    return int(ctypes.windll.user32.MessageBoxW(None, message, title, flags))
