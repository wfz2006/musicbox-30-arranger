import { normalizeEditorTracks, type EditorTracksV1 } from "./editorTracks";

export interface FractionVal {
  n: bigint;
  d: bigint;
}

export interface SourceRefWire {
  part: string;
  measure: string;
  measure_index: number;
  note_index: number;
  onset_q: string | null;
  duration_q: string | null;
  voice: string;
  staff: string;
  midi: number | null;
  pitch: string | null;
  track_index?: number | null;
  channel?: number | null;
  tick?: number | null;
  end_tick?: number | null;
}

export interface NoteEventWire {
  id: string;
  midi: number;
  onset_q: string;
  duration_q: string;
  role: string;
  source_refs: SourceRefWire[];
  part: string;
  voice: string;
  staff: string;
  original_midi?: number | null;
  octave_adjusted?: boolean;
  adjustment_reason?: string | null;
  duration_clamped_from_q?: string | null;
  velocity?: number | null;
}

export interface TempoEventWire {
  onset_q: string;
  quarter_bpm: string;
  source: string;
}

export interface MeasureSpanWire {
  measure_index: number;
  measure: string;
  start_q: string;
  end_q: string;
  length_q: string;
  nominal_q: string;
  beats: number;
  beat_type: number;
  implicit: boolean;
}

export interface IssueWire {
  code: string;
  message: string;
  event_ids: string[];
  onset_q?: string;
  previous_onset_q?: string;
  gap_q?: string;
  midi?: number;
  pitch?: string;
  quarter_bpm?: string;
  subcode?: string;
  source_ref?: SourceRefWire;
  [key: string]: unknown;
}

export interface ScoreWire {
  schema_version: 1;
  source_sha256: string | null;
  parts: string[];
  part_names: Record<string, string>;
  total_q: string;
  measure_count: number;
  event_count: number;
  measures: MeasureSpanWire[];
  tempos: TempoEventWire[];
  events: NoteEventWire[];
  warnings: Array<Record<string, unknown>>;
  unsupported_issues: Array<Record<string, unknown>>;
  metadata: Record<string, unknown>;
  editor_tracks_v1?: EditorTracksV1;
}

export interface ProfileWire {
  id: string;
  pitches: number[];
  min_bpm: number;
  max_bpm: number;
  min_repeat_q: string;
}

export interface ArrangeResponseWire {
  status: "ok" | "no_feasible_candidate";
  analysis: Record<string, unknown>;
  candidates: {
    melody_part?: string;
    melody_staff?: string | null;
    melody_voice?: string | null;
    melody_selection_method?: string | null;
    selected?: {
      time_scale?: string;
      transpose_semitones?: number;
      scaled_bpm_range?: string[];
      melody_octave_adjusted_count?: number;
      melody_strike_count?: number;
    } | null;
    [key: string]: unknown;
  };
  variants: Record<string, ScoreWire>;
  changes: Record<string, unknown> | Array<Record<string, unknown>>;
}

export interface SourceStreamSummary {
  part: string;
  partName: string;
  staff: string;
  voice: string;
  eventCount: number;
  distinctOnsetCount: number;
  medianMidi: number;
  minMidi: number;
  maxMidi: number;
  isEstimatedTopPart: boolean;
}

function getAttackSourceRefs(ev: NoteEventWire): SourceRefWire[] {
  if (!ev.source_refs || ev.source_refs.length === 0) {
    return [
      {
        part: ev.part,
        measure: "1",
        measure_index: 0,
        note_index: 1,
        onset_q: ev.onset_q,
        duration_q: ev.duration_q,
        voice: ev.voice,
        staff: ev.staff,
        midi: ev.midi,
        pitch: null,
      },
    ];
  }
  const exact = ev.source_refs.filter((r) => r.onset_q === null || r.onset_q === ev.onset_q);
  if (exact.length > 0) return exact;
  return ev.source_refs;
}

export function eventMatchesSourceSelection(
  ev: NoteEventWire,
  selection: { part?: string; staff?: string; voice?: string }
): boolean {
  const part = selection.part?.trim() || undefined;
  const staff = selection.staff?.trim() || undefined;
  const voice = selection.voice?.trim() || undefined;
  for (const ref of getAttackSourceRefs(ev)) {
    if (part !== undefined && ref.part !== part) continue;
    if (staff !== undefined && ref.staff !== staff) continue;
    if (voice !== undefined && ref.voice !== voice) continue;
    return true;
  }
  return false;
}

export function summarizeSourceStreams(score: ScoreWire): {
  streams: SourceStreamSummary[];
  estimatedPart: string | null;
  partEventCounts: Record<string, number>;
} {
  const partEvents = new Map<string, number[]>();
  const streamEvents = new Map<string, { part: string; staff: string; voice: string; events: NoteEventWire[] }>();
  for (const ev of score.events) {
    const pArr = partEvents.get(ev.part) ?? [];
    pArr.push(ev.midi);
    partEvents.set(ev.part, pArr);

    const seenForEv = new Set<string>();
    for (const ref of getAttackSourceRefs(ev)) {
      const k = `${ref.part}\u0000${ref.staff}\u0000${ref.voice}`;
      if (seenForEv.has(k)) continue;
      seenForEv.add(k);
      let entry = streamEvents.get(k);
      if (!entry) {
        entry = { part: ref.part, staff: ref.staff, voice: ref.voice, events: [] };
        streamEvents.set(k, entry);
      }
      entry.events.push(ev);
    }
  }

  let estimatedPart: string | null = null;
  let bestKey: [number, number, number] | null = null;
  const partEventCounts: Record<string, number> = {};
  score.parts.forEach((pid, idx) => {
    const midis = [...(partEvents.get(pid) ?? [])].sort((a, b) => a - b);
    partEventCounts[pid] = midis.length;
    if (midis.length === 0) return;
    const median = midis[Math.floor(midis.length / 2)];
    const mean = midis.reduce((s, m) => s + m, 0) / midis.length;
    if (
      !bestKey ||
      median > bestKey[0] ||
      (median === bestKey[0] && (mean > bestKey[1] || (mean === bestKey[1] && -idx > bestKey[2])))
    ) {
      bestKey = [median, mean, -idx];
      estimatedPart = pid;
    }
  });

  const partOrder = new Map(score.parts.map((pid, idx) => [pid, idx]));
  const streams: SourceStreamSummary[] = [...streamEvents.values()]
    .map((entry) => {
      const sortedMidis = entry.events.map((e) => e.midi).sort((a, b) => a - b);
      const distinctOnsets = new Set(entry.events.map((e) => e.onset_q)).size;
      return {
        part: entry.part,
        partName: score.part_names[entry.part] ?? entry.part,
        staff: entry.staff,
        voice: entry.voice,
        eventCount: entry.events.length,
        distinctOnsetCount: distinctOnsets,
        medianMidi: sortedMidis[Math.floor(sortedMidis.length / 2)] ?? 0,
        minMidi: sortedMidis[0] ?? 0,
        maxMidi: sortedMidis[sortedMidis.length - 1] ?? 0,
        isEstimatedTopPart: entry.part === estimatedPart,
      };
    })
    .sort((a, b) => {
      const pa = partOrder.get(a.part) ?? 9999;
      const pb = partOrder.get(b.part) ?? 9999;
      if (pa !== pb) return pa - pb;
      if (a.staff !== b.staff) return a.staff.localeCompare(b.staff);
      return a.voice.localeCompare(b.voice);
    });

  return { streams, estimatedPart, partEventCounts };
}

export function filterSourceEventsForSelection(
  score: ScoreWire,
  selection: { part?: string; staff?: string; voice?: string }
): Set<string> {
  const { estimatedPart } = summarizeSourceStreams(score);
  const effectivePart = selection.part?.trim() || estimatedPart || undefined;
  const effSelection = {
    part: effectivePart,
    staff: selection.staff?.trim() || undefined,
    voice: selection.voice?.trim() || undefined,
  };
  const ids = new Set<string>();
  for (const ev of score.events) {
    if (eventMatchesSourceSelection(ev, effSelection)) {
      ids.add(ev.id);
    }
  }
  return ids;
}

export interface RevisionValidationState {
  status: "idle" | "checking" | "pass" | "fail" | "stale";
  revisionId: string;
  passed: boolean;
  issues: IssueWire[];
  checkedRevisionId?: string;
}

export interface FormatReadbackState {
  status: "idle" | "exporting" | "pass" | "fail";
  revisionId: string;
  message?: string;
  code?: string;
  issues?: IssueWire[];
  filename?: string;
}

export interface WorkbenchRevisionState {
  revisionId: string;
  score: ScoreWire;
  validation: RevisionValidationState;
  readback: {
    midi: FormatReadbackState;
    musicxml: FormatReadbackState;
    arrangement_midi: FormatReadbackState;
  };
}

export type ScoreExportFormat = keyof WorkbenchRevisionState["readback"];

export interface TempoSegment {
  startQ: number;
  endQ: number;
  bpm: number;
  startSec: number;
  endSec: number;
}

let _revSeq = 0;

export function nextRevisionId(): string {
  _revSeq += 1;
  return `rev-${_revSeq}`;
}

function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

export function normalizeFraction(n: bigint, d: bigint): FractionVal {
  if (d === 0n) {
    throw new Error("Division by zero in Fraction.");
  }
  const sign = d < 0n ? -1n : 1n;
  const sn = n * sign;
  const sd = d * sign;
  const g = gcdBigInt(sn, sd);
  return { n: sn / g, d: sd / g };
}

export function parseFraction(raw: string | number): FractionVal {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      throw new Error(`Invalid number for fraction: ${raw}`);
    }
    return numberToFraction(raw, 480);
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Empty fraction string.");
  }
  if (trimmed.includes("/")) {
    const [numStr, denStr, ...rest] = trimmed.split("/");
    if (rest.length > 0) {
      throw new Error(`Invalid fraction '${raw}'`);
    }
    return normalizeFraction(BigInt(numStr.trim()), BigInt(denStr.trim()));
  }
  if (trimmed.includes(".")) {
    const neg = trimmed.startsWith("-");
    const unsigned = neg ? trimmed.slice(1) : trimmed;
    const [intPart, decPart = ""] = unsigned.split(".");
    const scale = 10n ** BigInt(decPart.length);
    const num = BigInt(intPart || "0") * scale + BigInt(decPart || "0");
    return normalizeFraction(neg ? -num : num, scale);
  }
  return { n: BigInt(trimmed), d: 1n };
}

export function formatFraction(f: FractionVal): string {
  const norm = normalizeFraction(f.n, f.d);
  return norm.d === 1n ? norm.n.toString() : `${norm.n.toString()}/${norm.d.toString()}`;
}

export function addFraction(a: FractionVal, b: FractionVal): FractionVal {
  return normalizeFraction(a.n * b.d + b.n * a.d, a.d * b.d);
}

export function subFraction(a: FractionVal, b: FractionVal): FractionVal {
  return normalizeFraction(a.n * b.d - b.n * a.d, a.d * b.d);
}

export function cmpFraction(a: FractionVal, b: FractionVal): number {
  const diff = a.n * b.d - b.n * a.d;
  if (diff < 0n) return -1;
  if (diff > 0n) return 1;
  return 0;
}

export function fractionToNumber(f: FractionVal): number {
  return Number(f.n) / Number(f.d);
}

export function numberToFraction(value: number, den = 480): FractionVal {
  const scaled = Math.round(value * den);
  return normalizeFraction(BigInt(scaled), BigInt(den));
}

const NOTE_NAMES = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "G#", "A", "Bb", "B"];

export function midiToName(midi: number): string {
  const pc = ((midi % 12) + 12) % 12;
  const octave = Math.floor(midi / 12) - 1;
  return `${NOTE_NAMES[pc]}${octave}`;
}

export function nearestAllowedPitch(targetMidi: number, allowed: readonly number[]): number {
  if (allowed.length === 0) return targetMidi;
  let best = allowed[0];
  let bestDist = Math.abs(targetMidi - best);
  for (const cand of allowed) {
    const dist = Math.abs(targetMidi - cand);
    if (dist < bestDist) {
      best = cand;
      bestDist = dist;
    }
  }
  return best;
}

export function stepAllowedPitch(
  currentMidi: number,
  deltaSteps: number,
  allowed: readonly number[]
): number {
  if (allowed.length === 0) return currentMidi + deltaSteps;
  const sorted = [...allowed].sort((a, b) => a - b);
  const exactIdx = sorted.indexOf(currentMidi);
  if (exactIdx !== -1) {
    const nextIdx = Math.max(0, Math.min(sorted.length - 1, exactIdx + deltaSteps));
    return sorted[nextIdx];
  }
  if (deltaSteps > 0) {
    const higher = sorted.find((p) => p > currentMidi);
    return higher ?? sorted[sorted.length - 1];
  }
  const lower = [...sorted].reverse().find((p) => p < currentMidi);
  return lower ?? sorted[0];
}

export function buildTempoSegments(
  tempos: readonly TempoEventWire[],
  totalQ: FractionVal
): TempoSegment[] {
  const totalNum = Math.max(fractionToNumber(totalQ), 0);
  const sorted = [...tempos]
    .map((t) => ({
      onsetQ: fractionToNumber(parseFraction(t.onset_q)),
      bpm: fractionToNumber(parseFraction(t.quarter_bpm)),
    }))
    .sort((a, b) => a.onsetQ - b.onsetQ);

  if (sorted.length === 0 || sorted[0].onsetQ > 0) {
    sorted.unshift({ onsetQ: 0, bpm: sorted[0]?.bpm ?? 120 });
  }

  const segments: TempoSegment[] = [];
  let accSec = 0;
  for (let i = 0; i < sorted.length; i += 1) {
    const curr = sorted[i];
    const nextOnset = i + 1 < sorted.length ? sorted[i + 1].onsetQ : Math.max(totalNum, curr.onsetQ);
    const endQ = Math.max(curr.onsetQ, nextOnset);
    const bpm = curr.bpm > 0 ? curr.bpm : 120;
    const durationSec = ((endQ - curr.onsetQ) * 60) / bpm;
    segments.push({
      startQ: curr.onsetQ,
      endQ,
      bpm,
      startSec: accSec,
      endSec: accSec + durationSec,
    });
    accSec += durationSec;
  }
  return segments;
}

export function quarterToSeconds(qInput: number | string | FractionVal, tempos: readonly TempoEventWire[]): number {
  const q =
    typeof qInput === "number"
      ? qInput
      : typeof qInput === "string"
        ? fractionToNumber(parseFraction(qInput))
        : fractionToNumber(qInput);
  if (q <= 0) return 0;
  const maxTempoQ = tempos.reduce((acc, t) => Math.max(acc, fractionToNumber(parseFraction(t.onset_q))), 0);
  const segments = buildTempoSegments(tempos, numberToFraction(Math.max(q, maxTempoQ + 4), 480));
  for (const seg of segments) {
    if (q <= seg.endQ + 1e-9 || seg === segments[segments.length - 1]) {
      const clampedStart = Math.max(0, q - seg.startQ);
      return seg.startSec + (clampedStart * 60) / seg.bpm;
    }
  }
  return 0;
}

export function secondsToQuarter(
  secInput: number,
  tempos: readonly TempoEventWire[],
  totalQ = 0
): number {
  const sec = Math.max(0, secInput);
  if (sec <= 0) return 0;
  const segments = buildTempoSegments(tempos, numberToFraction(Math.max(totalQ, 4), 480));
  for (const seg of segments) {
    if (sec <= seg.endSec + 1e-9 || seg === segments[segments.length - 1]) {
      const dt = Math.max(0, sec - seg.startSec);
      const q = seg.startQ + (dt * seg.bpm) / 60;
      return totalQ > 0 ? Math.min(totalQ, q) : q;
    }
  }
  return 0;
}

export function createRevisionState(
  score: ScoreWire,
  initialStatus: RevisionValidationState["status"] = "idle"
): WorkbenchRevisionState {
  const revisionId = nextRevisionId();
  return {
    revisionId,
    score,
    validation: {
      status: initialStatus,
      revisionId,
      passed: false,
      issues: [],
    },
    readback: {
      midi: { status: "idle", revisionId },
      musicxml: { status: "idle", revisionId },
      arrangement_midi: { status: "idle", revisionId },
    },
  };
}

export function isCurrentRevision(state: WorkbenchRevisionState | null, responseRevisionId?: string | null): boolean {
  if (!state || !responseRevisionId) return false;
  return state.revisionId === responseRevisionId;
}

export function applyValidationResponse(
  state: WorkbenchRevisionState,
  response: { revision_id: string; passed: boolean; issues: IssueWire[] }
): WorkbenchRevisionState {
  if (!isCurrentRevision(state, response.revision_id)) {
    return state;
  }
  return {
    ...state,
    validation: {
      status: response.passed ? "pass" : "fail",
      revisionId: state.revisionId,
      passed: response.passed,
      issues: response.issues,
      checkedRevisionId: response.revision_id,
    },
  };
}

export function applyExportPending(
  state: WorkbenchRevisionState,
  format: ScoreExportFormat,
  revisionId: string
): WorkbenchRevisionState {
  if (!isCurrentRevision(state, revisionId)) return state;
  return {
    ...state,
    readback: {
      ...state.readback,
      [format]: {
        status: "exporting",
        revisionId,
      },
    },
  };
}

export function applyExportSuccess(
  state: WorkbenchRevisionState,
  format: ScoreExportFormat,
  revisionId: string,
  filename?: string
): WorkbenchRevisionState {
  if (!isCurrentRevision(state, revisionId)) {
    return state;
  }
  return {
    ...state,
    readback: {
      ...state.readback,
      [format]: {
        status: "pass",
        revisionId,
        filename,
        message: format === "arrangement_midi" ? "编曲 MIDI 逐轨回读通过"
          : format === "midi" ? "MIDI 导出并独立回读通过" : "MusicXML 导出并独立回读通过",
      },
    },
  };
}

export function applyExportFailure(
  state: WorkbenchRevisionState,
  format: ScoreExportFormat,
  revisionId: string,
  error: { code: string; message: string; issues: IssueWire[] }
): WorkbenchRevisionState {
  if (!isCurrentRevision(state, revisionId)) {
    return state;
  }
  return {
    ...state,
    readback: {
      ...state.readback,
      [format]: {
        status: "fail",
        revisionId,
        code: error.code,
        message: error.message,
        issues: error.issues,
      },
    },
  };
}

export function applyExportCancelled(
  state: WorkbenchRevisionState,
  format: ScoreExportFormat,
  revisionId: string,
  prevFormatState?: FormatReadbackState | null
): WorkbenchRevisionState {
  if (!isCurrentRevision(state, revisionId)) {
    return state;
  }
  const restored: FormatReadbackState =
    prevFormatState && prevFormatState.status !== "exporting" && prevFormatState.revisionId === revisionId
      ? prevFormatState
      : { status: "idle", revisionId };
  return {
    ...state,
    readback: {
      ...state.readback,
      [format]: restored,
    },
  };
}

export function sortNoteEvents(events: readonly NoteEventWire[]): NoteEventWire[] {
  return [...events].sort((a, b) => {
    const cmpOnset = cmpFraction(parseFraction(a.onset_q), parseFraction(b.onset_q));
    if (cmpOnset !== 0) return cmpOnset;
    if (a.midi !== b.midi) return a.midi - b.midi;
    return a.id.localeCompare(b.id);
  });
}

export function snapFraction(f: FractionVal, snapDen: number): FractionVal {
  const den = BigInt(Math.max(1, Math.round(snapDen)));
  const scaled = (2n * f.n * den + (f.n >= 0n ? f.d : -f.d)) / (2n * f.d);
  return normalizeFraction(scaled, den);
}

export function generateUniqueEventId(existing: readonly NoteEventWire[], prefix = "usr"): string {
  const used = new Set(existing.map((e) => e.id));
  let maxNum = 0;
  const re = new RegExp(`^${prefix}_(\\d+)$`);
  for (const id of used) {
    const m = re.exec(id);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
  }
  let idx = maxNum + 1;
  while (used.has(`${prefix}_${String(idx).padStart(5, "0")}`)) {
    idx += 1;
  }
  return `${prefix}_${String(idx).padStart(5, "0")}`;
}

export function newScore(title = "未命名八音盒作品"): ScoreWire {
  return {
    schema_version: 1,
    source_sha256: null,
    parts: ["P1"],
    part_names: { P1: "Music Box" },
    total_q: "4",
    measure_count: 1,
    event_count: 0,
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
    tempos: [{ onset_q: "0", quarter_bpm: "120", source: "score" }],
    events: [],
    warnings: [],
    unsupported_issues: [],
    metadata: { title, manual: true },
  };
}

const MAX_SCORE_MEASURES = 5000;

export function addMeasureToScore(score: ScoreWire): ScoreWire {
  const last = score.measures[score.measures.length - 1];
  const beats = last?.beats ?? 4;
  const beatType = last?.beat_type ?? 4;
  const rawNominalQ = last
    ? parseFraction(last.nominal_q)
    : normalizeFraction(BigInt(beats * 4), BigInt(beatType));
  const nominalQ = cmpFraction(rawNominalQ, { n: 0n, d: 1n }) > 0 ? rawNominalQ : { n: 4n, d: 1n };
  const startQ = last ? parseFraction(last.end_q) : { n: 0n, d: 1n };
  const endQ = addFraction(startQ, nominalQ);
  const nextIndex = score.measures.length;
  const parsedLastLabel = last ? Number.parseInt(last.measure, 10) : 0;
  const nextLabel = Number.isFinite(parsedLastLabel) && parsedLastLabel >= 1
    ? String(parsedLastLabel + 1)
    : String(nextIndex + 1);

  const nextMeasure: MeasureSpanWire = {
    measure_index: nextIndex,
    measure: nextLabel,
    start_q: formatFraction(startQ),
    end_q: formatFraction(endQ),
    length_q: formatFraction(nominalQ),
    nominal_q: formatFraction(nominalQ),
    beats,
    beat_type: beatType,
    implicit: false,
  };
  const measures = [...score.measures, nextMeasure];
  return {
    ...score,
    measures,
    measure_count: measures.length,
    total_q: nextMeasure.end_q,
  };
}

export function ensureScoreCoversEnd(score: ScoreWire, endQ: FractionVal): ScoreWire {
  let baseMeasures = score.measures;
  if (baseMeasures.length === 0) {
    baseMeasures = addMeasureToScore({ ...score, measures: [] }).measures;
  }
  const last = baseMeasures[baseMeasures.length - 1];
  const lastEnd = parseFraction(last.end_q);
  if (cmpFraction(lastEnd, endQ) >= 0) {
    if (score.total_q !== last.end_q || score.measure_count !== baseMeasures.length || baseMeasures !== score.measures) {
      return {
        ...score,
        measures: baseMeasures,
        total_q: last.end_q,
        measure_count: baseMeasures.length,
      };
    }
    return score;
  }

  const beats = last.beats ?? 4;
  const beatType = last.beat_type ?? 4;
  const rawNominalQ = parseFraction(last.nominal_q);
  const nominalQ = cmpFraction(rawNominalQ, { n: 0n, d: 1n }) > 0 ? rawNominalQ : { n: 4n, d: 1n };
  const gap = subFraction(endQ, lastEnd);
  // ceil(gap / nominalQ) using exact BigInt arithmetic
  const num = gap.n * nominalQ.d;
  const den = gap.d * nominalQ.n;
  const neededBig = (num + den - 1n) / den;
  const maxAdd = BigInt(Math.max(0, MAX_SCORE_MEASURES - baseMeasures.length));
  if (neededBig > maxAdd) {
    throw new Error(`谱面总小节数不能超过 ${MAX_SCORE_MEASURES} 小节，请检查输入的拍位或时值。`);
  }
  const needed = Number(neededBig);
  const nominalStr = formatFraction(nominalQ);
  const parsedLastLabel = Number.parseInt(last.measure, 10);
  const useNumericLabel = Number.isFinite(parsedLastLabel) && parsedLastLabel >= 1;

  const measures = baseMeasures.slice();
  let cursor = lastEnd;
  for (let i = 0; i < needed; i += 1) {
    const nextEnd = addFraction(cursor, nominalQ);
    const idx = measures.length;
    measures.push({
      measure_index: idx,
      measure: useNumericLabel ? String(parsedLastLabel + i + 1) : String(idx + 1),
      start_q: formatFraction(cursor),
      end_q: formatFraction(nextEnd),
      length_q: nominalStr,
      nominal_q: nominalStr,
      beats,
      beat_type: beatType,
      implicit: false,
    });
    cursor = nextEnd;
  }
  const finalEndQ = measures[measures.length - 1].end_q;
  return {
    ...score,
    measures,
    measure_count: measures.length,
    total_q: finalEndQ,
  };
}

export function isSingleTempoScore(score: ScoreWire): boolean {
  if (score.tempos.length !== 1) return false;
  const onset = parseFraction(score.tempos[0].onset_q);
  return cmpFraction(onset, { n: 0n, d: 1n }) <= 0;
}

export function setSingleTempoBpm(score: ScoreWire, bpmInput: string | number): ScoreWire {
  if (!isSingleTempoScore(score)) {
    return score;
  }
  let parsed: FractionVal;
  try {
    parsed = parseFraction(bpmInput);
  } catch {
    return score;
  }
  if (cmpFraction(parsed, { n: 0n, d: 1n }) <= 0) {
    return score;
  }
  const formatted = formatFraction(parsed);
  if (formatted === score.tempos[0].quarter_bpm) {
    return score;
  }
  return {
    ...score,
    tempos: [{ ...score.tempos[0], quarter_bpm: formatted }],
  };
}

export function maxEventsEndQ(events: readonly NoteEventWire[]): FractionVal {
  let maxQ: FractionVal = { n: 0n, d: 1n };
  for (const ev of events) {
    const endE = addFraction(parseFraction(ev.onset_q), parseFraction(ev.duration_q));
    if (cmpFraction(endE, maxQ) > 0) maxQ = endE;
  }
  return maxQ;
}

export function applyScoreEdit(
  state: WorkbenchRevisionState,
  eventId: string,
  patch: { midi?: number; onset_q?: string; duration_q?: string; velocity?: number }
): WorkbenchRevisionState {
  let changed = false;
  const nextEvents = state.score.events.map((ev) => {
    if (ev.id !== eventId) return ev;
    const nextMidi = patch.midi !== undefined ? Math.max(0, Math.min(127, Math.round(patch.midi))) : ev.midi;
    const rawOnset = patch.onset_q !== undefined ? parseFraction(patch.onset_q) : parseFraction(ev.onset_q);
    const clampedOnset = cmpFraction(rawOnset, { n: 0n, d: 1n }) < 0 ? { n: 0n, d: 1n } : rawOnset;
    const rawDur = patch.duration_q !== undefined ? parseFraction(patch.duration_q) : parseFraction(ev.duration_q);
    const clampedDur =
      cmpFraction(rawDur, { n: 0n, d: 1n }) <= 0 ? parseFraction(ev.duration_q) : rawDur;
    const nextOnsetStr = formatFraction(clampedOnset);
    const nextDurStr = formatFraction(clampedDur);
    const prevVel = ev.velocity !== null && ev.velocity !== undefined ? ev.velocity : 90;
    const nextVel =
      patch.velocity !== undefined && Number.isFinite(patch.velocity)
        ? Math.max(1, Math.min(127, Math.round(patch.velocity)))
        : ev.velocity;
    if (
      nextMidi !== ev.midi ||
      nextOnsetStr !== ev.onset_q ||
      nextDurStr !== ev.duration_q ||
      (patch.velocity !== undefined && nextVel !== prevVel)
    ) {
      changed = true;
    }
    return {
      ...ev,
      midi: nextMidi,
      onset_q: nextOnsetStr,
      duration_q: nextDurStr,
      ...(patch.velocity !== undefined ? { velocity: nextVel } : {}),
    };
  });

  if (!changed) return state;

  const sortedEvents = sortNoteEvents(nextEvents);
  const preservedTracks = state.score.editor_tracks_v1
    ? normalizeEditorTracks(state.score.editor_tracks_v1, sortedEvents)
    : undefined;
  const nextScore = ensureScoreCoversEnd(
    {
      ...state.score,
      events: sortedEvents,
      event_count: sortedEvents.length,
      ...(preservedTracks ? { editor_tracks_v1: preservedTracks } : {}),
    },
    maxEventsEndQ(sortedEvents)
  );

  return createRevisionState(nextScore, "stale");
}

export interface RollNoteSnapshot {
  id: string | number;
  pitch: number;
  start: number;
  length: number;
}

export function applyRollCommittedNotes(
  state: WorkbenchRevisionState,
  rollNotes: ReadonlyArray<RollNoteSnapshot>,
  _allowedPitches: readonly number[],
  snapDen = 4,
  baselineRollNotes?: ReadonlyArray<RollNoteSnapshot>,
  editKind?: string
): WorkbenchRevisionState {
  const byId = new Map(rollNotes.map((n) => [String(n.id), n]));
  const baselineById = baselineRollNotes
    ? new Map(baselineRollNotes.map((n) => [String(n.id), n]))
    : null;
  let anyChanged = false;
  const allowDurationChange = editKind !== "move" && editKind !== "duplicate";
  const allowPitchChange = editKind !== "resize";

  const nextEvents = state.score.events.map((ev) => {
    const edited = byId.get(ev.id);
    if (!edited) return ev;

    const base = baselineById?.get(ev.id);
    const origStart = base ? base.start : fractionToNumber(parseFraction(ev.onset_q));
    const origDur = base ? base.length : fractionToNumber(parseFraction(ev.duration_q));
    const origPitch = base ? Math.round(base.pitch) : ev.midi;

    const startChanged = Math.abs(edited.start - origStart) > 1e-4;
    const durChanged = allowDurationChange && Math.abs(edited.length - origDur) > 1e-4;
    const pitchChanged = allowPitchChange && Math.round(edited.pitch) !== origPitch;

    if (!startChanged && !durChanged && !pitchChanged) {
      return ev;
    }
    anyChanged = true;

    const nextMidi = pitchChanged ? Math.max(0, Math.min(127, Math.round(edited.pitch))) : ev.midi;
    const nextOnsetStr = startChanged
      ? formatFraction(numberToFraction(Math.max(0, edited.start), snapDen))
      : ev.onset_q;

    let nextDurStr = ev.duration_q;
    if (durChanged) {
      const minDur = { n: 1n, d: BigInt(Math.max(1, snapDen)) };
      const rawDurFrac = numberToFraction(Math.max(1 / Math.max(1, snapDen), edited.length), snapDen);
      const clampedDur = cmpFraction(rawDurFrac, minDur) < 0 ? minDur : rawDurFrac;
      nextDurStr = formatFraction(clampedDur);
    }

    return {
      ...ev,
      midi: nextMidi,
      onset_q: nextOnsetStr,
      duration_q: nextDurStr,
    };
  });

  if (!anyChanged) return state;

  const sortedEvents = sortNoteEvents(nextEvents);
  const preservedTracks = state.score.editor_tracks_v1
    ? normalizeEditorTracks(state.score.editor_tracks_v1, sortedEvents)
    : undefined;
  const nextScore = ensureScoreCoversEnd(
    {
      ...state.score,
      events: sortedEvents,
      event_count: sortedEvents.length,
      ...(preservedTracks ? { editor_tracks_v1: preservedTracks } : {}),
    },
    maxEventsEndQ(sortedEvents)
  );

  return createRevisionState(nextScore, "stale");
}

export interface WorkspaceOwnership {
  contextEpoch: number;
  importSeq: number;
  arrangeSeq: number;
  selectionSeq: number;
  revisionId: string | null;
}

export interface ArrangeOwnershipToken {
  arrangeSeq: number;
  selectionSeq?: number;
  contextEpoch: number;
  importSeq: number;
  targetRevisionId: string | null;
}

export interface RevisionActionToken {
  contextEpoch: number;
  revisionId: string;
}

export function createInitialOwnership(): WorkspaceOwnership {
  return {
    contextEpoch: 0,
    importSeq: 0,
    arrangeSeq: 0,
    selectionSeq: 0,
    revisionId: null,
  };
}

export function isOwnedImport(ownership: WorkspaceOwnership, importSeq: number): boolean {
  return ownership.importSeq === importSeq;
}

export function isOwnedArrange(
  ownership: WorkspaceOwnership,
  token: ArrangeOwnershipToken
): boolean {
  return (
    ownership.arrangeSeq === token.arrangeSeq &&
    (ownership.selectionSeq ?? 0) === (token.selectionSeq ?? 0) &&
    ownership.contextEpoch === token.contextEpoch &&
    ownership.importSeq === token.importSeq &&
    ownership.revisionId === token.targetRevisionId
  );
}

export function isOwnedRevisionAction(
  ownership: WorkspaceOwnership,
  token: RevisionActionToken
): boolean {
  return ownership.contextEpoch === token.contextEpoch && ownership.revisionId === token.revisionId;
}
