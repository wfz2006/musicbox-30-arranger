"""Regression coverage for explicit import choices and written/performed measure provenance."""
from fastapi.testclient import TestClient

from musicbox_web.app import create_app


client = TestClient(create_app())


def measure(number, notes, *, attrs="", direction="", left="", right=""):
    return f'<measure number="{number}">{left}{attrs}{direction}{notes}{right}</measure>'


def note(pitch="C", dur=4, extra=""):
    return f"<note><pitch><step>{pitch}</step><octave>5</octave></pitch><duration>{dur}</duration>{extra}</note>"


def upload(measures, *choices):
    data = (
        '<score-partwise version="4.0"><part-list><score-part id="P1"><part-name>Piano</part-name>'
        '</score-part></part-list><part id="P1">' + "".join(measures) + "</part></score-partwise>"
    )
    return client.post("/api/v1/import", files={"file": ("fixture.musicxml", data, "application/xml")},
                       data={"import_choice": list(choices)})


ATTRS = "<attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>"
START = '<barline location="left"><repeat direction="forward"/></barline>'
END = '<barline location="right"><repeat direction="backward"/></barline>'


def test_repeat_restores_meter_tempo_and_notes_at_the_first_written_beat():
    measures = [
        measure(1, note(), attrs=ATTRS, direction='<sound tempo="120"/>'),
        measure(2, note("D"), left=START),
        measure(3, note("E", 3), attrs="<attributes><time><beats>3</beats><beat-type>4</beat-type></time></attributes>",
                direction='<sound tempo="150"/>', right=END),
        measure(4, note("F", 3)),
    ]
    response = upload(measures)
    assert response.status_code == 200
    score = response.json()["score"]
    assert [i["source_index"] for i in score["metadata"]["playback_measure_map"]] == [0, 1, 2, 1, 2, 3]
    assert [m["time_signature"] for m in score["measures"]] == ["4/4", "4/4", "3/4", "4/4", "3/4", "3/4"]
    assert [t["quarter_bpm"] for t in score["tempos"]] == ["120", "150", "120", "150"]
    assert [t["onset_q"] for t in score["tempos"]] == ["0", "8", "11", "15"]
    assert [(n["midi"], n["onset_q"]) for n in score["events"]] == [(72,"0"), (74,"4"), (76,"8"), (74,"11"), (76,"15"), (77,"18")]
    assert score["events"][3]["source_refs"][0]["measure"] == "2"
    assert score["events"][3]["source_refs"][0]["note_index"] == 1


def test_all_ambiguous_items_are_localized_and_only_opted_in_items_resolve():
    grace = "<note><grace/><pitch><step>A</step><octave>5</octave></pitch></note>"
    measures = [
        measure(1, grace + note(), attrs=ATTRS, direction='<sound tempo="120"/>'),
        measure(2, note("D", extra='<tie type="stop"/>'), right=END),
    ]
    blocked = upload(measures)
    assert blocked.status_code == 422
    assert {(i["measure"], i["resolution"]) for i in blocked.json()["issues"]} == {
        ("1","omit_grace"), ("2","written_order"), ("2","repair_ties")
    }
    still_blocked = upload(measures, "written_order", "omit_grace")
    assert [(i["measure"], i["code"]) for i in still_blocked.json()["issues"]] == [("2","orphan_tie_stop")]
    resolved = upload(measures, "written_order", "omit_grace", "repair_ties")
    assert resolved.status_code == 200
    score = resolved.json()["score"]
    assert [(e["midi"], e["onset_q"]) for e in score["events"]] == [(72,"0"), (74,"4")]
    assert score["metadata"]["import_choices"] == ["omit_grace", "repair_ties", "written_order"]


def test_ambiguous_ending_is_not_silently_unrolled():
    ending = '<barline location="right"><ending number="1" type="stop"/><repeat direction="backward"/></barline>'
    response = upload([measure(1,note(),attrs=ATTRS,direction='<sound tempo="120"/>',left=START,right=ending)])
    assert response.status_code == 422
    assert response.json()["issues"][0]["resolution"] == "written_order"
