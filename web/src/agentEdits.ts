import { areScoresMechanismIdentical, commitRevisionEdit, updateTrackOnlyRevision, type EditorSession } from "./editorCommands";
import {
  ACCOMP_TRACK_ID,
  getNormalizedTracksForScore,
  MELODY_TRACK_ID,
  normalizeEditorTracks,
  resolveFallbackTrackIdForRole,
  resolveNoteTrackId,
  resolveValidActiveTrackId,
  type EditorTracksV1,
} from "./editorTracks";
import {
  addFraction,
  addMeasureToScore,
  cmpFraction,
  createRevisionState,
  formatFraction,
  generateUniqueEventId,
  parseFraction,
  sortNoteEvents,
  type FractionVal,
  type NoteEventWire,
  type ProfileWire,
  type ScoreWire,
  type WorkbenchRevisionState,
} from "./score";

export const MAX_AGENT_BATCH_OPS = 32;
export const MAX_APPEND_MEASURES_PER_OP = 4;

export interface AgentNoteUpdateChanges {
  midi?: number;
  onset_q?: string;
  duration_q?: string;
  velocity?: number;
}

export type AgentEditOp =
  | {
      op: "add_note";
      midi: number;
      onset_q: string;
      duration_q: string;
      velocity?: number;
      track_id?: string;
    }
  | {
      op: "update_note";
      note_id: string;
      changes: AgentNoteUpdateChanges;
    }
  | {
      op: "delete_note";
      note_id: string;
    }
  | {
      op: "assign_track";
      note_id: string;
      track_id: string;
    }
  | {
      op: "append_measures";
      count: number;
    };

export type AgentEditErrorCode =
  | "INVALID_OPERATION"
  | "TOO_MANY_OPERATIONS"
  | "INVALID_RATIONAL"
  | "INVALID_PITCH"
  | "DISALLOWED_PITCH"
  | "INVALID_VELOCITY"
  | "UNKNOWN_NOTE"
  | "UNKNOWN_TRACK"
  | "OUT_OF_SCORE_BOUNDS";

export interface AgentEditStats {
  addedCount: number;
  updatedCount: number;
  deletedCount: number;
  assignedTrackCount: number;
  appendedMeasuresCount: number;
  createdNoteIds: string[];
  updatedNoteIds: string[];
  deletedNoteIds: string[];
  reassignedNoteIds: string[];
  affectedMeasures: number[];
  focusOnsetQ: string | null;
  focusMidi: number | null;
  focusNoteId: string | null;
  mechanismChanged: boolean;
}

export interface AgentEditAppliedResult {
  ok: true;
  status: "applied";
  code: "APPLIED";
  nextScore: ScoreWire;
  createdNoteIds: string[];
  stats: AgentEditStats;
}

export interface AgentEditNoChangeResult {
  ok: true;
  status: "no_change";
  code: "NO_CHANGE";
  nextScore: ScoreWire;
  createdNoteIds: [];
  stats: AgentEditStats;
}

export interface AgentEditFailureResult {
  ok: false;
  status: "error";
  code: AgentEditErrorCode;
  message: string;
  op_index: number | null;
}

export type AgentEditResult =
  | AgentEditAppliedResult
  | AgentEditNoChangeResult
  | AgentEditFailureResult;

export interface CollabRevisionBinding {
  token: string;
  windowId: string;
  projectId: string;
  contextEpoch: number;
  slotKey: string;
  editable: boolean;
  generation: number;
  authEpoch: number;
  physicalRevisionId: string | null;
}

export type NonceProvider = () => string;

const ZERO_FRAC: FractionVal = { n: 0n, d: 1n };
const STRICT_RATIONAL_RE = /^-?(?:\d+\/\d+|\d+(?:\.\d+)?)$/;
const ALLOWED_UPDATE_KEYS = new Set(["midi", "onset_q", "duration_q", "velocity"]);
const FORBIDDEN_PLAIN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function failOp(
  opIndex: number | null,
  code: AgentEditErrorCode,
  message: string
): AgentEditFailureResult {
  return {
    ok: false,
    status: "error",
    code,
    message,
    op_index: opIndex,
  };
}

function emptyStats(): AgentEditStats {
  return {
    addedCount: 0,
    updatedCount: 0,
    deletedCount: 0,
    assignedTrackCount: 0,
    appendedMeasuresCount: 0,
    createdNoteIds: [],
    updatedNoteIds: [],
    deletedNoteIds: [],
    reassignedNoteIds: [],
    affectedMeasures: [],
    focusOnsetQ: null,
    focusMidi: null,
    focusNoteId: null,
    mechanismChanged: false,
  };
}

function parseStrictRationalString(
  raw: unknown,
  opIndex: number,
  fieldName: string
): { ok: true; value: FractionVal; formatted: string } | { ok: false; failure: AgentEditFailureResult } {
  if (typeof raw !== "string") {
    return {
      ok: false,
      failure: failOp(opIndex, "INVALID_OPERATION", `字段 '${fieldName}' 必须是字符串格式有理数。`),
    };
  }
  const trimmed = raw.trim();
  if (!trimmed || !STRICT_RATIONAL_RE.test(trimmed)) {
    return {
      ok: false,
      failure: failOp(opIndex, "INVALID_RATIONAL", `字段 '${fieldName}' 不是有效有理数字符串: ${JSON.stringify(raw)}`),
    };
  }
  try {
    const parsed = parseFraction(trimmed);
    return { ok: true, value: parsed, formatted: formatFraction(parsed) };
  } catch {
    return {
      ok: false,
      failure: failOp(opIndex, "INVALID_RATIONAL", `字段 '${fieldName}' 无法解析为分数: '${trimmed}'。`),
    };
  }
}

function validateMidiValue(
  raw: unknown,
  allowedSet: ReadonlySet<number>,
  opIndex: number,
  enforceAllowed: boolean
): { ok: true; midi: number } | { ok: false; failure: AgentEditFailureResult } {
  if (typeof raw !== "number" || !Number.isFinite(raw) || !Number.isInteger(raw)) {
    return {
      ok: false,
      failure: failOp(opIndex, "INVALID_OPERATION", "字段 'midi' 必须是整数 MIDI 音高。"),
    };
  }
  if (raw < 0 || raw > 127) {
    return {
      ok: false,
      failure: failOp(opIndex, "INVALID_PITCH", `MIDI 音高 ${raw} 超出 0..127 范围。`),
    };
  }
  if (enforceAllowed && allowedSet.size > 0 && !allowedSet.has(raw)) {
    return {
      ok: false,
      failure: failOp(opIndex, "DISALLOWED_PITCH", `MIDI 音高 ${raw} 不在当前 30 音机芯可用范围内。`),
    };
  }
  return { ok: true, midi: raw };
}

function validateVelocityValue(
  raw: unknown,
  opIndex: number
): { ok: true; velocity: number } | { ok: false; failure: AgentEditFailureResult } {
  if (typeof raw !== "number" || !Number.isFinite(raw) || !Number.isInteger(raw)) {
    return {
      ok: false,
      failure: failOp(opIndex, "INVALID_OPERATION", "字段 'velocity' 必须是整数。"),
    };
  }
  if (raw < 1 || raw > 127) {
    return {
      ok: false,
      failure: failOp(opIndex, "INVALID_VELOCITY", `力度 ${raw} 超出 1..127 允许范围。`),
    };
  }
  return { ok: true, velocity: raw };
}

function cloneSourceRefs(refs: NoteEventWire["source_refs"]): NoteEventWire["source_refs"] {
  return Array.isArray(refs) ? refs.map((r) => ({ ...r })) : [];
}

function cloneEvent(ev: NoteEventWire): NoteEventWire {
  return {
    ...ev,
    source_refs: cloneSourceRefs(ev.source_refs),
  };
}

function cloneScoreForWork(score: ScoreWire): ScoreWire {
  return {
    ...score,
    parts: [...score.parts],
    part_names: { ...score.part_names },
    measures: score.measures.map((m) => ({ ...m })),
    tempos: score.tempos.map((t) => ({ ...t })),
    events: score.events.map(cloneEvent),
    warnings: [...score.warnings],
    unsupported_issues: [...score.unsupported_issues],
    metadata: { ...score.metadata },
    ...(score.editor_tracks_v1
      ? {
          editor_tracks_v1: {
            ...score.editor_tracks_v1,
            tracks: score.editor_tracks_v1.tracks.map((t) => ({ ...t })),
            note_tracks: { ...score.editor_tracks_v1.note_tracks },
          },
        }
      : {}),
  };
}

function findMeasureNumberForOnset(score: ScoreWire, onsetQStr: string): number | null {
  if (score.measures.length === 0) return null;
  let onsetFrac: FractionVal;
  try {
    onsetFrac = parseFraction(onsetQStr);
  } catch {
    return null;
  }
  for (const m of score.measures) {
    try {
      const start = parseFraction(m.start_q);
      const end = parseFraction(m.end_q);
      if (cmpFraction(onsetFrac, start) >= 0 && cmpFraction(onsetFrac, end) < 0) {
        return m.measure_index + 1;
      }
    } catch {
      continue;
    }
  }
  const last = score.measures[score.measures.length - 1];
  return last ? last.measure_index + 1 : null;
}

function tracksEqualSemantic(a: ScoreWire, b: ScoreWire): boolean {
  const normA = getNormalizedTracksForScore(a);
  const normB = getNormalizedTracksForScore(b);
  if (JSON.stringify(normA.tracks) !== JSON.stringify(normB.tracks)) {
    return false;
  }
  if (a.events.length !== b.events.length) {
    return false;
  }
  const bMap = new Map(b.events.map((ev) => [ev.id, ev]));
  for (const evA of a.events) {
    const evB = bMap.get(evA.id);
    if (!evB) return false;
    if (resolveNoteTrackId(a, evA) !== resolveNoteTrackId(b, evB)) {
      return false;
    }
  }
  return true;
}

function areEventsPhysicallyIdentical(a: NoteEventWire, b: NoteEventWire): boolean {
  return (
    a.midi === b.midi &&
    a.onset_q === b.onset_q &&
    a.duration_q === b.duration_q &&
    (a.velocity ?? null) === (b.velocity ?? null) &&
    a.role === b.role
  );
}

/**
 * Pure transactional interpreter for AI workbench batch operations.
 * Executes all ops against an isolated working copy and commits only if the entire batch succeeds.
 */
export function applyAgentOperations(
  score: ScoreWire,
  operations: readonly AgentEditOp[],
  profile: ProfileWire,
  activeTrackId = MELODY_TRACK_ID
): AgentEditResult {
  if (!Array.isArray(operations)) {
    return failOp(null, "INVALID_OPERATION", "operations 必须是数组。");
  }
  if (operations.length > MAX_AGENT_BATCH_OPS) {
    return failOp(
      null,
      "TOO_MANY_OPERATIONS",
      `单批操作最多支持 ${MAX_AGENT_BATCH_OPS} 条，当前收到 ${operations.length} 条。`
    );
  }
  if (operations.length === 0) {
    return {
      ok: true,
      status: "no_change",
      code: "NO_CHANGE",
      nextScore: score,
      createdNoteIds: [],
      stats: emptyStats(),
    };
  }

  const allowedSet = new Set<number>(profile.pitches ?? []);
  let work = cloneScoreForWork(score);

  for (let i = 0; i < operations.length; i += 1) {
    const rawOp = operations[i] as unknown;
    if (!isPlainObject(rawOp) || typeof rawOp.op !== "string") {
      return failOp(i, "INVALID_OPERATION", `第 ${i} 条操作必须是合法对象并包含 op 字段。`);
    }

    switch (rawOp.op) {
      case "add_note": {
        const midiCheck = validateMidiValue(rawOp.midi, allowedSet, i, true);
        if (!midiCheck.ok) return midiCheck.failure;

        const onsetCheck = parseStrictRationalString(rawOp.onset_q, i, "onset_q");
        if (!onsetCheck.ok) return onsetCheck.failure;
        if (cmpFraction(onsetCheck.value, ZERO_FRAC) < 0) {
          return failOp(i, "OUT_OF_SCORE_BOUNDS", `起拍 ${onsetCheck.formatted}q 不能小于 0。`);
        }

        const durCheck = parseStrictRationalString(rawOp.duration_q, i, "duration_q");
        if (!durCheck.ok) return durCheck.failure;
        if (cmpFraction(durCheck.value, ZERO_FRAC) <= 0) {
          return failOp(i, "INVALID_RATIONAL", `时值 ${durCheck.formatted}q 必须大于 0。`);
        }

        const totalFrac = parseFraction(work.total_q);
        const noteEndFrac = addFraction(onsetCheck.value, durCheck.value);
        if (cmpFraction(noteEndFrac, totalFrac) > 0) {
          return failOp(
            i,
            "OUT_OF_SCORE_BOUNDS",
            `新增音符结束拍 ${formatFraction(noteEndFrac)}q 超出当前总拍长 ${work.total_q}q。`
          );
        }

        let velocity = 90;
        if (rawOp.velocity !== undefined) {
          const velCheck = validateVelocityValue(rawOp.velocity, i);
          if (!velCheck.ok) return velCheck.failure;
          velocity = velCheck.velocity;
        }

        let targetTrackId = resolveValidActiveTrackId(work, activeTrackId);
        if (rawOp.track_id !== undefined) {
          if (typeof rawOp.track_id !== "string" || !rawOp.track_id.trim()) {
            return failOp(i, "INVALID_OPERATION", "字段 'track_id' 必须是非空字符串。");
          }
          targetTrackId = rawOp.track_id.trim();
        }
        const tracksMeta = getNormalizedTracksForScore(work);
        if (!tracksMeta.tracks.some((t) => t.id === targetTrackId)) {
          return failOp(i, "UNKNOWN_TRACK", `目标音轨 '${targetTrackId}' 不存在。`);
        }

        const createdId = generateUniqueEventId(work.events, "usr");
        const created: NoteEventWire = {
          id: createdId,
          midi: midiCheck.midi,
          onset_q: onsetCheck.formatted,
          duration_q: durCheck.formatted,
          role: targetTrackId === ACCOMP_TRACK_ID ? "accompaniment" : "melody",
          source_refs: [],
          part: work.parts[0] || "P1",
          voice: "1",
          staff: "1",
          velocity,
        };

        const nextEvents = [...work.events, created];
        let nextTracks: EditorTracksV1 | undefined = work.editor_tracks_v1;
        if (targetTrackId !== MELODY_TRACK_ID && targetTrackId !== ACCOMP_TRACK_ID) {
          const base = nextTracks ?? tracksMeta;
          nextTracks = normalizeEditorTracks(
            {
              ...base,
              note_tracks: { ...base.note_tracks, [createdId]: targetTrackId },
            },
            nextEvents
          );
        } else if (nextTracks) {
          const cleaned = { ...nextTracks.note_tracks };
          delete cleaned[createdId];
          nextTracks = normalizeEditorTracks({ ...nextTracks, note_tracks: cleaned }, nextEvents);
        }

        work = {
          ...work,
          events: nextEvents,
          event_count: nextEvents.length,
          ...(nextTracks ? { editor_tracks_v1: nextTracks } : {}),
        };
        break;
      }

      case "update_note": {
        if (typeof rawOp.note_id !== "string" || !rawOp.note_id.trim()) {
          return failOp(i, "INVALID_OPERATION", "update_note 缺少有效 note_id。");
        }
        const noteId = rawOp.note_id;
        const evIdx = work.events.findIndex((ev) => ev.id === noteId);
        if (evIdx === -1) {
          return failOp(i, "UNKNOWN_NOTE", `音符 '${noteId}' 不存在。`);
        }

        if (!isPlainObject(rawOp.changes)) {
          return failOp(i, "INVALID_OPERATION", "update_note 的 changes 必须是对象。");
        }
        const changes = rawOp.changes;
        const changeKeys = Object.keys(changes);
        const definedKeys = changeKeys.filter((k) => changes[k] !== undefined);
        if (definedKeys.length === 0) {
          return failOp(i, "INVALID_OPERATION", "update_note 的 changes 至少需包含一个修改字段。");
        }
        for (const key of changeKeys) {
          if (FORBIDDEN_PLAIN_KEYS.has(key) || !ALLOWED_UPDATE_KEYS.has(key)) {
            return failOp(i, "INVALID_OPERATION", `update_note 不支持修改字段 '${key}'。`);
          }
        }

        const existing = work.events[evIdx];
        let nextMidi = existing.midi;
        if (changes.midi !== undefined) {
          const midiCheck = validateMidiValue(changes.midi, allowedSet, i, true);
          if (!midiCheck.ok) return midiCheck.failure;
          nextMidi = midiCheck.midi;
        }

        let nextOnsetFrac = parseFraction(existing.onset_q);
        let nextOnsetStr = formatFraction(nextOnsetFrac);
        if (changes.onset_q !== undefined) {
          const onsetCheck = parseStrictRationalString(changes.onset_q, i, "changes.onset_q");
          if (!onsetCheck.ok) return onsetCheck.failure;
          if (cmpFraction(onsetCheck.value, ZERO_FRAC) < 0) {
            return failOp(i, "OUT_OF_SCORE_BOUNDS", `起拍 ${onsetCheck.formatted}q 不能小于 0。`);
          }
          nextOnsetFrac = onsetCheck.value;
          nextOnsetStr = onsetCheck.formatted;
        }

        let nextDurFrac = parseFraction(existing.duration_q);
        let nextDurStr = formatFraction(nextDurFrac);
        if (changes.duration_q !== undefined) {
          const durCheck = parseStrictRationalString(changes.duration_q, i, "changes.duration_q");
          if (!durCheck.ok) return durCheck.failure;
          if (cmpFraction(durCheck.value, ZERO_FRAC) <= 0) {
            return failOp(i, "INVALID_RATIONAL", `时值 ${durCheck.formatted}q 必须大于 0。`);
          }
          nextDurFrac = durCheck.value;
          nextDurStr = durCheck.formatted;
        }

        const totalFrac = parseFraction(work.total_q);
        const noteEndFrac = addFraction(nextOnsetFrac, nextDurFrac);
        if (cmpFraction(noteEndFrac, totalFrac) > 0) {
          return failOp(
            i,
            "OUT_OF_SCORE_BOUNDS",
            `修改后音符结束拍 ${formatFraction(noteEndFrac)}q 超出当前总拍长 ${work.total_q}q。`
          );
        }

        let nextVelocity = existing.velocity;
        if (changes.velocity !== undefined) {
          const velCheck = validateVelocityValue(changes.velocity, i);
          if (!velCheck.ok) return velCheck.failure;
          nextVelocity = velCheck.velocity;
        }

        const updatedEvent: NoteEventWire = {
          ...existing,
          midi: nextMidi,
          onset_q: nextOnsetStr,
          duration_q: nextDurStr,
          ...(nextVelocity !== undefined ? { velocity: nextVelocity } : {}),
        };
        const nextEvents = [...work.events];
        nextEvents[evIdx] = updatedEvent;
        work = {
          ...work,
          events: nextEvents,
        };
        break;
      }

      case "delete_note": {
        if (typeof rawOp.note_id !== "string" || !rawOp.note_id.trim()) {
          return failOp(i, "INVALID_OPERATION", "delete_note 缺少有效 note_id。");
        }
        const noteId = rawOp.note_id;
        if (!work.events.some((ev) => ev.id === noteId)) {
          return failOp(i, "UNKNOWN_NOTE", `音符 '${noteId}' 不存在或已在前序操作中删除。`);
        }
        const nextEvents = work.events.filter((ev) => ev.id !== noteId);
        let nextTracks = work.editor_tracks_v1;
        if (nextTracks) {
          nextTracks = normalizeEditorTracks(nextTracks, nextEvents);
        }
        work = {
          ...work,
          events: nextEvents,
          event_count: nextEvents.length,
          ...(nextTracks ? { editor_tracks_v1: nextTracks } : {}),
        };
        break;
      }

      case "assign_track": {
        if (typeof rawOp.note_id !== "string" || !rawOp.note_id.trim()) {
          return failOp(i, "INVALID_OPERATION", "assign_track 缺少有效 note_id。");
        }
        if (typeof rawOp.track_id !== "string" || !rawOp.track_id.trim()) {
          return failOp(i, "INVALID_OPERATION", "assign_track 缺少有效 track_id。");
        }
        const noteId = rawOp.note_id;
        const targetTrackId = rawOp.track_id.trim();
        const ev = work.events.find((item) => item.id === noteId);
        if (!ev) {
          return failOp(i, "UNKNOWN_NOTE", `音符 '${noteId}' 不存在。`);
        }
        const tracksMeta = getNormalizedTracksForScore(work);
        if (!tracksMeta.tracks.some((t) => t.id === targetTrackId)) {
          return failOp(i, "UNKNOWN_TRACK", `目标音轨 '${targetTrackId}' 不存在。`);
        }
        const prevTrackId = resolveNoteTrackId(work, ev);
        if (prevTrackId !== targetTrackId) {
          const nextMap = { ...tracksMeta.note_tracks };
          if (targetTrackId === resolveFallbackTrackIdForRole(ev.role)) {
            delete nextMap[noteId];
          } else {
            nextMap[noteId] = targetTrackId;
          }
          work = {
            ...work,
            editor_tracks_v1: normalizeEditorTracks(
              { ...tracksMeta, note_tracks: nextMap },
              work.events
            ),
          };
        }
        break;
      }

      case "append_measures": {
        if (
          typeof rawOp.count !== "number" ||
          !Number.isFinite(rawOp.count) ||
          !Number.isInteger(rawOp.count) ||
          rawOp.count < 1 ||
          rawOp.count > MAX_APPEND_MEASURES_PER_OP
        ) {
          return failOp(
            i,
            "INVALID_OPERATION",
            `append_measures.count 必须是 1..${MAX_APPEND_MEASURES_PER_OP} 之间的整数。`
          );
        }
        for (let k = 0; k < rawOp.count; k += 1) {
          work = addMeasureToScore(work);
        }
        break;
      }

      default:
        return failOp(i, "INVALID_OPERATION", `不支持的编辑操作 '${String(rawOp.op)}'。`);
    }
  }

  const sortedEvents = sortNoteEvents(work.events);
  const candidateNext: ScoreWire = {
    ...work,
    events: sortedEvents,
    event_count: sortedEvents.length,
    ...(work.editor_tracks_v1
      ? { editor_tracks_v1: normalizeEditorTracks(work.editor_tracks_v1, sortedEvents) }
      : {}),
  };

  const mechanismChanged = !areScoresMechanismIdentical(score, candidateNext);
  const tracksIdentical = tracksEqualSemantic(score, candidateNext);
  if (!mechanismChanged && tracksIdentical) {
    return {
      ok: true,
      status: "no_change",
      code: "NO_CHANGE",
      nextScore: score,
      createdNoteIds: [],
      stats: emptyStats(),
    };
  }

  // Recompute clean net diff against original score so transient in-batch ops cancel out cleanly.
  const initialMap = new Map(score.events.map((ev) => [ev.id, ev]));
  const finalMap = new Map(candidateNext.events.map((ev) => [ev.id, ev]));
  const createdNoteIds: string[] = [];
  const updatedNoteIds: string[] = [];
  const deletedNoteIds: string[] = [];
  const reassignedNoteIds: string[] = [];
  const affectedMeasuresSet = new Set<number>();

  const recordMeasure = (sc: ScoreWire, onsetQStr: string) => {
    const mNum = findMeasureNumberForOnset(sc, onsetQStr);
    if (mNum !== null) affectedMeasuresSet.add(mNum);
  };

  for (const evAfter of candidateNext.events) {
    const evBefore = initialMap.get(evAfter.id);
    if (!evBefore) {
      createdNoteIds.push(evAfter.id);
      recordMeasure(candidateNext, evAfter.onset_q);
      continue;
    }
    const physicalChanged = !areEventsPhysicallyIdentical(evBefore, evAfter);
    const trackChanged = resolveNoteTrackId(score, evBefore) !== resolveNoteTrackId(candidateNext, evAfter);
    if (physicalChanged) {
      updatedNoteIds.push(evAfter.id);
      recordMeasure(score, evBefore.onset_q);
      recordMeasure(candidateNext, evAfter.onset_q);
    }
    if (trackChanged) {
      reassignedNoteIds.push(evAfter.id);
      recordMeasure(candidateNext, evAfter.onset_q);
    }
  }

  for (const evBefore of score.events) {
    if (!finalMap.has(evBefore.id)) {
      deletedNoteIds.push(evBefore.id);
      recordMeasure(score, evBefore.onset_q);
    }
  }

  const appendedMeasuresCount = Math.max(0, candidateNext.measure_count - score.measure_count);
  for (let idx = score.measure_count; idx < candidateNext.measure_count; idx += 1) {
    affectedMeasuresSet.add(idx + 1);
  }

  const primaryFocusId = createdNoteIds[0] ?? updatedNoteIds[0] ?? reassignedNoteIds[0] ?? null;
  const primaryFocusEv = primaryFocusId ? finalMap.get(primaryFocusId) ?? null : null;
  const fallbackDeletedEv = !primaryFocusEv && deletedNoteIds[0] ? initialMap.get(deletedNoteIds[0]) ?? null : null;

  return {
    ok: true,
    status: "applied",
    code: "APPLIED",
    nextScore: candidateNext,
    createdNoteIds,
    stats: {
      addedCount: createdNoteIds.length,
      updatedCount: updatedNoteIds.length,
      deletedCount: deletedNoteIds.length,
      assignedTrackCount: reassignedNoteIds.length,
      appendedMeasuresCount,
      createdNoteIds,
      updatedNoteIds,
      deletedNoteIds,
      reassignedNoteIds,
      affectedMeasures: Array.from(affectedMeasuresSet).sort((a, b) => a - b),
      focusOnsetQ: primaryFocusEv?.onset_q ?? fallbackDeletedEv?.onset_q ?? null,
      focusMidi: primaryFocusEv?.midi ?? fallbackDeletedEv?.midi ?? null,
      focusNoteId: primaryFocusEv?.id ?? null,
      mechanismChanged,
    },
  };
}

function defaultNonce(): string {
  if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.getRandomValues === "function") {
    const buf = new Uint8Array(6);
    globalThis.crypto.getRandomValues(buf);
    return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return Math.random().toString(16).slice(2, 14).padEnd(12, "0");
}

export function formatCollabSlotKey(activeView: string, activeGroupId: string | null): string {
  if (activeView === "sparse" || activeView === "flowing") {
    return `${activeView}:${activeGroupId ?? "none"}`;
  }
  return activeView;
}

export function mintCollabRevisionBinding(
  params: {
    windowId: string;
    projectId: string;
    contextEpoch: number;
    slotKey: string;
    editable: boolean;
    generation: number;
    authEpoch: number;
    physicalRevisionId: string | null;
  },
  nonceProvider: NonceProvider = defaultNonce
): CollabRevisionBinding {
  const gen = Math.max(1, Math.trunc(params.generation));
  const auth = Math.max(1, Math.trunc(params.authEpoch));
  const nonce = nonceProvider();
  return {
    windowId: params.windowId,
    projectId: params.projectId,
    contextEpoch: params.contextEpoch,
    slotKey: params.slotKey,
    editable: params.editable,
    generation: gen,
    authEpoch: auth,
    physicalRevisionId: params.physicalRevisionId,
    token: `w8r_${gen.toString(36)}_${auth.toString(36)}_${nonce}`,
  };
}

export function advanceCollabRevisionBinding(
  prev: CollabRevisionBinding,
  updates: Partial<{
    projectId: string;
    contextEpoch: number;
    slotKey: string;
    editable: boolean;
    authEpoch: number;
    physicalRevisionId: string | null;
  }> = {},
  nonceProvider: NonceProvider = defaultNonce
): CollabRevisionBinding {
  return mintCollabRevisionBinding(
    {
      windowId: prev.windowId,
      projectId: updates.projectId ?? prev.projectId,
      contextEpoch: updates.contextEpoch ?? prev.contextEpoch,
      slotKey: updates.slotKey ?? prev.slotKey,
      editable: updates.editable ?? prev.editable,
      generation: prev.generation + 1,
      authEpoch: updates.authEpoch ?? prev.authEpoch,
      physicalRevisionId:
        updates.physicalRevisionId !== undefined ? updates.physicalRevisionId : prev.physicalRevisionId,
    },
    nonceProvider
  );
}

export type SessionAgentCommitResult =
  | {
      ok: true;
      status: "applied";
      code: "APPLIED";
      nextSession: EditorSession;
      nextBinding: CollabRevisionBinding;
      stats: AgentEditStats;
      createdNoteIds: string[];
    }
  | {
      ok: true;
      status: "no_change";
      code: "NO_CHANGE";
      nextSession: EditorSession;
      nextBinding: CollabRevisionBinding;
      stats: AgentEditStats;
      createdNoteIds: [];
    }
  | {
      ok: false;
      status: "error";
      code: AgentEditErrorCode | "REVISION_CONFLICT" | "NO_EDITABLE_SCORE";
      message: string;
      op_index: number | null;
    };

/**
 * Pure session-level transactional commit combining collaboration revision check,
 * atomic batch operation execution, single Undo/Redo entry, and track-vs-mechanism validation rules.
 */
export function commitAgentOperationsOnSession(
  session: EditorSession,
  binding: CollabRevisionBinding,
  expectedRevision: string,
  operations: readonly AgentEditOp[],
  profile: ProfileWire,
  nonceProvider: NonceProvider = defaultNonce,
  activeTrackId = MELODY_TRACK_ID
): SessionAgentCommitResult {
  if (!session.present || !binding.editable || binding.physicalRevisionId === null) {
    return {
      ok: false,
      status: "error",
      code: "NO_EDITABLE_SCORE",
      message: "当前视图不可编辑（例如处于只读原谱视图或尚无目标谱）。",
      op_index: null,
    };
  }
  if (
    expectedRevision !== binding.token ||
    binding.physicalRevisionId !== session.present.revisionId
  ) {
    return {
      ok: false,
      status: "error",
      code: "REVISION_CONFLICT",
      message: "协作版本已过期（用户或前置编辑已修改当前谱面），请重新读取上下文后再提交。",
      op_index: null,
    };
  }

  const editRes = applyAgentOperations(session.present.score, operations, profile, activeTrackId);
  if (!editRes.ok) {
    return editRes;
  }
  if (editRes.status === "no_change") {
    return {
      ok: true,
      status: "no_change",
      code: "NO_CHANGE",
      nextSession: session,
      nextBinding: binding,
      stats: editRes.stats,
      createdNoteIds: [],
    };
  }

  const nextRevision: WorkbenchRevisionState = editRes.stats.mechanismChanged
    ? createRevisionState(editRes.nextScore, "stale")
    : updateTrackOnlyRevision(session.present, editRes.nextScore);
  const nextSession = commitRevisionEdit(session, nextRevision);
  const nextBinding = advanceCollabRevisionBinding(
    binding,
    { physicalRevisionId: nextRevision.revisionId },
    nonceProvider
  );

  return {
    ok: true,
    status: "applied",
    code: "APPLIED",
    nextSession,
    nextBinding,
    stats: editRes.stats,
    createdNoteIds: editRes.createdNoteIds,
  };
}
