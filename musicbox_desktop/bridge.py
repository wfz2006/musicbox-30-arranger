"""Narrow desktop save bridge and draft autosave state tracker."""
from __future__ import annotations

import base64
import binascii
import logging
import os
from pathlib import Path
import threading
from typing import Any

from musicbox_desktop import APP_NAME, APP_VERSION, DESKTOP_HOST, DESKTOP_PORT
from musicbox_desktop.runtime import is_desktop_origin, sanitize_save_filename

logger = logging.getLogger("musicbox_desktop")

MAX_DESKTOP_SAVE_BYTES = 50 * 1024 * 1024

SAVE_DIALOG_SPECS = {
    "project": ("保存八音盒工程", "八音盒工程文件 (*.musicbox.json)|*.musicbox.json", "musicbox.json"),
    "midi": ("导出三十音八音盒 MIDI", "标准 MIDI (*.mid)|*.mid", "mid"),
    "musicxml": ("导出三十音八音盒 MusicXML", "MusicXML 乐谱 (*.musicxml)|*.musicxml", "musicxml"),
}


def default_save_directory() -> Path:
    docs = Path.home() / "Documents"
    if docs.is_dir():
        return docs
    return Path.home()


def _enforce_expected_suffix(chosen_path: Path, kind: str) -> Path:
    name_lower = chosen_path.name.lower()
    if kind == "project":
        if name_lower.endswith(".musicbox.json"):
            return chosen_path
        if name_lower.endswith(".json"):
            stem = chosen_path.name[:-5] or "musicbox_project"
            return chosen_path.with_name(f"{stem}.musicbox.json")
        return chosen_path.with_name(f"{chosen_path.name}.musicbox.json")
    if kind == "midi":
        if name_lower.endswith(".mid"):
            return chosen_path
        return chosen_path.with_name(f"{chosen_path.name}.mid")
    if kind == "musicxml":
        if name_lower.endswith(".musicxml"):
            return chosen_path
        return chosen_path.with_name(f"{chosen_path.name}.musicxml")
    raise ValueError(f"Unsupported save kind: {kind!r}")


class DesktopSaveBridge:
    """Strictly scoped JS API exposing only native SaveFileDialog writes and draft state sync."""

    def __init__(
        self,
        *,
        host: str = DESKTOP_HOST,
        port: int = DESKTOP_PORT,
        webview2_version: str | None = None,
    ) -> None:
        self._host = host
        self._port = port
        self._webview2_version = webview2_version
        self._window: Any = None
        self._save_lock = threading.Lock()
        self._draft_lock = threading.Lock()
        self._draft_pending = False
        self._draft_failed = False
        self._draft_error = ""
        self._last_save_dir: str = str(default_save_directory())

    def _bind_window(self, window: Any) -> None:
        self._window = window

    def _snapshot_draft_state(self) -> tuple[bool, bool, str]:
        with self._draft_lock:
            return self._draft_pending, self._draft_failed, self._draft_error

    def _open_native_save_dialog(
        self,
        *,
        title: str,
        file_filter: str,
        default_ext: str,
        default_filename: str,
    ) -> tuple[str | None, str | None]:
        from System import Action  # type: ignore[import-untyped]
        import System.Windows.Forms as WinForms  # type: ignore[import-untyped]
        from webview.platforms.winforms import BrowserView

        if self._window is None:
            return None, "Desktop window handle is not bound."
        form = BrowserView.instances.get(self._window.uid)
        if form is None:
            return None, "Native window instance is no longer active."

        holder: dict[str, str | None] = {"path": None, "error": None}
        initial_dir = self._last_save_dir if os.path.isdir(self._last_save_dir) else str(default_save_directory())

        def _show() -> None:
            try:
                dialog = WinForms.SaveFileDialog()
                dialog.Title = title
                dialog.Filter = file_filter
                dialog.DefaultExt = default_ext
                dialog.AddExtension = True
                dialog.OverwritePrompt = True
                dialog.RestoreDirectory = True
                dialog.InitialDirectory = initial_dir
                dialog.FileName = default_filename
                res = dialog.ShowDialog(form)
                if res == WinForms.DialogResult.OK and dialog.FileName:
                    holder["path"] = str(dialog.FileName)
            except Exception as exc:
                holder["error"] = str(exc)

        if form.InvokeRequired:
            form.Invoke(Action(_show))
        else:
            _show()

        return holder["path"], holder["error"]

    def get_desktop_info(self) -> dict[str, Any]:
        """Return read-only desktop shell identity metadata."""
        return {
            "desktop": True,
            "appName": APP_NAME,
            "version": APP_VERSION,
            "origin": f"http://{self._host}:{self._port}",
            "webview2Version": self._webview2_version,
        }

    def report_draft_state(self, pending: bool, failed: bool, error: str = "") -> dict[str, bool]:
        """Update desktop close-guard draft autosave state without cross-thread UI deadlocks."""
        current_url_raw = self._window.get_current_url() if self._window is not None else None
        current_url = str(current_url_raw) if current_url_raw is not None else None
        if not is_desktop_origin(current_url, self._host, self._port):
            return {"accepted": False}
        with self._draft_lock:
            self._draft_pending = bool(pending)
            self._draft_failed = bool(failed)
            self._draft_error = str(error or "")[:500]
        return {"accepted": True}

    def save_workbench_file(self, kind: str, suggested_filename: str, content_b64: str) -> dict[str, str]:
        """Save .musicbox.json, .mid, or .musicxml exclusively via a native WinForms SaveFileDialog."""
        if kind not in SAVE_DIALOG_SPECS:
            return {"status": "error", "error": f"不支持的桌面保存类型: {kind}"}

        current_url_raw = self._window.get_current_url() if self._window is not None else None
        current_url = str(current_url_raw) if current_url_raw is not None else None
        if not is_desktop_origin(current_url, self._host, self._port):
            logger.warning("Rejected desktop save from unauthorized origin: %r", current_url)
            return {"status": "error", "error": "拒绝非本机工作台页面的写入请求。"}

        if not isinstance(content_b64, str) or not content_b64:
            return {"status": "error", "error": "待保存内容为空。"}

        try:
            raw_bytes = base64.b64decode(content_b64.encode("ascii"), validate=True)
        except (binascii.Error, UnicodeEncodeError, ValueError) as exc:
            return {"status": "error", "error": f"待保存数据编码无效: {exc}"}

        if len(raw_bytes) > MAX_DESKTOP_SAVE_BYTES:
            return {"status": "error", "error": "保存文件超过 50 MB 上限。"}

        clean_default = sanitize_save_filename(suggested_filename, kind)
        title, file_filter, default_ext = SAVE_DIALOG_SPECS[kind]

        with self._save_lock:
            chosen_raw, dialog_err = self._open_native_save_dialog(
                title=title,
                file_filter=file_filter,
                default_ext=default_ext,
                default_filename=clean_default,
            )
            if dialog_err:
                logger.error("Save dialog failed (%s): %s", kind, dialog_err)
                return {"status": "error", "error": f"打开系统保存对话框失败: {dialog_err}"}
            if not chosen_raw:
                return {"status": "cancelled"}

            target_path = _enforce_expected_suffix(Path(chosen_raw), kind)
            try:
                target_path.parent.mkdir(parents=True, exist_ok=True)
                target_path.write_bytes(raw_bytes)
                self._last_save_dir = str(target_path.parent)
                logger.info("Saved %s file (%d bytes)", kind, len(raw_bytes))
                return {"status": "saved", "filename": target_path.name}
            except OSError as exc:
                logger.error("Failed writing %s file: %s", kind, exc)
                return {"status": "error", "error": f"写入磁盘失败: {exc}"}
