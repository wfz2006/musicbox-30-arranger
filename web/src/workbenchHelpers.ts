import {
  addFraction,
  cmpFraction,
  formatFraction,
  fractionToNumber,
  midiToName,
  normalizeFraction,
  parseFraction,
  type FractionVal,
  type MeasureSpanWire,
  type NoteEventWire,
  type ScoreWire,
} from "./score";

export interface RollNoteSnapshot {
  id: string | number;
  pitch: number;
  start: number;
  length: number;
}

export type ResolvedChangeTarget =
  | {
      status: "matched";
      targetOnsetQ: string;
      targetOnsetNum: number;
      assignedMidi: number | undefined;
      matchedEventId: string;
      rawPitchLabel: string;
      assignedPitchLabel: string;
    }
  | {
      status: "historical";
      targetOnsetQ: string;
      targetOnsetNum: number;
      assignedMidi: number | undefined;
      rawPitchLabel: string;
      assignedPitchLabel: string;
    }
  | {
      status: "unlocatable";
      rawPitchLabel: string;
      assignedPitchLabel: string;
      reason: string;
    };

function tryParsePositiveOrZeroFraction(raw: unknown): FractionVal | null {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const txt = String(raw).trim();
  if (!txt) return null;
  try {
    const frac = parseFraction(txt);
    if (frac.n < 0n) return null;
    return frac;
  } catch {
    return null;
  }
}

export function resolveTargetEventAtLocation(
  score: ScoreWire | null | undefined,
  targetOnsetQ: string,
  assignedMidi?: number,
  preferredEventId?: string | null
): NoteEventWire | null {
  if (!score) return null;
  let targetFrac: FractionVal;
  try {
    targetFrac = parseFraction(targetOnsetQ);
  } catch {
    return null;
  }
  const matchesOnsetAndPitch = (ev: NoteEventWire): boolean => {
    try {
      if (cmpFraction(parseFraction(ev.onset_q), targetFrac) !== 0) {
        return false;
      }
    } catch {
      return false;
    }
    if (assignedMidi !== undefined && Number.isFinite(assignedMidi) && ev.midi !== assignedMidi) {
      return false;
    }
    return true;
  };

  if (preferredEventId) {
    const byId = score.events.find((ev) => ev.id === preferredEventId);
    if (byId && matchesOnsetAndPitch(byId)) {
      return byId;
    }
  }
  return score.events.find(matchesOnsetAndPitch) ?? null;
}

function formatMidiLabel(midiVal: unknown, nameVal: unknown): string {
  if (typeof nameVal === "string" && nameVal.trim()) return nameVal.trim();
  if (typeof midiVal === "number" && Number.isFinite(midiVal)) {
    return midiToName(Math.round(midiVal));
  }
  if (typeof midiVal === "string" && midiVal.trim() !== "" && Number.isFinite(Number(midiVal))) {
    return midiToName(Math.round(Number(midiVal)));
  }
  return "?";
}

export function resolveOctaveAdjustmentTarget(
  adj: Record<string, unknown>,
  targetScore: ScoreWire | null | undefined
): ResolvedChangeTarget {
  const rawPitchLabel = formatMidiLabel(
    adj.transposed_raw_midi ?? adj.source_midi,
    adj.source_transposed_pitch ?? (adj.transposed_raw_midi !== undefined ? undefined : adj.source_pitch)
  );
  const assignedMidi =
    typeof adj.assigned_midi === "number" && Number.isFinite(adj.assigned_midi)
      ? Math.round(adj.assigned_midi)
      : typeof adj.assigned_midi === "string" && Number.isFinite(Number(adj.assigned_midi))
        ? Math.round(Number(adj.assigned_midi))
        : undefined;
  const assignedPitchLabel = formatMidiLabel(assignedMidi, adj.assigned_pitch);

  // Strict W5 contract: NEVER fall back to source_onset_q or 0q when target_onset_q is missing/invalid.
  const targetFrac = tryParsePositiveOrZeroFraction(adj.target_onset_q);
  if (!targetFrac) {
    return {
      status: "unlocatable",
      rawPitchLabel,
      assignedPitchLabel,
      reason: "缺失或无法解析目标拍位",
    };
  }

  const targetOnsetQ = formatFraction(targetFrac);
  const targetOnsetNum = fractionToNumber(targetFrac);
  const preferredId = typeof adj.event_id === "string" ? adj.event_id : null;
  const matched = resolveTargetEventAtLocation(targetScore, targetOnsetQ, assignedMidi, preferredId);

  if (matched) {
    return {
      status: "matched",
      targetOnsetQ,
      targetOnsetNum,
      assignedMidi,
      matchedEventId: matched.id,
      rawPitchLabel,
      assignedPitchLabel,
    };
  }

  return {
    status: "historical",
    targetOnsetQ,
    targetOnsetNum,
    assignedMidi,
    rawPitchLabel,
    assignedPitchLabel,
  };
}

export function resolveDurationClampTarget(
  clamp: Record<string, unknown>,
  targetScore: ScoreWire | null | undefined
): ResolvedChangeTarget {
  const assignedMidi =
    typeof clamp.midi === "number" && Number.isFinite(clamp.midi)
      ? Math.round(clamp.midi)
      : undefined;
  const pitchLabel = formatMidiLabel(assignedMidi, clamp.pitch);
  const onsetFrac = tryParsePositiveOrZeroFraction(clamp.onset_q);
  if (!onsetFrac) {
    return {
      status: "unlocatable",
      rawPitchLabel: pitchLabel,
      assignedPitchLabel: pitchLabel,
      reason: "缺失或无法解析缩时拍位",
    };
  }
  const targetOnsetQ = formatFraction(onsetFrac);
  const targetOnsetNum = fractionToNumber(onsetFrac);
  const preferredId = typeof clamp.event_id === "string" ? clamp.event_id : null;
  const matched = resolveTargetEventAtLocation(targetScore, targetOnsetQ, assignedMidi, preferredId);
  if (matched) {
    return {
      status: "matched",
      targetOnsetQ,
      targetOnsetNum,
      assignedMidi,
      matchedEventId: matched.id,
      rawPitchLabel: pitchLabel,
      assignedPitchLabel: pitchLabel,
    };
  }
  return {
    status: "historical",
    targetOnsetQ,
    targetOnsetNum,
    assignedMidi,
    rawPitchLabel: pitchLabel,
    assignedPitchLabel: pitchLabel,
  };
}

export function formatBeatDecimal(q: number): string {
  const safe = Number.isFinite(q) ? Math.max(0, q) : 0;
  const rounded = Number(safe.toFixed(4));
  return `${rounded}q`;
}

export interface DragGhostItem {
  id: string;
  pitch: number;
  start: number;
  length: number;
}

export interface DragPreviewSummary {
  editKind: "move" | "resize";
  anchorId: string;
  anchorOrig: DragGhostItem;
  anchorNext: DragGhostItem;
  ghosts: DragGhostItem[];
  changedCount: number;
  allAllowed: boolean;
  anchorAllowed: boolean;
  invalidPitches: number[];
  guideQ: number;
  hudText: string;
}

export function computeDragPreviewInfo(
  originNotes: ReadonlyArray<RollNoteSnapshot>,
  nextNotes: ReadonlyArray<RollNoteSnapshot>,
  preferredAnchorId: string | null,
  editKind: "move" | "resize",
  allowedPitches: ReadonlySet<number>
): DragPreviewSummary | null {
  const originById = new Map<string, RollNoteSnapshot>();
  for (const n of originNotes) {
    originById.set(String(n.id), n);
  }

  const changedPairs: Array<{ orig: RollNoteSnapshot; next: RollNoteSnapshot }> = [];
  for (const nxt of nextNotes) {
    const idStr = String(nxt.id);
    const orig = originById.get(idStr);
    if (!orig) continue;
    const moved =
      Math.round(nxt.pitch) !== Math.round(orig.pitch) ||
      Math.abs(nxt.start - orig.start) > 1e-4 ||
      Math.abs(nxt.length - orig.length) > 1e-4;
    if (moved) {
      changedPairs.push({ orig, next: nxt });
    }
  }

  if (changedPairs.length === 0) return null;

  const preferredPair = preferredAnchorId
    ? changedPairs.find((p) => String(p.orig.id) === preferredAnchorId)
    : undefined;
  const anchorPair = preferredPair ?? changedPairs[0];

  const invalidSet = new Set<number>();
  for (const pair of changedPairs) {
    const p = Math.round(pair.next.pitch);
    if (!allowedPitches.has(p)) {
      invalidSet.add(p);
    }
  }
  const anchorPitch = Math.round(anchorPair.next.pitch);
  const anchorAllowed = allowedPitches.has(anchorPitch);
  const allAllowed = invalidSet.size === 0;
  const count = changedPairs.length;

  const anchorOrig: DragGhostItem = {
    id: String(anchorPair.orig.id),
    pitch: Math.round(anchorPair.orig.pitch),
    start: anchorPair.orig.start,
    length: anchorPair.orig.length,
  };
  const anchorNext: DragGhostItem = {
    id: String(anchorPair.next.id),
    pitch: anchorPitch,
    start: anchorPair.next.start,
    length: anchorPair.next.length,
  };

  let hudText: string;
  if (editKind === "resize") {
    const durText = formatBeatDecimal(anchorNext.length);
    const origDurText = formatBeatDecimal(anchorOrig.length);
    hudText =
      count > 1
        ? `已选 ${count} 音 · 时值 ${origDurText} → ${durText}`
        : `时值 ${durText} (${origDurText} → ${durText})`;
  } else if (count > 1) {
    const base = `已选 ${count} 音 · ${midiToName(anchorNext.pitch)} · ${formatBeatDecimal(anchorNext.start)}`;
    hudText = allAllowed ? base : `${base} · 含机芯不支持音高`;
  } else if (!anchorAllowed) {
    hudText = `${midiToName(anchorNext.pitch)} · ${formatBeatDecimal(anchorNext.start)} · 机芯不支持（保留草稿，导出将拦截）`;
  } else {
    hudText = `${midiToName(anchorNext.pitch)} · ${formatBeatDecimal(anchorNext.start)}`;
  }

  return {
    editKind,
    anchorId: anchorNext.id,
    anchorOrig,
    anchorNext,
    ghosts: changedPairs.slice(0, 16).map((p) => ({
      id: String(p.orig.id),
      pitch: Math.round(p.orig.pitch),
      start: p.orig.start,
      length: p.orig.length,
    })),
    changedCount: count,
    allAllowed,
    anchorAllowed,
    invalidPitches: Array.from(invalidSet),
    guideQ: editKind === "resize" ? anchorNext.start + anchorNext.length : anchorNext.start,
    hudText,
  };
}

export interface MinimalEventTargetLike {
  tagName?: string;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
}

export interface MinimalContainsTargetLike {
  // Accept standard DOM Node containment cleanly without `unknown` variance error
  contains: (node: never) => boolean;
}

const NATIVE_SPACE_TAGS = new Set(["BUTTON", "INPUT", "SELECT", "TEXTAREA", "A", "SUMMARY"]);

export function isRollWorkspaceSpaceShortcutTarget(
  target: unknown,
  rollStage: { contains: (node: Node | null) => boolean } | MinimalContainsTargetLike | null,
  anyModalOpen: boolean
): boolean {
  if (anyModalOpen || !rollStage || !target) return false;
  if (!(rollStage as { contains: (n: unknown) => boolean }).contains(target)) return false;

  const el = target as MinimalEventTargetLike;
  if (el.isContentEditable) return false;
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (NATIVE_SPACE_TAGS.has(tag)) return false;

  const role = el.getAttribute?.("role")?.toLowerCase() ?? "";
  if (role === "slider" || role === "menuitem" || role === "tab" || role === "combobox" || role === "dialog") {
    return false;
  }

  return true;
}

const MODAL_FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

/** Resolve wrap-around or recovery target on Tab / Shift+Tab inside a modal region; null lets native Tab advance. */
export function resolveModalCycleFocusTarget<T>(
  focusables: readonly T[],
  active: T | null,
  shiftKey: boolean
): T | null {
  if (focusables.length === 0) return null;
  if (!active) {
    return shiftKey ? focusables[focusables.length - 1] : focusables[0];
  }
  const idx = focusables.indexOf(active);
  if (idx === -1) {
    return shiftKey ? focusables[focusables.length - 1] : focusables[0];
  }
  if (shiftKey && idx === 0) {
    return focusables[focusables.length - 1];
  }
  if (!shiftKey && idx === focusables.length - 1) {
    return focusables[0];
  }
  return null;
}

/** Collect currently interactive, visible focusable elements within a DOM container in Tab order. */
export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const candidates = Array.from(container.querySelectorAll<HTMLElement>(MODAL_FOCUSABLE_SELECTOR));
  const checkLayoutRects = container.getClientRects().length > 0;
  return candidates.filter((el) => {
    if (el.hasAttribute("disabled") || el.hasAttribute("inert") || el.hidden) {
      return false;
    }
    if (el.closest("[disabled], [inert], [hidden], [aria-hidden='true']")) {
      return false;
    }
    if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
      const cs = window.getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") {
        return false;
      }
    }
    if (checkLayoutRects && el.getClientRects().length === 0) {
      return false;
    }
    return true;
  });
}

export interface BeatTickMark {
  key: string;
  q: number;
  label: string;
}

/** Derive exact sub-bar beat ticks from fractional MeasureSpanWire entries (excluding measure downbeats). */
export function computeMeasureBeatTicks(measures: readonly MeasureSpanWire[]): BeatTickMark[] {
  const ticks: BeatTickMark[] = [];
  for (const m of measures) {
    let startFrac: FractionVal;
    let endFrac: FractionVal;
    try {
      startFrac = parseFraction(m.start_q);
      endFrac = parseFraction(m.end_q);
    } catch {
      continue;
    }
    const beatType = Math.max(1, Math.round(m.beat_type || 4));
    const stepFrac = normalizeFraction(4n, BigInt(beatType));
    if (stepFrac.n <= 0n) continue;

    let beatIdx = 2;
    let curr = addFraction(startFrac, stepFrac);
    while (cmpFraction(curr, endFrac) < 0 && beatIdx <= 32) {
      ticks.push({
        key: `${m.measure_index}-b${beatIdx}`,
        q: fractionToNumber(curr),
        label: String(beatIdx),
      });
      curr = addFraction(curr, stepFrac);
      beatIdx += 1;
    }
  }
  return ticks;
}

/** Keep beat under cursor anchored horizontally when zooming the piano roll viewport. */
export function computeAnchoredZoomScroll(params: {
  prevZoom: number;
  nextZoom: number;
  scrollLeft: number;
  cursorGridX: number;
}): number {
  const safePrev = Math.max(1, params.prevZoom);
  const safeCursor = Math.max(0, params.cursorGridX);
  const beatAtCursor = (Math.max(0, params.scrollLeft) + safeCursor) / safePrev;
  return Math.max(0, beatAtCursor * params.nextZoom - safeCursor);
}

/** Validate & snap Shift+drag loop range; returns null for cancelled or empty (<= 0q) selections. */
export function normalizeRulerLoopSelection(
  rawRange: readonly [number, number] | null | undefined,
  maxDurationQ: number,
  snapDen = 4
): { startQ: number; endQ: number } | null {
  if (!rawRange || rawRange.length < 2) return null;
  const [a, b] = rawRange;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  const ceiling = Math.max(0, Number.isFinite(maxDurationQ) ? maxDurationQ : 0);
  const den = Math.max(1, Math.round(snapDen));
  const rawStart = Math.max(0, Math.min(ceiling, Math.min(a, b)));
  const rawEnd = Math.max(0, Math.min(ceiling, Math.max(a, b)));
  const startQ = Math.round(rawStart * den) / den;
  const endQ = Math.round(rawEnd * den) / den;
  if (endQ - startQ <= 1e-6) {
    return null;
  }
  return { startQ, endQ };
}

export const PLAYHEAD_FOLLOW_ANCHOR_RATIO = 0.65;

export interface PlayheadFollowScrollInput {
  playheadQ: number;
  zoomPxPerQ: number;
  currLeft: number;
  maxLeft: number;
  visibleGridWidth: number;
  mode: "initial" | "follow-edge" | "manual-jump" | "loop-rewind";
}

/**
 * Computes a single clamped horizontal scrollLeft target for playback follow.
 * Keeps the playhead gliding until it reaches ~65% of the visible grid width,
 * then advances continuously in sync with playback without screen jumps.
 */
export function computePlayheadFollowScrollLeft({
  playheadQ,
  zoomPxPerQ,
  currLeft,
  maxLeft,
  visibleGridWidth,
  mode,
}: PlayheadFollowScrollInput): number | null {
  const safeWidth = Math.max(80, Number.isFinite(visibleGridWidth) ? visibleGridWidth : 80);
  const safeMaxLeft = Math.max(0, Number.isFinite(maxLeft) ? maxLeft : 0);
  const safeCurrLeft = Math.max(0, Math.min(safeMaxLeft, Number.isFinite(currLeft) ? currLeft : 0));
  const playheadX = Math.max(0, playheadQ * zoomPxPerQ);
  const relX = playheadX - safeCurrLeft;
  const anchorOffset = safeWidth * PLAYHEAD_FOLLOW_ANCHOR_RATIO;

  let desiredLeft: number | null = null;
  if (mode === "manual-jump") {
    desiredLeft = Math.max(0, Math.min(safeMaxLeft, playheadX - safeWidth * 0.25));
  } else if (mode === "loop-rewind") {
    if (relX < -2 || relX > safeWidth - 24) {
      desiredLeft = Math.max(0, Math.min(safeMaxLeft, playheadX - safeWidth * 0.2));
    }
  } else if (mode === "initial") {
    if (relX < -2) {
      desiredLeft = Math.max(0, Math.min(safeMaxLeft, playheadX - safeWidth * 0.18));
    } else if (relX > anchorOffset) {
      desiredLeft = Math.max(0, Math.min(safeMaxLeft, playheadX - anchorOffset));
    }
  } else {
    // Continuous playback follow (~65% anchor)
    if (relX >= anchorOffset) {
      desiredLeft = Math.max(0, Math.min(safeMaxLeft, playheadX - anchorOffset));
    } else if (relX < -4) {
      desiredLeft = Math.max(0, Math.min(safeMaxLeft, playheadX - safeWidth * 0.2));
    }
  }

  if (desiredLeft === null) return null;
  const minDelta = mode === "follow-edge" ? 0.75 : 1.0;
  if (Math.abs(desiredLeft - safeCurrLeft) < minDelta) {
    return null;
  }
  return desiredLeft;
}
