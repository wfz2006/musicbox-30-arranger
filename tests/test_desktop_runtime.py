"""Unit tests for desktop runtime helpers, WebView2 detection, and save bridge guards."""
from __future__ import annotations

import base64
import hashlib
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from musicbox_desktop.bridge import DesktopSaveBridge, NativeSaveSelection
from musicbox_desktop.runtime import (
    detect_webview2_runtime,
    is_desktop_origin,
    resolve_app_data_dir,
    sanitize_save_filename,
    verify_self_server,
)


class _StubWindow:
    def __init__(self, url: str | None) -> None:
        self._url = url

    def get_current_url(self) -> str | None:
        return self._url


class TestDesktopRuntimeAndBridge(unittest.TestCase):
    def test_app_data_dir_uses_localappdata_musicbox_workbench(self) -> None:
        p = resolve_app_data_dir({"LOCALAPPDATA": r"D:\Users\demo\AppData\Local"})
        self.assertEqual(p, Path(r"D:\Users\demo\AppData\Local\MusicBoxWorkbench").resolve())

    def test_detect_webview2_runtime_handles_valid_old_and_missing(self) -> None:
        def valid_reader(hive: str, subkey: str, value: str, wow64: bool) -> object:
            if "NDP" in subkey:
                return 533320
            if "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" in subkey and wow64:
                return "145.0.3800.82"
            raise FileNotFoundError(subkey)

        ok = detect_webview2_runtime(reg_reader=valid_reader)
        self.assertTrue(ok.available)
        self.assertEqual(ok.version, "145.0.3800.82")

        def old_reader(hive: str, subkey: str, value: str, wow64: bool) -> object:
            if "NDP" in subkey:
                return 533320
            if "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" in subkey:
                return "85.0.500.0"
            raise FileNotFoundError(subkey)

        too_old = detect_webview2_runtime(reg_reader=old_reader)
        self.assertFalse(too_old.available)
        self.assertIn("WebView2", too_old.reason or "")

        def missing_reader(hive: str, subkey: str, value: str, wow64: bool) -> object:
            if "NDP" in subkey:
                return 533320
            raise FileNotFoundError(subkey)

        missing = detect_webview2_runtime(reg_reader=missing_reader)
        self.assertFalse(missing.available)

    def test_verify_self_server_rejects_fake_health_and_accepts_owned_instance(self) -> None:
        def fake_health(url: str, _timeout: float) -> tuple[int, dict[str, str], str]:
            if url.endswith("/api/v1/health"):
                return 200, {}, '{"status": "ok"}'
            return 200, {}, "<html>other app</html>"

        ok, reason = verify_self_server("http://127.0.0.1:41745", "token-123", http_get=fake_health)
        self.assertFalse(ok)
        self.assertIn("Instance-Id", reason)

        def own_server(url: str, _timeout: float) -> tuple[int, dict[str, str], str]:
            if url.endswith("/api/v1/health"):
                return 200, {"X-Musicbox-Instance-Id": "token-123"}, '{"status": "ok"}'
            return 200, {}, "<html><title>三十音八音盒工作台</title></html>"

        ok2, reason2 = verify_self_server("http://127.0.0.1:41745", "token-123", http_get=own_server)
        self.assertTrue(ok2)
        self.assertEqual(reason2, "ok")

    def test_origin_and_filename_sanitization(self) -> None:
        self.assertTrue(is_desktop_origin("http://127.0.0.1:41745/"))
        self.assertFalse(is_desktop_origin("http://127.0.0.1:41735/"))
        self.assertFalse(is_desktop_origin("https://example.com/"))

        self.assertEqual(sanitize_save_filename(r"..\..\foo:bar.json", "project"), "foo_bar.musicbox.json")
        self.assertEqual(sanitize_save_filename("demo.midi", "midi"), "demo.mid")
        self.assertEqual(sanitize_save_filename("demo.xml", "musicxml"), "demo.musicxml")
        with self.assertRaises(ValueError):
            sanitize_save_filename("bad.exe", "exe")

    def test_bridge_rejects_unauthorized_origin_and_writes_dialog_path(self) -> None:
        bridge = DesktopSaveBridge(host="127.0.0.1", port=41745)
        bridge._bind_window(_StubWindow("https://untrusted.example/"))

        b64 = base64.b64encode(b'{"hello":1}').decode("ascii")
        denied = bridge.save_workbench_file("project", "test.musicbox.json", b64)
        self.assertEqual(denied["status"], "error")
        self.assertIn("拒绝", denied["error"])

        bridge._bind_window(_StubWindow("http://127.0.0.1:41745/"))
        with tempfile.TemporaryDirectory(prefix="w6_bridge_") as tmp:
            confirmed = Path(tmp) / "我的 测试 作品.musicbox.json"
            sel = NativeSaveSelection(
                path=str(confirmed),
                overwrite_authorized=False,
                suffix_confirmed=True,
            )
            with patch.object(bridge, "_open_native_save_dialog", return_value=sel):
                res = bridge.save_workbench_file("project", "demo", b64)
            self.assertEqual(res["status"], "saved")
            self.assertEqual(res["filename"], "我的 测试 作品.musicbox.json")
            self.assertEqual(confirmed.read_bytes(), b'{"hello":1}')

            with patch.object(bridge, "_open_native_save_dialog", return_value=NativeSaveSelection(path=None)):
                cancelled = bridge.save_workbench_file("midi", "demo.mid", base64.b64encode(b"MThd").decode("ascii"))
            self.assertEqual(cancelled, {"status": "cancelled"})

    def test_unconfirmed_suffix_rewrite_never_overwrites_existing_targets_all_kinds(self) -> None:
        bridge = DesktopSaveBridge(host="127.0.0.1", port=41745)
        bridge._bind_window(_StubWindow("http://127.0.0.1:41745/"))
        payload = base64.b64encode(b'{"new":true}').decode("ascii")

        with tempfile.TemporaryDirectory(prefix="w6_suffix_") as tmp:
            work = Path(tmp) / "中文 路径"
            work.mkdir()
            for kind, chosen_name, existing_name in (
                ("project", "旧稿.json", "旧稿.musicbox.json"),
                ("midi", "旧稿.demo", "旧稿.demo.mid"),
                ("musicxml", "谱面.backup", "谱面.backup.musicxml"),
            ):
                chosen = work / chosen_name
                existing = work / existing_name
                original_bytes = f"preserve-{kind}".encode("utf-8")
                existing.write_bytes(original_bytes)
                before_sha = hashlib.sha256(original_bytes).hexdigest()
                self.assertFalse(chosen.exists())

                # Simulate dialog returning unnormalized chosen name without user suffix confirmation
                with patch.object(bridge, "_open_native_save_dialog", return_value=(str(chosen), None)):
                    outcome = bridge.save_workbench_file(kind, f"demo.{kind}", payload)
                self.assertEqual(outcome, {"status": "cancelled"})
                self.assertEqual(hashlib.sha256(existing.read_bytes()).hexdigest(), before_sha)
                self.assertFalse(chosen.exists())

                # Even if confirmation UI returns False explicitly (user declined), preserve original
                with patch.object(bridge, "_open_native_save_dialog", return_value=(str(chosen), None)):
                    with patch.object(bridge, "_confirm_normalized_target", return_value=False):
                        declined = bridge.save_workbench_file(kind, f"demo.{kind}", payload)
                self.assertEqual(declined, {"status": "cancelled"})
                self.assertEqual(hashlib.sha256(existing.read_bytes()).hexdigest(), before_sha)
                self.assertFalse(chosen.exists())

    def test_existing_target_requires_overwrite_authorization_and_atomic_replace_preserves_on_failure(self) -> None:
        bridge = DesktopSaveBridge(host="127.0.0.1", port=41745)
        bridge._bind_window(_StubWindow("http://127.0.0.1:41745/"))
        new_bytes = b'{"updated":2}'
        new_b64 = base64.b64encode(new_bytes).decode("ascii")

        with tempfile.TemporaryDirectory(prefix="w6_atomic_") as tmp:
            target = Path(tmp) / "已有.musicbox.json"
            old_bytes = b'{"original":1}'
            target.write_bytes(old_bytes)
            old_sha = hashlib.sha256(old_bytes).hexdigest()

            # Non-authorized write must use O_CREAT | O_EXCL and refuse overwriting existing target
            unauth = NativeSaveSelection(path=str(target), overwrite_authorized=False, suffix_confirmed=True)
            with patch.object(bridge, "_open_native_save_dialog", return_value=unauth):
                blocked = bridge.save_workbench_file("project", "已有.musicbox.json", new_b64)
            self.assertEqual(blocked["status"], "error")
            self.assertEqual(hashlib.sha256(target.read_bytes()).hexdigest(), old_sha)

            # Confirmed overwrite failure during replace must leave existing file untruncated and clean temp file
            auth = NativeSaveSelection(path=str(target), overwrite_authorized=True, suffix_confirmed=True)
            with patch.object(bridge, "_open_native_save_dialog", return_value=auth):
                with patch("musicbox_desktop.bridge.os.replace", side_effect=OSError("disk full")):
                    failed = bridge.save_workbench_file("project", "已有.musicbox.json", new_b64)
            self.assertEqual(failed["status"], "error")
            self.assertEqual(hashlib.sha256(target.read_bytes()).hexdigest(), old_sha)
            self.assertEqual([p.name for p in Path(tmp).iterdir()], ["已有.musicbox.json"])

            # Confirmed overwrite success swaps atomically with no leftover temp files
            with patch.object(bridge, "_open_native_save_dialog", return_value=auth):
                ok = bridge.save_workbench_file("project", "已有.musicbox.json", new_b64)
            self.assertEqual(ok, {"status": "saved", "filename": "已有.musicbox.json"})
            self.assertEqual(target.read_bytes(), new_bytes)
            self.assertEqual([p.name for p in Path(tmp).iterdir()], ["已有.musicbox.json"])


if __name__ == "__main__":
    unittest.main()
