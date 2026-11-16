"""Frozen Windows desktop entrypoint hosting embedded FastAPI + WebView2 workbench."""
from __future__ import annotations

import datetime as dt
import logging
from multiprocessing import freeze_support
import os
from pathlib import Path
import secrets
import sys
import threading
import time
import webbrowser

import uvicorn

from musicbox_desktop import (
    APP_VERSION,
    DESKTOP_HOST,
    DESKTOP_PORT,
    DISPLAY_TITLE,
    WEBVIEW2_DOWNLOAD_URL,
)
from musicbox_desktop.bridge import DesktopSaveBridge
from musicbox_desktop.runtime import (
    SingleInstanceGuard,
    clear_instance_state,
    configure_windowed_stdio_and_logging,
    detect_webview2_runtime,
    ensure_frozen_paths,
    focus_existing_window,
    probe_port_available,
    resolve_app_data_dir,
    resolve_dist_dir,
    show_native_error,
    show_native_info,
    verify_self_server,
    wait_for_existing_instance,
    write_instance_state,
)

logger = logging.getLogger("musicbox_desktop")


def _wait_server_ready(
    base_url: str,
    instance_id: str,
    server_errors: list[BaseException],
    timeout_s: float = 15.0,
) -> tuple[bool, str]:
    deadline = time.monotonic() + timeout_s
    last_reason = "startup timeout"
    while time.monotonic() < deadline:
        if server_errors:
            return False, f"后台服务启动失败: {server_errors[0]}"
        ok, reason = verify_self_server(base_url, instance_id)
        if ok:
            return True, "ok"
        last_reason = reason
        time.sleep(0.15)
    return False, last_reason


def _get_native_hwnd(window: object) -> int:
    try:
        from webview.platforms.winforms import BrowserView

        uid = getattr(window, "uid", None)
        form = BrowserView.instances.get(uid)
        if form is not None:
            return int(form.Handle.ToInt64())
    except Exception:
        pass
    return 0


def _pump_brief_pending_autosave(bridge: DesktopSaveBridge, max_wait_s: float = 0.6) -> None:
    pending, failed, _ = bridge._snapshot_draft_state()
    if not pending or failed:
        return
    try:
        import System.Windows.Forms as WinForms  # type: ignore[import-untyped]
    except Exception:
        return
    deadline = time.monotonic() + max_wait_s
    while time.monotonic() < deadline:
        pending, failed, _ = bridge._snapshot_draft_state()
        if not pending or failed:
            return
        WinForms.Application.DoEvents()
        time.sleep(0.02)


def _run_desktop_app(bundle_root: Path, data_dir: Path, log_file: Path) -> int:
    dist_dir = resolve_dist_dir(bundle_root)
    if not (dist_dir / "index.html").is_file():
        msg = f"未找到内置前端资源（缺少 {dist_dir / 'index.html'}），安装包可能不完整。"
        logger.error(msg)
        show_native_error(DISPLAY_TITLE, msg)
        return 4

    wv2 = detect_webview2_runtime()
    if not wv2.available:
        msg = (
            f"{wv2.reason or '未检测到可用的 Microsoft Edge WebView2 运行时。'}\n\n"
            "本桌面工作台依赖系统 WebView2（Chromium 内核），不会退回旧版 IE 引擎。\n\n"
            f"是否立即打开微软官方 WebView2 Runtime 下载页？\n{WEBVIEW2_DOWNLOAD_URL}"
        )
        logger.error("WebView2 missing/ineligible: %s", wv2)
        res = show_native_error(DISPLAY_TITLE, msg, yes_no=True)
        if res == 6:  # IDYES
            webbrowser.open(WEBVIEW2_DOWNLOAD_URL)
        return 3

    base_url = f"http://{DESKTOP_HOST}:{DESKTOP_PORT}"
    guard = SingleInstanceGuard()
    acquired = guard.acquire()
    if not acquired:
        existing = wait_for_existing_instance(data_dir, base_url, timeout_s=4.0)
        if existing:
            focused = focus_existing_window(int(existing.get("hwnd") or 0))
            logger.info("Duplicate desktop launch detected; focused=%s existing_pid=%s", focused, existing.get("pid"))
            show_native_info(
                DISPLAY_TITLE,
                f"三十音八音盒工作台已在运行中（{base_url}/）。\n"
                + ("已为您切换到现有窗口。" if focused else "请切换到已打开的工作台窗口继续操作。"),
            )
            guard.release()
            return 0
        guard.release()
        show_native_error(
            DISPLAY_TITLE,
            f"检测到端口 {DESKTOP_HOST}:{DESKTOP_PORT} 已被其他工作台或程序占用，本次不会再开第二个窗口。",
        )
        return 2

    if not probe_port_available(DESKTOP_HOST, DESKTOP_PORT):
        guard.release()
        msg = (
            f"本地端口 {DESKTOP_HOST}:{DESKTOP_PORT} 已被其他程序占用，不能启动桌面工作台，"
            "也不会连接陌生服务或强行终止占用进程。\n\n请先关闭占用 41745 端口的程序后再试。"
        )
        logger.error("Port %s:%d occupied by foreign process", DESKTOP_HOST, DESKTOP_PORT)
        show_native_error(DISPLAY_TITLE, msg)
        return 2

    instance_id = secrets.token_hex(16)
    os.environ["MUSICBOX_INSTANCE_ID"] = instance_id

    from musicbox_web.app import create_app

    app = create_app(dist_dir=dist_dir)
    config = uvicorn.Config(
        app,
        host=DESKTOP_HOST,
        port=DESKTOP_PORT,
        log_config=None,
        access_log=False,
        timeout_graceful_shutdown=1,
    )
    server = uvicorn.Server(config)
    server_errors: list[BaseException] = []

    def _run_server() -> None:
        try:
            server.run()
        except BaseException as exc:  # pragma: no cover - captured via list
            server_errors.append(exc)
            logger.exception("Embedded backend exited unexpectedly")

    server_thread = threading.Thread(target=_run_server, name="musicbox-uvicorn", daemon=True)
    server_thread.start()

    ok, reason = _wait_server_ready(base_url, instance_id, server_errors, timeout_s=15.0)
    if not ok:
        server.should_exit = True
        server_thread.join(timeout=3.0)
        guard.release()
        logger.error("Self-server health check failed: %s (log=%s)", reason, log_file)
        show_native_error(
            DISPLAY_TITLE,
            f"内置工作台服务自检失败：{reason}\n\n日志文件：{log_file}",
        )
        return 5

    import webview

    webview2_dir = data_dir / "webview2"
    webview2_dir.mkdir(parents=True, exist_ok=True)
    bridge = DesktopSaveBridge(host=DESKTOP_HOST, port=DESKTOP_PORT, webview2_version=wv2.version)

    window = webview.create_window(
        title=f"{DISPLAY_TITLE} ({APP_VERSION})",
        url=f"{base_url}/",
        js_api=bridge,
        width=1360,
        height=860,
        min_size=(1024, 700),
        confirm_close=False,
    )
    assert window is not None
    bridge._bind_window(window)

    def _on_shown() -> None:
        if webview.renderer != "edgechromium":
            logger.error("Unexpected renderer %r instead of edgechromium", webview.renderer)
            window.destroy()
            return
        hwnd = _get_native_hwnd(window)
        write_instance_state(
            data_dir,
            {
                "pid": os.getpid(),
                "hwnd": hwnd,
                "instance_id": instance_id,
                "host": DESKTOP_HOST,
                "port": DESKTOP_PORT,
                "version": APP_VERSION,
                "webview2_version": wv2.version,
                "started_at": dt.datetime.now(dt.timezone.utc).isoformat(),
            },
        )
        logger.info("Window shown (renderer=%s, webview2=%s, hwnd=%s)", webview.renderer, wv2.version, hwnd)

    def _on_closing() -> bool:
        _pump_brief_pending_autosave(bridge, max_wait_s=0.6)
        pending, failed, err_msg = bridge._snapshot_draft_state()
        if not pending and not failed:
            return True
        try:
            import System.Windows.Forms as WinForms  # type: ignore[import-untyped]
            from webview.platforms.winforms import BrowserView

            form = BrowserView.instances.get(window.uid)
            detail = err_msg or ("本地草稿仍在写入中" if pending else "本地草稿保存异常")
            res = WinForms.MessageBox.Show(
                form,
                f"最新草稿尚未确认成功保存到本地草稿库（{detail}）。\n\n"
                "建议先取消退出，点击顶部「保存工程」备份为 .musicbox.json。\n\n"
                "是否返回工作台继续保存？（选「否」将直接退出）",
                DISPLAY_TITLE,
                WinForms.MessageBoxButtons.YesNo,
                WinForms.MessageBoxIcon.Warning,
            )
            return res == WinForms.DialogResult.No
        except Exception:
            return True

    def _on_closed() -> None:
        logger.info("Window closed; requesting backend shutdown")
        server.should_exit = True

    window.events.shown += _on_shown
    window.events.closing += _on_closing
    window.events.closed += _on_closed

    try:
        webview.start(
            gui="edgechromium",
            private_mode=False,
            storage_path=str(webview2_dir),
            debug=False,
        )
        if webview.renderer and webview.renderer != "edgechromium":
            show_native_error(
                DISPLAY_TITLE,
                f"当前未能启用 WebView2 Chromium 内核（实际：{webview.renderer}），拒绝使用旧版渲染器。",
            )
            return 3
    finally:
        server.should_exit = True
        server_thread.join(timeout=5.0)
        clear_instance_state(data_dir, instance_id)
        guard.release()
        logger.info("Desktop workbench shutdown finished")

    return 0


def main() -> int:
    freeze_support()
    bundle_root = ensure_frozen_paths()
    data_dir = resolve_app_data_dir()
    log_file = configure_windowed_stdio_and_logging(data_dir / "logs")
    logger.info("Starting %s desktop shell (%s), bundle=%s", DISPLAY_TITLE, APP_VERSION, bundle_root)
    try:
        return _run_desktop_app(bundle_root, data_dir, log_file)
    except Exception as exc:
        logger.exception("Unhandled fatal error in desktop shell")
        show_native_error(
            DISPLAY_TITLE,
            f"桌面工作台启动失败：{exc}\n\n请查看日志：{log_file}",
        )
        return 1


if __name__ == "__main__":
    sys.exit(main())
