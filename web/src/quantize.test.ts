import { describe, expect, it } from "vitest";
import { previewMidiQuantization } from "./quantize";
import type { ScoreWire } from "./score";

function makePerformedMidiWire(): ScoreWire {
  return {
    schema_version: 1,
    source_sha256: "abc123",
    parts: ["T1_C0"],
    part_names: { T1_C0: "Performed Piano" },
    total_q: "4",
    measure_count: 1,
    event_count: 1,
    measures: [
      {
        measure_index: 0,
        measure: "1",
        start_q: "0",
        end_q: "4",
        length_q: "4",
        nominal_q: "4",
        beats: 4,
        beat_type: 4,
        implicit: false,
      },
    ],
    tempos: [{ onset_q: "0", quarter_bpm: "100", source: "score" }],
    events: [
      {
        id: "src_00001",
        midi: 72,
        onset_q: "13/48",
        duration_q: "41/96",
        role: "source",
        part: "T1_C0",
        voice: "1",
        staff: "1",
        velocity: 88,
        source_refs: [
          {
            part: "T1_C0",
            measure: "1",
            measure_index: 0,
            note_index: 1,
            onset_q: "13/48",
            duration_q: "41/96",
            voice: "1",
            staff: "1",
            midi: 72,
            pitch: "C5",
            track_index: 1,
            channel: 0,
            tick: 130,
            end_tick: 335,
          },
        ],
      },
    ],
    warnings: [],
    unsupported_issues: [],
    metadata: { source_format: "midi", ppq: 480 },
  };
}

describe("W3-C explicit 1/4q MIDI quantization preview", () => {
  it("quantizes 480 PPQ ticks 130..335 (13/48q..67/96q) -> 1/4q..3/4q without mutating source", () => {
    const raw = makePerformedMidiWire();
    const preview = previewMidiQuantization(raw, 4);

    expect(preview.totalEvents).toBe(1);
    expect(preview.changedCount).toBe(1);
    expect(preview.rows[0].origOnsetQ).toBe("13/48");
    expect(preview.rows[0].qOnsetQ).toBe("1/4");
    expect(preview.rows[0].origEndQ).toBe("67/96");
    expect(preview.rows[0].qEndQ).toBe("3/4");

    const qEv = preview.quantizedScore.events[0];
    expect(qEv.onset_q).toBe("1/4");
    expect(qEv.duration_q).toBe("1/2");
    expect(qEv.source_refs[0].tick).toBe(130);
    expect(qEv.source_refs[0].end_tick).toBe(335);
    expect(preview.quantizedScore.metadata.quantized_from_raw).toBe(true);

    // Original source score must stay untouched
    expect(raw.events[0].onset_q).toBe("13/48");
    expect(raw.events[0].duration_q).toBe("41/96");
  });

  it("never drops zero-collapsed notes or tail-overflow notes and documents explicit decisions", () => {
    const raw = makePerformedMidiWire();
    raw.events = [
      {
        ...raw.events[0],
        id: "tiny",
        onset_q: "1/32",
        duration_q: "1/32", // onset->0, end=1/16->0 => collapsed!
      },
      {
        ...raw.events[0],
        id: "tail",
        midi: 74,
        onset_q: "15/4", // 3.75
        duration_q: "1/4", // ends at 4q; let's push past bar end!
      },
      {
        ...raw.events[0],
        id: "past",
        midi: 76,
        onset_q: "31/8", // 3.875 -> snaps to 4q
        duration_q: "1/4", // 4.125 -> snaps to 17/4q (> total_q 4)
      },
    ];
    raw.event_count = 3;

    const preview = previewMidiQuantization(raw, 4);
    expect(preview.quantizedScore.events.length).toBe(3);

    const tinyEv = preview.quantizedScore.events.find((e) => e.id === "tiny");
    expect(tinyEv).toBeDefined();
    expect(tinyEv!.onset_q).toBe("0");
    expect(tinyEv!.duration_q).toBe("1/4");

    const tinyRow = preview.rows.find((r) => r.id === "tiny");
    expect(tinyRow?.decisionCodes).toContain("zero_duration_extended_to_min_grid");

    const pastEv = preview.quantizedScore.events.find((e) => e.id === "past");
    expect(pastEv).toBeDefined();
    expect(pastEv!.onset_q).toBe("4");
    expect(pastEv!.duration_q).toBe("1/4");
    expect(preview.quantizedScore.total_q).toBe("8");
    expect(preview.quantizedScore.measure_count).toBe(2);

    const pastRow = preview.rows.find((r) => r.id === "past");
    expect(pastRow?.decisionCodes).toContain("exceeded_source_tail");
  });
});
