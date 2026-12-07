"""Phase 2 tests: cross-language conformance, .musicbox.json I/O, and Headless MCP session."""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
import tempfile
import unittest

from musicbox_agent_mcp.__main__ import parse_args
from musicbox_agent_mcp.headless import HeadlessAgentSession
from musicbox_agent_mcp.server import build_mcp_server
from musicbox_core.agent_ops import (
    apply_agent_operations,
    get_normalized_tracks_for_score,
    preview_agent_operations_dry_run,
)
from musicbox_core.project_io import (
    ProjectFormatError,
    decode_project_bytes,
    encode_project_bytes,
)

FIXTURE_PATH = Path(__file__).resolve().parent / "fixtures" / "agent_ops_conformance.json"


class Phase2ConformanceTests(unittest.TestCase):
    def test_python_agent_ops_matches_shared_conformance_fixture(self) -> None:
        fixture = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
        profile = fixture["profile"]
        base_score = fixture["base_score"]

        for tc in fixture["cases"]:
            with self.subTest(case=tc["name"]):
                res = apply_agent_operations(base_score, tc["operations"], profile)
                exp = tc["expected"]
                self.assertEqual(res["ok"], exp["ok"])
                if not res["ok"]:
                    self.assertEqual(res["code"], exp["code"])
                    self.assertEqual(res["op_index"], exp["op_index"])
                    continue
                self.assertEqual(res["status"], exp["status"])
                if "createdNoteIds" in exp:
                    self.assertEqual(res["createdNoteIds"], exp["createdNoteIds"])
                if "updatedNoteIds" in exp:
                    self.assertEqual(res["stats"]["updatedNoteIds"], exp["updatedNoteIds"])
                if "deletedNoteIds" in exp:
                    self.assertEqual(res["stats"]["deletedNoteIds"], exp["deletedNoteIds"])
                if "reassignedNoteIds" in exp:
                    self.assertEqual(res["stats"]["reassignedNoteIds"], exp["reassignedNoteIds"])
                if "createdTrackIds" in exp:
                    self.assertEqual(res["stats"].get("createdTrackIds"), exp["createdTrackIds"])
                if "appendedMeasuresCount" in exp:
                    self.assertEqual(res["stats"]["appendedMeasuresCount"], exp["appendedMeasuresCount"])
                if "tempoChanged" in exp:
                    self.assertEqual(res["stats"].get("tempoChanged"), exp["tempoChanged"])
                if "measure_count" in exp:
                    self.assertEqual(res["nextScore"]["measure_count"], exp["measure_count"])
                if "total_q" in exp:
                    self.assertEqual(res["nextScore"]["total_q"], exp["total_q"])
                if "event_count" in exp:
                    self.assertEqual(res["nextScore"]["event_count"], exp["event_count"])
                if "events_signature" in exp:
                    sig = [
                        [ev["id"], ev["midi"], ev["onset_q"], ev["duration_q"], ev.get("velocity"), ev["role"]]
                        for ev in res["nextScore"]["events"]
                    ]
                    self.assertEqual(sig, exp["events_signature"])
                if "track_ids" in exp:
                    tracks = get_normalized_tracks_for_score(res["nextScore"])
                    self.assertEqual([t["id"] for t in tracks["tracks"]], exp["track_ids"])
                if "note_tracks" in exp:
                    tracks = get_normalized_tracks_for_score(res["nextScore"])
                    self.assertEqual(tracks["note_tracks"], exp["note_tracks"])
                if "tempos" in exp:
                    self.assertEqual(
                        [[t["onset_q"], t["quarter_bpm"]] for t in res["nextScore"]["tempos"]],
                        exp["tempos"],
                    )

        dry_tc = fixture["dry_run_case"]
        dry_res = preview_agent_operations_dry_run(base_score, dry_tc["operations"], profile)
        self.assertTrue(dry_res["ok"])
        self.assertTrue(dry_res["dry_run"])
        self.assertEqual(dry_res["status"], dry_tc["expected"]["status"])
        self.assertEqual(dry_res["before_hint_count"], dry_tc["expected"]["before_hint_count"])
        self.assertEqual(dry_res["after_hint_count"], dry_tc["expected"]["after_hint_count"])
        self.assertEqual([h["code"] for h in dry_res["added_hints"]], dry_tc["expected"]["added_hint_codes"])

    def test_project_io_plain_v1_and_compressed_v2_roundtrip(self) -> None:
        fixture = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
        project = {
            "schema_version": 1,
            "project_id": "proj_test_1",
            "title": "C:\\secret\\local\\MySong.mid",
            "updated_at": "2026-12-07T00:00:00Z",
            "mode": "manual",
            "source": None,
            "variants": {},
            "active_revision": {"score": fixture["base_score"], "arrange_selection": None},
            "preview_settings": {"timbre": "music_box", "volume": 0.8},
        }
        plain_bytes = encode_project_bytes(project)
        decoded_plain = decode_project_bytes(plain_bytes)
        self.assertEqual(decoded_plain["title"], "MySong.mid")
        self.assertEqual(decoded_plain["active_revision"]["score"]["event_count"], 4)

        # Force v2 gzip+base64 envelope by lowering threshold
        packed_bytes = encode_project_bytes(project, compress_threshold=1)
        envelope = json.loads(packed_bytes.decode("utf-8"))
        self.assertEqual(envelope["schema_version"], 2)
        self.assertEqual(envelope["encoding"], "gzip+base64")
        decoded_v2 = decode_project_bytes(packed_bytes)
        self.assertEqual(decoded_v2["project_id"], "proj_test_1")
        self.assertEqual(decoded_v2["active_revision"]["score"]["total_q"], "8")

        # Tampered length should raise ProjectFormatError
        envelope["byte_length"] = envelope["byte_length"] + 10
        with self.assertRaises(ProjectFormatError):
            decode_project_bytes(json.dumps(envelope).encode("utf-8"))


class Phase2HeadlessSessionTests(unittest.TestCase):
    def test_cli_parse_args_supports_headless_flags(self) -> None:
        args = parse_args(["--headless", "--workspace", "D:\\tmp\\ws"])
        self.assertTrue(args.headless)
        self.assertEqual(args.workspace, "D:\\tmp\\ws")

    def test_mcp_server_registers_workspace_tool_only_in_headless_mode(self) -> None:
        async def _run() -> tuple[set[str], set[str]]:
            with tempfile.TemporaryDirectory() as tmp:
                headless_session = HeadlessAgentSession(tmp)
                headless_server = build_mcp_server(headless_session)
                headless_tools = {t.name for t in await headless_server.list_tools()}

                live_server = build_mcp_server(headless_session, headless=False)
                live_tools = {t.name for t in await live_server.list_tools()}
                return live_tools, headless_tools

        live_tools, headless_tools = asyncio.run(_run())
        self.assertNotIn("musicbox_workspace", live_tools)
        self.assertIn("musicbox_workspace", headless_tools)
        self.assertEqual(headless_tools - live_tools, {"musicbox_workspace"})

    def test_headless_end_to_end_workflow_and_sandbox_guards(self) -> None:
        async def _run() -> None:
            with tempfile.TemporaryDirectory() as tmp:
                ws = Path(tmp)
                session = HeadlessAgentSession(ws)

                conn = await session.connect("IGNORED")
                self.assertTrue(conn["ok"])
                self.assertEqual(conn["data"]["mode"], "headless")

                # 1. Create blank score
                new_res = await session.invoke_tool(
                    "workspace",
                    {"action": "new_score", "title": "Headless Waltz", "measure_count": 4, "beats": 3, "beat_type": 4, "bpm": "132"},
                )
                self.assertTrue(new_res["ok"])
                rev = new_res["data"]["revision"]

                # 2. Apply batch with melody + accompaniment
                batch_res = await session.invoke_tool(
                    "apply_batch",
                    {
                        "request_id": "req_1",
                        "expected_revision": rev,
                        "reason": "写 2 小节华尔兹主旋律与低音",
                        "operations": [
                            {"op": "add_note", "midi": 72, "measure": 1, "measure_offset_q": "0", "duration_q": "1", "velocity": 100, "track_id": "melody"},
                            {"op": "add_note", "midi": 76, "measure": 1, "measure_offset_q": "1", "duration_q": "1", "velocity": 98, "track_id": "melody"},
                            {"op": "add_note", "midi": 79, "measure": 1, "measure_offset_q": "2", "duration_q": "1", "velocity": 96, "track_id": "melody"},
                            {"op": "add_note", "midi": 60, "measure": 1, "measure_offset_q": "0", "duration_q": "1", "velocity": 72, "track_id": "accompaniment"},
                            {"op": "copy_range", "from_measure": 1, "to_measure": 1, "target_measure": 2},
                        ],
                    },
                )
                self.assertTrue(batch_res["ok"], batch_res)
                rev = batch_res["data"]["revision"]
                self.assertEqual(batch_res["data"]["stats"]["addedCount"], 8)

                # Idempotent replay returns same receipt
                replay = await session.invoke_tool(
                    "apply_batch",
                    {"request_id": "req_1", "expected_revision": "stale_rev", "reason": "replay", "operations": []},
                )
                self.assertTrue(replay["ok"])
                self.assertEqual(replay["data"]["revision"], rev)

                # 3. Overview & inspect_score with occupancy
                overview = await session.invoke_tool("get_overview", {"target": "working", "include_harmony": True})
                self.assertTrue(overview["ok"])
                self.assertEqual(overview["data"]["measure_count"], 4)

                insp = await session.invoke_tool(
                    "inspect_score",
                    {"from_measure": 1, "to_measure": 2, "include_occupancy": True},
                )
                self.assertTrue(insp["ok"])
                self.assertEqual(insp["data"]["total_notes_in_range"], 8)
                self.assertIn("occupancy", insp["data"])

                # 4. Propose custom phrase & adopt
                prop = await session.invoke_tool(
                    "apply_batch",
                    {
                        "request_id": "req_prop",
                        "expected_revision": rev,
                        "reason": "第 1 小节加伴奏和弦",
                        "operations": [
                            {
                                "op": "propose_phrase",
                                "from_measure": 1,
                                "to_measure": 1,
                                "mode": "custom",
                                "lock_melody": True,
                                "track_id": "accompaniment",
                                "notes": [
                                    {"midi": 60, "measure": 1, "measure_offset_q": "0", "duration_q": "1", "velocity": 74},
                                    {"midi": 64, "measure": 1, "measure_offset_q": "1", "duration_q": "1", "velocity": 62},
                                    {"midi": 67, "measure": 1, "measure_offset_q": "2", "duration_q": "1", "velocity": 62},
                                ],
                            }
                        ],
                    },
                )
                self.assertTrue(prop["ok"], prop)
                cand_id = prop["data"]["candidate_id"]

                adopt = await session.invoke_tool("workspace", {"action": "adopt_phrase", "candidate_id": cand_id})
                self.assertTrue(adopt["ok"], adopt)
                rev = adopt["data"]["revision"]
                self.assertEqual(adopt["data"]["event_count"], 10)

                # 5. Undo & Redo
                undone = await session.invoke_tool("workspace", {"action": "undo"})
                self.assertTrue(undone["ok"])
                redone = await session.invoke_tool("workspace", {"action": "redo"})
                self.assertTrue(redone["ok"])
                rev = redone["data"]["revision"]

                # 6. Validate with musicality
                val = await session.invoke_tool("validate", {"expected_revision": rev, "include_musicality": True})
                self.assertTrue(val["ok"], val)
                self.assertTrue(val["data"]["passed"])
                self.assertIn("musicality", val["data"])

                # 7. Save & reopen .musicbox.json
                saved = await session.invoke_tool("workspace", {"action": "save_project", "path": "out/waltz.musicbox.json"})
                self.assertTrue(saved["ok"], saved)
                self.assertTrue((ws / "out" / "waltz.musicbox.json").is_file())

                # 8. Export MIDI with readback validation
                exported = await session.invoke_tool("workspace", {"action": "export_file", "path": "out/waltz.mid", "format": "midi"})
                self.assertTrue(exported["ok"], exported)
                self.assertTrue(exported["data"]["readback_passed"])
                self.assertTrue((ws / "out" / "waltz.mid").is_file())

                # 9. Re-import exported MIDI as source and verify overwrite protection
                reimp = await session.invoke_tool("workspace", {"action": "import_file", "path": "out/waltz.mid"})
                self.assertTrue(reimp["ok"], reimp)
                overwrite_err = await session.invoke_tool("workspace", {"action": "export_file", "path": "out/waltz.mid", "format": "midi"})
                self.assertFalse(overwrite_err["ok"])
                self.assertEqual(overwrite_err["error"]["code"], "WORKSPACE_PATH_FORBIDDEN")

                # 10. Path traversal must be blocked
                escape_err = await session.invoke_tool("workspace", {"action": "save_project", "path": "../escape.musicbox.json"})
                self.assertFalse(escape_err["ok"])
                self.assertEqual(escape_err["error"]["code"], "WORKSPACE_PATH_FORBIDDEN")

                # 11. Reopen previously saved project
                reopened = await session.invoke_tool("workspace", {"action": "open_project", "path": "out/waltz.musicbox.json"})
                self.assertTrue(reopened["ok"], reopened)
                self.assertEqual(reopened["data"]["title"], "Headless Waltz")
                self.assertEqual(reopened["data"]["event_count"], 10)

        asyncio.run(_run())


if __name__ == "__main__":
    unittest.main()
