import { createSource, PianoRoll, Timeline, type WritableSource } from "@audio-ui/react";
import type { Note as RollNote, NoteId } from "@audio-ui/core/piano-roll";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  formatFraction,
  fractionToNumber,
  midiToName,
  normalizeFraction,
  parseFraction,
  type IssueWire,
  type NoteEventWire,
  type ScoreWire,
} from "./score";
import {
  computeDragPreviewInfo,
  isRollWorkspaceSpaceShortcutTarget,
  type DragPreviewSummary,
} from "./workbenchHelpers";

export interface CommitRollMeta {
  editKind?: string;
  baselineNotes: RollNote[];
}

export interface HistoricalMarker {
  q: number;
  midi?: number | null;
  label: string;
  seq: number;
}

export interface WorkbenchPianoRollProps {
  score: ScoreWire;
  allowedPitches: readonly number[];
  readOnly: boolean;
  selectedId: string | null;
  selectedIds?: readonly string[];
  issues: readonly IssueWire[];
  playheadSource: WritableSource<number>;
  zoomPxPerQ: number;
  snapDen?: number;
  rollTool?: "draw" | "select";
  loopRange?: { enabled: boolean; startQ: number; endQ: number } | null;
  scrollTrigger: { q: number; midi?: number | null; seq: number } | null;
  playing?: boolean;
  followPlayhead?: boolean;
  jumpToPlayheadSeq?: number;
  anyModalOpen?: boolean;
  historicalMarker?: HistoricalMarker | null;
  onFollowPlayheadChange?: (following: boolean) => void;
  onTogglePlayPause?: () => void;
  onDragPreviewChange?: (preview: DragPreviewSummary | null) => void;
  onSelectNote: (eventId: string | null) => void;
  onSelectNotes?: (ids: string[]) => void;
  onSeekQuarter: (q: number) => void;
  onPreviewPitch: (midi: number) => void;
  onCommitRollNotes: (nextNotes: RollNote[], meta?: CommitRollMeta) => void;
  onInsertNoteAtCell?: (midi: number, onsetQ: string) => void;
  onRejectedUnavailablePitch?: (midi: number) => void;
  onDeleteSelection?: () => void;
  onCopySelection?: () => void;
  onPasteAtPlayhead?: () => void;
  onUndo?: () => void;
  onRedo?: () => void;
  onNudgeSelection?: (deltaBeatUnits: number, snapDenominator: number, deltaMidi: number) => void;
  onChangeLoopRange?: (startQ: number, endQ: number) => void;
}

const DEFAULT_MIN_PITCH = 53; // F3
const DEFAULT_MAX_PITCH = 93; // A6
const ROW_HEIGHT_PX = 20;
const KEYS_COL_WIDTH_PX = 80;

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select";
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export const WorkbenchPianoRoll: React.FC<WorkbenchPianoRollProps> = ({
  score,
  allowedPitches,
  readOnly,
  selectedId,
  selectedIds,
  issues,
  playheadSource,
  zoomPxPerQ,
  snapDen = 4,
  rollTool = "draw",
  loopRange = null,
  scrollTrigger,
  playing = false,
  followPlayhead = true,
  jumpToPlayheadSeq = 0,
  anyModalOpen = false,
  historicalMarker = null,
  onFollowPlayheadChange,
  onTogglePlayPause,
  onDragPreviewChange,
  onSelectNote,
  onSelectNotes,
  onSeekQuarter,
  onPreviewPitch,
  onCommitRollNotes,
  onInsertNoteAtCell,
  onRejectedUnavailablePitch,
  onDeleteSelection,
  onCopySelection,
  onPasteAtPlayhead,
  onUndo,
  onRedo,
  onNudgeSelection,
  onChangeLoopRange,
}) => {
  const outerRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const pointerDownPosRef = useRef<{ x: number; y: number; wasEmptyGrid: boolean } | null>(null);
  const gestureRef = useRef<{
    anchorId: string | null;
    preferredEditKind: "move" | "resize";
    baselineNotes: RollNote[];
  } | null>(null);
  const pointerCancelledRef = useRef<boolean>(false);
  const isPointerGestureActiveRef = useRef<boolean>(false);
  const programmaticScrollRef = useRef<{ expectedLeft: number; untilMs: number } | null>(null);
  const prevScrollLeftRef = useRef<number>(0);

  const [draftNotes, setDraftNotes] = useState<RollNote[] | null>(null);
  const [dragPreview, setDragPreview] = useState<DragPreviewSummary | null>(null);
  const dragPreviewRef = useRef<DragPreviewSummary | null>(null);
  dragPreviewRef.current = dragPreview;

  const playingRef = useRef<boolean>(playing);
  playingRef.current = playing;
  const followRef = useRef<boolean>(followPlayhead);
  const prevFollowPropRef = useRef<boolean>(followPlayhead);
  if (prevFollowPropRef.current !== followPlayhead) {
    prevFollowPropRef.current = followPlayhead;
    followRef.current = followPlayhead;
  }
  const zoomRef = useRef<number>(zoomPxPerQ);
  zoomRef.current = zoomPxPerQ;
  const prevPlayingRef = useRef<boolean>(playing);
  const prevFollowRef = useRef<boolean>(followPlayhead);
  const lastJumpSeqRef = useRef<number>(jumpToPlayheadSeq);

  const allowedSet = useMemo(() => new Set(allowedPitches), [allowedPitches]);
  const effectiveSelectedIds = useMemo(() => {
    if (selectedIds && selectedIds.length > 0) return selectedIds;
    return selectedId ? [selectedId] : [];
  }, [selectedId, selectedIds]);
  const selectedIdSet = useMemo(() => new Set(effectiveSelectedIds), [effectiveSelectedIds]);

  const { minPitch, maxPitch } = useMemo(() => {
    let minP = allowedPitches.length > 0 ? Math.min(...allowedPitches, DEFAULT_MIN_PITCH) : DEFAULT_MIN_PITCH;
    let maxP = allowedPitches.length > 0 ? Math.max(...allowedPitches, DEFAULT_MAX_PITCH) : DEFAULT_MAX_PITCH;
    for (const ev of score.events) {
      if (ev.midi < minP) minP = ev.midi;
      if (ev.midi > maxP) maxP = ev.midi;
    }
    return { minPitch: minP, maxPitch: maxP };
  }, [allowedPitches, score.events]);

  const durationQ = useMemo(() => {
    const val = fractionToNumber(parseFraction(score.total_q));
    return Math.max(4, val);
  }, [score.total_q]);

  const baseRollNotes = useMemo<RollNote[]>(
    () =>
      score.events.map((ev) => ({
        id: ev.id,
        pitch: ev.midi,
        start: fractionToNumber(parseFraction(ev.onset_q)),
        length: fractionToNumber(parseFraction(ev.duration_q)),
        velocity: ev.velocity !== null && ev.velocity !== undefined ? ev.velocity / 127 : 0.78,
      })),
    [score.events]
  );
  const baseRollNotesRef = useRef<RollNote[]>(baseRollNotes);
  baseRollNotesRef.current = baseRollNotes;

  const clearTransientDrag = useCallback(
    (notifyParent = true) => {
      setDraftNotes(null);
      setDragPreview(null);
      dragPreviewRef.current = null;
      gestureRef.current = null;
      isPointerGestureActiveRef.current = false;
      if (notifyParent) {
        onDragPreviewChange?.(null);
      }
    },
    [onDragPreviewChange]
  );

  // Clear local drag preview whenever committed score events change
  useEffect(() => {
    clearTransientDrag(true);
  }, [score.events, clearTransientDrag]);

  // Global pointercancel / pointerup safety guard so cancelled gestures never leave orphan HUDs
  useEffect(() => {
    const handleWindowPointerCancel = () => {
      if (!gestureRef.current && !dragPreviewRef.current && !isPointerGestureActiveRef.current) {
        return;
      }
      pointerCancelledRef.current = true;
      pointerDownPosRef.current = null;
      clearTransientDrag(true);
    };
    const handleWindowPointerUp = () => {
      isPointerGestureActiveRef.current = false;
      window.setTimeout(() => {
        if (!isPointerGestureActiveRef.current && (dragPreviewRef.current || gestureRef.current)) {
          clearTransientDrag(true);
        }
      }, 0);
    };
    window.addEventListener("pointercancel", handleWindowPointerCancel, true);
    window.addEventListener("pointerup", handleWindowPointerUp);
    return () => {
      window.removeEventListener("pointercancel", handleWindowPointerCancel, true);
      window.removeEventListener("pointerup", handleWindowPointerUp);
    };
  }, [clearTransientDrag]);

  const eventMap = useMemo(() => {
    const map = new Map<string, NoteEventWire>();
    for (const ev of score.events) {
      map.set(ev.id, ev);
    }
    return map;
  }, [score.events]);

  const issueEventIds = useMemo(() => {
    const set = new Set<string>();
    for (const issue of issues) {
      for (const id of issue.event_ids ?? []) {
        set.add(id);
      }
    }
    return set;
  }, [issues]);

  const scrollPlayheadIntoView = useCallback(
    (q: number, mode: "initial" | "follow-edge" | "manual-jump") => {
      const vp = viewportRef.current;
      if (!vp) return;
      const zoom = zoomRef.current;
      const visibleGridWidth = Math.max(80, vp.clientWidth - KEYS_COL_WIDTH_PX);
      const playheadX = Math.max(0, q * zoom);
      const currLeft = vp.scrollLeft;
      const maxLeft = Math.max(0, vp.scrollWidth - vp.clientWidth);
      const relX = playheadX - currLeft;

      let desiredLeft: number | null = null;
      if (mode === "manual-jump") {
        desiredLeft = Math.max(0, Math.min(maxLeft, playheadX - visibleGridWidth * 0.25));
      } else if (mode === "initial") {
        const margin = Math.min(48, visibleGridWidth * 0.15);
        if (relX < -2 || relX > visibleGridWidth - margin) {
          desiredLeft = Math.max(0, Math.min(maxLeft, playheadX - visibleGridWidth * 0.15));
        }
      } else {
        const rightMargin = Math.min(96, visibleGridWidth * 0.18);
        if (relX > visibleGridWidth - rightMargin || relX < -4) {
          desiredLeft = Math.max(0, Math.min(maxLeft, playheadX - visibleGridWidth * 0.18));
        }
      }

      if (desiredLeft === null || Math.abs(desiredLeft - currLeft) < 1) {
        return;
      }
      programmaticScrollRef.current = {
        expectedLeft: desiredLeft,
        untilMs: performance.now() + 260,
      };
      prevScrollLeftRef.current = desiredLeft;
      const useSmooth = mode === "manual-jump" && !prefersReducedMotion() && !playingRef.current;
      vp.scrollTo({ left: desiredLeft, behavior: useSmooth ? "smooth" : "auto" });
    },
    []
  );

  // Scroll horizontal & optional vertical pitch row when jumping to an issue or pitch strip
  useEffect(() => {
    if (!scrollTrigger || !viewportRef.current) return;
    const container = viewportRef.current;
    const visibleGridWidth = Math.max(120, container.clientWidth - KEYS_COL_WIDTH_PX);
    const maxLeft = Math.max(0, container.scrollWidth - container.clientWidth);
    const targetLeft = Math.max(
      0,
      Math.min(maxLeft, scrollTrigger.q * zoomPxPerQ - visibleGridWidth * 0.35)
    );
    let targetTop = container.scrollTop;
    if (scrollTrigger.midi !== undefined && scrollTrigger.midi !== null) {
      const rowIdx = Math.max(0, maxPitch - scrollTrigger.midi);
      const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
      targetTop = Math.max(0, Math.min(maxTop, rowIdx * ROW_HEIGHT_PX - container.clientHeight * 0.4));
    }
    programmaticScrollRef.current = {
      expectedLeft: targetLeft,
      untilMs: performance.now() + 260,
    };
    prevScrollLeftRef.current = targetLeft;
    container.scrollTo({
      left: targetLeft,
      top: targetTop,
      behavior: prefersReducedMotion() ? "auto" : "smooth",
    });
  }, [scrollTrigger, zoomPxPerQ, maxPitch]);

  // Initial follow alignment on play start or explicit re-enable of followPlayhead
  useEffect(() => {
    const startedPlaying = playing && !prevPlayingRef.current;
    const reenabledFollow = followPlayhead && !prevFollowRef.current;
    prevPlayingRef.current = playing;
    prevFollowRef.current = followPlayhead;

    if ((startedPlaying && followPlayhead) || (reenabledFollow && (playing || followPlayhead))) {
      scrollPlayheadIntoView(playheadSource.getSnapshot(), "initial");
    }
  }, [playing, followPlayhead, playheadSource, scrollPlayheadIntoView]);

  // Continuous playhead follow during active playback without React state churn
  useEffect(() => {
    return playheadSource.subscribe(() => {
      if (!playingRef.current || !followRef.current) return;
      if (isPointerGestureActiveRef.current || dragPreviewRef.current) return;
      scrollPlayheadIntoView(playheadSource.getSnapshot(), "follow-edge");
    });
  }, [playheadSource, scrollPlayheadIntoView]);

  // Explicit one-shot jump-to-playhead button (does NOT alter followPlayhead toggle)
  useEffect(() => {
    if (jumpToPlayheadSeq === lastJumpSeqRef.current) return;
    lastJumpSeqRef.current = jumpToPlayheadSeq;
    scrollPlayheadIntoView(playheadSource.getSnapshot(), "manual-jump");
  }, [jumpToPlayheadSeq, playheadSource, scrollPlayheadIntoView]);

  const selection = useMemo<readonly NoteId[]>(() => effectiveSelectedIds, [effectiveSelectedIds]);

  const activeNotes = draftNotes ?? baseRollNotes;
  const rowCount = maxPitch - minPitch + 1;
  const gridHeightPx = rowCount * ROW_HEIGHT_PX;
  const snapStep = 1 / Math.max(1, snapDen);
  const rollCanvasDuration = Math.max(durationQ + 4, 8);

  const clientPointToCell = (clientX: number, clientY: number): { midi: number; onsetQ: string; allowed: boolean } | null => {
    const gridEl = gridRef.current;
    if (!gridEl) return null;
    const rect = gridEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const relX = Math.max(0, Math.min(rect.width - 1, clientX - rect.left));
    const relY = Math.max(0, Math.min(rect.height - 1, clientY - rect.top));
    const rowIdx = Math.max(0, Math.min(rowCount - 1, Math.floor((relY / rect.height) * rowCount)));
    const midi = maxPitch - rowIdx;
    const rawBeat = (relX / rect.width) * rollCanvasDuration;
    const cellIdx = Math.max(0, Math.floor(rawBeat * snapDen + 1e-5));
    const onsetQ = formatFraction(normalizeFraction(BigInt(cellIdx), BigInt(snapDen)));
    return { midi, onsetQ, allowed: allowedSet.has(midi) };
  };

  const handleRollKeyDownCapture = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (
      (e.code === "Space" || e.key === " ") &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      isRollWorkspaceSpaceShortcutTarget(e.target, outerRef.current, anyModalOpen)
    ) {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) {
        onTogglePlayPause?.();
      }
      return;
    }

    if (isEditableTarget(e.target)) return;
    const mod = e.ctrlKey || e.metaKey;

    if (mod && e.key.toLowerCase() === "z") {
      e.preventDefault();
      e.stopPropagation();
      if (e.shiftKey) {
        onRedo?.();
      } else {
        onUndo?.();
      }
      return;
    }
    if (mod && e.key.toLowerCase() === "y") {
      e.preventDefault();
      e.stopPropagation();
      onRedo?.();
      return;
    }
    if (mod && e.key.toLowerCase() === "c") {
      e.preventDefault();
      e.stopPropagation();
      onCopySelection?.();
      return;
    }
    if (mod && e.key.toLowerCase() === "v") {
      if (!readOnly) {
        e.preventDefault();
        e.stopPropagation();
        onPasteAtPlayhead?.();
      }
      return;
    }
    if (mod && e.key.toLowerCase() === "a") {
      e.preventDefault();
      e.stopPropagation();
      const allIds = score.events.map((ev) => ev.id);
      if (onSelectNotes) {
        onSelectNotes(allIds);
      } else {
        onSelectNote(allIds[0] ?? null);
      }
      return;
    }
    if (!readOnly && (e.key === "Delete" || e.key === "Backspace")) {
      if (effectiveSelectedIds.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        onDeleteSelection?.();
      }
      return;
    }
    if (!readOnly && effectiveSelectedIds.length > 0) {
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        e.stopPropagation();
        onNudgeSelection?.(-1, snapDen, 0);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        e.stopPropagation();
        onNudgeSelection?.(1, snapDen, 0);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        onNudgeSelection?.(0, snapDen, e.shiftKey ? 12 : 1);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        onNudgeSelection?.(0, snapDen, e.shiftKey ? -12 : -1);
      }
    }
  };

  const handleViewportScroll = () => {
    const vp = viewportRef.current;
    if (!vp) return;
    const nextLeft = vp.scrollLeft;
    const deltaX = Math.abs(nextLeft - prevScrollLeftRef.current);
    prevScrollLeftRef.current = nextLeft;

    const guard = programmaticScrollRef.current;
    if (guard && performance.now() <= guard.untilMs && Math.abs(nextLeft - guard.expectedLeft) <= 3) {
      return;
    }
    if (deltaX >= 2 && playingRef.current && followRef.current) {
      programmaticScrollRef.current = null;
      followRef.current = false;
      onFollowPlayheadChange?.(false);
    }
  };

  const handleViewportWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (!playingRef.current || !followRef.current) return;
    if (Math.abs(e.deltaX) > 0 || e.shiftKey) {
      programmaticScrollRef.current = null;
      followRef.current = false;
      onFollowPlayheadChange?.(false);
    }
  };

  return (
    <div
      ref={outerRef}
      tabIndex={0}
      data-testid="piano-roll-stage"
      className="roll-outer"
      onKeyDownCapture={handleRollKeyDownCapture}
    >
      <Timeline.Root
        className="roll-timeline-root"
        duration={rollCanvasDuration}
        zoom={zoomPxPerQ}
        minZoom={12}
        maxZoom={96}
        snapStep={snapStep}
        step={snapStep}
        largeStep={4}
        source={playheadSource}
        onPositionChange={(q) => onSeekQuarter(Math.min(durationQ, q))}
        onPositionCommitted={(q) => onSeekQuarter(Math.min(durationQ, q))}
      >
        <Timeline.Viewport
          ref={viewportRef}
          className="roll-viewport"
          data-testid="piano-roll-viewport"
          onScroll={handleViewportScroll}
          onWheel={handleViewportWheel}
        >
          <div className="roll-surface" style={{ gridTemplateColumns: `${KEYS_COL_WIDTH_PX}px max-content` }}>
            <div className="roll-corner">音高 / 小节</div>

            <Timeline.Ruler
              className="roll-ruler"
              data-testid="timeline-ruler"
              aria-label="乐谱时间标尺"
              getAriaValueText={(q) => `第 ${q.toFixed(2)} 拍`}
              onSelectionCommitted={
                onChangeLoopRange ? (range) => onChangeLoopRange(range[0], range[1]) : undefined
              }
            >
              {score.measures.map((m) => (
                <Timeline.Mark
                  key={m.measure_index}
                  value={fractionToNumber(parseFraction(m.start_q))}
                  className="roll-measure-mark"
                >
                  <span>m{m.measure}</span>
                </Timeline.Mark>
              ))}
              {loopRange?.enabled && loopRange.endQ > loopRange.startQ && (
                <div
                  className="roll-ruler-loop-band"
                  style={{
                    left: `calc(var(--timeline-unit) * ${loopRange.startQ})`,
                    width: `calc(var(--timeline-unit) * ${loopRange.endQ - loopRange.startQ})`,
                  }}
                />
              )}
              <Timeline.Playhead className="roll-playhead-cap" />
            </Timeline.Ruler>

            <PianoRoll.Root
              value={activeNotes}
              minPitch={minPitch}
              maxPitch={maxPitch}
              minLength={1 / 64}
              mode="select"
              disabled={readOnly}
              selection={selection}
              onSelectionChange={(sel) => {
                const nextIds = sel.map(String);
                if (onSelectNotes) {
                  onSelectNotes(nextIds);
                } else {
                  onSelectNote(nextIds[0] ?? null);
                }
              }}
              onValueChange={(nextNotes, details) => {
                if (readOnly) return;
                pointerCancelledRef.current = false;
                setDraftNotes(nextNotes);
                if (
                  details?.edit === "move" ||
                  details?.edit === "resize" ||
                  details?.edit === "duplicate"
                ) {
                  const editKind: "move" | "resize" =
                    details.edit === "resize" || gestureRef.current?.preferredEditKind === "resize"
                      ? "resize"
                      : "move";
                  const origin = gestureRef.current?.baselineNotes ?? baseRollNotesRef.current;
                  const summary = computeDragPreviewInfo(
                    origin,
                    nextNotes,
                    gestureRef.current?.anchorId ?? null,
                    editKind,
                    allowedSet
                  );
                  setDragPreview(summary);
                  dragPreviewRef.current = summary;
                  onDragPreviewChange?.(summary);
                }
              }}
              onValueCommitted={(nextNotes, details) => {
                const baseline = gestureRef.current?.baselineNotes ?? baseRollNotesRef.current;
                const cancelled =
                  pointerCancelledRef.current || details?.event?.type === "pointercancel";
                pointerCancelledRef.current = false;
                clearTransientDrag(true);
                if (cancelled || readOnly) return;
                onCommitRollNotes(nextNotes, {
                  editKind: details?.edit,
                  baselineNotes: baseline,
                });
              }}
              onNoteOn={(pitch, details) => {
                if (!readOnly && !allowedSet.has(pitch)) {
                  details.cancel();
                  return;
                }
                onPreviewPitch(pitch);
              }}
              className="roll-root-contents"
            >
              <PianoRoll.Keys
                className="roll-keys"
                style={{ height: `${gridHeightPx}px` }}
                aria-label="琴键音高"
              >
                <PianoRoll.Rows>
                  {(pitch) => {
                    const isAllowed = allowedSet.has(pitch);
                    const disabled = !readOnly && !isAllowed;
                    return (
                      <PianoRoll.Key
                        key={pitch}
                        pitch={pitch}
                        disabled={disabled}
                        data-testid={`piano-key-${pitch}`}
                        data-unavailable={isAllowed ? "false" : "true"}
                        className={`roll-key ${isAllowed ? "roll-key--allowed" : "roll-key--disabled"}`}
                        title={
                          isAllowed
                            ? `${midiToName(pitch)} (MIDI ${pitch} · 30音可用)`
                            : `${midiToName(pitch)} (MIDI ${pitch} · 机芯不可用音已禁用)`
                        }
                      >
                        <span className="roll-key-text">
                          {midiToName(pitch)}
                          {!isAllowed ? " ×" : ""}
                        </span>
                      </PianoRoll.Key>
                    );
                  }}
                </PianoRoll.Rows>
              </PianoRoll.Keys>

              <PianoRoll.Grid
                ref={gridRef}
                className="roll-grid"
                style={{ height: `${gridHeightPx}px` }}
                aria-label="钢琴卷帘音符网格"
                data-testid="piano-roll-grid"
                onPointerDownCapture={(e) => {
                  pointerCancelledRef.current = false;
                  const targetEl = e.target instanceof HTMLElement ? e.target : null;
                  const noteEl = targetEl?.closest("[data-note-id]") as HTMLElement | null;
                  if (noteEl && !readOnly) {
                    isPointerGestureActiveRef.current = true;
                    const isHandle = Boolean(targetEl?.closest(".roll-note-handle"));
                    gestureRef.current = {
                      anchorId: noteEl.getAttribute("data-note-id"),
                      preferredEditKind: isHandle ? "resize" : "move",
                      baselineNotes: baseRollNotesRef.current,
                    };
                  } else {
                    isPointerGestureActiveRef.current = true;
                    gestureRef.current = null;
                  }
                }}
                onPointerDown={(e) => {
                  outerRef.current?.focus({ preventScroll: true });
                  if (readOnly) return;
                  const targetEl = e.target instanceof HTMLElement ? e.target : null;
                  if (targetEl?.closest(".roll-note")) {
                    pointerDownPosRef.current = null;
                    return;
                  }
                  pointerDownPosRef.current = {
                    x: e.clientX,
                    y: e.clientY,
                    wasEmptyGrid: true,
                  };
                }}
                onPointerUp={(e) => {
                  const down = pointerDownPosRef.current;
                  pointerDownPosRef.current = null;
                  isPointerGestureActiveRef.current = false;
                  if (readOnly || !down || !down.wasEmptyGrid || e.button !== 0) return;
                  const dist = Math.hypot(e.clientX - down.x, e.clientY - down.y);
                  if (dist >= 5) return;
                  if (rollTool !== "draw") return;
                  const targetEl = e.target instanceof HTMLElement ? e.target : null;
                  if (targetEl?.closest(".roll-note")) return;
                  const cell = clientPointToCell(e.clientX, e.clientY);
                  if (!cell) return;
                  if (!cell.allowed) {
                    onRejectedUnavailablePitch?.(cell.midi);
                    return;
                  }
                  onPreviewPitch(cell.midi);
                  onInsertNoteAtCell?.(cell.midi, cell.onsetQ);
                }}
                onDoubleClickCapture={(e) => {
                  if (readOnly) return;
                  const targetEl = e.target instanceof HTMLElement ? e.target : null;
                  if (targetEl?.closest(".roll-note")) return;
                  e.stopPropagation();
                  e.preventDefault();
                  const cell = clientPointToCell(e.clientX, e.clientY);
                  if (!cell) return;
                  if (!cell.allowed) {
                    onRejectedUnavailablePitch?.(cell.midi);
                    return;
                  }
                  onPreviewPitch(cell.midi);
                  onInsertNoteAtCell?.(cell.midi, cell.onsetQ);
                }}
              >
                <PianoRoll.Rows>
                  {(pitch) => {
                    const isAllowed = allowedSet.has(pitch);
                    return (
                      <PianoRoll.Row
                        key={pitch}
                        pitch={pitch}
                        data-testid={`roll-row-${pitch}`}
                        data-pitch={pitch}
                        data-unavailable={isAllowed ? "false" : "true"}
                        className={`roll-row ${isAllowed ? "roll-row--allowed" : "roll-row--disabled"}`}
                      />
                    );
                  }}
                </PianoRoll.Rows>

                {score.measures.map((m) => (
                  <div
                    key={`bar-${m.measure_index}`}
                    className="roll-barline"
                    style={{
                      left: `calc(var(--timeline-unit) * ${fractionToNumber(parseFraction(m.start_q))})`,
                    }}
                  />
                ))}

                <div
                  className="roll-score-end-curtain"
                  data-testid="roll-score-end-marker"
                  style={{
                    left: `calc(var(--timeline-unit) * ${durationQ})`,
                  }}
                />

                {loopRange?.enabled && loopRange.endQ > loopRange.startQ && (
                  <div
                    className="roll-loop-region"
                    data-testid="roll-loop-region"
                    style={{
                      left: `calc(var(--timeline-unit) * ${loopRange.startQ})`,
                      width: `calc(var(--timeline-unit) * ${loopRange.endQ - loopRange.startQ})`,
                    }}
                  />
                )}

                {dragPreview && (
                  <>
                    <div
                      data-testid="roll-drag-row-band"
                      className={`roll-drag-row-band ${
                        dragPreview.anchorAllowed ? "roll-drag-row-band--valid" : "roll-drag-row-band--invalid"
                      }`}
                      style={{
                        top: `${Math.max(0, maxPitch - dragPreview.anchorNext.pitch) * ROW_HEIGHT_PX}px`,
                        height: `${ROW_HEIGHT_PX}px`,
                      }}
                    />

                    {dragPreview.ghosts.map((g) => (
                      <div
                        key={`ghost-${g.id}`}
                        data-testid="roll-drag-ghost"
                        className="roll-drag-ghost"
                        style={{
                          left: `calc(var(--timeline-unit) * ${g.start})`,
                          width: `calc(var(--timeline-unit) * ${g.length})`,
                          top: `${Math.max(0, maxPitch - g.pitch) * ROW_HEIGHT_PX + 1}px`,
                          height: `${ROW_HEIGHT_PX - 2}px`,
                        }}
                      />
                    ))}

                    <div
                      data-testid="roll-snap-guide"
                      data-edit-kind={dragPreview.editKind}
                      data-pitch-valid={dragPreview.allAllowed ? "true" : "false"}
                      className={`roll-snap-guide roll-snap-guide--${dragPreview.editKind} ${
                        dragPreview.allAllowed ? "roll-snap-guide--valid" : "roll-snap-guide--invalid"
                      }`}
                      style={{
                        left: `calc(var(--timeline-unit) * ${dragPreview.guideQ})`,
                      }}
                    />

                    <div
                      data-testid="roll-drag-hud"
                      data-edit-kind={dragPreview.editKind}
                      data-pitch-valid={dragPreview.allAllowed ? "true" : "false"}
                      data-target-pitch={dragPreview.anchorNext.pitch}
                      data-target-start={dragPreview.anchorNext.start}
                      data-target-length={dragPreview.anchorNext.length}
                      className={`roll-drag-hud roll-drag-hud--${dragPreview.editKind} ${
                        dragPreview.allAllowed ? "roll-drag-hud--valid" : "roll-drag-hud--invalid"
                      }`}
                      style={{
                        left: `calc(var(--timeline-unit) * ${
                          dragPreview.editKind === "resize"
                            ? dragPreview.anchorNext.start + dragPreview.anchorNext.length
                            : dragPreview.anchorNext.start
                        })`,
                        top: `${
                          Math.max(0, maxPitch - dragPreview.anchorNext.pitch) <= 1
                            ? (Math.max(0, maxPitch - dragPreview.anchorNext.pitch) + 1) * ROW_HEIGHT_PX + 4
                            : Math.max(2, Math.max(0, maxPitch - dragPreview.anchorNext.pitch) * ROW_HEIGHT_PX - 28)
                        }px`,
                      }}
                    >
                      {dragPreview.hudText}
                    </div>
                  </>
                )}

                {historicalMarker && (
                  <div
                    data-testid="roll-historical-marker"
                    title={historicalMarker.label}
                    className="roll-historical-marker"
                    style={{
                      left: `calc(var(--timeline-unit) * ${historicalMarker.q})`,
                      top: `${
                        historicalMarker.midi !== undefined && historicalMarker.midi !== null
                          ? Math.max(0, maxPitch - historicalMarker.midi) * ROW_HEIGHT_PX + 1
                          : 0
                      }px`,
                      height: `${
                        historicalMarker.midi !== undefined && historicalMarker.midi !== null
                          ? ROW_HEIGHT_PX - 2
                          : gridHeightPx
                      }px`,
                    }}
                  >
                    <span className="roll-historical-badge">{historicalMarker.label}</span>
                  </div>
                )}

                <PianoRoll.Notes>
                  {(note) => {
                    const idStr = String(note.id);
                    const wire = eventMap.get(idStr);
                    const hasIssue = issueEventIds.has(idStr);
                    const isSelected = selectedIdSet.has(idStr);
                    const outOfPreset = !allowedSet.has(note.pitch);
                    const isDraggingThis = Boolean(
                      dragPreview &&
                        (dragPreview.anchorId === idStr || dragPreview.ghosts.some((g) => g.id === idStr))
                    );
                    const dragClass = isDraggingThis
                      ? dragPreview?.editKind === "resize"
                        ? "roll-note--resizing"
                        : "roll-note--moving"
                      : "";
                    const roleClass =
                      wire?.role === "accompaniment"
                        ? "roll-note--accomp"
                        : wire?.role === "melody"
                          ? "roll-note--melody"
                          : "roll-note--source";
                    return (
                      <PianoRoll.Note
                        key={idStr}
                        note={note}
                        data-note-id={idStr}
                        data-testid={`roll-note-${idStr}`}
                        data-pitch={note.pitch}
                        data-onset-q={wire?.onset_q ?? String(note.start)}
                        data-duration-q={wire?.duration_q ?? String(note.length)}
                        data-selected={isSelected ? "true" : "false"}
                        data-has-issue={hasIssue ? "true" : "false"}
                        data-role={wire?.role ?? "source"}
                        className={[
                          "roll-note",
                          roleClass,
                          isSelected ? "roll-note--selected" : "",
                          hasIssue ? "roll-note--issue" : "",
                          outOfPreset && !readOnly ? "roll-note--out-of-range" : "",
                          dragClass,
                        ]
                          .filter(Boolean)
                          .join(" ")}
                        onClick={(e) => {
                          e.stopPropagation();
                          outerRef.current?.focus({ preventScroll: true });
                          if (!e.shiftKey && !e.ctrlKey && !e.metaKey && !selectedIdSet.has(idStr)) {
                            if (onSelectNotes) {
                              onSelectNotes([idStr]);
                            } else {
                              onSelectNote(idStr);
                            }
                          }
                        }}
                      >
                        <span className="roll-note-label">
                          {hasIssue ? "⚠ " : ""}
                          {midiToName(note.pitch)}
                        </span>
                        {!readOnly && (
                          <PianoRoll.NoteHandle
                            edge="end"
                            className="roll-note-handle"
                            data-testid={`note-resize-handle-${idStr}`}
                          />
                        )}
                      </PianoRoll.Note>
                    );
                  }}
                </PianoRoll.Notes>

                <PianoRoll.Marquee className="roll-marquee" />
                <Timeline.Playhead className="roll-playhead-line" />
              </PianoRoll.Grid>
            </PianoRoll.Root>
          </div>
        </Timeline.Viewport>
      </Timeline.Root>
    </div>
  );
};

export function createPlayheadSource(): WritableSource<number> {
  return createSource(0);
}
