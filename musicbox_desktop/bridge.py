"""Narrow desktop save bridge and draft autosave state tracker."""
from __future__ import annotations

import base64
import binascii
import ctypes
from dataclasses import dataclass
import logging
import os
from pathlib import Path
import tempfile
import threading
from typing import Any

from musicbox_desktop import APP_NAME, APP_VERSION, DESKTOP_HOST, DESKTOP_PORT, DISPLAY_TITLE
from musicbox_desktop.runtime import is_desktop_origin, sanitize_save_filename

logger = logging.getLogger("musicbox_desktop")

MAX_DESKTOP_SAVE_BYTES = 50 * 1024 * 1024
MAX_DESKTOP_WAV_BYTES = 180 * 1024 * 1024

SAVE_DIALOG_SPECS = {
    "project": ("保存八音盒工程", "八音盒工程文件 (*.musicbox.json)|*.musicbox.json", "musicbox.json"),
    "midi": ("导出三十音八音盒 MIDI", "标准 MIDI (*.mid)|*.mid", "mid"),
    "arrangement_midi": ("导出编曲 MIDI（保留分轨）", "标准 MIDI (*.mid)|*.mid", "mid"),
    "musicxml": ("导出三十音八音盒 MusicXML", "MusicXML 乐谱 (*.musicxml)|*.musicxml", "musicxml"),
    "wav": ("导出试听 WAV", "立体声音频 (*.wav)|*.wav", "wav"),
}

_MB_YESNO = 0x00000004
_MB_ICONWARNING = 0x00000030
_MB_ICONQUESTION = 0x00000020
_MB_DEFBUTTON1 = 0x00000000
_MB_DEFBUTTON2 = 0x00000100
_MB_SETFOREGROUND = 0x00010000
_IDYES = 6


@dataclass(frozen=True)
class NativeSaveSelection:
    """Resolved SaveFileDialog output including final overwrite/suffix confirmation state."""

    path: str | None
    error: str | None = None
    overwrite_authorized: bool = False
    suffix_confirmed: bool = False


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
    if kind in ("midi", "arrangement_midi"):
        if name_lower.endswith(".mid"):
            return chosen_path
        return chosen_path.with_name(f"{chosen_path.name}.mid")
    if kind == "musicxml":
        if name_lower.endswith(".musicxml"):
            return chosen_path
        return chosen_path.with_name(f"{chosen_path.name}.musicxml")
    if kind == "wav":
        return chosen_path if name_lower.endswith(".wav") else chosen_path.with_name(f"{chosen_path.name}.wav")
    raise ValueError(f"Unsupported save kind: {kind!r}")


def _prompt_native_target_confirmation(
    *,
    chosen_path: Path,
    normalized_path: Path,
    already_exists: bool,
    owner_hwnd: int = 0,
) -> bool:
    """Show a native Win32 confirmation dialog when suffix normalization changed the target filename."""
    if os.name != "nt":
        return False
    user32 = ctypes.windll.user32
    from ctypes import wintypes

    user32.GetActiveWindow.argtypes = []
    user32.GetActiveWindow.restype = wintypes.HWND
    user32.MessageBoxW.argtypes = [wintypes.HWND, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.UINT]
    user32.MessageBoxW.restype = ctypes.c_int
    hwnd = wintypes.HWND(owner_hwnd) if owner_hwnd else user32.GetActiveWindow()
    if already_exists:
        text = (
            f"为符合标准格式，文件名将从「{chosen_path.name}」规范化为：\n"
            f"{normalized_path.name}\n\n"
            f"目标位置已存在同名文件：\n{normalized_path}\n\n"
            "是否确认覆盖该已有文件？\n"
            "（选「是」确认覆盖；选「否」返回保存对话框修改文件名或取消）"
        )
        flags = _MB_YESNO | _MB_ICONWARNING | _MB_DEFBUTTON2 | _MB_SETFOREGROUND
    else:
        text = (
            f"为符合标准格式，文件名将从「{chosen_path.name}」规范化为：\n"
            f"{normalized_path.name}\n\n"
            f"最终保存路径：\n{normalized_path}\n\n"
            "是否确认使用规范后的文件名保存？\n"
            "（选「是」确认保存；选「否」返回保存对话框调整文件名或取消）"
        )
        flags = _MB_YESNO | _MB_ICONQUESTION | _MB_DEFBUTTON1 | _MB_SETFOREGROUND
    return int(user32.MessageBoxW(hwnd, text, DISPLAY_TITLE, flags)) == _IDYES


def _write_exclusive_new_file(target_path: Path, raw_bytes: bytes) -> None:
    """Create a brand-new file using O_CREAT | O_EXCL so an unconfirmed target cannot be overwritten."""
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
    fd = os.open(str(target_path), flags, 0o666)
    completed = False
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(raw_bytes)
            handle.flush()
            os.fsync(handle.fileno())
        completed = True
    finally:
        if not completed:
            try:
                target_path.unlink(missing_ok=True)
            except OSError:
                pass


def _replace_confirmed_file_atomically(target_path: Path, raw_bytes: bytes) -> None:
    """Write full payload to a same-directory temp file before replacing an overwrite-authorized target."""
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{target_path.stem or 'save'}.",
        suffix=".tmp",
        dir=str(target_path.parent),
    )
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(raw_bytes)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, target_path)
    finally:
        if tmp_path.exists():
            try:
                tmp_path.unlink(missing_ok=True)
            except OSError:
                pass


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

    def _confirm_normalized_target(
        self,
        *,
        chosen_path: Path,
        normalized_path: Path,
        already_exists: bool,
    ) -> bool:
        """Confirm normalized target path when a WinForms UI window is active; reject if headless."""
        try:
            from System import Action  # type: ignore[import-untyped]
            from webview.platforms.winforms import BrowserView
        except Exception:
            return False

        uid = getattr(self._window, "uid", None)
        form = BrowserView.instances.get(uid) if uid is not None else None
        if form is None:
            return False

        holder = {"confirmed": False}

        def _ask() -> None:
            holder["confirmed"] = _prompt_native_target_confirmation(
                chosen_path=chosen_path,
                normalized_path=normalized_path,
                already_exists=already_exists,
                owner_hwnd=int(form.Handle.ToInt64()),
            )

        if form.InvokeRequired:
            form.Invoke(Action(_ask))
        else:
            _ask()
        return bool(holder["confirmed"])

    def _open_native_save_dialog(
        self,
        *,
        kind: str,
        title: str,
        file_filter: str,
        default_ext: str,
        default_filename: str,
    ) -> NativeSaveSelection:
        from System import Action  # type: ignore[import-untyped]
        import System.Windows.Forms as WinForms  # type: ignore[import-untyped]
        from webview.platforms.winforms import BrowserView

        if self._window is None:
            return NativeSaveSelection(path=None, error="Desktop window handle is not bound.")
        form = BrowserView.instances.get(self._window.uid)
        if form is None:
            return NativeSaveSelection(path=None, error="Native window instance is no longer active.")

        holder: dict[str, Any] = {
            "path": None,
            "error": None,
            "overwrite_authorized": False,
            "suffix_confirmed": False,
        }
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

                def _on_file_ok(sender: Any, cancel_args: Any) -> None:
                    holder["error"] = None
                    try:
                        raw_str = str(dialog.FileName or "").strip()
                        if not raw_str:
                            return
                        chosen = Path(raw_str)
                        normalized = _enforce_expected_suffix(chosen, kind)
                        already_exists = normalized.exists()
                        if normalized != chosen:
                            # Confirm the rewritten canonical filename & overwrite status BEFORE closing the dialog.
                            confirmed = _prompt_native_target_confirmation(
                                chosen_path=chosen,
                                normalized_path=normalized,
                                already_exists=already_exists,
                            )
                            if not confirmed:
                                dialog.FileName = normalized.name
                                cancel_args.Cancel = True
                                return
                        holder["path"] = str(normalized)
                        holder["overwrite_authorized"] = already_exists
                        holder["suffix_confirmed"] = True
                    except Exception as exc:
                        holder["error"] = str(exc)
                        cancel_args.Cancel = True

                dialog.FileOk += _on_file_ok
                res = dialog.ShowDialog(form)
                if res == WinForms.DialogResult.OK and holder["path"]:
                    return
                holder["path"] = None
                holder["error"] = None
                holder["overwrite_authorized"] = False
                holder["suffix_confirmed"] = False
            except Exception as exc:
                holder["error"] = str(exc)

        if form.InvokeRequired:
            form.Invoke(Action(_show))
        else:
            _show()

        return NativeSaveSelection(
            path=holder["path"],
            error=holder["error"],
            overwrite_authorized=bool(holder["overwrite_authorized"]),
            suffix_confirmed=bool(holder["suffix_confirmed"]),
        )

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
        """Save a workbench project, score or WAV via a confirmed native SaveFileDialog path."""
        if kind not in SAVE_DIALOG_SPECS:
            return {"status": "error", "error": f"不支持的桌面保存类型: {kind}"}

        current_url_raw = self._window.get_current_url() if self._window is not None else None
        current_url = str(current_url_raw) if current_url_raw is not None else None
        if not is_desktop_origin(current_url, self._host, self._port):
            logger.warning("Rejected desktop save from unauthorized origin: %r", current_url)
            return {"status": "error", "error": "拒绝非本机工作台页面的写入请求。"}

        if not isinstance(content_b64, str) or not content_b64:
            return {"status": "error", "error": "待保存内容为空。"}
        byte_limit = MAX_DESKTOP_WAV_BYTES if kind == "wav" else MAX_DESKTOP_SAVE_BYTES
        limit_message = f"保存文件超过 {byte_limit // (1024 * 1024)} MiB 上限。"
        if len(content_b64) > 4 * ((byte_limit + 2) // 3):
            return {"status": "error", "error": limit_message}

        try:
            raw_bytes = base64.b64decode(content_b64.encode("ascii"), validate=True)
        except (binascii.Error, UnicodeEncodeError, ValueError) as exc:
            return {"status": "error", "error": f"待保存数据编码无效: {exc}"}

        if len(raw_bytes) > byte_limit:
            return {"status": "error", "error": limit_message}

        clean_default = sanitize_save_filename(suggested_filename, kind)
        title, file_filter, default_ext = SAVE_DIALOG_SPECS[kind]

        with self._save_lock:
            selection = self._open_native_save_dialog(
                kind=kind,
                title=title,
                file_filter=file_filter,
                default_ext=default_ext,
                default_filename=clean_default,
            )
            if isinstance(selection, NativeSaveSelection):
                chosen_raw = selection.path
                dialog_err = selection.error
                overwrite_authorized = selection.overwrite_authorized
                suffix_confirmed = selection.suffix_confirmed
            else:
                chosen_raw = selection[0] if len(selection) > 0 else None
                dialog_err = selection[1] if len(selection) > 1 else None
                overwrite_authorized = bool(selection[2]) if len(selection) > 2 else False
                suffix_confirmed = bool(selection[3]) if len(selection) > 3 else False

            if dialog_err:
                logger.error("Save dialog failed (%s): %s", kind, dialog_err)
                return {"status": "error", "error": f"打开系统保存对话框失败: {dialog_err}"}
            if not chosen_raw:
                return {"status": "cancelled"}

            chosen_path = Path(chosen_raw)
            target_path = _enforce_expected_suffix(chosen_path, kind)
            if target_path != chosen_path and not suffix_confirmed:
                already_exists = target_path.exists()
                confirmed = self._confirm_normalized_target(
                    chosen_path=chosen_path,
                    normalized_path=target_path,
                    already_exists=already_exists,
                )
                if not confirmed:
                    logger.info(
                        "Aborted unconfirmed normalized save target: %s -> %s",
                        chosen_path.name,
                        target_path.name,
                    )
                    return {"status": "cancelled"}
                overwrite_authorized = already_exists
                suffix_confirmed = True

            try:
                target_path.parent.mkdir(parents=True, exist_ok=True)
                if overwrite_authorized:
                    _replace_confirmed_file_atomically(target_path, raw_bytes)
                else:
                    _write_exclusive_new_file(target_path, raw_bytes)
                self._last_save_dir = str(target_path.parent)
                logger.info(
                    "Saved %s file -> %s (%d bytes, overwrite_authorized=%s)",
                    kind,
                    target_path.name,
                    len(raw_bytes),
                    overwrite_authorized,
                )
                return {"status": "saved", "filename": target_path.name}
            except FileExistsError:
                logger.warning("Refused unconfirmed overwrite of existing file: %s", target_path)
                return {
                    "status": "error",
                    "error": f"目标文件 {target_path.name} 已存在且未经覆盖确认，已保留原文件未写入。",
                }
            except OSError as exc:
                logger.error("Failed writing %s file: %s", kind, exc)
                return {"status": "error", "error": f"写入磁盘失败: {exc}"}
