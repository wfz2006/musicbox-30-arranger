import {
  addFraction,
  addMeasureToScore,
  cmpFraction,
  createRevisionState,
  ensureScoreCoversEnd,
  formatFraction,
  generateUniqueEventId,
  maxEventsEndQ,
  normalizeFraction,
  parseFraction,
  setSingleTempoBpm,
  sortNoteEvents,
  subFraction,
  type FractionVal,
  type NoteEventWire,
  type ScoreWire,
  type WorkbenchRevisionState,
} from "./score";

export interface EditorSession {
  past: WorkbenchRevisionState[];
  present: WorkbenchRevisionState | null;
  future: WorkbenchRevisionState[];
}

export interface NoteClipboardItem {
  midi: number;
  relOnsetQ: string;
  durationQ: string;
  role: string;
  part: string;
  voice: string;
  staff: string;
  velocity?: number | null;
}

const MAX_HISTORY_ENTRIES = 200;

export function createEditorSession(present: WorkbenchRevisionState | null = null): EditorSession {
  return {
    past: [],
    present,
    future: [],
  };
}

export function commitRevisionEdit(
  session: EditorSession,
  nextRevision: WorkbenchRevisionState
): EditorSession {
  if (!session.present) {
    return {
      past: [],
      present: nextRevision,
      future: [],
    };
  }
  if (session.present.revisionId === nextRevision.revisionId && session.present.score === nextRevision.score) {
    return session;
  }
  const nextPast = [...session.past, session.present];
  if (nextPast.length > MAX_HISTORY_ENTRIES) {
    nextPast.shift();
  }
  return {
    past: nextPast,
    present: nextRevision,
    future: [],
  };
}

export function undoEditor(session: EditorSession): { session: EditorSession; changed: boolean } {
  if (session.past.length === 0 || !session.present) {
    return { session, changed: false };
  }
  const previous = session.past[session.past.length - 1];
  const restPast = session.past.slice(0, -1);
  // Every undo mints a fresh runtime revisionId with invalidated ("stale") validation & readback.
  const restored = createRevisionState(previous.score, "stale");
  return {
    session: {
      past: restPast,
      present: restored,
      future: [session.present, ...session.future],
    },
    changed: true,
  };
}

export function redoEditor(session: EditorSession): { session: EditorSession; changed: boolean } {
  if (session.future.length === 0 || !session.present) {
    return { session, changed: false };
  }
  const nextSnapshot = session.future[0];
  const restFuture = session.future.slice(1);
  // Every redo also mints a fresh runtime revisionId with invalidated ("stale") validation & readback.
  const restored = createRevisionState(nextSnapshot.score, "stale");
  return {
    session: {
      past: [...session.past, session.present],
      present: restored,
      future: restFuture,
    },
    changed: true,
  };
}

export function insertNoteOnScore(
  score: ScoreWire,
  params: {
    midi: number;
    onsetQ: FractionVal;
    durationQ: FractionVal;
    allowedPitches?: readonly number[];
  }
): { score: ScoreWire; event: NoteEventWire } | null {
  const midi = Math.round(params.midi);
  if (params.allowedPitches && params.allowedPitches.length > 0 && !params.allowedPitches.includes(midi)) {
    return null;
  }
  const zero: FractionVal = { n: 0n, d: 1n };
  const clampedOnset = cmpFraction(params.onsetQ, zero) < 0 ? zero : params.onsetQ;
  if (cmpFraction(params.durationQ, zero) <= 0) {
    return null;
  }

  const created: NoteEventWire = {
    id: generateUniqueEventId(score.events, "usr"),
    midi,
    onset_q: formatFraction(clampedOnset),
    duration_q: formatFraction(params.durationQ),
    role: "melody",
    source_refs: [],
    part: score.parts[0] || "P1",
    voice: "1",
    staff: "1",
    velocity: 90,
  };

  const sortedEvents = sortNoteEvents([...score.events, created]);
  const updated = ensureScoreCoversEnd(
    {
      ...score,
      events: sortedEvents,
      event_count: sortedEvents.length,
    },
    maxEventsEndQ(sortedEvents)
  );
  return { score: updated, event: created };
}

export function deleteNotesOnScore(score: ScoreWire, ids: ReadonlyArray<string>): ScoreWire | null {
  if (ids.length === 0) return null;
  const delSet = new Set(ids);
  const nextEvents = score.events.filter((ev) => !delSet.has(ev.id));
  if (nextEvents.length === score.events.length) {
    return null;
  }
  // Deleting notes intentionally preserves existing measures and total_q.
  return {
    ...score,
    events: nextEvents,
    event_count: nextEvents.length,
  };
}

export function moveNotesOnScore(
  score: ScoreWire,
  ids: ReadonlyArray<string>,
  deltaQ: FractionVal,
  deltaMidi = 0
): ScoreWire | null {
  if (ids.length === 0) return null;
  const moveSet = new Set(ids);
  const selected = score.events.filter((ev) => moveSet.has(ev.id));
  if (selected.length === 0) return null;

  const zero: FractionVal = { n: 0n, d: 1n };
  let minOnset = parseFraction(selected[0].onset_q);
  for (const ev of selected) {
    const q = parseFraction(ev.onset_q);
    if (cmpFraction(q, minOnset) < 0) minOnset = q;
  }
  // Preserve relative positions inside a multi-note selection when hitting beat 0.
  let effectiveDeltaQ = deltaQ;
  if (cmpFraction(addFraction(minOnset, deltaQ), zero) < 0) {
    effectiveDeltaQ = subFraction(zero, minOnset);
  }

  let anyChanged = false;
  const nextEvents = score.events.map((ev) => {
    if (!moveSet.has(ev.id)) return ev;
    const nextOnset = addFraction(parseFraction(ev.onset_q), effectiveDeltaQ);
    const nextMidi = Math.max(0, Math.min(127, ev.midi + Math.round(deltaMidi)));
    const nextOnsetStr = formatFraction(nextOnset);
    if (nextOnsetStr === ev.onset_q && nextMidi === ev.midi) {
      return ev;
    }
    anyChanged = true;
    return {
      ...ev,
      onset_q: nextOnsetStr,
      midi: nextMidi,
    };
  });

  if (!anyChanged) return null;

  const sortedEvents = sortNoteEvents(nextEvents);
  return ensureScoreCoversEnd(
    {
      ...score,
      events: sortedEvents,
      event_count: sortedEvents.length,
    },
    maxEventsEndQ(sortedEvents)
  );
}

export function copySelectionToClipboard(
  score: ScoreWire,
  ids: ReadonlyArray<string>
): NoteClipboardItem[] {
  if (ids.length === 0) return [];
  const pickSet = new Set(ids);
  const picked = sortNoteEvents(score.events.filter((ev) => pickSet.has(ev.id)));
  if (picked.length === 0) return [];

  const anchorQ = parseFraction(picked[0].onset_q);
  return picked.map((ev) => ({
    midi: ev.midi,
    relOnsetQ: formatFraction(subFraction(parseFraction(ev.onset_q), anchorQ)),
    durationQ: ev.duration_q,
    role: ev.role,
    part: ev.part,
    voice: ev.voice,
    staff: ev.staff,
    velocity: ev.velocity ?? null,
  }));
}

export function pasteClipboardOnScore(
  score: ScoreWire,
  clipboard: ReadonlyArray<NoteClipboardItem>,
  playheadQ: FractionVal
): { score: ScoreWire; createdIds: string[] } | null {
  if (clipboard.length === 0) return null;
  const zero: FractionVal = { n: 0n, d: 1n };
  const baseQ = cmpFraction(playheadQ, zero) < 0 ? zero : playheadQ;

  const runningEvents: NoteEventWire[] = [...score.events];
  const createdIds: string[] = [];

  for (const item of clipboard) {
    const newId = generateUniqueEventId(runningEvents, "usr");
    const onsetQ = addFraction(baseQ, parseFraction(item.relOnsetQ));
    const ev: NoteEventWire = {
      id: newId,
      midi: item.midi,
      onset_q: formatFraction(cmpFraction(onsetQ, zero) < 0 ? zero : onsetQ),
      duration_q: item.durationQ,
      role: item.role || "melody",
      source_refs: [],
      part: score.parts.includes(item.part) ? item.part : (score.parts[0] || "P1"),
      voice: item.voice || "1",
      staff: item.staff || "1",
      velocity: item.velocity ?? 90,
    };
    runningEvents.push(ev);
    createdIds.push(newId);
  }

  const sortedEvents = sortNoteEvents(runningEvents);
  const updated = ensureScoreCoversEnd(
    {
      ...score,
      events: sortedEvents,
      event_count: sortedEvents.length,
    },
    maxEventsEndQ(sortedEvents)
  );
  return { score: updated, createdIds };
}

export function applyScoreMutationCommand(
  session: EditorSession,
  mutator: (score: ScoreWire) => ScoreWire | null
): { session: EditorSession; changed: boolean } {
  if (!session.present) return { session, changed: false };
  const nextScore = mutator(session.present.score);
  if (!nextScore || nextScore === session.present.score) {
    return { session, changed: false };
  }
  const nextRev = createRevisionState(nextScore, "stale");
  return {
    session: commitRevisionEdit(session, nextRev),
    changed: true,
  };
}

export function addMeasureCommand(session: EditorSession): { session: EditorSession; changed: boolean } {
  return applyScoreMutationCommand(session, (score) => addMeasureToScore(score));
}

export function setSingleTempoBpmCommand(
  session: EditorSession,
  bpmText: string
): { session: EditorSession; changed: boolean } {
  return applyScoreMutationCommand(session, (score) => {
    const next = setSingleTempoBpm(score, bpmText);
    return next === score ? null : next;
  });
}

export function resizeNotesOnScore(
  score: ScoreWire,
  ids: ReadonlyArray<string>,
  deltaQ: FractionVal,
  minDurationQ: FractionVal = normalizeFraction(1n, 64n)
): ScoreWire | null {
  if (ids.length === 0) return null;
  const zero: FractionVal = { n: 0n, d: 1n };
  const effectiveMin = cmpFraction(minDurationQ, zero) > 0 ? minDurationQ : normalizeFraction(1n, 64n);
  const idSet = new Set(ids);

  let anyChanged = false;
  const nextEvents = score.events.map((ev) => {
    if (!idSet.has(ev.id)) return ev;
    const rawNext = addFraction(parseFraction(ev.duration_q), deltaQ);
    const clamped = cmpFraction(rawNext, effectiveMin) < 0 ? effectiveMin : rawNext;
    const nextDurStr = formatFraction(clamped);
    if (nextDurStr === ev.duration_q) {
      return ev;
    }
    anyChanged = true;
    return {
      ...ev,
      duration_q: nextDurStr,
    };
  });

  if (!anyChanged) return null;
  const sortedEvents = sortNoteEvents(nextEvents);
  return ensureScoreCoversEnd(
    {
      ...score,
      events: sortedEvents,
      event_count: sortedEvents.length,
    },
    maxEventsEndQ(sortedEvents)
  );
}

export function setNotesVelocityOnScore(
  score: ScoreWire,
  patches: ReadonlyArray<{ id: string; velocity: number }>
): ScoreWire | null {
  if (patches.length === 0) return null;
  const patchMap = new Map<string, number>();
  for (const p of patches) {
    if (!Number.isFinite(p.velocity)) continue;
    patchMap.set(p.id, Math.max(1, Math.min(127, Math.round(p.velocity))));
  }
  if (patchMap.size === 0) return null;

  let anyChanged = false;
  const nextEvents = score.events.map((ev) => {
    const targetVel = patchMap.get(ev.id);
    if (targetVel === undefined) return ev;
    const prevVel = ev.velocity !== null && ev.velocity !== undefined ? ev.velocity : 90;
    if (prevVel === targetVel) return ev;
    anyChanged = true;
    return {
      ...ev,
      velocity: targetVel,
    };
  });

  if (!anyChanged) return null;
  return {
    ...score,
    events: nextEvents,
  };
}
