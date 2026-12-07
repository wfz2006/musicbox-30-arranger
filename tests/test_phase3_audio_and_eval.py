"""Phase 3 tests: pure-Python offline WAV renderer and arranger benchmark harness."""
from __future__ import annotations

import asyncio
import io
from pathlib import Path
import tempfile
import unittest
import wave

from musicbox_agent_mcp.headless import HeadlessAgentSession
from musicbox_core.agent_ops import new_blank_score
from musicbox_core.audio_render import render_score_to_wav_bytes
from tools.eval_arranger import run_benchmark


class Phase3AudioAndEvalTests(unittest.TestCase):
    def test_offline_wav_renderer_produces_valid_pcm_wave(self) -> None:
        score = new_blank_score("WAV Test", measure_count=2, beats=4, beat_type=4, bpm="120")
        score["events"] = [
            {"id": "n1", "midi": 72, "onset_q": "0", "duration_q": "1", "role": "melody", "velocity": 100, "part": "P1", "voice": "1", "staff": "1", "source_refs": []},
            {"id": "n2", "midi": 76, "onset_q": "1", "duration_q": "1", "role": "melody", "velocity": 96, "part": "P1", "voice": "1", "staff": "1", "source_refs": []},
            {"id": "n3", "midi": 60, "onset_q": "0", "duration_q": "2", "role": "accompaniment", "velocity": 70, "part": "P1", "voice": "1", "staff": "1", "source_refs": []},
        ]
        score["event_count"] = 3

        wav_bytes, meta = render_score_to_wav_bytes(score, sample_rate=22050, from_measure=1, to_measure=1)
        self.assertGreater(len(wav_bytes), 44)
        self.assertEqual(meta["sample_rate"], 22050)
        self.assertEqual(meta["rendered_notes"], 3)
        self.assertGreater(meta["peak_level"], 0.05)

        with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
            self.assertEqual(wf.getnchannels(), 1)
            self.assertEqual(wf.getsampwidth(), 2)
            self.assertEqual(wf.getframerate(), 22050)
            self.assertGreater(wf.getnframes(), 22050)

    def test_headless_workspace_render_wav_action(self) -> None:
        async def _run() -> None:
            with tempfile.TemporaryDirectory() as tmp:
                ws = Path(tmp)
                session = HeadlessAgentSession(ws)
                res_new = await session.invoke_tool("workspace", {"action": "new_score", "title": "Clip", "measure_count": 2})
                rev = res_new["data"]["revision"]
                await session.invoke_tool(
                    "apply_batch",
                    {
                        "request_id": "r_wav",
                        "expected_revision": rev,
                        "reason": "add melody note",
                        "operations": [{"op": "add_note", "midi": 72, "onset_q": "0", "duration_q": "1"}],
                    },
                )
                wav_res = await session.invoke_tool(
                    "workspace",
                    {"action": "render_wav", "path": "preview/clip.wav", "from_measure": 1, "to_measure": 1, "sample_rate": 16000},
                )
                self.assertTrue(wav_res["ok"], wav_res)
                self.assertEqual(wav_res["data"]["rendered_notes"], 1)
                self.assertTrue((ws / "preview" / "clip.wav").is_file())

        asyncio.run(_run())

    def test_arranger_benchmark_suite_runs_and_passes_all_variants(self) -> None:
        report = run_benchmark()
        self.assertEqual(report["case_count"], 5)
        self.assertGreaterEqual(report["total_variants"], 5)
        self.assertEqual(report["passed_variants"], report["total_variants"])
        self.assertEqual(report["mechanical_pass_rate"], 1.0)


if __name__ == "__main__":
    unittest.main()
