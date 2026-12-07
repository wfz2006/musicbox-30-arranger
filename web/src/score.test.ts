import { describe, expect, it } from "vitest";
import {
  addMeasureToScore,
  applyExportFailure,
  applyExportSuccess,
  applyRollCommittedNotes,
  applyScoreEdit,
  applyValidationResponse,
  buildTempoSegments,
  createInitialOwnership,
  createRevisionState,
  ensureScoreCoversEnd,
  formatFraction,
  isCurrentRevision,
  isOwnedArrange,
  isOwnedImport,
  isOwnedRevisionAction,
  newScore,
  parseFraction,
  quarterToSeconds,
  secondsToQuarter,
  setSingleTempoBpm,
  type ArrangeOwnershipToken,
  type ScoreWire,
  type WorkspaceOwnership,
} from "./score";

function makeMinimalScore(): ScoreWire {
  return {
    schema_version: 1,
    source_sha256: null,
    parts: ["P1"],
    part_names: { P1: "Music Box" },
    total_q: "4",
    measure_count: 1,
    event_count: 2,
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
    tempos: [
      { onset_q: "0", quarter_bpm: "120", source: "score" },
      { onset_q: "2", quarter_bpm: "100", source: "score" },
    ],
    events: [
      {
        id: "n1",
        midi: 72,
        onset_q: "0",
        duration_q: "1/2",
        role: "melody",
        source_refs: [],
        part: "P1",
        voice: "1",
        staff: "1",
      },
      {
        id: "n2",
        midi: 74,
        onset_q: "1",
        duration_q: "1",
        role: "melody",
        source_refs: [],
        part: "P1",
        voice: "1",
        staff: "1",
      },
    ],
    warnings: [],
    unsupported_issues: [],
    metadata: {},
  };
}

describe("exact rational fractions", () => {
  it("parses integers, rationals, and decimals without drift", () => {
    expect(formatFraction(parseFraction("1/3"))).toBe("1/3");
    expect(formatFraction(parseFraction("4/6"))).toBe("2/3");
    expect(formatFraction(parseFraction("1.5"))).toBe("3/2");
    expect(formatFraction(parseFraction("0"))).toBe("0");
  });
});

describe("timing uses tempo map", () => {
  it("computes piecewise-linear seconds from quarter beats and back cleanly", () => {
    const score = makeMinimalScore();
    const segments = buildTempoSegments(score.tempos, parseFraction(score.total_q));
    expect(segments.length).toBe(2);

    // 0..2q at 120 BPM = 1.0s; 2..3q at 100 BPM = 0.6s => q=3 is 1.6s
    expect(quarterToSeconds(0, score.tempos)).toBeCloseTo(0, 6);
    expect(quarterToSeconds(2, score.tempos)).toBeCloseTo(1.0, 6);
    expect(quarterToSeconds(3, score.tempos)).toBeCloseTo(1.6, 6);
    expect(secondsToQuarter(1.6, score.tempos, 4)).toBeCloseTo(3.0, 6);
    expect(secondsToQuarter(0.5, score.tempos, 4)).toBeCloseTo(1.0, 6);
  });
});

describe("ignores outdated validation and download", () => {
  it("invalidates prior validation on edit and rejects responses from older revisions", () => {
    const rev1 = createRevisionState(makeMinimalScore());
    const validatedRev1 = applyValidationResponse(rev1, {
      revision_id: rev1.revisionId,
      passed: true,
      issues: [],
    });
    expect(validatedRev1.validation.status).toBe("pass");

    const exportedRev1 = applyExportSuccess(validatedRev1, "midi", rev1.revisionId);
    expect(exportedRev1.readback.midi.status).toBe("pass");

    // Edit creates rev2 and immediately marks validation stale & readback idle
    const rev2 = applyScoreEdit(exportedRev1, "n1", { midi: 76, onset_q: "1/2" });
    expect(rev2.revisionId).not.toBe(rev1.revisionId);
    expect(rev2.validation.status).toBe("stale");
    expect(rev2.validation.passed).toBe(false);
    expect(rev2.readback.midi.status).toBe("idle");
    expect(rev2.readback.musicxml.status).toBe("idle");

    // Late validation or export result targeting rev1 must be ignored
    expect(isCurrentRevision(rev2, rev1.revisionId)).toBe(false);
    const afterStaleVal = applyValidationResponse(rev2, {
      revision_id: rev1.revisionId,
      passed: true,
      issues: [],
    });
    expect(afterStaleVal).toBe(rev2);
    expect(afterStaleVal.validation.status).toBe("stale");

    const afterStaleExport = applyExportFailure(rev2, "midi", rev1.revisionId, {
      code: "midi_overlap",
      message: "stale failure",
      issues: [],
    });
    expect(afterStaleExport).toBe(rev2);
    expect(afterStaleExport.readback.midi.status).toBe("idle");
  });
});

describe("request ownership guards", () => {
  it("invalidates stale imports, context-switched arranges, and post-edit arranges cleanly", () => {
    let ownership: WorkspaceOwnership = createInitialOwnership();
    ownership = { ...ownership, importSeq: 1, contextEpoch: 1, arrangeSeq: 1, revisionId: null };
    const arrangeA: ArrangeOwnershipToken = {
      arrangeSeq: 1,
      contextEpoch: 1,
      importSeq: 1,
      targetRevisionId: null,
    };
    expect(isOwnedArrange(ownership, arrangeA)).toBe(true);

    // Switching to another file invalidates prior import & arrange tokens
    ownership = { ...ownership, importSeq: 2, contextEpoch: 2, arrangeSeq: 2, revisionId: "rev-10" };
    expect(isOwnedImport(ownership, 1)).toBe(false);
    expect(isOwnedImport(ownership, 2)).toBe(true);
    expect(isOwnedArrange(ownership, arrangeA)).toBe(false);

    // Editing current revision while an arrange on rev-10 is pending invalidates both arrange & rev actions
    const arrangeB: ArrangeOwnershipToken = {
      arrangeSeq: 3,
      contextEpoch: 2,
      importSeq: 2,
      targetRevisionId: "rev-10",
    };
    const revActionB = { contextEpoch: 2, revisionId: "rev-10" };
    ownership = { ...ownership, arrangeSeq: 3, revisionId: "rev-11" };
    expect(isOwnedArrange(ownership, arrangeB)).toBe(false);
    expect(isOwnedRevisionAction(ownership, revActionB)).toBe(false);
    expect(isOwnedRevisionAction(ownership, { contextEpoch: 2, revisionId: "rev-11" })).toBe(true);

    // Changing melody part/staff/voice bumps selectionSeq and rejects late arrange responses from earlier selection
    const arrangeC: ArrangeOwnershipToken = {
      arrangeSeq: 4,
      selectionSeq: 0,
      contextEpoch: 2,
      importSeq: 2,
      targetRevisionId: "rev-11",
    };
    ownership = { ...ownership, arrangeSeq: 4, selectionSeq: 1, revisionId: "rev-11" };
    expect(isOwnedArrange(ownership, arrangeC)).toBe(false);
    expect(isOwnedArrange(ownership, { ...arrangeC, selectionSeq: 1 })).toBe(true);
  });
});

describe("precision regression for short 1/16q notes and disallowed pitch preservation", () => {
  it("preserves untouched 1/16q note and source_refs when sibling note is dragged", () => {
    const score = makeMinimalScore();
    score.events[0] = {
      ...score.events[0],
      id: "src_00001",
      onset_q: "0",
      duration_q: "1/16",
      source_refs: [
        {
          part: "P1",
          measure: "1",
          measure_index: 0,
          note_index: 1,
          onset_q: "0",
          duration_q: "1/16",
          voice: "1",
          staff: "1",
          midi: 72,
          pitch: "C5",
        },
      ],
    };
    const rev1 = createRevisionState(score);
    const baseline = [
      { id: "src_00001", pitch: 72, start: 0, length: 0.0625 },
      { id: "n2", pitch: 74, start: 1, length: 1 },
    ];
    // Simulate move of n2 with snapDen=4 even when roll returned clamped length 0.125 on short note
    const rev2 = applyRollCommittedNotes(
      rev1,
      [
        { id: "src_00001", pitch: 72, start: 0, length: 0.125 },
        { id: "n2", pitch: 74, start: 2, length: 1 },
      ],
      [72, 74, 76],
      4,
      baseline,
      "move"
    );

    const shortEv = rev2.score.events.find((e) => e.id === "src_00001")!;
    const movedEv = rev2.score.events.find((e) => e.id === "n2")!;
    expect(shortEv.onset_q).toBe("0");
    expect(shortEv.duration_q).toBe("1/16");
    expect(shortEv.source_refs).toHaveLength(1);
    expect(shortEv.source_refs[0].duration_q).toBe("1/16");
    expect(movedEv.onset_q).toBe("2");
    expect(movedEv.duration_q).toBe("1");
  });

  it("preserves 1/16q duration when moving the short note's own onset", () => {
    const score = makeMinimalScore();
    score.events[0] = { ...score.events[0], id: "short1", onset_q: "0", duration_q: "1/16" };
    const rev1 = createRevisionState(score);
    const baseline = [
      { id: "short1", pitch: 72, start: 0, length: 0.0625 },
      { id: "n2", pitch: 74, start: 1, length: 1 },
    ];
    const rev2 = applyRollCommittedNotes(
      rev1,
      [
        { id: "short1", pitch: 72, start: 0.5, length: 0.125 },
        { id: "n2", pitch: 74, start: 1, length: 1 },
      ],
      [72, 74],
      4,
      baseline,
      "move"
    );
    const movedShort = rev2.score.events.find((e) => e.id === "short1")!;
    expect(movedShort.onset_q).toBe("1/2");
    expect(movedShort.duration_q).toBe("1/16");
  });

  it("does not silently coerce pitch when dragged onto an unavailable MIDI pitch", () => {
    const score = makeMinimalScore();
    const rev1 = createRevisionState(score);
    const baseline = [
      { id: "n1", pitch: 72, start: 0, length: 0.5 },
      { id: "n2", pitch: 74, start: 1, length: 1 },
    ];
    const rev2 = applyRollCommittedNotes(
      rev1,
      [
        { id: "n1", pitch: 54, start: 0, length: 0.5 },
        { id: "n2", pitch: 74, start: 1, length: 1 },
      ],
      [53, 55, 72, 74],
      4,
      baseline,
      "move"
    );
    expect(rev2.score.events.find((e) => e.id === "n1")!.midi).toBe(54);
  });
});

describe("manual score helpers: newScore, addMeasure, ensureScoreCoversEnd, setSingleTempoBpm", () => {
  it("creates a blank 4/4 120 BPM score and expands full measures cleanly", () => {
    const blank = newScore("My Waltz");
    expect(blank.total_q).toBe("4");
    expect(blank.measure_count).toBe(1);
    expect(blank.event_count).toBe(0);
    expect(blank.parts).toEqual(["P1"]);
    expect(blank.tempos).toEqual([{ onset_q: "0", quarter_bpm: "120", source: "score" }]);

    const twoBars = addMeasureToScore(blank);
    expect(twoBars.measure_count).toBe(2);
    expect(twoBars.total_q).toBe("8");
    expect(twoBars.measures[1]).toMatchObject({
      measure_index: 1,
      measure: "2",
      start_q: "4",
      end_q: "8",
      length_q: "4",
      nominal_q: "4",
      beats: 4,
      beat_type: 4,
      implicit: false,
    });

    const threeBars = ensureScoreCoversEnd(twoBars, parseFraction("9"));
    expect(threeBars.measure_count).toBe(3);
    expect(threeBars.total_q).toBe("12");
  });

  it("edits single-tempo BPM but refuses mutating multi-tempo maps", () => {
    const blank = newScore();
    const updated = setSingleTempoBpm(blank, "138");
    expect(updated.tempos[0].quarter_bpm).toBe("138");

    const multi = makeMinimalScore(); // has 2 tempos
    const unchanged = setSingleTempoBpm(multi, "140");
    expect(unchanged.tempos).toEqual(multi.tempos);
  });

  it("guards ensureScoreCoversEnd against extreme measure expansion and zero nominal_q", () => {
    const blank = newScore();
    expect(() => ensureScoreCoversEnd(blank, parseFraction("100000"))).toThrow();

    const zeroNom = {
      ...blank,
      measures: [{ ...blank.measures[0], nominal_q: "0" }],
    };
    const expanded = ensureScoreCoversEnd(zeroNom, parseFraction("10"));
    expect(expanded.measure_count).toBe(3);
    expect(expanded.total_q).toBe("12");
  });
});
