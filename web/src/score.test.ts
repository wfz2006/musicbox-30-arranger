import { describe, expect, it } from "vitest";
import {
  applyExportFailure,
  applyExportSuccess,
  applyScoreEdit,
  applyValidationResponse,
  buildTempoSegments,
  createInitialOwnership,
  createRevisionState,
  formatFraction,
  isCurrentRevision,
  isOwnedArrange,
  isOwnedImport,
  isOwnedRevisionAction,
  parseFraction,
  quarterToSeconds,
  secondsToQuarter,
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
  });
});
