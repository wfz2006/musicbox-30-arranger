#!/usr/bin/env python3
"""Regression tests for start-musicbox.ps1 Windows launcher & ownership safety."""
from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import time
import unittest
import urllib.request

sys.dont_write_bytecode = True

REPO_ROOT = Path(__file__).resolve().parents[1]
LAUNCHER = REPO_ROOT / "start-musicbox.ps1"
RUNTIME_STATE = REPO_ROOT / ".musicbox-runtime" / "server-state.json"
HOST = "127.0.0.1"
PORT = 41735


def _is_port_listening(host: str, port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.4)
        return s.connect_ex((host, port)) == 0


def _wait_port_state(host: str, port: int, *, want_open: bool, timeout_s: float = 10.0) -> None:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if _is_port_listening(host, port) == want_open:
            return
        time.sleep(0.1)
    raise TimeoutError(f"Port {host}:{port} did not reach open={want_open} within {timeout_s}s")


def _run_ps(ps_exe: str, args: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    cmd = [ps_exe, "-NoProfile"]
    if Path(ps_exe).name.lower() == "powershell.exe":
        cmd.extend(["-ExecutionPolicy", "Bypass"])
    cmd.extend(["-File", str(args[0]), *args[1:]])
    return subprocess.run(
        cmd,
        cwd=str(cwd),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=45,
    )


class LauncherRegressionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.assertFalse(
            _is_port_listening(HOST, PORT),
            f"Port {HOST}:{PORT} is already occupied before test; keep 41735 free for launcher tests.",
        )
        self._tmp_root = REPO_ROOT / ".tmp_test_launcher"
        if self._tmp_root.exists():
            shutil.rmtree(self._tmp_root, ignore_errors=True)
        self._tmp_root.mkdir(parents=True, exist_ok=True)
        self._subprocs: list[subprocess.Popen[str]] = []

    def tearDown(self) -> None:
        for p in self._subprocs:
            if p.poll() is None:
                if os.name == "nt":
                    subprocess.run(["taskkill", "/PID", str(p.pid), "/T", "/F"], capture_output=True)
                else:
                    p.terminate()
                try:
                    p.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    p.kill()
            for stream in (p.stdout, p.stderr):
                if stream is not None:
                    try:
                        stream.close()
                    except Exception:
                        pass
        if RUNTIME_STATE.exists() and LAUNCHER.is_file():
            try:
                _run_ps("pwsh", [str(LAUNCHER), "-Stop"], cwd=REPO_ROOT)
            except Exception:
                pass
        # Remove any NTFS junctions before shutil.rmtree to guarantee targets stay untouched
        for root_dir, dirnames, _ in os.walk(self._tmp_root, topdown=True):
            for dname in list(dirnames):
                cand = Path(root_dir) / dname
                if cand.is_junction():
                    cand.rmdir()
                    dirnames.remove(dname)
        shutil.rmtree(self._tmp_root, ignore_errors=True)

    def test_missing_venv_and_missing_dist_from_chinese_space_external_cwd(self) -> None:
        self.assertTrue(LAUNCHER.is_file(), f"Missing launcher {LAUNCHER}")
        ext_cwd = self._tmp_root / "外部 工作目录"
        ext_cwd.mkdir(parents=True, exist_ok=True)

        # Case A: missing .venv
        no_venv = self._tmp_root / "测试 目录 缺环境"
        no_venv.mkdir(parents=True, exist_ok=True)
        shutil.copy2(LAUNCHER, no_venv / "start-musicbox.ps1")
        res_venv = _run_ps("powershell.exe", [str(no_venv / "start-musicbox.ps1"), "-NoOpen"], cwd=ext_cwd)
        self.assertNotEqual(res_venv.returncode, 0)
        combined_venv = res_venv.stdout + "\n" + res_venv.stderr
        self.assertIn("uv venv", combined_venv)

        # Case B: .venv python exists, web/dist missing
        no_dist = self._tmp_root / "测试 目录 缺构建"
        (no_dist / ".venv" / "Scripts").mkdir(parents=True, exist_ok=True)
        shutil.copy2(LAUNCHER, no_dist / "start-musicbox.ps1")
        shutil.copy2(REPO_ROOT / ".venv" / "Scripts" / "python.exe", no_dist / ".venv" / "Scripts" / "python.exe")
        res_dist = _run_ps("powershell.exe", [str(no_dist / "start-musicbox.ps1"), "-NoOpen"], cwd=ext_cwd)
        self.assertNotEqual(res_dist.returncode, 0)
        combined_dist = res_dist.stdout + "\n" + res_dist.stderr
        self.assertIn("npm.cmd --prefix web run build", combined_dist)

    def test_imposter_health_server_is_detected_reported_and_not_killed(self) -> None:
        self.assertTrue(LAUNCHER.is_file(), f"Missing launcher {LAUNCHER}")
        imposter_code = (
            "import json\n"
            "from http.server import BaseHTTPRequestHandler, HTTPServer\n"
            "class H(BaseHTTPRequestHandler):\n"
            "  def do_GET(self):\n"
            "    body = json.dumps({'status': 'ok'}).encode()\n"
            "    self.send_response(200)\n"
            "    self.send_header('Content-Type', 'application/json')\n"
            "    self.send_header('Content-Length', str(len(body)))\n"
            "    self.end_headers()\n"
            "    self.wfile.write(body)\n"
            "  def log_message(self, *a): pass\n"
            "HTTPServer(('127.0.0.1', 41735), H).serve_forever()\n"
        )
        imposter = subprocess.Popen(
            [getattr(sys, "_base_executable", sys.executable), "-c", imposter_code],
            cwd=str(self._tmp_root),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self._subprocs.append(imposter)
        _wait_port_state(HOST, PORT, want_open=True, timeout_s=8.0)

        res = _run_ps("pwsh", [str(LAUNCHER), "-NoOpen"], cwd=self._tmp_root)
        self.assertNotEqual(res.returncode, 0)
        out = res.stdout + "\n" + res.stderr
        self.assertIn("127.0.0.1:41735", out)
        self.assertIn(str(imposter.pid), out)
        # Must NOT kill or replace the imposter process
        self.assertIsNone(imposter.poll())

        # Stopping untracked launcher must NEVER kill by port
        res_stop = _run_ps("pwsh", [str(LAUNCHER), "-Stop"], cwd=self._tmp_root)
        self.assertEqual(res_stop.returncode, 0)
        time.sleep(0.3)
        self.assertIsNone(imposter.poll())

    def test_start_verify_ownership_stop_and_restart_with_ps51_and_pwsh(self) -> None:
        self.assertTrue(LAUNCHER.is_file(), f"Missing launcher {LAUNCHER}")
        ext_cwd = self._tmp_root / "外部 启动路径"
        ext_cwd.mkdir(parents=True, exist_ok=True)

        # Start using Windows PowerShell 5.1 from external CWD
        res_start = _run_ps("powershell.exe", [str(LAUNCHER), "-NoOpen"], cwd=ext_cwd)
        self.assertEqual(res_start.returncode, 0, msg=res_start.stdout + "\n" + res_start.stderr)
        self.assertIn("http://127.0.0.1:41735/", res_start.stdout)
        self.assertTrue(RUNTIME_STATE.is_file())
        state = json.loads(RUNTIME_STATE.read_text(encoding="utf-8"))
        instance_id = state["instance_id"]

        with urllib.request.urlopen(f"http://{HOST}:{PORT}/api/v1/health", timeout=3) as resp:
            self.assertEqual(resp.status, 200)
            self.assertEqual(json.loads(resp.read().decode("utf-8")), {"status": "ok"})
            self.assertEqual(resp.headers.get("X-Musicbox-Instance-Id"), instance_id)

        with urllib.request.urlopen(f"http://{HOST}:{PORT}/", timeout=3) as root_resp:
            self.assertEqual(root_resp.status, 200)
            html = root_resp.read().decode("utf-8", errors="replace")
            self.assertIn("30 音八音盒工作台", html)

        # Status reports tracked PID and health token
        res_status = _run_ps("pwsh", [str(LAUNCHER), "-Status"], cwd=ext_cwd)
        self.assertEqual(res_status.returncode, 0)
        self.assertIn("匹配当前健康令牌=True", res_status.stdout)

        # Restart replaces only tracked server with fresh instance_id
        res_restart_flag = _run_ps("pwsh", [str(LAUNCHER), "-Restart", "-NoOpen"], cwd=ext_cwd)
        self.assertEqual(res_restart_flag.returncode, 0, msg=res_restart_flag.stdout + "\n" + res_restart_flag.stderr)
        state_after_restart = json.loads(RUNTIME_STATE.read_text(encoding="utf-8"))
        self.assertNotEqual(state_after_restart["instance_id"], instance_id)

        # Stop with PowerShell 5.1
        res_stop = _run_ps("powershell.exe", [str(LAUNCHER), "-Stop"], cwd=ext_cwd)
        self.assertEqual(res_stop.returncode, 0, msg=res_stop.stdout + "\n" + res_stop.stderr)
        _wait_port_state(HOST, PORT, want_open=False, timeout_s=8.0)
        self.assertFalse(RUNTIME_STATE.exists())

        # Clean start with PowerShell 7 (pwsh) and stop cleanly
        res_restart = _run_ps("pwsh", [str(LAUNCHER), "-NoOpen"], cwd=ext_cwd)
        self.assertEqual(res_restart.returncode, 0, msg=res_restart.stdout + "\n" + res_restart.stderr)
        self.assertTrue(_is_port_listening(HOST, PORT))

        res_stop2 = _run_ps("pwsh", [str(LAUNCHER), "-Stop"], cwd=ext_cwd)
        self.assertEqual(res_stop2.returncode, 0)
        _wait_port_state(HOST, PORT, want_open=False, timeout_s=8.0)

    def _make_junction(self, link_path: Path, target_path: Path) -> None:
        link_path.parent.mkdir(parents=True, exist_ok=True)
        res = subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(link_path), str(target_path)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        self.assertEqual(res.returncode, 0, msg=res.stdout + "\n" + res.stderr)

    def _get_health(self, expected_instance_id: str) -> tuple[int | None, bool]:
        try:
            with urllib.request.urlopen(f"http://{HOST}:{PORT}/api/v1/health", timeout=1.5) as resp:
                return resp.status, (resp.headers.get("X-Musicbox-Instance-Id") == expected_instance_id)
        except OSError:
            return None, False

    def test_foreign_copy_cannot_inspect_stop_or_restart_origin_and_recovers_after_origin_stops(self) -> None:
        # 1) Start A from REPO_ROOT and record live PID + instance_id
        res_a = _run_ps("pwsh", [str(LAUNCHER), "-NoOpen"], cwd=self._tmp_root)
        self.assertEqual(res_a.returncode, 0, msg=res_a.stdout + "\n" + res_a.stderr)
        state_a = json.loads(RUNTIME_STATE.read_text(encoding="utf-8"))
        inst_a = state_a["instance_id"]
        pid_a = state_a["listener_pid"]
        self.assertEqual(self._get_health(inst_a), (200, True))

        # 2) Build installation B in a separate Chinese+space path carrying verbatim copy of A's server-state.json
        dir_b = self._tmp_root / "另一 安装 目录 B"
        dir_b.mkdir(parents=True, exist_ok=True)
        shutil.copy2(LAUNCHER, dir_b / "start-musicbox.ps1")
        self._make_junction(dir_b / ".venv", REPO_ROOT / ".venv")
        self._make_junction(dir_b / "web", REPO_ROOT / "web")
        self._make_junction(dir_b / "musicbox_web", REPO_ROOT / "musicbox_web")
        self._make_junction(dir_b / "musicbox_core", REPO_ROOT / "musicbox_core")

        b_state_file = dir_b / ".musicbox-runtime" / "server-state.json"
        b_state_file.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(RUNTIME_STATE, b_state_file)
        b_launcher = dir_b / "start-musicbox.ps1"

        # 3) From B: -Status must NOT claim owned; -Stop and -Restart must fail safely & keep A untouched
        st_b = _run_ps("pwsh", [str(b_launcher), "-Status"], cwd=self._tmp_root)
        self.assertNotIn("本目录托管=True", st_b.stdout)
        self.assertIn("非本目录托管", st_b.stdout)

        stop_b = _run_ps("pwsh", [str(b_launcher), "-Stop"], cwd=self._tmp_root)
        self.assertNotEqual(stop_b.returncode, 0)
        stop_out = stop_b.stdout + "\n" + stop_b.stderr
        self.assertNotIn("已停止由本脚本启动", stop_out)
        self.assertTrue(b_state_file.is_file(), "B must not clear foreign state snapshot on refused stop")
        self.assertTrue(RUNTIME_STATE.is_file())
        self.assertEqual(self._get_health(inst_a), (200, True))

        restart_b = _run_ps("pwsh", [str(b_launcher), "-Restart", "-NoOpen"], cwd=self._tmp_root)
        self.assertNotEqual(restart_b.returncode, 0)
        self.assertEqual(self._get_health(inst_a), (200, True))
        self.assertEqual(json.loads(RUNTIME_STATE.read_text(encoding="utf-8"))["listener_pid"], pid_a)

        # 4) From A: normal -Restart creates fresh instance_id, then -Stop frees 41735 cleanly
        res_a_restart = _run_ps("pwsh", [str(LAUNCHER), "-Restart", "-NoOpen"], cwd=self._tmp_root)
        self.assertEqual(res_a_restart.returncode, 0, msg=res_a_restart.stdout + "\n" + res_a_restart.stderr)
        inst_a2 = json.loads(RUNTIME_STATE.read_text(encoding="utf-8"))["instance_id"]
        self.assertNotEqual(inst_a2, inst_a)

        res_a_stop = _run_ps("pwsh", [str(LAUNCHER), "-Stop"], cwd=self._tmp_root)
        self.assertEqual(res_a_stop.returncode, 0, msg=res_a_stop.stdout + "\n" + res_a_stop.stderr)
        _wait_port_state(HOST, PORT, want_open=False, timeout_s=8.0)
        self.assertFalse(RUNTIME_STATE.exists())

        # 5) Once A has cleanly stopped, B can safely start its own instance (handling its stale copy) and manage itself
        res_b_start = _run_ps("pwsh", [str(b_launcher), "-NoOpen"], cwd=self._tmp_root)
        self.assertEqual(res_b_start.returncode, 0, msg=res_b_start.stdout + "\n" + res_b_start.stderr)
        state_b = json.loads(b_state_file.read_text(encoding="utf-8"))
        self.assertEqual(Path(state_b["repo_root"]).resolve(), dir_b.resolve())
        self.assertEqual(self._get_health(state_b["instance_id"]), (200, True))

        st_b_owned = _run_ps("pwsh", [str(b_launcher), "-Status"], cwd=self._tmp_root)
        self.assertIn("本目录托管=True", st_b_owned.stdout)

        res_b_stop = _run_ps("pwsh", [str(b_launcher), "-Stop"], cwd=self._tmp_root)
        self.assertEqual(res_b_stop.returncode, 0, msg=res_b_stop.stdout + "\n" + res_b_stop.stderr)
        _wait_port_state(HOST, PORT, want_open=False, timeout_s=8.0)
        self.assertFalse(b_state_file.exists())

    def test_missing_wrong_creation_ticks_and_corrupt_state_refuse_to_kill_own_live_server(self) -> None:
        res_start = _run_ps("pwsh", [str(LAUNCHER), "-NoOpen"], cwd=self._tmp_root)
        self.assertEqual(res_start.returncode, 0, msg=res_start.stdout + "\n" + res_start.stderr)
        orig_text = RUNTIME_STATE.read_text(encoding="utf-8")
        orig_state = json.loads(orig_text)
        inst_id = orig_state["instance_id"]

        try:
            # Case A: empty creation_ticks -> must refuse stop/restart & keep live server intact
            no_ticks_state = json.loads(orig_text)
            for node in no_ticks_state["process_tree"]:
                node["creation_ticks"] = ""
            RUNTIME_STATE.write_text(json.dumps(no_ticks_state), encoding="utf-8")

            st_empty = _run_ps("pwsh", [str(LAUNCHER), "-Status"], cwd=self._tmp_root)
            self.assertNotIn("本目录托管=True", st_empty.stdout)

            stop_empty = _run_ps("pwsh", [str(LAUNCHER), "-Stop"], cwd=self._tmp_root)
            self.assertNotEqual(stop_empty.returncode, 0)
            self.assertNotIn("已停止由本脚本启动", stop_empty.stdout + stop_empty.stderr)
            self.assertEqual(self._get_health(inst_id), (200, True))

            restart_empty = _run_ps("pwsh", [str(LAUNCHER), "-Restart", "-NoOpen"], cwd=self._tmp_root)
            self.assertNotEqual(restart_empty.returncode, 0)
            self.assertEqual(self._get_health(inst_id), (200, True))

            # Case B: wrong creation_ticks -> must refuse stop & keep live server intact
            wrong_ticks_state = json.loads(orig_text)
            for node in wrong_ticks_state["process_tree"]:
                node["creation_ticks"] = "999999999999999999"
            RUNTIME_STATE.write_text(json.dumps(wrong_ticks_state), encoding="utf-8")

            stop_wrong = _run_ps("pwsh", [str(LAUNCHER), "-Stop"], cwd=self._tmp_root)
            self.assertNotEqual(stop_wrong.returncode, 0)
            self.assertEqual(self._get_health(inst_id), (200, True))

            # Case C: malformed JSON -> must report parse failure and NOT touch live server
            RUNTIME_STATE.write_text("{corrupted_json", encoding="utf-8")
            stop_corrupt = _run_ps("pwsh", [str(LAUNCHER), "-Stop"], cwd=self._tmp_root)
            self.assertNotEqual(stop_corrupt.returncode, 0)
            self.assertEqual(self._get_health(inst_id), (200, True))
        finally:
            # Restore genuine state snapshot so tearDown/clean stop works reliably
            RUNTIME_STATE.write_text(orig_text, encoding="utf-8")
            res_cleanup = _run_ps("pwsh", [str(LAUNCHER), "-Stop"], cwd=self._tmp_root)
            self.assertEqual(res_cleanup.returncode, 0, msg=res_cleanup.stdout + "\n" + res_cleanup.stderr)
            _wait_port_state(HOST, PORT, want_open=False, timeout_s=8.0)


if __name__ == "__main__":
    unittest.main()
