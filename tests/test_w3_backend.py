#!/usr/bin/env python3
"""W3-A/B backend TDD tests for MusicXML staff/voice decomposition, ties, initial_bpm, and safe MXL import."""
from __future__ import annotations

from fractions import Fraction as F
import io
from pathlib import Path
import sys
import tempfile
import unittest
import zipfile

sys.dont_write_bytecode = True

PROJECT_ROOT = Path(__file__).resolve().parents[1]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from fastapi.testclient import TestClient  # noqa: E402

from musicbox_core import UnsupportedScoreError, arrange_score, load_score  # noqa: E402
from musicbox_core.importer import (  # noqa: E402
    MXL_MAX_CONTAINER_BYTES,
    MXL_MAX_ENTRIES,
    MXL_MAX_ROOTFILE_BYTES,
)
from musicbox_web.app import create_app  # noqa: E402
from musicbox_web.contracts import score_to_wire  # noqa: E402


def _make_dual_staff_piano_xml(*, initial_bpm: str | None = "120", with_repeat: bool = False) -> str:
    """Single part ('Piano') with 2 staves & 2 voices:
    - m1 beat 0: RH(staff=1,voice=1) C5(72) 1q
    - m1 beat 1: LH(staff=2,voice=5) E4(64) 1q  (solo LH strike)
    - m1 beat 2: RH(staff=1,voice=1) D5(74) 1q + LH(staff=2,voice=5) G5(79) 1q (higher LH strike at same beat!)
    - m1 beat 3: LH(staff=2,voice=5) G4(67) 1q  (solo LH strike)
    """
    tempo_block = (
        f'<direction placement="above"><sound tempo="{initial_bpm}"/></direction>'
        if initial_bpm is not None
        else ""
    )
    repeat_block = '<barline location="right"><repeat direction="backward"/></barline>' if with_repeat else ""
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes>
        <divisions>2</divisions>
        <time><beats>4</beats><beat-type>4</beat-type></time>
        <staves>2</staves>
      </attributes>
      {tempo_block}
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type><staff>1</staff></note>
      <note><rest/><duration>2</duration><voice>1</voice><type>quarter</type><staff>1</staff></note>
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type><staff>1</staff></note>
      <note><rest/><duration>2</duration><voice>1</voice><type>quarter</type><staff>1</staff></note>
      <backup><duration>8</duration></backup>
      <note><rest/><duration>2</duration><voice>5</voice><type>quarter</type><staff>2</staff></note>
      <note><pitch><step>E</step><octave>4</octave></pitch><duration>2</duration><voice>5</voice><type>quarter</type><staff>2</staff></note>
      <note><pitch><step>G</step><octave>5</octave></pitch><duration>2</duration><voice>5</voice><type>quarter</type><staff>2</staff></note>
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>2</duration><voice>5</voice><type>quarter</type><staff>2</staff></note>
      {repeat_block}
    </measure>
  </part>
</score-partwise>
"""


def _make_tie_and_merged_unison_xml() -> str:
    """Part P1 with:
    - beat 0..2: RH(staff=1,voice=1) C5 tied across beat 0 (1q) -> beat 1 (1q) => single strike C5@0 dur 2q
    - beat 2..3: LH(staff=2,voice=5) E5 emitted FIRST in XML + RH(staff=1,voice=1) E5 emitted SECOND at beat 2 =>
      merged NoteEvent may store first staff ('2'), yet source_refs contains BOTH staff 2 and staff 1 strikes!
    - beat 3..4: RH(staff=1,voice=2) F5 (1q) to test voice filtering separately from voice 1.
    """
    return """<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list><score-part id="P1"><part-name>Keyboard</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes>
        <divisions>2</divisions>
        <time><beats>4</beats><beat-type>4</beat-type></time>
        <staves>2</staves>
      </attributes>
      <direction placement="above"><sound tempo="120"/></direction>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>2</duration><tie type="start"/><voice>1</voice><type>quarter</type><staff>1</staff><notations><tied type="start"/></notations></note>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>2</duration><tie type="stop"/><voice>1</voice><type>quarter</type><staff>1</staff><notations><tied type="stop"/></notations></note>
      <note><pitch><step>E</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type><staff>1</staff></note>
      <note><rest/><duration>2</duration><voice>1</voice><type>quarter</type><staff>1</staff></note>
      <backup><duration>8</duration></backup>
      <note><rest/><duration>6</duration><voice>2</voice><type>half</type><dot/></note>
      <note><pitch><step>F</step><octave>5</octave></pitch><duration>2</duration><voice>2</voice><type>quarter</type><staff>1</staff></note>
      <backup><duration>8</duration></backup>
      <note><rest/><duration>4</duration><voice>5</voice><type>half</type></note>
      <note><pitch><step>E</step><octave>5</octave></pitch><duration>2</duration><voice>5</voice><type>quarter</type><staff>2</staff></note>
      <note><rest/><duration>2</duration><voice>5</voice><type>quarter</type><staff>2</staff></note>
    </measure>
  </part>
</score-partwise>
"""


def _build_mxl_bytes(
    entries: list[tuple[str, bytes]],
    container_xml: bytes | None = None,
) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        if container_xml is not None:
            zf.writestr("META-INF/container.xml", container_xml)
        for name, data in entries:
            zf.writestr(name, data)
    return buf.getvalue()


class TestW3StaffVoiceImportAndMxl(unittest.TestCase):
    def setUp(self) -> None:
        self.client = TestClient(create_app())

    def test_staff_selection_isolates_rh_from_higher_simultaneous_lh_and_rejects_invalid(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "dual_staff.musicxml"
            p.write_text(_make_dual_staff_piano_xml(), encoding="utf-8")
            score = load_score(p)

        # Without melody_staff (part-level heuristic), LH solo beats + G5(79) > D5(74) enter melody (4 strikes)
        part_only = arrange_score(score, {"texture": "both", "melody_part": "P1", "time_scale": "1", "transpose": 0})
        self.assertEqual(part_only["status"], "ok")
        self.assertEqual(part_only["analysis"]["melody"]["strike_count"], 4)

        # Explicit melody_staff='1' keeps ONLY the 2 RH strikes (C5@0, D5@2); LH E4@1, G5@2, G4@3 remain in accompaniment pool
        rh_only = arrange_score(
            score,
            {"texture": "both", "melody_part": "P1", "melody_staff": "1", "time_scale": "1", "transpose": 0},
        )
        self.assertEqual(rh_only["status"], "ok")
        self.assertEqual(rh_only["analysis"]["selected_melody_part"], "P1")
        self.assertEqual(rh_only["analysis"]["selected_melody_staff"], "1")
        self.assertEqual(rh_only["analysis"]["melody"]["strike_count"], 2)
        self.assertEqual(rh_only["analysis"]["accompaniment_pool_count"], 3)
        for variant_name in ("sparse", "flowing"):
            mel_events = [e for e in rh_only["variants"][variant_name].events if e.role == "melody"]
            self.assertEqual([(e.midi, e.onset_q) for e in mel_events], [(72, F(0)), (74, F(2))])

        # Invalid melody_staff or melody_voice MUST error explicitly instead of silently falling back
        with self.assertRaises(UnsupportedScoreError) as ctx_staff:
            arrange_score(score, {"texture": "both", "melody_part": "P1", "melody_staff": "9"})
        self.assertTrue(any(iss.get("code") == "unknown_melody_staff" for iss in ctx_staff.exception.issues))

        with self.assertRaises(UnsupportedScoreError) as ctx_voice:
            arrange_score(score, {"texture": "both", "melody_part": "P1", "melody_staff": "1", "melody_voice": "9"})
        self.assertTrue(any(iss.get("code") == "unknown_melody_voice" for iss in ctx_voice.exception.issues))

    def test_tied_note_and_merged_unison_match_source_refs_once(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "tie_unison.musicxml"
            p.write_text(_make_tie_and_merged_unison_xml(), encoding="utf-8")
            score = load_score(p)

        # Flip source_refs ordering on the beat-2 E5 event to simulate LH XML order preceding RH
        for ev in score.events:
            if ev.onset_q == F(2) and ev.midi == 76:
                ev.staff = "2"
                ev.voice = "5"
                ev.source_refs = list(reversed(ev.source_refs))

        res_s1 = arrange_score(
            score,
            {"texture": "both", "melody_part": "P1", "melody_staff": "1", "melody_voice": "1", "time_scale": "1", "transpose": 0},
        )
        self.assertEqual(res_s1["status"], "ok")
        # Only C5@0 (tied 2q = 1 strike!) and merged E5@2 (counted once via matching strike SourceRef), NOT F5@3 (voice 2)
        self.assertEqual(res_s1["analysis"]["melody"]["strike_count"], 2)
        mel_s1 = [e for e in res_s1["variants"]["sparse"].events if e.role == "melody"]
        self.assertEqual([(e.midi, e.onset_q) for e in mel_s1], [(72, F(0)), (76, F(2))])

        # Selecting voice 2 on staff 1 gets only F5@3
        res_v2 = arrange_score(
            score,
            {"texture": "both", "melody_part": "P1", "melody_staff": "1", "melody_voice": "2", "time_scale": "1", "transpose": 0},
        )
        self.assertEqual(res_v2["analysis"]["melody"]["strike_count"], 1)
        mel_v2 = [e for e in res_v2["variants"]["sparse"].events if e.role == "melody"]
        self.assertEqual([(e.midi, e.onset_q) for e in mel_v2], [(77, F(3))])

    def test_missing_initial_tempo_retry_preserves_existing_tempo_and_still_blocks_repeats(self) -> None:
        no_tempo_xml = _make_dual_staff_piano_xml(initial_bpm=None, with_repeat=False)
        res_missing = self.client.post(
            "/api/v1/import",
            files={"file": ("no_tempo.musicxml", no_tempo_xml.encode("utf-8"), "application/xml")},
        )
        self.assertEqual(res_missing.status_code, 422)
        issues = res_missing.json()["issues"]
        missing_issue = next((i for i in issues if i.get("code") == "missing_initial_tempo"), None)
        self.assertIsNotNone(missing_issue)
        self.assertEqual(missing_issue.get("part"), "P1")
        self.assertEqual(missing_issue.get("measure"), "1")

        # Retrying with explicit positive initial_bpm succeeds and records provenance
        res_ok = self.client.post(
            "/api/v1/import",
            files={"file": ("no_tempo.musicxml", no_tempo_xml.encode("utf-8"), "application/xml")},
            data={"initial_bpm": "108"},
        )
        self.assertEqual(res_ok.status_code, 200)
        wire = res_ok.json()["score"]
        self.assertEqual(wire["tempos"], [{"onset_q": "0", "quarter_bpm": "108", "source": "user_initial_bpm"}])
        self.assertEqual(wire["metadata"]["initial_bpm_assumption"]["quarter_bpm"], "108")
        self.assertTrue(any(w.get("code") == "user_supplied_initial_tempo" for w in wire["warnings"]))

        # If score ALREADY had initial tempo, file tempo wins over initial_bpm
        has_tempo_xml = _make_dual_staff_piano_xml(initial_bpm="136", with_repeat=False)
        res_keep = self.client.post(
            "/api/v1/import",
            files={"file": ("has_tempo.musicxml", has_tempo_xml.encode("utf-8"), "application/xml")},
            data={"initial_bpm": "108"},
        )
        self.assertEqual(res_keep.status_code, 200)
        self.assertEqual(res_keep.json()["score"]["tempos"][0]["quarter_bpm"], "136")

        # Other unsupported structures (repeats) MUST still block even when initial_bpm is supplied
        repeat_no_tempo_xml = _make_dual_staff_piano_xml(initial_bpm=None, with_repeat=True)
        res_repeat = self.client.post(
            "/api/v1/import",
            files={"file": ("repeat.musicxml", repeat_no_tempo_xml.encode("utf-8"), "application/xml")},
            data={"initial_bpm": "120"},
        )
        self.assertEqual(res_repeat.status_code, 422)
        self.assertTrue(any(i.get("code") == "unexpanded_navigation" for i in res_repeat.json()["issues"]))

    def test_mxl_first_rootfile_import_and_security_rejections(self) -> None:
        xml_bytes = _make_dual_staff_piano_xml(initial_bpm="120").encode("utf-8")
        # Valid MXL: first rootfile is MusicXML, second rootfile is bogus PDF (must NOT be parsed)
        container = (
            b'<?xml version="1.0" encoding="UTF-8"?>'
            b'<container><rootfiles>'
            b'<rootfile full-path="scores/piano.musicxml" media-type="application/vnd.recordare.musicxml+xml"/>'
            b'<rootfile full-path="extras/alt.pdf" media-type="application/pdf"/>'
            b'</rootfiles></container>'
        )
        valid_mxl = _build_mxl_bytes(
            [
                ("scores/piano.musicxml", xml_bytes),
                ("extras/alt.pdf", b"%PDF-1.4\nnot-xml"),
            ],
            container_xml=container,
        )
        imp_ok = self.client.post(
            "/api/v1/import",
            files={"file": ("valid.mxl", valid_mxl, "application/vnd.recordare.musicxml")},
        )
        self.assertEqual(imp_ok.status_code, 200)
        self.assertEqual(imp_ok.json()["score"]["event_count"], 5)

        # Arrange endpoint exposes stream_stats and rejects invalid/empty selectors strictly with 422
        arr_ok = self.client.post(
            "/api/v1/arrange",
            json={"source": imp_ok.json()["score"], "options": {"texture": "both", "melody_part": "P1", "melody_staff": "1"}},
        )
        self.assertEqual(arr_ok.status_code, 200)
        self.assertEqual(arr_ok.json()["analysis"]["melody"]["strike_count"], 2)

        arr_bad = self.client.post(
            "/api/v1/arrange",
            json={"source": imp_ok.json()["score"], "options": {"texture": "both", "melody_part": "P1", "melody_staff": "4"}},
        )
        self.assertEqual(arr_bad.status_code, 422)

        arr_empty_staff = self.client.post(
            "/api/v1/arrange",
            json={"source": imp_ok.json()["score"], "options": {"texture": "both", "melody_part": "P1", "melody_staff": "   "}},
        )
        self.assertEqual(arr_empty_staff.status_code, 422)

        # Rejection 1: path traversal in container rootfile
        trav_container = (
            b'<container><rootfiles><rootfile full-path="../secret.xml" '
            b'media-type="application/vnd.recordare.musicxml+xml"/></rootfiles></container>'
        )
        trav_mxl = _build_mxl_bytes([("../secret.xml", xml_bytes)], container_xml=trav_container)
        self.assertEqual(
            self.client.post("/api/v1/import", files={"file": ("trav.mxl", trav_mxl)}).status_code,
            422,
        )

        # Rejection 2: duplicate rootfile entries in zip
        dup_container = b'<container><rootfiles><rootfile full-path="score.xml"/></rootfiles></container>'
        dup_mxl = _build_mxl_bytes([("score.xml", xml_bytes), ("score.xml", xml_bytes)], container_xml=dup_container)
        self.assertEqual(
            self.client.post("/api/v1/import", files={"file": ("dup.mxl", dup_mxl)}).status_code,
            422,
        )

        # Rejection 3: missing rootfile element
        empty_container = b"<container><rootfiles/></container>"
        no_root_mxl = _build_mxl_bytes([("score.xml", xml_bytes)], container_xml=empty_container)
        self.assertEqual(
            self.client.post("/api/v1/import", files={"file": ("noroot.mxl", no_root_mxl)}).status_code,
            422,
        )

        # Rejection 4: zip entry count exceeds MXL_MAX_ENTRIES (256)
        many_entries = [("score.xml", xml_bytes)] + [(f"dummy/{i}.txt", b"x") for i in range(MXL_MAX_ENTRIES)]
        many_mxl = _build_mxl_bytes(many_entries, container_xml=dup_container)
        self.assertEqual(
            self.client.post("/api/v1/import", files={"file": ("many.mxl", many_mxl)}).status_code,
            422,
        )

        # Rejection 5: container exceeds MXL_MAX_CONTAINER_BYTES (256 KiB)
        big_container = (
            b"<container><rootfiles><rootfile full-path='score.xml'/></rootfiles><!-- "
            + (b"A" * (MXL_MAX_CONTAINER_BYTES + 100))
            + b" --></container>"
        )
        big_cont_mxl = _build_mxl_bytes([("score.xml", xml_bytes)], container_xml=big_container)
        self.assertEqual(
            self.client.post("/api/v1/import", files={"file": ("bigc.mxl", big_cont_mxl)}).status_code,
            422,
        )

        # Rejection 6: rootfile uncompressed bytes exceed MXL_MAX_ROOTFILE_BYTES (32 MiB)
        with tempfile.TemporaryDirectory() as tmp:
            big_root_path = Path(tmp) / "bigroot.mxl"
            # Stream compressed XML payload slightly above 32 MiB cleanly
            padding = b"<!-- " + (b"X" * (MXL_MAX_ROOTFILE_BYTES + 256)) + b" -->"
            with zipfile.ZipFile(big_root_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                zf.writestr("META-INF/container.xml", dup_container)
                zf.writestr("score.xml", b"<score-partwise version='3.1'>" + padding + b"</score-partwise>")
            with self.assertRaises(UnsupportedScoreError) as ctx_big:
                load_score(big_root_path)
            self.assertTrue(any(i.get("code") == "mxl_rootfile_too_large" for i in ctx_big.exception.issues))


if __name__ == "__main__":
    unittest.main()
