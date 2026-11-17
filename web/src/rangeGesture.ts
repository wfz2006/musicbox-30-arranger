/**
 * Pure state transitions for single-gesture range slider drag transactions:
 * pointer press/drag updates preview only, release commits final value once
 * (if changed), and cancellation/scope switch drops preview without commit.
 */
export interface RangeGestureState {
  pointerId: number | null;
  scopeKey: string;
  origValue: number;
  latestValue: number;
  hasInput: boolean;
  cancelled: boolean;
}

export interface RangeInputStepResult {
  gesture: RangeGestureState | null;
  previewValue: number | null;
  commitValue: number | null;
}

export interface RangeGestureFinishResult {
  commitValue: number | null;
  revertedToOrig: boolean;
}

/** Compares numeric slider values cleanly across decimal step sizes (e.g. 0.05). */
export function valuesDiffer(a: number, b: number): boolean {
  return Math.abs(a - b) > 1e-6;
}

/** Begins a pointer range drag snapshot anchored to `scopeKey` and `origValue`. */
export function startRangeGesture(
  scopeKey: string,
  origValue: number,
  pointerId: number | null = null
): RangeGestureState {
  return {
    pointerId,
    scopeKey,
    origValue,
    latestValue: origValue,
    hasInput: false,
    cancelled: false,
  };
}

/**
 * Handles an `<input type="range">` `input`/`onChange` value update.
 * Without an active pointer gesture (e.g. keyboard arrows/Home/End), commits immediately.
 */
export function stepRangeInput(
  gesture: RangeGestureState | null,
  currentScopeKey: string,
  nextValue: number,
  currentCommittedValue: number
): RangeInputStepResult {
  if (!Number.isFinite(nextValue)) {
    return { gesture, previewValue: null, commitValue: null };
  }
  if (!gesture) {
    return {
      gesture: null,
      previewValue: null,
      commitValue: valuesDiffer(nextValue, currentCommittedValue) ? nextValue : null,
    };
  }
  if (gesture.cancelled || gesture.scopeKey !== currentScopeKey) {
    // Keep cancelled lock active until pointer release/new interaction so stray
    // native range `input` events before mouseup cannot accidentally commit.
    return {
      gesture: gesture.cancelled ? gesture : { ...gesture, cancelled: true },
      previewValue: null,
      commitValue: null,
    };
  }
  return {
    gesture: {
      ...gesture,
      latestValue: nextValue,
      hasInput: true,
    },
    previewValue: nextValue,
    commitValue: null,
  };
}

/** Resolves pointer release into at most one final commit (or a clean revert when unchanged). */
export function finishRangeGesture(
  gesture: RangeGestureState | null,
  currentScopeKey: string,
  domValue?: number
): RangeGestureFinishResult {
  if (!gesture || gesture.cancelled || gesture.scopeKey !== currentScopeKey) {
    return { commitValue: null, revertedToOrig: false };
  }
  const finalValue = gesture.hasInput
    ? gesture.latestValue
    : domValue !== undefined && Number.isFinite(domValue)
      ? domValue
      : gesture.origValue;
  if (valuesDiffer(finalValue, gesture.origValue)) {
    return { commitValue: finalValue, revertedToOrig: false };
  }
  return { commitValue: null, revertedToOrig: gesture.hasInput };
}
