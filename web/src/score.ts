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
  };
}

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
  format: "midi" | "musicxml",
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
  format: "midi" | "musicxml",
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
        message: format === "midi" ? "MIDI 导出并独立回读通过" : "MusicXML 导出并独立回读通过",
      },
    },
  };
}

export function applyExportFailure(
  state: WorkbenchRevisionState,
  format: "midi" | "musicxml",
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

function recomputeTotalQ(score: ScoreWire, events: readonly NoteEventWire[]): string {
  let maxQ = parseFraction(score.total_q);
  for (const m of score.measures) {
    const endM = parseFraction(m.end_q);
    if (cmpFraction(endM, maxQ) > 0) maxQ = endM;
  }
  for (const ev of events) {
    const endE = addFraction(parseFraction(ev.onset_q), parseFraction(ev.duration_q));
    if (cmpFraction(endE, maxQ) > 0) maxQ = endE;
  }
  return formatFraction(maxQ);
}

export function applyScoreEdit(
  state: WorkbenchRevisionState,
  eventId: string,
  patch: { midi?: number; onset_q?: string; duration_q?: string }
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
    if (nextMidi !== ev.midi || nextOnsetStr !== ev.onset_q || nextDurStr !== ev.duration_q) {
      changed = true;
    }
    return {
      ...ev,
      midi: nextMidi,
      onset_q: nextOnsetStr,
      duration_q: nextDurStr,
    };
  });

  if (!changed) return state;

  const sortedEvents = [...nextEvents].sort((a, b) => {
    const cmpOnset = cmpFraction(parseFraction(a.onset_q), parseFraction(b.onset_q));
    if (cmpOnset !== 0) return cmpOnset;
    if (a.midi !== b.midi) return a.midi - b.midi;
    return a.id.localeCompare(b.id);
  });

  const nextScore: ScoreWire = {
    ...state.score,
    events: sortedEvents,
    event_count: sortedEvents.length,
    total_q: recomputeTotalQ(state.score, sortedEvents),
  };

  const revisionId = nextRevisionId();
  return {
    revisionId,
    score: nextScore,
    validation: {
      status: "stale",
      revisionId,
      passed: false,
      issues: [],
    },
    readback: {
      midi: { status: "idle", revisionId },
      musicxml: { status: "idle", revisionId },
    },
  };
}

export function applyRollCommittedNotes(
  state: WorkbenchRevisionState,
  rollNotes: ReadonlyArray<{ id: string | number; pitch: number; start: number; length: number }>,
  allowedPitches: readonly number[],
  snapDen = 4
): WorkbenchRevisionState {
  const byId = new Map(rollNotes.map((n) => [String(n.id), n]));
  let anyChanged = false;
  const nextEvents = state.score.events.map((ev) => {
    const edited = byId.get(ev.id);
    if (!edited) return ev;

    const origStart = fractionToNumber(parseFraction(ev.onset_q));
    const origDur = fractionToNumber(parseFraction(ev.duration_q));
    const startChanged = Math.abs(edited.start - origStart) > 1e-4;
    const durChanged = Math.abs(edited.length - origDur) > 1e-4;
    const pitchChanged = Math.round(edited.pitch) !== ev.midi;

    if (!startChanged && !durChanged && !pitchChanged) {
      return ev;
    }
    anyChanged = true;

    const snappedPitch = pitchChanged
      ? allowedPitches.length > 0
        ? nearestAllowedPitch(Math.round(edited.pitch), allowedPitches)
        : Math.round(edited.pitch)
      : ev.midi;

    const nextOnsetStr = startChanged
      ? formatFraction(numberToFraction(Math.max(0, edited.start), snapDen))
      : ev.onset_q;
    const minDur = { n: 1n, d: BigInt(snapDen) };
    const nextDurFrac = durChanged
      ? numberToFraction(Math.max(1 / snapDen, edited.length), snapDen)
      : parseFraction(ev.duration_q);
    const clampedDur = cmpFraction(nextDurFrac, minDur) < 0 ? minDur : nextDurFrac;

    return {
      ...ev,
      midi: snappedPitch,
      onset_q: nextOnsetStr,
      duration_q: formatFraction(clampedDur),
    };
  });

  if (!anyChanged) return state;

  const sortedEvents = [...nextEvents].sort((a, b) => {
    const cmpOnset = cmpFraction(parseFraction(a.onset_q), parseFraction(b.onset_q));
    if (cmpOnset !== 0) return cmpOnset;
    if (a.midi !== b.midi) return a.midi - b.midi;
    return a.id.localeCompare(b.id);
  });

  const nextScore: ScoreWire = {
    ...state.score,
    events: sortedEvents,
    event_count: sortedEvents.length,
    total_q: recomputeTotalQ(state.score, sortedEvents),
  };

  const revisionId = nextRevisionId();
  return {
    revisionId,
    score: nextScore,
    validation: {
      status: "stale",
      revisionId,
      passed: false,
      issues: [],
    },
    readback: {
      midi: { status: "idle", revisionId },
      musicxml: { status: "idle", revisionId },
    },
  };
}

export interface WorkspaceOwnership {
  contextEpoch: number;
  importSeq: number;
  arrangeSeq: number;
  revisionId: string | null;
}

export interface ArrangeOwnershipToken {
  arrangeSeq: number;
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
