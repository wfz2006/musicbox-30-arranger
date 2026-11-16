import { describe, expect, it } from "vitest";
import {
  buildUnverifiedDraftFromSource,
  formatMelodySelectionLabel,
  melodySelectionsEqual,
  readDraftCopiedSelectionLabel,
} from "./arrangementState";
import type { NoteEventWire, ScoreWire } from "./score";

function makeEv(
  id: string,
  midi: number,
  pitch: string,
  onsetQ: string,
  staff: string,
  voice: string,
  role: string,
  noteIndex: number
): NoteEventWire {
  return {
    id,
    midi,
    onset_q: onsetQ,
    duration_q: "1",
    role,
    part: "P1",
    voice,
    staff,
    original_midi: midi,
    source_refs: [
      {
        part: "P1",
        measure: "1",
        measure_index: 0,
        note_index: noteIndex,
        onset_q: onsetQ,
        duration_q: "1",
        voice,
        staff,
        midi,
        pitch,
      },
    ],
  };
}

function makeDualStaffSourceScore(): ScoreWire {
  return {
    schema_version: 1,
    source_sha256: null,
    parts: ["P1"],
    part_names: { P1: "Piano" },
    total_q: "4",
    measure_count: 1,
    event_count: 5,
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
    tempos: [{ onset_q: "0", quarter_bpm: "40", source: "sound" }],
    events: [
      makeEv("n1", 72, "C5", "0", "1", "1", "melody", 0),
      makeEv("n2", 74, "D5", "2", "1", "1", "melody", 1),
      makeEv("n3", 64, "E4", "1", "2", "5", "accomp", 2),
      makeEv("n4", 79, "G5", "2", "2", "5", "accomp", 3),
      makeEv("n5", 67, "G4", "3", "2", "5", "accomp", 4),
    ],
    warnings: [],
    unsupported_issues: [],
    metadata: {},
  };
}

describe("arrangementState selection and unverified draft helpers", () => {
  it("compares and formats melody selection snapshots consistently", () => {
    expect(
      melodySelectionsEqual(
        { part: "P1", staff: "1", voice: "" },
        { part: "P1 ", staff: "1", voice: "" }
      )
    ).toBe(true);
    expect(
      melodySelectionsEqual(
        { part: "P1", staff: "1", voice: "" },
        { part: "P1", staff: "2", voice: "" }
      )
    ).toBe(false);
    expect(formatMelodySelectionLabel({ part: "", staff: "2", voice: "5" }, "P1")).toBe(
      "P1 / staff=2 / voice=5"
    );
  });

  it("copies exact Staff 2 events cleanly and preserves copied_selection metadata", () => {
    const src = makeDualStaffSourceScore();
    const staff2Draft = buildUnverifiedDraftFromSource(src, { part: "P1", staff: "2" });
    expect(staff2Draft.events.map((e) => ({ midi: e.midi, onset_q: e.onset_q }))).toEqual([
      { midi: 64, onset_q: "1" },
      { midi: 79, onset_q: "2" },
      { midi: 67, onset_q: "3" },
    ]);
    expect(staff2Draft.tempos[0]?.quarter_bpm).toBe("40");
    expect(readDraftCopiedSelectionLabel(staff2Draft)).toBe("P1 / staff=2");

    // Nonexistent staff must NOT silently fall back to copying all events
    const emptyStaffDraft = buildUnverifiedDraftFromSource(src, { part: "P1", staff: "99" });
    expect(emptyStaffDraft.events).toHaveLength(0);
  });
});
