"""Phase 3 benchmark evaluation harness for 30-note music box arrangement & musicality.

Builds 5 synthetic reference piano scores spanning key edge cases (4/4 lyrical, 3/4 waltz,
slow 54 BPM ballad needing time-scaling, dense repeated notes, out-of-range Eb major),
runs the shared arranger + authoritative 30-note validator + soft musicality evaluator,
and prints a structured summary (with optional JSON output and offline WAV rendering).
"""
from __future__ import annotations

import argparse
from fractions import Fraction as F
import json
from pathlib import Path
import sys
from typing import Any

_REPO_ROOT = Path(__file__).resolve().parents[1]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from musicbox_core.audio_render import render_score_to_wav_bytes
from musicbox_core.model import MeasureSpan, NoteEvent, ScoreIR, TempoEvent
from musicbox_web.contracts import score_to_wire
from musicbox_web.service import (
    ServiceError,
    analyze_wire_score,
    arrange_wire_score,
    export_wire_revision,
    import_uploaded_score,
    validate_wire_revision,
)


def _make_measures(count: int, beats: int = 4, beat_type: int = 4) -> list[MeasureSpan]:
    nominal = F(beats * 4, beat_type)
    return [
        MeasureSpan(
            measure_index=i,
            measure=str(i + 1),
            start_q=nominal * i,
            end_q=nominal * (i + 1),
            length_q=nominal,
            nominal_q=nominal,
            beats=beats,
            beat_type=beat_type,
            implicit=False,
        )
        for i in range(count)
    ]


def _build_score(
    name: str,
    measures: list[MeasureSpan],
    bpm: str,
    melody_notes: list[tuple[int, F, F]],
    accomp_notes: list[tuple[int, F, F]],
) -> dict[str, Any]:
    events: list[NoteEvent] = []
    for idx, (midi, onset, dur) in enumerate(melody_notes, start=1):
        events.append(
            NoteEvent(
                id=f"{name}_m{idx}",
                midi=midi,
                onset_q=onset,
                duration_q=dur,
                role="source",
                part="P1",
                staff="1",
                voice="1",
                velocity=96,
            )
        )
    for idx, (midi, onset, dur) in enumerate(accomp_notes, start=1):
        events.append(
            NoteEvent(
                id=f"{name}_a{idx}",
                midi=midi,
                onset_q=onset,
                duration_q=dur,
                role="source",
                part="P2",
                staff="2",
                voice="2",
                velocity=68,
            )
        )
    ir = ScoreIR(
        parts=["P1", "P2"],
        part_names={"P1": "Right Hand", "P2": "Left Hand"},
        events=events,
        tempos=[TempoEvent(onset_q=F(0), quarter_bpm=F(bpm))],
        measures=measures,
        total_q=measures[-1].end_q,
        metadata={"title": name},
    )
    return score_to_wire(ir)


def build_benchmark_cases() -> list[tuple[str, dict[str, Any]]]:
    cases: list[tuple[str, dict[str, Any]]] = []

    # 1. C major lyrical 4/4 (120 BPM)
    m4 = _make_measures(4, 4, 4)
    cases.append(
        (
            "c_major_lyrical_4_4",
            _build_score(
                "c_lyrical",
                m4,
                "120",
                [
                    (72, F(0), F(1)), (76, F(1), F(1)), (79, F(2), F(2)),
                    (77, F(4), F(1)), (76, F(5), F(1)), (74, F(6), F(2)),
                    (76, F(8), F(1)), (79, F(9), F(1)), (84, F(10), F(2)),
                    (79, F(12), F(2)), (72, F(14), F(2)),
                ],
                [
                    (48, F(0), F(2)), (60, F(2), F(2)),
                    (53, F(4), F(2)), (65, F(6), F(2)),
                    (48, F(8), F(2)), (64, F(10), F(2)),
                    (55, F(12), F(2)), (60, F(14), F(2)),
                ],
            ),
        )
    )

    # 2. G major waltz 3/4 (136 BPM)
    m3 = _make_measures(4, 3, 4)
    cases.append(
        (
            "g_major_waltz_3_4",
            _build_score(
                "g_waltz",
                m3,
                "136",
                [
                    (79, F(0), F(2)), (81, F(2), F(1)),
                    (83, F(3), F(2)), (79, F(5), F(1)),
                    (76, F(6), F(2)), (79, F(8), F(1)),
                    (74, F(9), F(3)),
                ],
                [
                    (55, F(0), F(1)), (67, F(1), F(1)), (71, F(2), F(1)),
                    (55, F(3), F(1)), (67, F(4), F(1)), (71, F(5), F(1)),
                    (48, F(6), F(1)), (64, F(7), F(1)), (67, F(8), F(1)),
                    (50, F(9), F(1)), (62, F(10), F(1)), (66, F(11), F(1)),
                ],
            ),
        )
    )

    # 3. Slow ballad 54 BPM (needs 2x time_scale -> 108 BPM)
    cases.append(
        (
            "slow_ballad_54bpm",
            _build_score(
                "slow_ballad",
                m4,
                "54",
                [
                    (72, F(0), F(2)), (74, F(2), F(2)),
                    (76, F(4), F(2)), (79, F(6), F(2)),
                    (77, F(8), F(2)), (76, F(10), F(2)),
                    (74, F(12), F(2)), (72, F(14), F(2)),
                ],
                [
                    (48, F(0), F(4)),
                    (53, F(4), F(4)),
                    (55, F(8), F(4)),
                    (48, F(12), F(4)),
                ],
            ),
        )
    )

    # 4. Rapid repeated notes (1/2q same-pitch strikes)
    cases.append(
        (
            "rapid_repeat_notes",
            _build_score(
                "rapid_rep",
                m4,
                "124",
                [
                    (76, F(0), F(1, 2)), (76, F(1, 2), F(1, 2)), (76, F(1), F(1)), (79, F(2), F(2)),
                    (77, F(4), F(1, 2)), (77, F(9, 2), F(1, 2)), (76, F(5), F(1)), (74, F(6), F(2)),
                    (72, F(8), F(1)), (74, F(9), F(1)), (76, F(10), F(2)),
                    (72, F(12), F(4)),
                ],
                [
                    (60, F(0), F(2)), (67, F(2), F(2)),
                    (53, F(4), F(2)), (65, F(6), F(2)),
                    (60, F(8), F(2)), (67, F(10), F(2)),
                    (60, F(12), F(4)),
                ],
            ),
        )
    )

    # 5. Eb major with out-of-range low/high notes
    cases.append(
        (
            "out_of_range_eb_major",
            _build_score(
                "eb_major",
                m4,
                "128",
                [
                    (75, F(0), F(1)), (79, F(1), F(1)), (82, F(2), F(2)),
                    (87, F(4), F(1)), (91, F(5), F(1)), (94, F(6), F(2)),
                    (82, F(8), F(1)), (79, F(9), F(1)), (77, F(10), F(2)),
                    (75, F(12), F(4)),
                ],
                [
                    (51, F(0), F(2)), (58, F(2), F(2)),
                    (56, F(4), F(2)), (63, F(6), F(2)),
                    (58, F(8), F(2)), (65, F(10), F(2)),
                    (51, F(12), F(4)),
                ],
            ),
        )
    )
    return cases


def _scale_melody_case(
    name: str,
    tonic_midi: int,
    scale_offsets: tuple[int, ...],
    *,
    bars: int = 8,
    beats: int = 4,
    beat_type: int = 4,
    bpm: str = "124",
    style: str = "chords",
    extra_tempos: list[tuple[F, str]] | None = None,
) -> tuple[str, dict[str, Any]]:
    measures = _make_measures(bars, beats, beat_type)
    nominal = F(beats * 4, beat_type)
    mel_pattern = (0, 2, 4, 5, 4, 2, 1, 0)
    prog_roots = (0, 4, 5, 3, 0, 3, 4, 0)  # I-V-vi-IV / I-IV-V-I

    melody_notes: list[tuple[int, F, F]] = []
    accomp_notes: list[tuple[int, F, F]] = []

    for b in range(bars):
        bar_start = nominal * b
        deg = prog_roots[b % len(prog_roots)]
        root_midi = tonic_midi - 12 + scale_offsets[deg % len(scale_offsets)]
        third_midi = tonic_midi - 12 + scale_offsets[(deg + 2) % len(scale_offsets)]
        fifth_midi = tonic_midi - 12 + scale_offsets[(deg + 4) % len(scale_offsets)]

        # Melody across the bar
        step_q = F(1) if nominal >= F(3) else F(1, 2)
        cursor = F(0)
        step_idx = 0
        while cursor < nominal:
            dur = min(step_q, nominal - cursor)
            m_deg = mel_pattern[(b * 3 + step_idx) % len(mel_pattern)]
            m_midi = tonic_midi + scale_offsets[m_deg % len(scale_offsets)]
            melody_notes.append((m_midi, bar_start + cursor, dur))
            cursor += dur
            step_idx += 1

        # Accompaniment by style
        if style == "solo":
            continue
        elif style == "alberti" and nominal >= F(4):
            pat = (root_midi, fifth_midi, third_midi, fifth_midi)
            for k in range(8):
                accomp_notes.append((pat[k % 4], bar_start + F(k, 2), F(1, 2)))
        elif style == "waltz" and nominal == F(3):
            accomp_notes.append((root_midi, bar_start, F(1)))
            accomp_notes.append((third_midi, bar_start + F(1), F(1)))
            accomp_notes.append((fifth_midi, bar_start + F(2), F(1)))
        elif style == "compound68" and nominal == F(3):
            accomp_notes.append((root_midi, bar_start, F(3, 2)))
            accomp_notes.append((fifth_midi, bar_start + F(3, 2), F(3, 2)))
        else:
            half = nominal / 2
            accomp_notes.append((root_midi, bar_start, half))
            accomp_notes.append((fifth_midi, bar_start + half, nominal - half))

    wire = _build_score(name, measures, bpm, melody_notes, accomp_notes)
    if extra_tempos:
        wire["tempos"] = [{"onset_q": "0", "quarter_bpm": str(F(bpm)), "source": "score"}] + [
            {"onset_q": str(q), "quarter_bpm": str(F(tbpm)), "source": "score"}
            for q, tbpm in extra_tempos
        ]
    return name, wire


def build_stress_suite() -> list[tuple[str, dict[str, Any]]]:
    """36 diverse synthetic scores spanning 12 major keys, 6 minor keys, 5 meters, tempos, and edge textures."""
    cases = list(build_benchmark_cases())  # 5 core cases

    major = (0, 2, 4, 5, 7, 9, 11)
    harm_minor = (0, 2, 3, 5, 7, 8, 11)

    # 12 major keys (6..17)
    major_keys = [
        ("key_C_maj", 72), ("key_Db_maj", 73), ("key_D_maj", 74), ("key_Eb_maj", 75),
        ("key_E_maj", 76), ("key_F_maj", 77), ("key_Gb_maj", 78), ("key_G_maj", 79),
        ("key_Ab_maj", 68), ("key_A_maj", 69), ("key_Bb_maj", 70), ("key_B_maj", 71),
    ]
    for idx, (kname, tonic) in enumerate(major_keys):
        cases.append(_scale_melody_case(kname, tonic, major, bars=8, bpm=str(112 + idx * 6)))

    # 6 minor keys (18..23)
    minor_keys = [
        ("key_A_min", 69), ("key_D_min", 74), ("key_E_min", 76),
        ("key_C_min", 72), ("key_Fs_min", 78), ("key_G_min", 79),
    ]
    for idx, (kname, tonic) in enumerate(minor_keys):
        cases.append(_scale_melody_case(kname, tonic, harm_minor, bars=8, bpm=str(118 + idx * 8)))

    # 5 meters (24..28)
    cases.append(_scale_melody_case("meter_2_4_march", 72, major, bars=8, beats=2, beat_type=4, bpm="132"))
    cases.append(_scale_melody_case("meter_3_4_waltz", 74, major, bars=8, beats=3, beat_type=4, bpm="140", style="waltz"))
    cases.append(_scale_melody_case("meter_6_8_lullaby", 77, major, bars=8, beats=6, beat_type=8, bpm="126", style="compound68"))
    cases.append(_scale_melody_case("meter_5_4_odd", 72, harm_minor, bars=6, beats=5, beat_type=4, bpm="128"))
    cases.append(_scale_melody_case("meter_3_8_vivace", 79, major, bars=8, beats=3, beat_type=8, bpm="144"))

    # Speed boundaries & multi-tempo (29..32)
    cases.append(_scale_melody_case("tempo_45bpm_very_slow", 72, major, bars=6, bpm="45"))
    cases.append(_scale_melody_case("tempo_260bpm_very_fast", 72, major, bars=6, bpm="260"))
    cases.append(_scale_melody_case("tempo_220bpm_upper_bound", 76, major, bars=6, bpm="220"))
    cases.append(
        _scale_melody_case(
            "tempo_multi_rubato",
            72,
            major,
            bars=8,
            bpm="116",
            extra_tempos=[(F(12), "148"), (F(24), "120")],
        )
    )

    # Hard textures & structure (33..36)
    cases.append(_scale_melody_case("texture_alberti_bass", 72, major, bars=8, bpm="132", style="alberti"))
    cases.append(_scale_melody_case("long_32_bars_form", 72, major, bars=32, bpm="136"))
    cases.append(_scale_melody_case("solo_melody_only", 76, major, bars=8, bpm="128", style="solo"))

    # Case 36: Triplets (1/3q) + dotted rhythm + wide 5-octave span
    m_hard = _make_measures(6, 4, 4)
    mel_hard: list[tuple[int, F, F]] = [
        (72, F(0), F(1, 3)), (74, F(1, 3), F(1, 3)), (76, F(2, 3), F(1, 3)),
        (79, F(1), F(3, 2)), (84, F(5, 2), F(1, 2)), (96, F(3), F(1)),
        (88, F(4), F(1)), (84, F(5), F(1)), (79, F(6), F(2)),
        (72, F(8), F(1, 2)), (76, F(17, 2), F(1, 2)), (79, F(9), F(1)), (84, F(10), F(2)),
        (81, F(12), F(2)), (79, F(14), F(2)),
        (76, F(16), F(1)), (74, F(17), F(1)), (72, F(18), F(2)),
        (72, F(20), F(4)),
    ]
    acc_hard: list[tuple[int, F, F]] = [
        (36, F(0), F(2)), (48, F(2), F(2)),
        (41, F(4), F(2)), (53, F(6), F(2)),
        (43, F(8), F(2)), (55, F(10), F(2)),
        (45, F(12), F(2)), (57, F(14), F(2)),
        (43, F(16), F(2)), (55, F(18), F(2)),
        (36, F(20), F(4)),
    ]
    cases.append(("edge_triplets_and_5_octave_span", _build_score("triplets_wide", m_hard, "126", mel_hard, acc_hard)))
    return cases


def _load_corpus_cases(corpus_dir: Path) -> list[tuple[str, dict[str, Any]]]:
    exts = {".mid", ".midi", ".musicxml", ".xml", ".mxl"}
    out: list[tuple[str, dict[str, Any]]] = []
    for p in sorted(corpus_dir.rglob("*")):
        if p.is_file() and p.suffix.lower() in exts:
            try:
                imp = import_uploaded_score(p.name, p.read_bytes())
                out.append((str(p.relative_to(corpus_dir)), imp["score"]))
            except Exception as exc:
                out.append((str(p.relative_to(corpus_dir)), {"__import_error__": str(exc)}))
    return out


def run_benchmark(
    *,
    suite: str = "core",
    corpus_dir: Path | None = None,
    verify_export: bool = False,
    render_wav_dir: Path | None = None,
) -> dict[str, Any]:
    if corpus_dir is not None:
        cases = _load_corpus_cases(corpus_dir)
    elif suite == "stress":
        cases = build_stress_suite()
    else:
        cases = build_benchmark_cases()

    results: list[dict[str, Any]] = []
    total_variants = 0
    passed_variants = 0
    export_checks = 0
    export_passed = 0
    failures: list[dict[str, Any]] = []

    if render_wav_dir is not None:
        render_wav_dir.mkdir(parents=True, exist_ok=True)

    for case_name, wire in cases:
        if "__import_error__" in wire:
            failures.append({"case": case_name, "stage": "import", "error": wire["__import_error__"]})
            results.append({"case": case_name, "arrange_status": "import_error", "variants": {}})
            continue
        try:
            arr = arrange_wire_score(wire)
        except Exception as exc:
            failures.append({"case": case_name, "stage": "arrange", "error": str(exc)})
            results.append({"case": case_name, "arrange_status": "error", "variants": {}})
            continue

        status = arr.get("status")
        variant_reports: dict[str, Any] = {}
        for v_name, v_wire in (arr.get("variants") or {}).items():
            total_variants += 1
            val = validate_wire_revision(f"eval:{case_name}:{v_name}", v_wire, include_musicality=True)
            passed = bool(val.get("passed"))
            if passed:
                passed_variants += 1
            else:
                failures.append({"case": case_name, "variant": v_name, "stage": "validate", "issues": val.get("issues")})

            # Verify overview analysis does not crash
            analyze_wire_score(v_wire, include_overview=True, include_musicality=False)

            metrics = (val.get("musicality") or {}).get("metrics") or {}
            v_entry: dict[str, Any] = {
                "passed": passed,
                "issue_count": len(val.get("issues") or []),
                "event_count": v_wire.get("event_count"),
                "avg_density_per_q": metrics.get("avg_density_per_q"),
                "voice_crossing_count": metrics.get("voice_crossing_count"),
                "low_register_mud_count": metrics.get("low_register_mud_count"),
                "close_dissonance_count": metrics.get("close_dissonance_count"),
            }
            if verify_export and passed:
                for fmt in ("midi", "musicxml"):
                    export_checks += 1
                    try:
                        _, _, rep = export_wire_revision(f"eval:{case_name}:{v_name}", v_wire, fmt)
                        ok_fmt = bool(rep.get("passed"))
                        v_entry[f"export_{fmt}"] = ok_fmt
                        if ok_fmt:
                            export_passed += 1
                        else:
                            failures.append({"case": case_name, "variant": v_name, "stage": f"export_{fmt}", "report": rep})
                    except ServiceError as exc:
                        v_entry[f"export_{fmt}"] = False
                        failures.append({"case": case_name, "variant": v_name, "stage": f"export_{fmt}", "error": exc.message})

            if render_wav_dir is not None and passed:
                wav_bytes, wav_meta = render_score_to_wav_bytes(v_wire)
                safe_name = case_name.replace("/", "_").replace("\\", "_")
                out_wav = render_wav_dir / f"{safe_name}_{v_name}.wav"
                out_wav.write_bytes(wav_bytes)
                v_entry["wav_duration_sec"] = wav_meta["duration_sec"]
            variant_reports[v_name] = v_entry

        results.append(
            {
                "case": case_name,
                "arrange_status": status,
                "variants": variant_reports,
            }
        )

    pass_rate = round(passed_variants / total_variants, 4) if total_variants else 0.0
    export_rate = round(export_passed / export_checks, 4) if export_checks else None
    return {
        "case_count": len(cases),
        "total_variants": total_variants,
        "passed_variants": passed_variants,
        "mechanical_pass_rate": pass_rate,
        "export_checks": export_checks,
        "export_passed": export_passed,
        "export_pass_rate": export_rate,
        "failure_count": len(failures),
        "failures": failures,
        "results": results,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run 30-note music box arranger benchmark suite.")
    parser.add_argument("--suite", choices=("core", "stress"), default="core", help="core (5 cases) or stress (36 cases).")
    parser.add_argument("--corpus", default=None, help="Optional directory of real MIDI/MusicXML files to benchmark.")
    parser.add_argument("--verify-export", action="store_true", help="Also run MIDI + MusicXML export & readback validation.")
    parser.add_argument("--json", action="store_true", help="Emit raw JSON report.")
    parser.add_argument("--render-wav", default=None, help="Optional directory to render WAV clips for passing variants.")
    args = parser.parse_args(argv)

    report = run_benchmark(
        suite=args.suite,
        corpus_dir=Path(args.corpus) if args.corpus else None,
        verify_export=args.verify_export,
        render_wav_dir=Path(args.render_wav) if args.render_wav else None,
    )
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        exp_str = (
            f" | export readback: {report['export_passed']}/{report['export_checks']} ({report['export_pass_rate'] * 100:.1f}%)"
            if report["export_checks"]
            else ""
        )
        print(
            f"Benchmark ({args.suite}): {report['case_count']} cases | "
            f"{report['passed_variants']}/{report['total_variants']} variants passed "
            f"({report['mechanical_pass_rate'] * 100:.1f}%){exp_str}"
        )
        for item in report["results"]:
            v_summary = ", ".join(
                f"{vn}: {'PASS' if vr['passed'] else 'FAIL'}(issues={vr['issue_count']}, dens={vr['avg_density_per_q']}, mud={vr['low_register_mud_count']})"
                for vn, vr in item["variants"].items()
            )
            print(f"  - {item['case']} [{item['arrange_status']}]: {v_summary}")
        if report["failures"]:
            print(f"\nFailures ({report['failure_count']}):")
            for f_item in report["failures"][:10]:
                print(f"  * {f_item}")
    return 0 if report["failure_count"] == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
