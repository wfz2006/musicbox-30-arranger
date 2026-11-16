import { describe, expect, it } from "vitest";
import { newScore, type ScoreWire } from "./score";
import {
  computeDragPreviewInfo,
  formatBeatDecimal,
  isRollWorkspaceSpaceShortcutTarget,
  resolveDurationClampTarget,
  resolveModalCycleFocusTarget,
  resolveOctaveAdjustmentTarget,
  resolveTargetEventAtLocation,
} from "./workbenchHelpers";

function makeSampleScore(): ScoreWire {
  const base = newScore("测试");
  return {
    ...base,
    total_q: "40",
    measure_count: 10,
    event_count: 2,
    events: [
      {
        id: "mel_00010",
        midi: 86, // D6
        onset_q: "75/2",
        duration_q: "1/2",
        role: "melody",
        source_refs: [],
        part: "P1",
        voice: "1",
        staff: "1",
      },
      {
        id: "mel_00011",
        midi: 72, // C5
        onset_q: "1",
        duration_q: "1/16",
        role: "melody",
        source_refs: [],
        part: "P1",
        voice: "1",
        staff: "1",
      },
    ],
  };
}

describe("workbenchHelpers", () => {
  it("resolves octave adjustments strictly from target_onset_q without falling back to source_onset_q or 0", () => {
    const score = makeSampleScore();

    const matched = resolveOctaveAdjustmentTarget(
      {
        event_id: "mel_00010",
        source_onset_q: "75/4",
        target_onset_q: "75/2",
        source_midi: 69,
        transposed_raw_midi: 74,
        assigned_midi: 86,
        assigned_pitch: "D6",
      },
      score
    );
    expect(matched.status).toBe("matched");
    if (matched.status === "matched") {
      expect(matched.targetOnsetQ).toBe("75/2");
      expect(matched.targetOnsetNum).toBeCloseTo(37.5, 6);
      expect(matched.assignedMidi).toBe(86);
      expect(matched.matchedEventId).toBe("mel_00010");
      expect(matched.rawPitchLabel).toBe("D5");
      expect(matched.assignedPitchLabel).toBe("D6");
    }

    // If the note was moved to another beat/pitch, resolve explicitly as historical location (not matched, not 0q)
    const movedScore: ScoreWire = {
      ...score,
      events: score.events.map((ev) =>
        ev.id === "mel_00010" ? { ...ev, onset_q: "38", midi: 88 } : ev
      ),
    };
    const historical = resolveOctaveAdjustmentTarget(
      {
        event_id: "mel_00010",
        source_onset_q: "75/4",
        target_onset_q: "75/2",
        source_midi: 69,
        transposed_raw_midi: 74,
        assigned_midi: 86,
        assigned_pitch: "D6",
      },
      movedScore
    );
    expect(historical.status).toBe("historical");
    if (historical.status === "historical") {
      expect(historical.targetOnsetQ).toBe("75/2");
      expect(historical.assignedMidi).toBe(86);
    }

    // Missing target_onset_q in a legacy snapshot must report unlocatable even if source_onset_q is present
    const legacy = resolveOctaveAdjustmentTarget(
      {
        source_onset_q: "75/4",
        source_midi: 69,
        assigned_midi: 86,
      },
      score
    );
    expect(legacy.status).toBe("unlocatable");

    const bad = resolveOctaveAdjustmentTarget({ target_onset_q: "not_a_fraction" }, score);
    expect(bad.status).toBe("unlocatable");
  });

  it("resolves duration clamps safely and detects unlocatable legacy records", () => {
    const score = makeSampleScore();
    const ok = resolveDurationClampTarget(
      {
        event_id: "mel_00011",
        midi: 72,
        pitch: "C5",
        onset_q: "1",
        clamped_from_q: "2",
        clamped_to_q: "1",
      },
      score
    );
    expect(ok.status).toBe("matched");
    expect(resolveDurationClampTarget({ clamped_from_q: "2" }, score).status).toBe("unlocatable");
    expect(resolveTargetEventAtLocation(score, "75/2", 86)?.id).toBe("mel_00010");
  });

  it("computes drag move, invalid pitch, resize, and multi-select preview metadata cleanly", () => {
    const allowed = new Set([53, 55, 60, 62, 64, 65, 67, 69, 70, 71, 72, 74, 86, 91, 93]);
    const origin = [
      { id: "n1", pitch: 93, start: 1, length: 0.25 },
      { id: "n2", pitch: 72, start: 2, length: 0.5 },
    ];

    // Dragging A6 (93) to unavailable G#6 (92) preserves target pitch 92 and marks invalid
    const invalidMove = computeDragPreviewInfo(
      origin,
      [
        { id: "n1", pitch: 92, start: 1, length: 0.25 },
        { id: "n2", pitch: 72, start: 2, length: 0.5 },
      ],
      "n1",
      "move",
      allowed
    );
    expect(invalidMove).not.toBeNull();
    expect(invalidMove?.allAllowed).toBe(false);
    expect(invalidMove?.anchorAllowed).toBe(false);
    expect(invalidMove?.anchorNext.pitch).toBe(92);
    expect(invalidMove?.hudText).toContain("G#6");
    expect(invalidMove?.hudText).toContain("机芯不支持");

    // Valid move shows pitch & beat readout
    const validMove = computeDragPreviewInfo(
      origin,
      [
        { id: "n1", pitch: 86, start: 37.5, length: 0.25 },
        { id: "n2", pitch: 72, start: 2, length: 0.5 },
      ],
      "n1",
      "move",
      allowed
    );
    expect(validMove?.allAllowed).toBe(true);
    expect(validMove?.hudText).toBe("D6 · 37.5q");

    // Resize reads duration (时值) instead of pitch move
    const resized = computeDragPreviewInfo(
      origin,
      [
        { id: "n1", pitch: 93, start: 1, length: 0.25 },
        { id: "n2", pitch: 72, start: 2, length: 1.5 },
      ],
      "n2",
      "resize",
      allowed
    );
    expect(resized?.editKind).toBe("resize");
    expect(resized?.hudText).toContain("时值");
    expect(resized?.hudText).toContain("1.5q");

    // Multi-note move summarizes collective selection count rather than one-per-note spam
    const multi = computeDragPreviewInfo(
      origin,
      [
        { id: "n1", pitch: 86, start: 3, length: 0.25 },
        { id: "n2", pitch: 65, start: 4, length: 0.5 },
      ],
      "n1",
      "move",
      allowed
    );
    expect(multi?.changedCount).toBe(2);
    expect(multi?.hudText).toContain("已选 2 音");
    expect(formatBeatDecimal(37.5)).toBe("37.5q");
  });

  it("gates Spacebar play/pause shortcut strictly to non-control targets inside the roll stage", () => {
    const stage = {
      contains: (node: unknown) => node === noteEl || node === gridEl || node === stage,
    };
    const outsideBtn = { tagName: "BUTTON", isContentEditable: false, getAttribute: () => null };
    const inputEl = { tagName: "INPUT", isContentEditable: false, getAttribute: () => null };
    const selectEl = { tagName: "SELECT", isContentEditable: false, getAttribute: () => null };
    const noteEl = { tagName: "DIV", isContentEditable: false, getAttribute: () => "button" };
    const gridEl = { tagName: "DIV", isContentEditable: false, getAttribute: () => "group" };

    expect(isRollWorkspaceSpaceShortcutTarget(gridEl, stage, false)).toBe(true);
    expect(isRollWorkspaceSpaceShortcutTarget(noteEl, stage, false)).toBe(true);
    expect(isRollWorkspaceSpaceShortcutTarget(stage, stage, false)).toBe(true);
    expect(isRollWorkspaceSpaceShortcutTarget(gridEl, stage, true)).toBe(false);
    expect(isRollWorkspaceSpaceShortcutTarget(outsideBtn, stage, false)).toBe(false);
    expect(isRollWorkspaceSpaceShortcutTarget(inputEl, stage, false)).toBe(false);
    expect(isRollWorkspaceSpaceShortcutTarget(selectEl, stage, false)).toBe(false);
  });

  it("cycles Tab and Shift+Tab inside modal drawer boundaries cleanly even as focusables change", () => {
    const a = { id: "jump-note" };
    const b = { id: "close" };
    const c = { id: "apply-onset" };
    const controls = [a, b, c];

    // Inside middle -> null (let native focus advance)
    expect(resolveModalCycleFocusTarget(controls, b, false)).toBeNull();
    expect(resolveModalCycleFocusTarget(controls, b, true)).toBeNull();

    // Forward past last wraps to first; backward past first wraps to last
    expect(resolveModalCycleFocusTarget(controls, c, false)).toBe(a);
    expect(resolveModalCycleFocusTarget(controls, a, true)).toBe(c);

    // Lost/outside active focus recovers into modal bounds
    const outside = { id: "new-score-btn" };
    expect(resolveModalCycleFocusTarget(controls, outside, false)).toBe(a);
    expect(resolveModalCycleFocusTarget(controls, outside, true)).toBe(c);
    expect(resolveModalCycleFocusTarget(controls, null, false)).toBe(a);
    expect(resolveModalCycleFocusTarget([], null, false)).toBeNull();
  });
});
