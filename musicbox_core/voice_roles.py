"""Local, deterministic source voice suggestions; the imported notes stay immutable."""
from __future__ import annotations

from bisect import bisect_right
from collections import defaultdict
from fractions import Fraction as F
from typing import Any

from .model import NoteEvent, ScoreIR, UnsupportedScoreError

VOICE_ROLES = frozenset(("melody", "bass", "accompaniment"))


def parse_source_roles(raw: Any, score: ScoreIR) -> dict[str, str]:
    ids = {ev.id for ev in score.events}
    roles: dict[str, str] = {}

    def invalid(message: str, event_ids: list[str] | None = None) -> None:
        raise UnsupportedScoreError(message, [{"code": "invalid_source_roles", "message": message, "event_ids": event_ids or []}])

    if not isinstance(raw, list) or len(raw) != len(ids):
        invalid("声部分派必须覆盖每一个原谱音符，且每音只分派一次。")
    for row in raw:
        eid, role = (row.get("event_id"), row.get("role")) if isinstance(row, dict) else (None, None)
        if not isinstance(eid, str) or eid not in ids or eid in roles or not isinstance(role, str) or role not in VOICE_ROLES:
            invalid("声部分派包含无效或重复的原谱音符或角色。", [eid] if isinstance(eid, str) else [])
        roles[eid] = role
    return roles


def suggest_source_roles(score: ScoreIR, options: dict[str, Any] | None = None) -> dict[str, Any]:
    options = options or {}
    keys = ("part", "staff", "voice")
    selectors = {k: str(options[f"melody_{k}"]).strip() for k in keys if options.get(f"melody_{k}")}
    streams: dict[str, list[tuple[str, str, str]]] = {}
    for e in score.events:
        refs = [r for r in e.source_refs if r.onset_q is None or r.onset_q == e.onset_q]
        streams[e.id] = [(r.part, r.staff, r.voice) for r in refs] or [(e.part, e.staff, e.voice)]
    tagged = False
    if not selectors:
        # Staff/voice defaults supplied by the single-channel MIDI loader carry no musical meaning.
        primary = next((p for p in score.parts if any(e.part == p for e in score.events)), None)
        available = sorted({staff for rows in streams.values() for part, staff, _ in rows if part == primary})
        if len(available) > 1:
            selectors = {"part": primary, "staff": "1" if "1" in available else available[0]}
            tagged = True
        elif primary and len(score.parts) > 1:
            selectors = {"part": primary}
        if primary and score.metadata.get("source_format") != "midi":
            voices = sorted({v for rows in streams.values() for p, s, v in rows
                             if p == primary and ("staff" not in selectors or selectors["staff"] == s)})
            if len(voices) > 1:
                selectors.update(part=primary, voice="1" if "1" in voices else voices[0])
                tagged = True
    else:
        tagged = "staff" in selectors or "voice" in selectors

    def matches(note: NoteEvent) -> bool:
        return any(all(selectors.get(key, value) == value for key, value in zip(keys, stream)) for stream in streams[note.id])

    by_onset: dict[F, list[NoteEvent]] = defaultdict(list)
    roles = {e.id: "accompaniment" for e in score.events}
    for note in score.events:
        by_onset[note.onset_q].append(note)
    if selectors and not any(matches(note) for note in score.events):
        raise UnsupportedScoreError("选择的谱表或声部没有原谱音符。", [{"code": "empty_melody_selection", "event_ids": []}])
    starts = [m.start_q for m in score.measures]
    uncertain = []
    previous: NoteEvent | None = None
    for onset, at_onset in sorted(by_onset.items()):
        held = previous is not None and onset < previous.onset_q + previous.duration_q
        candidates = [e for e in at_onset if matches(e)]
        if candidates and (tagged or not held):
            def rank(e: NoteEvent) -> F:
                reference = previous.midi if previous is not None else e.midi
                return 2 * min(e.duration_q, F(2)) + F(e.midi, 24) - F(abs(e.midi - reference), 4)

            ranked = sorted(candidates, key=lambda e: (rank(e), e.midi, e.id), reverse=True)
            chosen = ranked[0]
            roles[chosen.id] = "melody"
            if len(ranked) > 1 and (any(e.midi > chosen.midi for e in ranked[1:]) or rank(chosen) - rank(ranked[1]) <= 1):
                index = bisect_right(starts, onset) - 1
                uncertain.append({"event_ids": [e.id for e in ranked], "onset_q": str(onset),
                                  "measure_index": score.measures[index].measure_index if index >= 0 else None,
                                  "reason": "同拍有接近或交叉的声部，请独听确认旋律。"})
            previous = chosen
        low = [e for e in at_onset if roles[e.id] != "melody" and (previous is not None and e.midi <= previous.midi - 12
                                                                   or bool(selectors) and not matches(e) and e.midi < 60)]
        if low:
            roles[min(low, key=lambda e: (e.midi, -e.duration_q, e.id)).id] = "bass"

    return {"assignments": [{"event_id": e.id, "role": roles[e.id]} for e in score.events], "uncertain": uncertain}
