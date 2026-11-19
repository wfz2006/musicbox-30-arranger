"""W10 checks on file bytes and the actual HTTP contracts."""
from collections import Counter
from fractions import Fraction as F
from io import BytesIO

import mido
import pytest
from fastapi.testclient import TestClient

from musicbox_core import MeasureSpan, NoteEvent, ScoreIR, TempoEvent
from musicbox_web.app import create_app
from musicbox_web.contracts import score_to_wire
from musicbox_core.voice_roles import suggest_source_roles
from musicbox_web import service


def file_layout(data):
    mid = mido.MidiFile(file=BytesIO(data), charset="utf-8")
    rows = []
    for track in mid.tracks:
        tick = 0
        active = {}
        notes = Counter()
        for msg in track:
            tick += msg.time
            if msg.type == "note_on" and msg.velocity:
                assert (msg.channel, msg.note) not in active
                active[msg.channel, msg.note] = (tick, msg.velocity)
            elif msg.type in ("note_on", "note_off"):
                start, velocity = active.pop((msg.channel, msg.note))
                notes[msg.channel, msg.note, F(start, mid.ticks_per_beat), F(tick-start, mid.ticks_per_beat), velocity] += 1
        assert not active
        rows.append((track.name, notes))
    return mid, rows


def request_body():
    source = ScoreIR(
        parts=["P1"], part_names={"P1": "旧声部"},
        events=[NoteEvent(id, midi, F(q), F(1), "melody", velocity=velocity)
                for id, midi, q, velocity in (("a", 72, 0, 91), ("b", 67, 1, 76), ("c", 76, 2, 54))],
        measures=[MeasureSpan(0, "1", F(0), F(4), F(4), F(4), 4, 4),
                  MeasureSpan(1, "2", F(4), F(7), F(3), F(3), 3, 4)],
        tempos=[TempoEvent(F(0), F(120), "score"), TempoEvent(F(4), F(132), "score")], total_q=F(7),
    )
    return {"revision_id": "r10", "score": score_to_wire(source), "layout": "arrangement",
            "track_layout": {"tracks": [{"id": i, "name": n} for i, n in zip("abcd", ["旋律", "伴奏", "副旋律", "空轨"])],
                             "assignments": [{"event_id": i, "track_id": i} for i in "abc"]}}


def test_a01_explicit_arrangement_uses_edit_tracks_and_keeps_legacy_export():
    client = TestClient(create_app())
    body = request_body()
    route = "/api/v1/export/midi"
    old = client.post(route, json={k: body[k] for k in ("score", "revision_id")})
    assert old.status_code == 200, old.text
    assert len(file_layout(old.content)[1]) == 2
    reply = client.post(route, json=body)
    assert reply.status_code == 200, reply.text
    mid, rows = file_layout(reply.content)
    assert mid.type == 1
    assert rows == [("MusicBox Meta", Counter()), ("旋律", Counter([(0, 72, F(0), F(1), 91)])),
                    ("伴奏", Counter([(1, 67, F(1), F(1), 76)])), ("副旋律", Counter([(2, 76, F(2), F(1), 54)]))]
    assert [(m.numerator, m.denominator) for m in mid.tracks[0] if m.type == "time_signature"] == [(4, 4), (3, 4)]
    first, second = [m.tempo for m in mid.tracks[0] if m.type == "set_tempo"]
    assert first == 500_000 and abs(second - F(60_000_000, 132)) <= 1
    imported = client.post("/api/v1/import", files={"file": ("roundtrip.mid", reply.content)})
    assert imported.status_code == 200, imported.text
    assert [p["name"] for p in imported.json()["score"]["metadata"]["tracks"]][1:] == ["旋律", "伴奏", "副旋律"]


def test_a01_wrong_track_is_detected_when_the_global_note_multiset_is_unchanged(monkeypatch):
    original = service.export_score_file

    def swap_note_streams(score, path, fmt):
        original(score, path, fmt)
        mid = mido.MidiFile(path, charset="utf-8")
        mid.tracks[1], mid.tracks[2] = mid.tracks[2], mid.tracks[1]
        for index, name in [(1, "旋律"), (2, "伴奏")]:
            mid.tracks[index].name = name
            for msg in mid.tracks[index]:
                if hasattr(msg, "channel"):
                    msg.channel = index - 1
        mid.save(path)

    monkeypatch.setattr(service, "export_score_file", swap_note_streams)
    failed = TestClient(create_app()).post("/api/v1/export/midi", json=request_body())
    assert failed.status_code == 422
    assert failed.json()["code"] == "midi_track_layout_mismatch"
    assert failed.json()["report"]["checks"]["midi_vs_ir"]["events_match"] is True


@pytest.mark.parametrize("defect", ["duplicate", "missing", "dangling_track", "dangling_event"])
def test_a01_rejects_invalid_track_assignments(defect):
    body = request_body()
    rows = body["track_layout"]["assignments"]
    if defect == "duplicate":
        rows.append(rows[0].copy())
    elif defect == "missing":
        rows.pop()
    elif defect == "dangling_track":
        rows[0]["track_id"] = "unknown"
    else:
        rows[0]["event_id"] = "unknown"
    reply = TestClient(create_app()).post("/api/v1/export/midi", json=body)
    assert reply.status_code == 422 and reply.json()["code"] == "invalid_track_layout"
    assert reply.json()["revision_id"] == "r10" and reply.json()["issues"][0]["event_ids"]


def test_a05_repeat_gap_across_edit_tracks_blocks_arrangement_export():
    body = request_body()
    body["score"]["events"][1].update(midi=72, onset_q="3/4")
    reply = TestClient(create_app()).post("/api/v1/export/midi", json=body)
    assert reply.status_code == 422
    assert any(issue["code"] == "repeat_gap" for issue in reply.json()["issues"])


@pytest.mark.parametrize("bpm,status", [(99,422),(100,200),(220,200),(221,422)])
def test_a05_all_three_exports_respect_exact_mechanism_boundaries(bpm, status):
    client = TestClient(create_app())
    body = request_body()
    body["score"]["tempos"][0]["quarter_bpm"] = str(bpm)
    body["score"]["events"][1]["midi"] = 72
    # 1q is legal across tracks and the 1q notes abut without overlap.
    legacy = {k: body[k] for k in ("score", "revision_id")}
    for fmt, sent in [("midi",body),("midi",legacy),("musicxml",legacy)]:
        reply = client.post(f"/api/v1/export/{fmt}", json=sent)
        assert reply.status_code == status, reply.text[:400] if reply.status_code != 200 else "returned an unchecked file"
    body["score"]["events"][2]["midi"] = 66
    rejected = client.post("/api/v1/export/midi", json=body)
    assert rejected.status_code == 422 and any("c" in i["event_ids"] for i in rejected.json()["issues"])


GOLDEN = {
    "melody": [(72, 0, 2), (74, 2, 2), (69, 4, 2), (67, 6, 2)],
    "bass": [(55, 1, 1), (60, 3, 1), (53, 5, 1), (55, 7, 1)],
    "accompaniment": [(64, 0, 1), (65, 2, 1), (64, 4, 1), (76, 6, 1)],
}


def golden_midi():
    mid = mido.MidiFile(type=0, ticks_per_beat=480)
    track = mid.add_track("Piano")
    track.extend([mido.MetaMessage("time_signature", numerator=4, denominator=4), mido.MetaMessage("set_tempo", tempo=500_000)])
    messages = []
    for notes in GOLDEN.values():
        for midi, onset, duration in notes:
            messages.extend([(onset, 1, midi), (onset + duration, 0, midi)])
    previous = 0
    for tick_q, on, midi in sorted(messages):
        track.append(mido.Message("note_on" if on else "note_off", channel=0, note=midi,
                                  velocity=80 if on else 0, time=(tick_q - previous)*480))
        previous = tick_q
    data = BytesIO()
    mid.save(file=data)
    return data.getvalue()


def golden_musicxml():
    def note(midi, duration, staff):
        pitch = f"<pitch><step>{['C',None,'D',None,'E','F',None,'G',None,'A',None,'B'][midi%12]}</step><octave>{midi//12-1}</octave></pitch>" if midi is not None else "<rest/>"
        return f'<note>{pitch}<duration>{duration}</duration><voice>{staff}</voice><type>{"quarter" if duration==1 else "half"}</type><staff>{staff}</staff></note>'

    bars = []
    for idx, start in enumerate((0, 4), start=1):
        body = ('<attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time><staves>3</staves>'
                '<clef number="1"><sign>G</sign><line>2</line></clef><clef number="2"><sign>F</sign><line>4</line></clef>'
                '<clef number="3"><sign>G</sign><line>2</line></clef></attributes><direction><sound tempo="120"/></direction>') if idx == 1 else ''
        for staff, entries in enumerate(GOLDEN.values(), start=1):
            if staff != 1:
                body += '<backup><duration>4</duration></backup>'
            q = start
            for midi, onset, dur in entries:
                if start <= onset < start + 4:
                    if onset > q:
                        body += note(None, onset-q, staff)
                    body += note(midi,dur,staff)
                    q = onset + dur
            if q < start + 4:
                body += note(None,start+4-q,staff)
        bars.append(f'<measure number="{idx}">{body}</measure>')
    return ('<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0"><part-list>'
            '<score-part id="P1"><part-name>Piano</part-name></score-part></part-list><part id="P1">'
            + ''.join(bars) + '</part></score-partwise>').encode()


def test_b01_held_melody_and_crossing_on_one_track():
    client = TestClient(create_app())
    src = client.post("/api/v1/import", files={"file": ("gold.mid", golden_midi())}).json()["score"]
    reply = client.post("/api/v1/analyze-voices", json={"source": src})
    assert reply.status_code == 200, reply.text
    expected = {(m, str(q)): role for role, notes in GOLDEN.items() for m, q, _ in notes}
    actual = {row["event_id"]: row["role"] for row in reply.json()["assignments"]}
    assert len(reply.json()["assignments"]) == len(actual) == 12
    assert {(e["midi"], e["onset_q"]): actual[e["id"]] for e in src["events"]} == expected
    assert src["events"][next(i for i, e in enumerate(src["events"]) if e["midi"] == 72)]["duration_q"] == "2"


def test_b01_marked_voice_does_not_promote_the_ornament_during_a_rest():
    score = ScoreIR(parts=["P1"], part_names={"P1":"Piano"}, tempos=[], measures=[], total_q=F(4), events=[
        NoteEvent("lead", 67, F(0), F(1), "source", voice="1"),
        NoteEvent("ornament", 76, F(0), F(1), "source", voice="2"),
        NoteEvent("after", 74, F(1), F(1), "source", voice="2"),
    ])
    assert suggest_source_roles(score)["assignments"] == [
        {"event_id": "lead", "role": "melody"}, {"event_id": "ornament", "role": "accompaniment"},
        {"event_id": "after", "role": "accompaniment"},
    ]


def test_b01_marked_musicxml_uses_the_existing_staff():
    client = TestClient(create_app())
    uploaded = client.post("/api/v1/import",files={"file":("golden-marked.musicxml", golden_musicxml())})
    assert uploaded.status_code == 200, uploaded.text
    source = uploaded.json()["score"]
    result = client.post("/api/v1/analyze-voices", json={"source": source}).json()
    roles = {item["event_id"]:item["role"] for item in result["assignments"]}
    assert len(roles) == 12
    for role, notes in GOLDEN.items():
        assert {(e["midi"], int(e["onset_q"]), int(e["duration_q"])) for e in source["events"] if roles[e["id"]] == role} == set(notes)


def test_b02_corrected_melody_and_bass_are_used_in_both_candidates():
    client = TestClient(create_app())
    src = client.post("/api/v1/import", files={"file": ("gold.mid", golden_midi())}).json()["score"]
    expected = {(m, str(q)): role for role, notes in GOLDEN.items() for m, q, _ in notes}
    expected.update({(64, "4"): "bass", (53, "5"): "accompaniment"})
    roles = [{"event_id": e["id"], "role": expected[(e["midi"], e["onset_q"])]} for e in src["events"]]
    bass_id = next(e["id"] for e in src["events"] if e["midi"] == 64 and e["onset_q"] == "4")
    reply = client.post("/api/v1/arrange", json={"source": src, "options": {"source_roles": roles, "transpose": 0, "time_scale": "1"}})
    assert reply.status_code == 200, reply.text
    result = reply.json()
    assert result["status"] == "ok"
    for key, score in result["variants"].items():
        melody = [e for e in score["events"] if e["role"] == "melody" and e["onset_q"] == "6"]
        assert len(melody) == 1 and melody[0]["original_midi"] == 67
        links = result["changes"]["variants"][key]["source_role_outcomes"]
        assert any(row["source_event_id"] == bass_id and row.get("target_event_id") for row in links)
    assert set(result["variants"]) == {"sparse", "flowing"}
