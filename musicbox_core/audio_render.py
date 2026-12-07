"""Lightweight pure-Python offline WAV renderer for 30-note music box scores.

Uses only the Python standard library (``array``, ``io``, ``math``, ``wave``) so Headless
sessions and evaluation harnesses can render auditionable audio clips with zero extra
dependencies.
"""
from __future__ import annotations

from array import array
from fractions import Fraction as F
import io
import math
from typing import Any
import wave

from .agent_ops import parse_fraction_value

DEFAULT_SAMPLE_RATE = 22050
MAX_RENDER_SECONDS = 300.0


def _midi_to_hz(midi: int) -> float:
    return 440.0 * (2.0 ** ((midi - 69) / 12.0))


def _build_tempo_segments(tempos: list[dict[str, Any]], end_q: float) -> list[tuple[float, float, float, float]]:
    """Return list of (start_q, end_q, bpm, start_sec)."""
    pts: list[tuple[float, float]] = []
    for t in tempos:
        q = max(0.0, float(parse_fraction_value(t["onset_q"])))
        bpm = max(20.0, float(parse_fraction_value(t["quarter_bpm"])))
        pts.append((q, bpm))
    if not pts:
        pts = [(0.0, 120.0)]
    pts.sort(key=lambda pair: pair[0])
    if pts[0][0] > 0.0:
        pts.insert(0, (0.0, pts[0][1]))

    dedup: list[tuple[float, float]] = []
    for q, bpm in pts:
        if dedup and abs(dedup[-1][0] - q) < 1e-9:
            dedup[-1] = (q, bpm)
        else:
            dedup.append((q, bpm))

    segments: list[tuple[float, float, float, float]] = []
    cursor_sec = 0.0
    max_q = max(end_q, dedup[-1][0] + 4.0)
    for idx, (sq, bpm) in enumerate(dedup):
        eq = dedup[idx + 1][0] if idx + 1 < len(dedup) else max_q
        if eq < sq:
            eq = sq
        segments.append((sq, eq, bpm, cursor_sec))
        cursor_sec += (eq - sq) * 60.0 / bpm
    return segments


def _quarter_to_seconds(q: float, segments: list[tuple[float, float, float, float]]) -> float:
    if q <= 0.0:
        return 0.0
    for sq, eq, bpm, start_sec in segments:
        if q <= eq + 1e-9 or (sq, eq, bpm, start_sec) == segments[-1]:
            return start_sec + max(0.0, q - sq) * 60.0 / bpm
    return 0.0


def _synthesize_pluck_template(midi: int, sample_rate: int) -> list[float]:
    """Synthesize a single music-box tine pluck waveform normalized around peak ~1.0."""
    freq = _midi_to_hz(midi)
    # Lower tines ring slightly longer; upper tines decay faster like real steel comb teeth.
    register_t = max(0.0, min(1.0, (midi - 53) / 40.0))
    decay_tau = 0.85 - 0.35 * register_t  # ~0.85s (F3) down to ~0.50s (A6)
    ring_sec = min(2.4, decay_tau * 3.4)
    n_samples = max(64, int(ring_sec * sample_rate))
    attack_samples = max(8, int(0.003 * sample_rate))

    w1 = 2.0 * math.pi * freq / sample_rate
    w2 = 2.0 * w1
    w3 = 3.0 * w1
    w4 = 4.0 * w1
    w_ping = 2.0 * math.pi * min(freq * 3.72, sample_rate * 0.45) / sample_rate

    d1 = math.exp(-1.0 / (decay_tau * sample_rate))
    d2 = math.exp(-1.0 / (decay_tau * 0.55 * sample_rate))
    d3 = math.exp(-1.0 / (decay_tau * 0.32 * sample_rate))
    d4 = math.exp(-1.0 / (decay_tau * 0.18 * sample_rate))
    d_ping = math.exp(-1.0 / (0.012 * sample_rate))

    out = [0.0] * n_samples
    e1 = e2 = e3 = e4 = e_ping = 1.0
    for i in range(n_samples):
        env_attack = (i / attack_samples) if i < attack_samples else 1.0
        val = (
            0.70 * e1 * math.sin(w1 * i)
            + 0.22 * e2 * math.sin(w2 * i)
            + 0.08 * e3 * math.sin(w3 * i)
            + 0.03 * e4 * math.sin(w4 * i)
            + 0.12 * e_ping * math.sin(w_ping * i)
        ) * env_attack
        out[i] = val
        e1 *= d1
        e2 *= d2
        e3 *= d3
        e4 *= d4
        e_ping *= d_ping
    return out


def render_score_to_wav_bytes(
    score_wire: dict[str, Any],
    *,
    sample_rate: int = DEFAULT_SAMPLE_RATE,
    from_measure: int | None = None,
    to_measure: int | None = None,
    tail_seconds: float = 1.6,
) -> tuple[bytes, dict[str, Any]]:
    """Render a ScoreWire dict to 16-bit mono PCM WAV bytes + metadata summary."""
    sr = int(sample_rate)
    if sr not in (16000, 22050, 44100):
        raise ValueError("sample_rate 仅支持 16000 / 22050 / 44100。")

    measures = score_wire.get("measures", [])
    total_q = float(parse_fraction_value(score_wire.get("total_q", "4")))
    start_q_filter = 0.0
    end_q_filter = total_q

    if from_measure is not None or to_measure is not None:
        if not measures:
            raise ValueError("谱面没有小节，无法按小节区间渲染。")
        fm = int(from_measure) if from_measure is not None else 1
        tm = int(to_measure) if to_measure is not None else len(measures)
        if fm < 1 or tm < fm or tm > len(measures):
            raise ValueError(f"渲染小节范围 [{fm}, {tm}] 超出 1..{len(measures)}。")
        start_q_filter = float(parse_fraction_value(measures[fm - 1]["start_q"]))
        end_q_filter = float(parse_fraction_value(measures[tm - 1]["end_q"]))

    segments = _build_tempo_segments(score_wire.get("tempos", []), max(total_q, end_q_filter))
    start_sec_offset = _quarter_to_seconds(start_q_filter, segments)
    end_sec_abs = _quarter_to_seconds(end_q_filter, segments)
    duration_sec = max(0.2, (end_sec_abs - start_sec_offset) + max(0.2, float(tail_seconds)))
    if duration_sec > MAX_RENDER_SECONDS:
        raise ValueError(f"渲染时长 {duration_sec:.1f}s 超过安全上限 {MAX_RENDER_SECONDS:.0f}s，请分段渲染。")

    total_samples = int(math.ceil(duration_sec * sr))
    mix = [0.0] * total_samples
    template_cache: dict[int, list[float]] = {}
    rendered_notes = 0

    for ev in score_wire.get("events", []):
        onset_q = float(parse_fraction_value(ev["onset_q"]))
        if onset_q < start_q_filter - 1e-9 or onset_q >= end_q_filter - 1e-9:
            continue
        midi = int(ev["midi"])
        vel_raw = ev.get("velocity")
        vel = int(vel_raw) if isinstance(vel_raw, (int, float)) and vel_raw is not None else 90
        gain = max(0.05, min(1.0, vel / 127.0)) * 0.28

        onset_sec = _quarter_to_seconds(onset_q, segments) - start_sec_offset
        if onset_sec < 0.0:
            continue
        start_idx = int(onset_sec * sr)
        if start_idx >= total_samples:
            continue

        tmpl = template_cache.get(midi)
        if tmpl is None:
            tmpl = _synthesize_pluck_template(midi, sr)
            template_cache[midi] = tmpl

        end_idx = min(total_samples, start_idx + len(tmpl))
        for j in range(end_idx - start_idx):
            mix[start_idx + j] += tmpl[j] * gain
        rendered_notes += 1

    # Soft-clip saturation and convert to 16-bit signed PCM
    pcm = array("h", [0]) * total_samples
    peak = 0.0
    for i, sample in enumerate(mix):
        clipped = math.tanh(sample)
        abs_v = abs(clipped)
        if abs_v > peak:
            peak = abs_v
        pcm[i] = max(-32767, min(32767, int(clipped * 32000.0)))

    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(pcm.tobytes())

    wav_bytes = buf.getvalue()
    meta = {
        "sample_rate": sr,
        "channels": 1,
        "duration_sec": round(total_samples / sr, 3),
        "rendered_notes": rendered_notes,
        "peak_level": round(peak, 4),
        "bytes": len(wav_bytes),
    }
    return wav_bytes, meta
