"""Shared musical structure overview, occupancy, and soft musicality analysis for AI agents."""
from __future__ import annotations

from collections import Counter, defaultdict
from fractions import Fraction as F
from typing import Any

from .arrange import PITCH_CLASS_NAMES, _infer_chord_for_window
from .model import MeasureSpan, NoteEvent, ScoreIR, pitch_name, serialize_rationals

# Krumhansl-Schmuckler major/minor pitch-class profiles for lightweight tonic estimation.
_MAJOR_PROFILE = (6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88)
_MINOR_PROFILE = (6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17)


def _resolve_track_id(ev: NoteEvent, track_map: dict[str, str] | None) -> str:
    if track_map and ev.id in track_map:
        return track_map[ev.id]
    return "accompaniment" if ev.role == "accompaniment" else "melody"


def _is_melody_event(ev: NoteEvent, track_map: dict[str, str] | None) -> bool:
    if ev.role == "melody":
        return True
    return _resolve_track_id(ev, track_map) == "melody"


def _locate_measure_index(onset_q: F, measures: list[MeasureSpan]) -> int:
    for m in measures:
        if m.start_q <= onset_q < m.end_q:
            return m.measure_index
    return measures[-1].measure_index if measures else 0


def _estimate_key_hint(events: list[NoteEvent]) -> dict[str, Any] | None:
    if not events:
        return None
    weights = [0.0] * 12
    for ev in events:
        weights[ev.midi % 12] += float(max(ev.duration_q, F(1, 4)))
    total = sum(weights)
    if total <= 0:
        return None

    best_score = -1e9
    second_score = -1e9
    best_key: tuple[str, str] = ("C", "major")
    mean_w = total / 12.0

    for root in range(12):
        for mode, profile in (("major", _MAJOR_PROFILE), ("minor", _MINOR_PROFILE)):
            mean_p = sum(profile) / 12.0
            num = 0.0
            den_w = 0.0
            den_p = 0.0
            for i in range(12):
                dw = weights[(root + i) % 12] - mean_w
                dp = profile[i] - mean_p
                num += dw * dp
                den_w += dw * dw
                den_p += dp * dp
            corr = num / ((den_w * den_p) ** 0.5) if den_w > 0 and den_p > 0 else 0.0
            if corr > best_score:
                second_score = best_score
                best_score = corr
                best_key = (PITCH_CLASS_NAMES[root], mode)
            elif corr > second_score:
                second_score = corr

    confidence = round(max(0.0, min(1.0, (best_score + 1.0) / 2.0)), 2)
    return {
        "tonic": best_key[0],
        "mode": best_key[1],
        "confidence": confidence,
    }


def _detect_repeat_sections(melody_pcs_by_bar: list[tuple[int, ...]]) -> list[dict[str, Any]]:
    n_bars = len(melody_pcs_by_bar)
    if n_bars < 4:
        return []
    win = 4 if n_bars >= 8 else 2
    hints: list[dict[str, Any]] = []
    used_targets: set[int] = set()

    for i in range(0, n_bars - 2 * win + 1):
        seq_a = [pc for bar in melody_pcs_by_bar[i : i + win] for pc in bar]
        if len(seq_a) < 3:
            continue
        for j in range(i + win, n_bars - win + 1):
            if j in used_targets:
                continue
            seq_b = [pc for bar in melody_pcs_by_bar[j : j + win] for pc in bar]
            if len(seq_b) < 3:
                continue
            max_len = max(len(seq_a), len(seq_b))
            min_len = min(len(seq_a), len(seq_b))
            if min_len / max_len < 0.7:
                continue
            matches = sum(1 for a, b in zip(seq_a, seq_b) if a == b)
            sim = matches / max_len
            if sim >= 0.85:
                hints.append(
                    {
                        "measures": [i + 1, i + win],
                        "similar_to": [j + 1, j + win],
                        "similarity": round(sim, 2),
                    }
                )
                for k in range(j, j + win):
                    used_targets.add(k)
                if len(hints) >= 8:
                    return hints
                break
    return hints


def build_score_overview(
    score: ScoreIR,
    *,
    from_measure: int | None = None,
    to_measure: int | None = None,
    include_harmony: bool = True,
    track_map: dict[str, str] | None = None,
    issues: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Build a compact whole-piece or section-level musical overview for AI agents."""
    total_measures = len(score.measures)
    start_m = max(1, from_measure if from_measure is not None else 1)
    end_m = min(total_measures, to_measure if to_measure is not None else total_measures) if total_measures > 0 else 0

    events_by_bar: dict[int, list[NoteEvent]] = defaultdict(list)
    for ev in score.events:
        mi = _locate_measure_index(ev.onset_q, score.measures)
        events_by_bar[mi].append(ev)

    issues_by_bar: Counter[int] = Counter()
    issues_by_code: Counter[str] = Counter()
    for iss in issues or []:
        code = str(iss.get("code") or "unknown")
        issues_by_code[code] += 1
        onset_raw = iss.get("onset_q")
        if onset_raw is not None and score.measures:
            try:
                mi = _locate_measure_index(F(str(onset_raw)), score.measures)
                issues_by_bar[mi] += 1
            except (ValueError, ZeroDivisionError):
                pass

    measure_summaries: list[dict[str, Any]] = []
    melody_pcs_all: list[tuple[int, ...]] = []

    for m in score.measures:
        bar_events = sorted(events_by_bar.get(m.measure_index, []), key=lambda e: (e.onset_q, e.midi))
        mel_events = [ev for ev in bar_events if _is_melody_event(ev, track_map)]
        melody_pcs_all.append(tuple(ev.midi % 12 for ev in mel_events))

        m_num = m.measure_index + 1
        if m_num < start_m or m_num > end_m:
            continue

        by_track: Counter[str] = Counter(_resolve_track_id(ev, track_map) for ev in bar_events)
        mel_midis = [ev.midi for ev in mel_events]
        all_midis = [ev.midi for ev in bar_events]

        chords: list[str] = []
        if include_harmony and bar_events and m.length_q > 0:
            half_q = m.start_q + m.length_q / 2
            spans = ((m.start_q, half_q), (half_q, m.end_q)) if m.length_q >= F(2) else ((m.start_q, m.end_q),)
            for sp_start, sp_end in spans:
                pc_w: dict[int, F] = defaultdict(F)
                bass_midi: int | None = None
                for ev in bar_events:
                    ev_end = ev.onset_q + ev.duration_q
                    overlap = min(ev_end, sp_end) - max(ev.onset_q, sp_start)
                    if overlap > 0:
                        pc_w[ev.midi % 12] += overlap
                        if bass_midi is None or ev.midi < bass_midi:
                            bass_midi = ev.midi
                inferred = _infer_chord_for_window(pc_w, bass_midi)
                if inferred and inferred.get("label"):
                    label = str(inferred["label"])
                    if not chords or chords[-1] != label:
                        chords.append(label)

        density = round(len(bar_events) / float(m.length_q), 2) if m.length_q > 0 else 0.0
        measure_summaries.append(
            {
                "measure": m_num,
                "label": m.measure,
                "meter": f"{m.beats}/{m.beat_type}",
                "start_q": str(m.start_q),
                "end_q": str(m.end_q),
                "total_notes": len(bar_events),
                "by_track": dict(by_track),
                "density_per_q": density,
                "melody_range": [pitch_name(min(mel_midis)), pitch_name(max(mel_midis))] if mel_midis else None,
                "bass_pitch": pitch_name(min(all_midis)) if all_midis else None,
                **({"chords": chords} if include_harmony else {}),
                "issue_count": issues_by_bar.get(m.measure_index, 0),
            }
        )

    all_midis_total = [ev.midi for ev in score.events]
    pitch_range = (
        {
            "min_midi": min(all_midis_total),
            "min_pitch": pitch_name(min(all_midis_total)),
            "max_midi": max(all_midis_total),
            "max_pitch": pitch_name(max(all_midis_total)),
        }
        if all_midis_total
        else None
    )

    return serialize_rationals(
        {
            "measure_count": total_measures,
            "from_measure": start_m if total_measures > 0 else 0,
            "to_measure": end_m,
            "total_q": str(score.total_q),
            "note_count": len(score.events),
            "tempos": [{"onset_q": str(t.onset_q), "quarter_bpm": str(t.quarter_bpm)} for t in score.tempos],
            "key_hint": _estimate_key_hint(score.events),
            "pitch_range": pitch_range,
            "used_pitches_count": len(set(all_midis_total)),
            "issue_summary": {
                "total": sum(issues_by_code.values()),
                "by_code": dict(issues_by_code),
                "measures_with_issues": sorted(mi + 1 for mi, cnt in issues_by_bar.items() if cnt > 0),
            },
            "measures": measure_summaries,
            "repeat_sections_hint": _detect_repeat_sections(melody_pcs_all),
        }
    )


def build_pitch_occupancy(
    score: ScoreIR,
    from_measure: int,
    to_measure: int,
    *,
    edge_buffer_q: F = F(1),
) -> dict[str, Any]:
    """Return all pitch strikes within [from_measure.start_q - edge, to_measure.end_q + edge]."""
    if not score.measures:
        return {"min_repeat_q": "1", "edge_buffer_q": str(edge_buffer_q), "strikes_by_midi": {}}
    first = score.measures[max(0, from_measure - 1)]
    last = score.measures[min(len(score.measures) - 1, to_measure - 1)]
    lo_q = first.start_q - edge_buffer_q
    hi_q = last.end_q + edge_buffer_q

    strikes_by_midi: dict[int, set[F]] = defaultdict(set)
    for ev in score.events:
        if lo_q <= ev.onset_q <= hi_q:
            strikes_by_midi[ev.midi].add(ev.onset_q)

    return {
        "min_repeat_q": "1",
        "edge_buffer_q": str(edge_buffer_q),
        "window_q": [str(max(F(0), lo_q)), str(hi_q)],
        "strikes_by_midi": {
            str(midi): [str(q) for q in sorted(onsets)]
            for midi, onsets in sorted(strikes_by_midi.items())
        },
    }


def evaluate_musicality(
    score: ScoreIR,
    *,
    track_map: dict[str, str] | None = None,
    max_suggestions: int = 32,
) -> dict[str, Any]:
    """Compute non-blocking, 30-note music-box-aware soft musicality metrics & advisory suggestions."""
    events = sorted(score.events, key=lambda e: (e.onset_q, e.midi))
    if not events:
        return {
            "metrics": {
                "avg_density_per_q": 0.0,
                "peak_density_per_q": 0.0,
                "peak_density_measure": None,
                "voice_crossing_count": 0,
                "low_register_mud_count": 0,
                "close_dissonance_count": 0,
                "high_register_crowding_count": 0,
                "silent_measures": [m.measure_index + 1 for m in score.measures],
                "register_balance": {"low_F3_B4": 0.0, "mid_C5_B5": 0.0, "high_C6_A6": 0.0},
                "melody_accomp_velocity_gap": None,
            },
            "suggestions": [],
            "suggestions_truncated": False,
        }

    suggestions: list[dict[str, Any]] = []

    # 1. Per-bar density & silent measures
    events_by_bar: dict[int, list[NoteEvent]] = defaultdict(list)
    for ev in events:
        events_by_bar[_locate_measure_index(ev.onset_q, score.measures)].append(ev)

    densities: list[tuple[int, float]] = []
    silent_measures: list[int] = []
    for m in score.measures:
        bar_evs = events_by_bar.get(m.measure_index, [])
        if not bar_evs:
            silent_measures.append(m.measure_index + 1)
        d = len(bar_evs) / float(m.length_q) if m.length_q > 0 else 0.0
        densities.append((m.measure_index + 1, d))

    avg_density = sum(d for _, d in densities) / len(densities) if densities else 0.0
    peak_m, peak_density = max(densities, key=lambda item: item[1]) if densities else (None, 0.0)
    for m_num, d in densities:
        if avg_density > 0 and d >= 5.0 and d >= avg_density * 2.2:
            suggestions.append(
                {
                    "code": "density_spike",
                    "severity": "advisory",
                    "measure": m_num,
                    "message": f"第 {m_num} 小节击音密度 {d:.1f}/拍，远高于全曲均值 {avg_density:.1f}/拍，可能显得拥挤。",
                    "event_ids": [ev.id for ev in events_by_bar.get(m_num - 1, [])[:6]],
                }
            )

    # 2. Voice crossing (simultaneous accompaniment >= melody)
    by_onset: dict[F, list[NoteEvent]] = defaultdict(list)
    for ev in events:
        by_onset[ev.onset_q].append(ev)

    voice_crossing_count = 0
    for onset_q, grp in sorted(by_onset.items()):
        mel = [ev for ev in grp if _is_melody_event(ev, track_map)]
        acc = [ev for ev in grp if not _is_melody_event(ev, track_map)]
        if not mel or not acc:
            continue
        min_mel = min(ev.midi for ev in mel)
        crossed = [ev for ev in acc if ev.midi >= min_mel]
        if crossed:
            voice_crossing_count += len(crossed)
            m_num = _locate_measure_index(onset_q, score.measures) + 1
            suggestions.append(
                {
                    "code": "voice_crossing",
                    "severity": "advisory",
                    "measure": m_num,
                    "onset_q": str(onset_q),
                    "message": f"第 {m_num} 小节 {onset_q}q 伴奏音（{pitch_name(max(e.midi for e in crossed))}）高于或重叠主旋律（{pitch_name(min_mel)}），八音盒单音色下易掩蔽旋律。",
                    "event_ids": [ev.id for ev in crossed[:4]],
                }
            )

    # 3. Low register mud (midi <= 64, non-octave/unison within < 2q)
    low_events = [ev for ev in events if ev.midi <= 64]
    low_mud_count = 0
    for i in range(1, len(low_events)):
        prev = low_events[i - 1]
        curr = low_events[i]
        gap = curr.onset_q - prev.onset_q
        interval = abs(curr.midi - prev.midi) % 12
        if gap < F(2) and interval not in (0, 7):
            low_mud_count += 1
            m_num = _locate_measure_index(curr.onset_q, score.measures) + 1
            suggestions.append(
                {
                    "code": "low_register_mud",
                    "severity": "advisory",
                    "measure": m_num,
                    "onset_q": str(curr.onset_q),
                    "message": f"第 {m_num} 小节低音区 {pitch_name(prev.midi)}→{pitch_name(curr.midi)} 间隔 {gap}q，无制音器共鸣易浑浊。",
                    "event_ids": [prev.id, curr.id],
                }
            )

    # 4. Close dissonance (minor 2nd / major 7th within <= 1/2q)
    close_dissonance_count = 0
    for i in range(len(events)):
        a = events[i]
        for j in range(i + 1, len(events)):
            b = events[j]
            if b.onset_q - a.onset_q > F(1, 2):
                break
            diff = abs(a.midi - b.midi)
            if diff in (1, 11):
                close_dissonance_count += 1
                m_num = _locate_measure_index(b.onset_q, score.measures) + 1
                suggestions.append(
                    {
                        "code": "close_dissonance",
                        "severity": "advisory",
                        "measure": m_num,
                        "onset_q": str(b.onset_q),
                        "message": f"第 {m_num} 小节 {pitch_name(a.midi)} 与 {pitch_name(b.midi)} 在 {b.onset_q - a.onset_q}q 内构成尖锐半音/大七度碰撞。",
                        "event_ids": [a.id, b.id],
                    }
                )
                break

    # 5. High register crowding (midi >= 86, >= 4 strikes within 2q)
    high_events = [ev for ev in events if ev.midi >= 86]
    high_crowding_count = 0
    i = 0
    while i < len(high_events):
        j = i
        while j < len(high_events) and high_events[j].onset_q - high_events[i].onset_q < F(2):
            j += 1
        if j - i >= 4:
            high_crowding_count += 1
            m_num = _locate_measure_index(high_events[i].onset_q, score.measures) + 1
            suggestions.append(
                {
                    "code": "high_register_crowding",
                    "severity": "advisory",
                    "measure": m_num,
                    "onset_q": str(high_events[i].onset_q),
                    "message": f"第 {m_num} 小节高音区（≥D6）2 拍内密集击音 {j - i} 次，实体八音盒易显得尖锐。",
                    "event_ids": [ev.id for ev in high_events[i:j][:6]],
                }
            )
            i = j
        else:
            i += 1

    # 6. Register balance & velocity layering
    total_n = len(events)
    low_n = sum(1 for ev in events if ev.midi <= 71)
    mid_n = sum(1 for ev in events if 72 <= ev.midi <= 83)
    high_n = sum(1 for ev in events if ev.midi >= 84)

    mel_vels = [ev.velocity for ev in events if _is_melody_event(ev, track_map) and ev.velocity is not None]
    acc_vels = [ev.velocity for ev in events if not _is_melody_event(ev, track_map) and ev.velocity is not None]
    vel_gap: float | None = None
    if mel_vels and acc_vels:
        vel_gap = round((sum(mel_vels) / len(mel_vels)) - (sum(acc_vels) / len(acc_vels)), 1)
        if vel_gap < 10.0:
            suggestions.append(
                {
                    "code": "flat_velocity_layering",
                    "severity": "advisory",
                    "measure": 1,
                    "message": f"主旋律与伴奏平均力度差仅 {vel_gap:.1f}，建议拉开力度层次（如主旋律 95–110、伴奏 55–75）。",
                    "event_ids": [],
                }
            )

    cap = max(1, int(max_suggestions))
    return serialize_rationals(
        {
            "metrics": {
                "avg_density_per_q": round(avg_density, 2),
                "peak_density_per_q": round(peak_density, 2),
                "peak_density_measure": peak_m,
                "voice_crossing_count": voice_crossing_count,
                "low_register_mud_count": low_mud_count,
                "close_dissonance_count": close_dissonance_count,
                "high_register_crowding_count": high_crowding_count,
                "silent_measures": silent_measures,
                "register_balance": {
                    "low_F3_B4": round(low_n / total_n, 2),
                    "mid_C5_B5": round(mid_n / total_n, 2),
                    "high_C6_A6": round(high_n / total_n, 2),
                },
                "melody_accomp_velocity_gap": vel_gap,
            },
            "suggestions": suggestions[:cap],
            "suggestions_truncated": len(suggestions) > cap,
        }
    )
