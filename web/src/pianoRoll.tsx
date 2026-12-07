import { createSource, PianoRoll, Timeline, type WritableSource } from "@audio-ui/react";
import type { Note as RollNote, NoteId } from "@audio-ui/core/piano-roll";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ACCOMP_TRACK_ID,
  getNormalizedTracksForScore,
  MELODY_TRACK_ID,
  resolveNoteTrackIdFromNormalized,
} from "./editorTracks";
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
import type { NoteHitEvent } from "./playback";
import { trackColor } from "./trackPalette";
import {
  computeAnchoredZoomScroll,
  computeDragPreviewInfo,
  computeMeasureBeatTicks,
  computePlayheadFollowScrollLeft,
  formatBeatDecimal,
  isRollWorkspaceSpaceShortcutTarget,
  normalizeRulerLoopSelection,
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

export interface AgentDeletedMarker {
  id: string;
  q: number;
  durationQ: number;
  midi: number;
  label: string;
  kind?: "previous" | "undo";
}

export interface AgentFollowFocusRequest {
  q: number;
  midi?: number | null;
  noteIds: readonly string[];
  deletedMarkers: readonly AgentDeletedMarker[];
  onlyIfOffscreen: boolean;
  seq: number;
  scroll?: boolean;
  kind?: "undo";
}

export interface WorkbenchPianoRollProps {
  score: ScoreWire;
  allowedPitches: readonly number[];
  readOnly: boolean;
  sourceVoiceRoles?: ReadonlyMap<string, VoiceRole>;
  sourceVoiceLocks?: VoiceDraft["overrides"];
  selectedId: string | null;
  selectedIds?: readonly string[];
  issues: readonly IssueWire[];
  liveHints?: readonly IssueWire[];
  playheadSource: WritableSource<number>;
  zoomPxPerQ: number;
  snapDen?: number;
  rollTool?: "draw" | "select";
  loopRange?: { enabled: boolean; startQ: number; endQ: number } | null;
  scrollTrigger: { q: number; midi?: number | null; seq: number } | null;
  autoCenterKey?: string;
  visible?: boolean;
  playing?: boolean;
  followPlayhead?: boolean;
  jumpToPlayheadSeq?: number;
  anyModalOpen?: boolean;
  anyPopoverOpen?: boolean;
  historicalMarker?: HistoricalMarker | null;
  agentFocusRequest?: AgentFollowFocusRequest | null;
  registerNoteHitListener?: (listener: ((hit: NoteHitEvent) => void) | null) => void;
  onFollowPlayheadChange?: (following: boolean) => void;
  onTogglePlayPause?: () => void;
  onDragPreviewChange?: (preview: DragPreviewSummary | null) => void;
  onGestureBusyChange?: (busy: boolean) => void;
  onSelectNote: (eventId: string | null) => void;
  onSelectNotes?: (ids: string[]) => void;
  onSeekQuarter: (q: number) => void;
  onPreviewPitch: (midi: number, trackId?: string) => void;
  onCommitRollNotes: (nextNotes: RollNote[], meta?: CommitRollMeta) => void;
  onCommitNoteVelocities?: (patches: ReadonlyArray<{ id: string; velocity: number }>) => void;
  onInsertNoteAtCell?: (midi: number, onsetQ: string) => void;
  onRejectedUnavailablePitch?: (midi: number) => void;
  onDeleteSelection?: () => void;
  onCopySelection?: () => void;
  onPasteAtPlayhead?: () => void;
  onUndo?: () => void;
  onRedo?: () => void;
  onNudgeSelection?: (deltaBeatUnits: number, snapDenominator: number, deltaMidi: number) => void;
  onResizeSelection?: (deltaBeatUnits: number, snapDenominator: number) => void;
  onChangeLoopRange?: (startQ: number, endQ: number) => void;
  onZoomPxPerQChange?: (nextZoom: number) => void;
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
  sourceVoiceRoles,
  sourceVoiceLocks,
  selectedId,
  selectedIds,
  issues,
  liveHints = [],
  playheadSource,
  zoomPxPerQ,
  snapDen = 4,
  rollTool = "draw",
  loopRange = null,
  scrollTrigger,
  autoCenterKey,
  visible = true,
  playing = false,
  followPlayhead = true,
  jumpToPlayheadSeq = 0,
  anyModalOpen = false,
  anyPopoverOpen = false,
  historicalMarker = null,
  agentFocusRequest = null,
  registerNoteHitListener,
  onFollowPlayheadChange,
  onTogglePlayPause,
  onDragPreviewChange,
  onGestureBusyChange,
  onSelectNote,
  onSelectNotes,
  onSeekQuarter,
  onPreviewPitch,
  onCommitRollNotes,
  onCommitNoteVelocities,
  onInsertNoteAtCell,
  onRejectedUnavailablePitch,
  onDeleteSelection,
  onCopySelection,
  onPasteAtPlayhead,
  onUndo,
  onRedo,
  onNudgeSelection,
  onResizeSelection,
  onChangeLoopRange,
  onZoomPxPerQChange,
}) => {
  const outerRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const velScrollRef = useRef<HTMLDivElement | null>(null);
  const velTrackRef = useRef<HTMLDivElement | null>(null);
  const pointerDownPosRef = useRef<{ x: number; y: number; wasEmptyGrid: boolean } | null>(null);
  const gestureRef = useRef<{
    anchorId: string | null;
    preferredEditKind: "move" | "resize";
    baselineNotes: RollNote[];
  } | null>(null);
  const velGestureRef = useRef<{
    id: string;
    midi: number;
    origVelocity: number;
    currentVelocity: number;
    cancelled: boolean;
  } | null>(null);
  const rulerSelectionActiveRef = useRef<boolean>(false);
  const pointerCancelledRef = useRef<boolean>(false);
  const isPointerGestureActiveRef = useRef<boolean>(false);
  const programmaticScrollRef = useRef<{ expectedLeft: number; untilMs: number } | null>(null);
  const prevScrollLeftRef = useRef<number>(0);
  const pendingZoomScrollRef = useRef<number | null>(null);
  const lastAutoCenteredKeyRef = useRef<string | null>(null);

  const [draftNotes, setDraftNotes] = useState<RollNote[] | null>(null);
  const dragAuditionRef = useRef<{ pitch: number; at: number } | null>(null);
  const [dragPreview, setDragPreview] = useState<DragPreviewSummary | null>(null);
  const [velPreview, setVelPreview] = useState<{ id: string; midi: number; velocity: number } | null>(null);
  const [velocityCollapsed, setVelocityCollapsed] = useState<boolean>(false);
  const [rulerSelectionPreview, setRulerSelectionPreview] = useState<{ startQ: number; endQ: number } | null>(null);
  const [playingHitIds, setPlayingHitIds] = useState<ReadonlySet<string>>(() => new Set());
  const [agentEditedNoteIds, setAgentEditedNoteIds] = useState<ReadonlySet<string>>(() => new Set());
  const [agentDeletedMarkers, setAgentDeletedMarkers] = useState<readonly AgentDeletedMarker[]>([]);
  const hitExpiryRef = useRef<Map<string, { expMs: number; generation: number }>>(new Map());
  const hitSweepTimerRef = useRef<number | null>(null);
  const hitGenerationRef = useRef<number>(-1);
  const agentMarkerTimerRef = useRef<number | null>(null);
  const lastFollowQRef = useRef<number>(0);
  const dragPreviewRef = useRef<DragPreviewSummary | null>(null);
  dragPreviewRef.current = dragPreview;
  const onGestureBusyRef = useRef(onGestureBusyChange);
  onGestureBusyRef.current = onGestureBusyChange;
  const gestureBusyActiveRef = useRef<boolean>(false);
  const setGestureBusy = useCallback((next: boolean) => {
    if (gestureBusyActiveRef.current === next) return;
    gestureBusyActiveRef.current = next;
    onGestureBusyRef.current?.(next);
  }, []);
  useEffect(() => {
    return () => {
      if (gestureBusyActiveRef.current) {
        gestureBusyActiveRef.current = false;
        onGestureBusyRef.current?.(false);
      }
    };
  }, []);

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
  const normalizedTracks = useMemo(() => getNormalizedTracksForScore(score), [score]);
  const trackNameMap = useMemo(
    () => new Map(normalizedTracks.tracks.map((t) => [t.id, t.name])),
    [normalizedTracks]
  );
  const baseRollNotesRef = useRef<RollNote[]>(baseRollNotes);
  baseRollNotesRef.current = baseRollNotes;

  const velCleanupRef = useRef<(() => void) | null>(null);

  const cancelVelocityGesture = useCallback(() => {
    const cleanup = velCleanupRef.current;
    velCleanupRef.current = null;
    if (cleanup) cleanup();
    if (!velGestureRef.current) return false;
    velGestureRef.current.cancelled = true;
    velGestureRef.current = null;
    setVelPreview(null);
    return true;
  }, []);

  useEffect(() => {
    return () => {
      cancelVelocityGesture();
    };
  }, [cancelVelocityGesture]);

  const clearTransientDrag = useCallback(
    (notifyParent = true) => {
      cancelVelocityGesture();
      setDraftNotes(null);
      setDragPreview(null);
      dragAuditionRef.current = null;
      dragPreviewRef.current = null;
      gestureRef.current = null;
      isPointerGestureActiveRef.current = false;
      rulerSelectionActiveRef.current = false;
      setGestureBusy(false);
      setRulerSelectionPreview(null);
      if (notifyParent) {
        onDragPreviewChange?.(null);
      }
    },
    [cancelVelocityGesture, onDragPreviewChange, setGestureBusy]
  );

  // Clear local drag preview whenever committed score events or readOnly state change
  useEffect(() => {
    clearTransientDrag(true);
  }, [score.events, readOnly, clearTransientDrag]);

  // Global pointercancel / pointerup safety guard so cancelled gestures never leave orphan HUDs
  useEffect(() => {
    const handleWindowPointerCancel = () => {
      cancelVelocityGesture();
      setGestureBusy(false);
      if (!gestureRef.current && !dragPreviewRef.current && !isPointerGestureActiveRef.current && !rulerSelectionActiveRef.current) {
        return;
      }
      pointerCancelledRef.current = true;
      pointerDownPosRef.current = null;
      clearTransientDrag(true);
    };
    const handleWindowPointerUp = () => {
      isPointerGestureActiveRef.current = false;
      if (!velGestureRef.current && !rulerSelectionActiveRef.current) {
        setGestureBusy(false);
      }
      window.setTimeout(() => {
        if (
          !isPointerGestureActiveRef.current &&
          (dragPreviewRef.current || gestureRef.current || rulerSelectionActiveRef.current)
        ) {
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
  }, [clearTransientDrag, setGestureBusy]);

  const eventMap = useMemo(() => {
    const map = new Map<string, NoteEventWire>();
    for (const ev of score.events) {
      map.set(ev.id, ev);
    }
    return map;
  }, [score.events]);

  const serverIssueEventIds = useMemo(() => {
    const set = new Set<string>();
    for (const issue of issues) {
      for (const id of issue.event_ids ?? []) {
        set.add(id);
      }
    }
    return set;
  }, [issues]);

  const liveHintCodesByEventId = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const hint of liveHints) {
      for (const id of hint.event_ids ?? []) {
        let codes = map.get(id);
        if (!codes) {
          codes = new Set<string>();
          map.set(id, codes);
        }
        codes.add(hint.code);
      }
    }
    return map;
  }, [liveHints]);

  const beatTicks = useMemo(() => computeMeasureBeatTicks(score.measures), [score.measures]);

  const clearAllPlayingHits = useCallback(() => {
    hitExpiryRef.current.clear();
    if (hitSweepTimerRef.current !== null) {
      window.clearTimeout(hitSweepTimerRef.current);
      hitSweepTimerRef.current = null;
    }
    setPlayingHitIds((prev) => (prev.size === 0 ? prev : new Set()));
  }, []);

  const scheduleHitSweep = useCallback(() => {
    if (hitSweepTimerRef.current !== null) {
      window.clearTimeout(hitSweepTimerRef.current);
      hitSweepTimerRef.current = null;
    }
    const entries = hitExpiryRef.current;
    if (entries.size === 0) return;
    const now = performance.now();
    let nextExpiry = Infinity;
    for (const [id, item] of entries.entries()) {
      if (item.expMs <= now) {
        entries.delete(id);
      } else if (item.expMs < nextExpiry) {
        nextExpiry = item.expMs;
      }
    }
    setPlayingHitIds(new Set(entries.keys()));
    if (entries.size > 0 && Number.isFinite(nextExpiry)) {
      const waitMs = Math.max(16, Math.ceil(nextExpiry - now) + 4);
      hitSweepTimerRef.current = window.setTimeout(() => {
        hitSweepTimerRef.current = null;
        scheduleHitSweep();
      }, waitMs);
    }
  }, []);

  useEffect(() => {
    if (!playing) {
      clearAllPlayingHits();
    }
  }, [playing, clearAllPlayingHits]);

  useEffect(() => {
    clearAllPlayingHits();
  }, [score, clearAllPlayingHits]);

  useEffect(() => {
    if (!registerNoteHitListener) return;
    const handleHit = (hit: NoteHitEvent) => {
      if (!playingRef.current) return;
      if (hitGenerationRef.current !== hit.generation) {
        hitGenerationRef.current = hit.generation;
        hitExpiryRef.current.clear();
      }
      hitExpiryRef.current.set(hit.id, {
        expMs: performance.now() + 125,
        generation: hit.generation,
      });
      scheduleHitSweep();
    };
    registerNoteHitListener(handleHit);
    return () => {
      registerNoteHitListener(null);
      clearAllPlayingHits();
    };
  }, [registerNoteHitListener, scheduleHitSweep, clearAllPlayingHits]);

  const scrollPlayheadIntoView = useCallback(
    (q: number, mode: "initial" | "follow-edge" | "manual-jump" | "loop-rewind") => {
      const vp = viewportRef.current;
      if (!vp) return;
      const zoom = zoomRef.current;
      const visibleGridWidth = Math.max(80, vp.clientWidth - KEYS_COL_WIDTH_PX);
      const currLeft = vp.scrollLeft;
      const maxLeft = Math.max(0, vp.scrollWidth - vp.clientWidth);
      const desiredLeft = computePlayheadFollowScrollLeft({
        playheadQ: q,
        zoomPxPerQ: zoom,
        currLeft,
        maxLeft,
        visibleGridWidth,
        mode,
      });

      if (desiredLeft === null) {
        return;
      }
      if (mode === "follow-edge" || mode === "loop-rewind") {
        // Assign directly on the shared RAF tick without stacking smooth scroll animations.
        vp.scrollLeft = desiredLeft;
        const appliedLeft = vp.scrollLeft;
        if (velScrollRef.current && velScrollRef.current.scrollLeft !== appliedLeft) {
          velScrollRef.current.scrollLeft = appliedLeft;
        }
        programmaticScrollRef.current = {
          expectedLeft: appliedLeft,
          untilMs: performance.now() + 260,
        };
        prevScrollLeftRef.current = appliedLeft;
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
    if (!visible || !scrollTrigger || !viewportRef.current) return;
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
      untilMs: performance.now() + 320,
    };
    prevScrollLeftRef.current = targetLeft;
    container.scrollTo({
      left: targetLeft,
      top: targetTop,
      behavior: prefersReducedMotion() ? "auto" : "smooth",
    });
  }, [scrollTrigger, zoomPxPerQ, maxPitch, visible]);

  // Auto-follow & transient marker for newly committed AI batches without changing playhead or selection
  useEffect(() => {
    if (agentMarkerTimerRef.current !== null) {
      window.clearTimeout(agentMarkerTimerRef.current);
      agentMarkerTimerRef.current = null;
    }
    if (!agentFocusRequest) {
      setAgentEditedNoteIds((prev) => (prev.size === 0 ? prev : new Set()));
      setAgentDeletedMarkers((prev) => (prev.length === 0 ? prev : []));
      return;
    }

    setAgentEditedNoteIds(new Set(agentFocusRequest.noteIds));
    setAgentDeletedMarkers(agentFocusRequest.deletedMarkers);
    agentMarkerTimerRef.current = window.setTimeout(() => {
      agentMarkerTimerRef.current = null;
      setAgentEditedNoteIds(new Set());
      setAgentDeletedMarkers([]);
    }, 2200);

    const container = viewportRef.current;
    if (!container || !visible || agentFocusRequest.scroll === false) return;
    if (playingRef.current || isPointerGestureActiveRef.current || dragPreviewRef.current) {
      return;
    }
    const zoom = zoomRef.current;
    const visibleGridWidth = Math.max(120, container.clientWidth - KEYS_COL_WIDTH_PX);
    const focusX = Math.max(0, agentFocusRequest.q * zoom);
    const relX = focusX - container.scrollLeft;
    const xVisible = relX >= 24 && relX <= visibleGridWidth - 36;
    const rowY =
      agentFocusRequest.midi !== undefined && agentFocusRequest.midi !== null
        ? Math.max(0, maxPitch - agentFocusRequest.midi) * ROW_HEIGHT_PX
        : null;
    const yVisible =
      rowY === null ||
      (rowY >= container.scrollTop + 8 && rowY + ROW_HEIGHT_PX <= container.scrollTop + container.clientHeight - 8);

    if (agentFocusRequest.onlyIfOffscreen && xVisible && yVisible) {
      return;
    }

    const maxLeft = Math.max(0, container.scrollWidth - container.clientWidth);
    const nextLeft = !agentFocusRequest.onlyIfOffscreen || !xVisible
      ? Math.max(0, Math.min(maxLeft, focusX - visibleGridWidth * 0.35))
      : container.scrollLeft;
    const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
    const nextTop =
      rowY !== null && (!agentFocusRequest.onlyIfOffscreen || !yVisible)
        ? Math.max(0, Math.min(maxTop, rowY - container.clientHeight * 0.4))
        : container.scrollTop;

    programmaticScrollRef.current = {
      expectedLeft: nextLeft,
      untilMs: performance.now() + 340,
    };
    prevScrollLeftRef.current = nextLeft;
    container.scrollTo({
      left: nextLeft,
      top: nextTop,
      behavior: prefersReducedMotion() ? "auto" : "smooth",
    });
  }, [agentFocusRequest, maxPitch, visible]);

  useEffect(() => {
    return () => {
      if (agentMarkerTimerRef.current !== null) {
        window.clearTimeout(agentMarkerTimerRef.current);
        agentMarkerTimerRef.current = null;
      }
    };
  }, []);

  // Initial follow alignment on play start or explicit re-enable of followPlayhead
  useEffect(() => {
    const startedPlaying = playing && !prevPlayingRef.current;
    const reenabledFollow = followPlayhead && !prevFollowRef.current;
    prevPlayingRef.current = playing;
    prevFollowRef.current = followPlayhead;

    if ((startedPlaying && followPlayhead) || (reenabledFollow && (playing || followPlayhead))) {
      const qNow = playheadSource.getSnapshot();
      lastFollowQRef.current = qNow;
      scrollPlayheadIntoView(qNow, "initial");
    }
  }, [playing, followPlayhead, playheadSource, scrollPlayheadIntoView]);

  // Continuous playhead follow during active playback without React state churn
  useEffect(() => {
    return playheadSource.subscribe(() => {
      if (!playingRef.current || !followRef.current) return;
      if (isPointerGestureActiveRef.current || dragPreviewRef.current) return;
      const q = playheadSource.getSnapshot();
      const wrappedBack = q < lastFollowQRef.current - 0.25;
      lastFollowQRef.current = q;
      scrollPlayheadIntoView(q, wrappedBack ? "loop-rewind" : "follow-edge");
    });
  }, [playheadSource, scrollPlayheadIntoView]);

  // Explicit one-shot jump-to-playhead button (does NOT alter followPlayhead toggle)
  useEffect(() => {
    if (jumpToPlayheadSeq === lastJumpSeqRef.current) return;
    lastJumpSeqRef.current = jumpToPlayheadSeq;
    const qNow = playheadSource.getSnapshot();
    lastFollowQRef.current = qNow;
    scrollPlayheadIntoView(qNow, "manual-jump");
  }, [jumpToPlayheadSeq, playheadSource, scrollPlayheadIntoView]);

  const selection = useMemo<readonly NoteId[]>(() => effectiveSelectedIds, [effectiveSelectedIds]);

  const activeNotes = draftNotes ?? baseRollNotes;
  const rowCount = maxPitch - minPitch + 1;
  const gridHeightPx = rowCount * ROW_HEIGHT_PX;
  const snapStep = 1 / Math.max(1, snapDen);
  const rollCanvasDuration = Math.max(durationQ + 4, 8);

  // First-open vertical centering near first note pitch without moving viewport on routine edits
  useEffect(() => {
    const vp = viewportRef.current;
    if (!visible || !autoCenterKey || !vp) return;
    if (lastAutoCenteredKeyRef.current === autoCenterKey) return;
    lastAutoCenteredKeyRef.current = autoCenterKey;
    if (score.events.length === 0) return;
    const anchorMidi = score.events[0].midi;
    const rowIdx = Math.max(0, maxPitch - anchorMidi);
    const maxTop = Math.max(0, vp.scrollHeight - vp.clientHeight);
    const desiredTop = Math.max(0, Math.min(maxTop, rowIdx * ROW_HEIGHT_PX - vp.clientHeight * 0.4));
    vp.scrollTo({ top: desiredTop, behavior: "auto" });
  }, [autoCenterKey, score.events, maxPitch, visible]);

  // Cursor-anchored Ctrl+wheel zoom on the roll viewport (non-passive so browser page zoom is prevented)
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp || !onZoomPxPerQChange) return;
    const handleNativeWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey) || anyModalOpen || anyPopoverOpen) return;
      e.preventDefault();
      e.stopPropagation();
      const prevZoom = zoomRef.current;
      const step = e.deltaY < 0 ? 4 : -4;
      const nextZoom = Math.max(14, Math.min(64, prevZoom + step));
      if (nextZoom === prevZoom) return;
      const rect = vp.getBoundingClientRect();
      const cursorGridX = Math.max(0, e.clientX - rect.left - KEYS_COL_WIDTH_PX);
      pendingZoomScrollRef.current = computeAnchoredZoomScroll({
        prevZoom,
        nextZoom,
        scrollLeft: vp.scrollLeft,
        cursorGridX,
      });
      zoomRef.current = nextZoom;
      onZoomPxPerQChange(nextZoom);
    };
    vp.addEventListener("wheel", handleNativeWheel, { passive: false });
    return () => {
      vp.removeEventListener("wheel", handleNativeWheel);
    };
  }, [anyModalOpen, anyPopoverOpen, onZoomPxPerQChange]);

  useLayoutEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    if (pendingZoomScrollRef.current !== null) {
      const targetLeft = pendingZoomScrollRef.current;
      pendingZoomScrollRef.current = null;
      const maxLeft = Math.max(0, vp.scrollWidth - vp.clientWidth);
      const clampedLeft = Math.max(0, Math.min(maxLeft, targetLeft));
      programmaticScrollRef.current = {
        expectedLeft: clampedLeft,
        untilMs: performance.now() + 200,
      };
      prevScrollLeftRef.current = clampedLeft;
      vp.scrollLeft = clampedLeft;
    }
    if (velScrollRef.current) {
      velScrollRef.current.scrollLeft = vp.scrollLeft;
    }
  }, [zoomPxPerQ, durationQ, velocityCollapsed]);

  const cancelActiveVelocityDrag = useCallback(() => {
    const cancelled = cancelVelocityGesture();
    if (cancelled) {
      setGestureBusy(false);
    }
    return cancelled;
  }, [cancelVelocityGesture, setGestureBusy]);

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
    const targetEl = e.target instanceof HTMLElement ? e.target : null;
    const targetRole = targetEl?.getAttribute("role")?.toLowerCase() ?? "";
    if (targetRole === "tab" || targetRole === "menuitem") {
      return;
    }

    if (e.key === "Escape") {
      if (anyModalOpen || anyPopoverOpen) {
        return;
      }
      const hasActiveDrag = Boolean(
        isPointerGestureActiveRef.current ||
          gestureRef.current ||
          dragPreviewRef.current ||
          rulerSelectionActiveRef.current ||
          velGestureRef.current
      );
      if (hasActiveDrag) {
        e.preventDefault();
        e.stopPropagation();
        pointerCancelledRef.current = true;
        pointerDownPosRef.current = null;
        cancelActiveVelocityDrag();
        clearTransientDrag(true);
        return;
      }
      if (effectiveSelectedIds.length > 0 && outerRef.current?.contains(targetEl)) {
        e.preventDefault();
        e.stopPropagation();
        if (onSelectNotes) {
          onSelectNotes([]);
        } else {
          onSelectNote(null);
        }
      }
      return;
    }

    if (
      (e.code === "Space" || e.key === " ") &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      isRollWorkspaceSpaceShortcutTarget(e.target, outerRef.current, anyModalOpen || anyPopoverOpen)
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
    if (!readOnly && effectiveSelectedIds.length > 0 && !mod) {
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        e.stopPropagation();
        const dir = e.key === "ArrowLeft" ? -1 : 1;
        const effDen = e.altKey ? snapDen * 2 : snapDen;
        if (e.shiftKey) {
          onResizeSelection?.(dir, effDen);
        } else {
          onNudgeSelection?.(dir, effDen, 0);
        }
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
    if (velScrollRef.current && velScrollRef.current.scrollLeft !== vp.scrollLeft) {
      velScrollRef.current.scrollLeft = vp.scrollLeft;
    }
    const nextLeft = vp.scrollLeft;
    const deltaX = Math.abs(nextLeft - prevScrollLeftRef.current);
    prevScrollLeftRef.current = nextLeft;

    const guard = programmaticScrollRef.current;
    if (guard && performance.now() <= guard.untilMs && Math.abs(nextLeft - guard.expectedLeft) <= 4) {
      return;
    }
    if (deltaX >= 2 && playingRef.current && followRef.current) {
      programmaticScrollRef.current = null;
      followRef.current = false;
      onFollowPlayheadChange?.(false);
    }
  };

  const handleViewportWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey) return;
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
              onSelectionChange={(range, details) => {
                if (!onChangeLoopRange) return;
                if (details?.event?.type === "pointercancel" || pointerCancelledRef.current) {
                  rulerSelectionActiveRef.current = false;
                  setGestureBusy(false);
                  setRulerSelectionPreview(null);
                  return;
                }
                rulerSelectionActiveRef.current = true;
                setGestureBusy(true);
                const s = Math.max(0, Math.min(durationQ, Math.min(range[0], range[1])));
                const e = Math.max(0, Math.min(durationQ, Math.max(range[0], range[1])));
                setRulerSelectionPreview({
                  startQ: Math.round(s * snapDen) / snapDen,
                  endQ: Math.round(e * snapDen) / snapDen,
                });
              }}
              onSelectionCommitted={(range, details) => {
                const cancelled = details?.event?.type === "pointercancel" || pointerCancelledRef.current;
                rulerSelectionActiveRef.current = false;
                setGestureBusy(false);
                pointerCancelledRef.current = false;
                setRulerSelectionPreview(null);
                if (cancelled || !onChangeLoopRange) return;
                const normalized = normalizeRulerLoopSelection(range, durationQ, snapDen);
                if (normalized) {
                  onChangeLoopRange(normalized.startQ, normalized.endQ);
                }
              }}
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
              {beatTicks.map((bt) => (
                <div
                  key={bt.key}
                  className="roll-beat-mark"
                  style={{ left: `calc(var(--timeline-unit) * ${bt.q})` }}
                >
                  {zoomPxPerQ >= 22 && <span className="roll-beat-label">{bt.label}</span>}
                </div>
              ))}
              {rulerSelectionPreview && rulerSelectionPreview.endQ > rulerSelectionPreview.startQ && (
                <div
                  className="roll-ruler-loop-preview"
                  data-testid="roll-ruler-loop-preview"
                  style={{
                    left: `calc(var(--timeline-unit) * ${rulerSelectionPreview.startQ})`,
                    width: `calc(var(--timeline-unit) * ${rulerSelectionPreview.endQ - rulerSelectionPreview.startQ})`,
                  }}
                >
                  <span className="roll-ruler-loop-preview-label">
                    {formatBeatDecimal(rulerSelectionPreview.startQ)} –{" "}
                    {formatBeatDecimal(rulerSelectionPreview.endQ)}
                  </span>
                </div>
              )}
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
              disabled={readOnly && !sourceVoiceRoles}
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
                if (readOnly || pointerCancelledRef.current) return;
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
                  if (summary?.allAllowed && editKind === "move") {
                    const pitch = summary.anchorNext.pitch;
                    const previous = dragAuditionRef.current;
                    const now = performance.now();
                    if (!previous || (previous.pitch !== pitch && now - previous.at >= 75)) {
                      const anchor = eventMap.get(summary.anchorId ?? "");
                      const trackId = anchor ? resolveNoteTrackIdFromNormalized(normalizedTracks, anchor) : undefined;
                      dragAuditionRef.current = { pitch, at: now };
                      onPreviewPitch(pitch, trackId);
                    }
                  }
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
                    setGestureBusy(true);
                    const isHandle = Boolean(targetEl?.closest(".roll-note-handle"));
                    gestureRef.current = {
                      anchorId: noteEl.getAttribute("data-note-id"),
                      preferredEditKind: isHandle ? "resize" : "move",
                      baselineNotes: baseRollNotesRef.current,
                    };
                  } else {
                    isPointerGestureActiveRef.current = true;
                    setGestureBusy(true);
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
                  setGestureBusy(false);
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

                {zoomPxPerQ >= 18 &&
                  beatTicks.map((bt) => (
                    <div
                      key={`line-${bt.key}`}
                      className="roll-beatline"
                      style={{
                        left: `calc(var(--timeline-unit) * ${bt.q})`,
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

                {rulerSelectionPreview && rulerSelectionPreview.endQ > rulerSelectionPreview.startQ && (
                  <div
                    className="roll-loop-preview-region"
                    style={{
                      left: `calc(var(--timeline-unit) * ${rulerSelectionPreview.startQ})`,
                      width: `calc(var(--timeline-unit) * ${rulerSelectionPreview.endQ - rulerSelectionPreview.startQ})`,
                    }}
                  />
                )}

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

                {agentDeletedMarkers.map((dm) => (
                  <div
                    key={`del-${dm.id}`}
                    data-testid={dm.kind === "undo" ? "roll-agent-undo-ghost" : dm.kind === "previous" ? "roll-agent-previous-marker" : "roll-agent-delete-marker"}
                    title={dm.label}
                    className={`roll-agent-delete-marker ${dm.kind ? `roll-agent-marker--${dm.kind}` : ""}`}
                    style={{
                      left: `calc(var(--timeline-unit) * ${dm.q})`,
                      width: `max(18px, calc(var(--timeline-unit) * ${dm.durationQ}))`,
                      top: `${Math.max(0, maxPitch - dm.midi) * ROW_HEIGHT_PX + 1}px`,
                      height: `${ROW_HEIGHT_PX - 2}px`,
                    }}
                  >
                    <span className="roll-agent-delete-badge">{dm.label}</span>
                  </div>
                ))}

                <PianoRoll.Notes>
                  {(note) => {
                    const idStr = String(note.id);
                    const wire = eventMap.get(idStr);
                    const hasServerIssue = serverIssueEventIds.has(idStr);
                    const liveCodes = liveHintCodesByEventId.get(idStr);
                    const hasLiveOor = Boolean(liveCodes?.has("pitch_not_in_profile"));
                    const hasLiveGap = Boolean(liveCodes?.has("repeat_gap") || liveCodes?.has("duplicate_strike"));
                    const hasAnyIssue = hasServerIssue || hasLiveOor || hasLiveGap;
                    const isSelected = selectedIdSet.has(idStr);
                    const isPlayingHit = playingHitIds.has(idStr);
                    const isAgentEdited = agentEditedNoteIds.has(idStr);
                    const outOfPreset = !allowedSet.has(note.pitch);
                    const isOorVisual = (outOfPreset && !readOnly) || hasLiveOor;
                    const isGapVisual = !isOorVisual && hasLiveGap;
                    const isDraggingThis = Boolean(
                      dragPreview &&
                        (dragPreview.anchorId === idStr || dragPreview.ghosts.some((g) => g.id === idStr))
                    );
                    const dragClass = isDraggingThis
                      ? dragPreview?.editKind === "resize"
                        ? "roll-note--resizing"
                        : "roll-note--moving"
                      : "";
                    const noteTrackId =
                      !readOnly && wire
                        ? resolveNoteTrackIdFromNormalized(normalizedTracks, wire)
                        : null;
                    const noteTrackName = noteTrackId ? trackNameMap.get(noteTrackId) ?? noteTrackId : null;
                    const roleClass =
                      noteTrackId === ACCOMP_TRACK_ID
                        ? "roll-note--accomp"
                        : noteTrackId === MELODY_TRACK_ID
                          ? "roll-note--melody"
                          : noteTrackId
                            ? "roll-note--custom"
                            : wire?.role === "accompaniment"
                              ? "roll-note--accomp"
                              : wire?.role === "melody"
                                ? "roll-note--melody"
                                : "roll-note--source";
                    const effVelocity =
                      velPreview && velPreview.id === idStr
                        ? velPreview.velocity
                        : (wire?.velocity ?? Math.round((note.velocity ?? 0.78) * 127));
                    const renderedWidthPx = note.length * zoomPxPerQ;
                    const isNarrowNote = renderedWidthPx < 28;
                    const pitchLabel = midiToName(note.pitch);
                    const statusSuffix = isOorVisual
                      ? " · 机芯不支持（导出将拦截）"
                      : isGapVisual
                        ? " · 同音重复或间隔 <1q"
                        : hasServerIssue
                          ? " · 规则错误"
                          : "";
                    const trackSuffix = noteTrackName ? ` · 轨 ${noteTrackName}` : "";
                    const voiceRole = sourceVoiceRoles?.get(idStr);
                    const voiceLocked = Boolean(sourceVoiceLocks?.[idStr]?.locked);
                    const sourceVoiceLabel = voiceRole ? ` · ${VOICE_LABELS[voiceRole]}${voiceLocked ? "（锁定）" : ""}` : "";
                    const fullTitle = `${pitchLabel} · 起音 ${wire?.onset_q ?? formatBeatDecimal(note.start)}q · 时值 ${wire?.duration_q ?? formatBeatDecimal(note.length)}q · 力度 ${effVelocity}${trackSuffix}${sourceVoiceLabel}${statusSuffix}`;
                    return (
                      <PianoRoll.Note
                        key={idStr}
                        note={note}
                        title={fullTitle}
                        style={{
                          ["--note-vel-opacity" as string]: (0.62 + 0.38 * (effVelocity / 127)).toFixed(3),
                          ["--workspace-track-color" as string]: noteTrackId ? trackColor(noteTrackId) : undefined,
                        }}
                        data-note-id={idStr}
                        data-testid={`roll-note-${idStr}`}
                        data-pitch={note.pitch}
                        data-onset-q={wire?.onset_q ?? String(note.start)}
                        data-duration-q={wire?.duration_q ?? String(note.length)}
                        data-velocity={effVelocity}
                        data-track-id={noteTrackId ?? (wire?.role ?? "source")}
                        data-selected={isSelected ? "true" : "false"}
                        data-playing={isPlayingHit ? "true" : "false"}
                        data-agent-edited={isAgentEdited ? "true" : "false"}
                        data-agent-undo={isAgentEdited && agentFocusRequest?.kind === "undo" ? "true" : undefined}
                        data-has-issue={hasAnyIssue ? "true" : "false"}
                        data-hint-codes={liveCodes ? Array.from(liveCodes).join(",") : ""}
                        data-role={wire?.role ?? "source"}
                        data-voice-role={voiceRole}
                        data-voice-locked={voiceRole ? String(voiceLocked) : undefined}
                        className={[
                          "roll-note",
                          roleClass,
                          isSelected ? "roll-note--selected" : "",
                          isPlayingHit ? "roll-note--playing" : "",
                          isAgentEdited ? "roll-note--agent-edited" : "",
                          hasServerIssue && !isOorVisual && !isGapVisual ? "roll-note--issue" : "",
                          isGapVisual ? "roll-note--hint-gap" : "",
                          isOorVisual ? "roll-note--out-of-range" : "",
                          isNarrowNote ? "roll-note--narrow" : "",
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
                          {isOorVisual ? "⚠ " : isGapVisual ? "◆ " : hasServerIssue ? "⚠ " : ""}
                          {isNarrowNote && hasAnyIssue ? "" : pitchLabel}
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

      <div
        className={`roll-velocity-lane ${velocityCollapsed ? "roll-velocity-lane--collapsed" : ""}`}
        data-testid="velocity-lane"
      >
        <div className="roll-vel-header" style={{ width: `${KEYS_COL_WIDTH_PX}px` }}>
          <button
            type="button"
            className="roll-vel-collapse-btn"
            data-testid="toggle-velocity-lane-btn"
            aria-expanded={!velocityCollapsed}
            title={velocityCollapsed ? "展开力度条" : "收起力度条"}
            onClick={() => setVelocityCollapsed((v) => !v)}
          >
            {velocityCollapsed ? "力度 ▴" : "力度 ▾"}
          </button>
        </div>
        {!velocityCollapsed && (
          <div className="roll-vel-scroll" ref={velScrollRef}>
            <div
              className="roll-vel-track"
              ref={velTrackRef}
              style={{ width: `${rollCanvasDuration * zoomPxPerQ}px` }}
            >
              {velPreview && (
                <div
                  className="roll-vel-hud tabular-num"
                  data-testid="vel-drag-hud"
                  style={{
                    left: `${
                      Math.max(
                        4,
                        fractionToNumber(parseFraction(eventMap.get(velPreview.id)?.onset_q ?? "0")) *
                          zoomPxPerQ
                      )
                    }px`,
                  }}
                >
                  {midiToName(velPreview.midi)} · 力度 {velPreview.velocity}
                </div>
              )}
              {baseRollNotes.map((rn) => {
                const idStr = String(rn.id);
                const wire = eventMap.get(idStr);
                const origVel = wire?.velocity ?? Math.round((rn.velocity ?? 0.78) * 127);
                const effVel = velPreview && velPreview.id === idStr ? velPreview.velocity : origVel;
                const isSel = selectedIdSet.has(idStr);
                const noteTrackId =
                  !readOnly && wire
                    ? resolveNoteTrackIdFromNormalized(normalizedTracks, wire)
                    : null;
                const roleClass =
                  noteTrackId === ACCOMP_TRACK_ID
                    ? "roll-vel-bar--accomp"
                    : noteTrackId === MELODY_TRACK_ID
                      ? "roll-vel-bar--melody"
                      : noteTrackId
                        ? "roll-vel-bar--custom"
                        : wire?.role === "accompaniment"
                          ? "roll-vel-bar--accomp"
                          : wire?.role === "melody"
                            ? "roll-vel-bar--melody"
                            : "roll-vel-bar--source";
                return (
                  <div
                    key={`vel-${idStr}`}
                    data-testid={`vel-bar-${idStr}`}
                    data-velocity={effVel}
                    title={`${midiToName(rn.pitch)} · 力度 ${effVel}`}
                    className={`roll-vel-bar ${roleClass} ${isSel ? "roll-vel-bar--selected" : ""}`}
                    style={{
                      left: `${rn.start * zoomPxPerQ}px`,
                      height: `${Math.round(8 + (effVel / 127) * 44)}px`,
                      ["--workspace-track-color" as string]: noteTrackId ? trackColor(noteTrackId) : undefined,
                    }}
                    onPointerDown={(e) => {
                      if (readOnly || e.button !== 0 || !velTrackRef.current) return;
                      e.preventDefault();
                      e.stopPropagation();
                      outerRef.current?.focus({ preventScroll: true });
                      if (onSelectNotes) {
                        onSelectNotes([idStr]);
                      } else {
                        onSelectNote(idStr);
                      }
                      const trackEl = velTrackRef.current;
                      const calcVel = (clientY: number): number => {
                        const rect = trackEl.getBoundingClientRect();
                        const ratio = Math.max(0, Math.min(1, (rect.bottom - 4 - clientY) / Math.max(16, rect.height - 8)));
                        return Math.max(1, Math.min(127, Math.round(1 + ratio * 126)));
                      };
                      const initVel = calcVel(e.clientY);
                      cancelVelocityGesture();
                      velGestureRef.current = {
                        id: idStr,
                        midi: rn.pitch,
                        origVelocity: origVel,
                        currentVelocity: initVel,
                        cancelled: false,
                      };
                      setGestureBusy(true);
                      setVelPreview({ id: idStr, midi: rn.pitch, velocity: initVel });
                      const onWinMove = (mv: PointerEvent) => {
                        const g = velGestureRef.current;
                        if (!g || g.cancelled) return;
                        const v = calcVel(mv.clientY);
                        g.currentVelocity = v;
                        setVelPreview({ id: g.id, midi: g.midi, velocity: v });
                      };
                      const cleanup = () => {
                        window.removeEventListener("pointermove", onWinMove);
                        window.removeEventListener("pointerup", onWinUp);
                        window.removeEventListener("pointercancel", onWinCancel);
                        if (velCleanupRef.current === cleanup) {
                          velCleanupRef.current = null;
                        }
                      };
                      const onWinUp = () => {
                        cleanup();
                        const g = velGestureRef.current;
                        velGestureRef.current = null;
                        setVelPreview(null);
                        setGestureBusy(false);
                        if (!g || g.cancelled) return;
                        if (g.currentVelocity !== g.origVelocity) {
                          onCommitNoteVelocities?.([{ id: g.id, velocity: g.currentVelocity }]);
                        }
                      };
                      const onWinCancel = () => {
                        cleanup();
                        if (velGestureRef.current) {
                          velGestureRef.current.cancelled = true;
                          velGestureRef.current = null;
                        }
                        setVelPreview(null);
                        setGestureBusy(false);
                      };
                      velCleanupRef.current = cleanup;
                      window.addEventListener("pointermove", onWinMove);
                      window.addEventListener("pointerup", onWinUp, { once: true });
                      window.addEventListener("pointercancel", onWinCancel, { once: true });
                    }}
                  />
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export function createPlayheadSource(): WritableSource<number> {
  return createSource(0);
}
import { VOICE_LABELS, type VoiceDraft, type VoiceRole } from "./voiceRoles";
