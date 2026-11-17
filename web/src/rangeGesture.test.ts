import { describe, expect, it } from "vitest";
import {
  finishRangeGesture,
  startRangeGesture,
  stepRangeInput,
} from "./rangeGesture";

describe("rangeGesture single-drag transaction state machine", () => {
  it("keeps intermediate drag steps as preview and commits only once on release", () => {
    let g = startRangeGesture("rev1:melody", 1, 1);
    const seenPreviews: number[] = [];

    for (const v of [0.95, 0.9, 0.6, 0.3, 0.15]) {
      const step = stepRangeInput(g, "rev1:melody", v, 1);
      g = step.gesture!;
      expect(step.commitValue).toBeNull();
      seenPreviews.push(step.previewValue!);
    }
    expect(seenPreviews).toEqual([0.95, 0.9, 0.6, 0.3, 0.15]);

    const done = finishRangeGesture(g, "rev1:melody", 0.15);
    expect(done).toEqual({ commitValue: 0.15, revertedToOrig: false });
  });

  it("produces zero commit when start equals end (either zero moves or moved away and back)", () => {
    const untouched = startRangeGesture("rev1:n1", 90, 1);
    expect(finishRangeGesture(untouched, "rev1:n1", 90)).toEqual({
      commitValue: null,
      revertedToOrig: false,
    });

    let g = startRangeGesture("rev1:melody", 1, 1);
    g = stepRangeInput(g, "rev1:melody", 0.45, 1).gesture!;
    g = stepRangeInput(g, "rev1:melody", 1, 1).gesture!;
    expect(finishRangeGesture(g, "rev1:melody", 1)).toEqual({
      commitValue: null,
      revertedToOrig: true,
    });
  });

  it("drops stale or cancelled gestures without delayed commits across scope switches", () => {
    let g = startRangeGesture("rev1:n1", 90, 1);
    g = stepRangeInput(g, "rev1:n1", 40, 90).gesture!;

    // Note / revision switched mid-drag: subsequent steps or release MUST NOT commit,
    // and keeps cancelled pointer lock active until pointerup/keydown.
    const staleStep = stepRangeInput(g, "rev1:n2", 25, 80);
    expect(staleStep.previewValue).toBeNull();
    expect(staleStep.commitValue).toBeNull();
    expect(staleStep.gesture?.cancelled).toBe(true);
    expect(finishRangeGesture(staleStep.gesture, "rev1:n2", 25)).toEqual({
      commitValue: null,
      revertedToOrig: false,
    });
    expect(stepRangeInput(staleStep.gesture, "rev1:n2", 35, 80)).toEqual({
      gesture: staleStep.gesture,
      previewValue: null,
      commitValue: null,
    });

    // Cancelled flag explicitly blocks release
    expect(finishRangeGesture({ ...g, cancelled: true }, "rev1:n1", 40)).toEqual({
      commitValue: null,
      revertedToOrig: false,
    });
  });

  it("commits discrete keyboard / non-pointer changes immediately when no drag is active", () => {
    const res = stepRangeInput(null, "rev1:melody", 0.7, 1);
    expect(res).toEqual({ gesture: null, previewValue: null, commitValue: 0.7 });

    const noop = stepRangeInput(null, "rev1:melody", 1, 1);
    expect(noop).toEqual({ gesture: null, previewValue: null, commitValue: null });
  });
});
