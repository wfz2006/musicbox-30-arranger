import {
  ACCOMP_TRACK_ID, getNormalizedTracksForScore, MELODY_TRACK_ID, normalizeEditorTracks, resolveNoteTrackIdFromNormalized,
} from "./editorTracks";
import { collectLiveMechanismHints } from "./liveMechanismHints";
import {
  addFraction, cmpFraction, formatFraction, fractionToNumber, generateUniqueEventId, parseFraction, sortNoteEvents, subFraction,
  type FractionVal, type MeasureSpanWire, type NoteEventWire, type ProfileWire, type ScoreWire,
} from "./score";

export type PhraseMode = "thin_accompaniment" | "octave_up" | "octave_down" | "match_register" | "custom";

export interface CustomPhraseNoteInput {
  midi: number;
  onset_q?: string;
  measure?: number;
  measure_offset_q?: string;
  duration_q: string;
  velocity?: number;
  track_id?: string;
}

export interface PhraseRequest {
  from_measure: number;
  to_measure: number;
  mode: PhraseMode;
  lock_melody: boolean;
  track_id?: string;
  melody_track_id?: string;
  selected_note_ids?: string[];
  reference_from_measure?: number;
  name?: string;
  notes?: CustomPhraseNoteInput[];
  require_clean?: boolean;
}

export interface PhraseChange {
  noteId: string;
  measure: number;
  onsetQ: string;
  fromMidi: number | null;
  toMidi: number | null;
}

export interface PhraseCandidate {
  name: string;
  baseRevision: string;
  request: PhraseRequest;
  before: ScoreWire;
  after: ScoreWire;
  startQ: number;
  endQ: number;
  changedIds: string[];
  changes: PhraseChange[];
  summary: string;
}

export const PHRASE_MODE_LABELS: Record<PhraseMode, string> = {
  thin_accompaniment: "伴奏减密",
  octave_up: "提高八度",
  octave_down: "降低八度",
  match_register: "沿用首次乐句音区",
  custom: "AI 自由编排",
};

function inSpan(event: NoteEventWire, first: MeasureSpanWire, last = first): boolean {
  const onset = parseFraction(event.onset_q);
  return cmpFraction(onset, parseFraction(first.start_q)) >= 0 && cmpFraction(onset, parseFraction(last.end_q)) < 0;
}

/** Adjacent pairs keep one attack each, preferring the beat; simultaneous chord tones stay together. */
function thinBar(notes: NoteEventWire[], bar: MeasureSpanWire, edits: Map<string, number | null>): void {
  const attacks = new Map<string, NoteEventWire[]>();
  for (const note of notes) {
    const key = formatFraction(parseFraction(note.onset_q));
    const chord = attacks.get(key);
    if (chord) chord.push(note);
    else attacks.set(key, [note]);
  }
  const pulses = [...attacks.values()];
  const onBeat = (chord: NoteEventWire[]) => {
    const offset = subFraction(parseFraction(chord[0].onset_q), parseFraction(bar.start_q));
    return offset.n * BigInt(bar.beat_type) % (offset.d * 4n) === 0n;
  };
  for (let i = 0; i + 1 < pulses.length; i += 2) {
    const keepSecond = i > 0 && !onBeat(pulses[i]) && onBeat(pulses[i + 1]);
    for (const note of pulses[keepSecond ? i : i + 1]) edits.set(note.id, null);
  }
}

function correspondenceKey(note: NoteEventWire, bar: MeasureSpanWire): string {
  const offset = subFraction(parseFraction(note.onset_q), parseFraction(bar.start_q));
  return [formatFraction(offset), formatFraction(parseFraction(note.duration_q)), note.midi % 12].join("|");
}

function matchRegister(
  target: NoteEventWire[], targetBar: MeasureSpanWire, reference: NoteEventWire[],
  referenceBar: MeasureSpanWire, edits: Map<string, number | null>,
): void {
  const message = "两段的节拍、时值或音级不能逐音对应，请缩小选区或保留当前写法。";
  if (reference.length !== target.length || targetBar.beats !== referenceBar.beats ||
      targetBar.beat_type !== referenceBar.beat_type ||
      cmpFraction(parseFraction(targetBar.length_q), parseFraction(referenceBar.length_q)) !== 0) {
    throw new Error(message);
  }
  const pitches = new Map<string, number>();
  for (const note of reference) {
    const key = correspondenceKey(note, referenceBar);
    if (pitches.has(key)) throw new Error("首次乐句有同拍同音级的多个声部，无法确定对应音。");
    pitches.set(key, note.midi);
  }
  for (const note of target) {
    const key = correspondenceKey(note, targetBar);
    const pitch = pitches.get(key);
    if (pitch === undefined) throw new Error(message);
    if (pitch !== note.midi) edits.set(note.id, pitch);
    pitches.delete(key);
  }
}

export function describePhraseChanges(before: ScoreWire, after: ScoreWire): PhraseChange[] {
  const oldNotes = new Map(before.events.map(note => [note.id, note]));
  const newNotes = new Map(after.events.map(note => [note.id, note]));
  const removedOrChanged: PhraseChange[] = before.events.flatMap(note => {
    const other = newNotes.get(note.id);
    if (other?.midi === note.midi) return [];
    return [{
      noteId: note.id, measure: Math.max(1, before.measures.findIndex(bar => inSpan(note, bar)) + 1),
      onsetQ: note.onset_q, fromMidi: note.midi, toMidi: other?.midi ?? null,
    }];
  });
  const added: PhraseChange[] = after.events.flatMap(note => {
    if (oldNotes.has(note.id)) return [];
    return [{
      noteId: note.id, measure: Math.max(1, after.measures.findIndex(bar => inSpan(note, bar)) + 1),
      onsetQ: note.onset_q, fromMidi: null, toMidi: note.midi,
    }];
  });
  return [...removedOrChanged, ...added];
}

export function buildPhraseCandidate(
  score: ScoreWire, profile: ProfileWire, baseRevision: string, request: PhraseRequest,
): PhraseCandidate {
  const { from_measure: from, to_measure: to, mode } = request;
  if (!baseRevision || !Object.hasOwn(PHRASE_MODE_LABELS, mode) || typeof request.lock_melody !== "boolean") {
    throw new Error("乐句操作或修订号无效，请重新读取草稿。");
  }
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || from > to || to > score.measures.length) {
    throw new Error(`请选择第 1 至 ${score.measures.length} 小节内的连续范围。`);
  }
  const bars = score.measures.slice(from - 1, to);
  const first = bars[0], last = bars[bars.length - 1];
  const tracks = getNormalizedTracksForScore(score);
  const trackId = request.track_id ?? (mode === "thin_accompaniment" || mode === "custom" ? ACCOMP_TRACK_ID : MELODY_TRACK_ID);
  if (!tracks.tracks.some(track => track.id === trackId)) throw new Error("请选择现有的目标音轨。");
  const melodyId = request.melody_track_id ?? MELODY_TRACK_ID;
  if (request.melody_track_id && !tracks.tracks.some(track => track.id === melodyId)) throw new Error("旋律轨已改变，请重新选择。");
  if (request.lock_melody && !tracks.tracks.some(track => track.id === melodyId) && !score.events.some(note => note.role === "melody")) {
    throw new Error("请先指定受保护的旋律轨。");
  }
  if (mode === "thin_accompaniment" && trackId === melodyId) throw new Error("伴奏减密请选择伴奏轨。");
  const isMelody = (note: NoteEventWire) =>
    note.role === "melody" || resolveNoteTrackIdFromNormalized(tracks, note) === melodyId;

  if (mode === "custom") {
    if (!Array.isArray(request.notes)) {
      throw new Error("custom 模式必须提供 notes 音符数组。");
    }
    if (request.notes.length > 256) {
      throw new Error("custom 乐句候选单次最多包含 256 个音符。");
    }
    if (request.lock_melody && trackId === melodyId) {
      throw new Error("锁定旋律时不可直接替换旋律轨，请指定伴奏轨或解除 lock_melody。");
    }
    const allowedSet = new Set<number>(profile.pitches ?? []);
    const spanStart = parseFraction(first.start_q);
    const spanEnd = parseFraction(last.end_q);
    const totalEnd = parseFraction(score.total_q);
    const zero: FractionVal = { n: 0n, d: 1n };

    const keptEvents = score.events.filter(note => {
      if (!inSpan(note, first, last)) return true;
      if (resolveNoteTrackIdFromNormalized(tracks, note) !== trackId) return true;
      if (request.lock_melody && isMelody(note)) return true;
      return false;
    });
    const nextEvents: NoteEventWire[] = [...keptEvents];
    const nextNoteTracks = { ...(score.editor_tracks_v1?.note_tracks ?? tracks.note_tracks) };
    let tracksTouched = Boolean(score.editor_tracks_v1);
    const createdIds = new Set<string>();

    for (let idx = 0; idx < request.notes.length; idx += 1) {
      const spec = request.notes[idx];
      if (!Number.isInteger(spec.midi) || spec.midi < 0 || spec.midi > 127 || (allowedSet.size > 0 && !allowedSet.has(spec.midi))) {
        throw new Error(`候选第 ${idx + 1} 个音符 MIDI ${spec.midi} 不在 30 音机芯范围内。`);
      }
      let onsetFrac: FractionVal;
      if (spec.onset_q !== undefined && spec.onset_q !== null && String(spec.onset_q).trim() !== "") {
        onsetFrac = parseFraction(spec.onset_q);
      } else if (Number.isInteger(spec.measure) && (spec.measure as number) >= from && (spec.measure as number) <= to) {
        const bar = score.measures[(spec.measure as number) - 1];
        const rel = spec.measure_offset_q !== undefined ? parseFraction(spec.measure_offset_q) : zero;
        if (cmpFraction(rel, zero) < 0) throw new Error(`候选第 ${idx + 1} 个音符的 measure_offset_q 不能小于 0。`);
        onsetFrac = addFraction(parseFraction(bar.start_q), rel);
      } else {
        throw new Error(`候选第 ${idx + 1} 个音符缺少有效 onset_q 或在选区内的 measure。`);
      }
      const durFrac = parseFraction(spec.duration_q);
      if (cmpFraction(durFrac, zero) <= 0) throw new Error(`候选第 ${idx + 1} 个音符时值必须大于 0。`);
      if (cmpFraction(onsetFrac, spanStart) < 0 || cmpFraction(onsetFrac, spanEnd) >= 0) {
        throw new Error(`候选第 ${idx + 1} 个音符起拍 ${formatFraction(onsetFrac)}q 超出第 ${from}–${to} 小节选区。`);
      }
      if (cmpFraction(addFraction(onsetFrac, durFrac), totalEnd) > 0) {
        throw new Error(`候选第 ${idx + 1} 个音符结束拍超出谱面总长度。`);
      }
      const noteTrack = spec.track_id?.trim() || trackId;
      if (!tracks.tracks.some(t => t.id === noteTrack)) {
        throw new Error(`候选音轨 '${noteTrack}' 不存在。`);
      }
      if (request.lock_melody && noteTrack === melodyId) {
        throw new Error("锁定旋律时不可向旋律轨写入候选音符。");
      }
      const vel = spec.velocity !== undefined ? Math.max(1, Math.min(127, Math.round(spec.velocity))) : 72;
      const newId = generateUniqueEventId(nextEvents, "phr");
      createdIds.add(newId);
      nextEvents.push({
        id: newId,
        midi: spec.midi,
        onset_q: formatFraction(onsetFrac),
        duration_q: formatFraction(durFrac),
        role: noteTrack === ACCOMP_TRACK_ID ? "accompaniment" : "melody",
        source_refs: [],
        part: score.parts[0] || "P1",
        voice: "1",
        staff: "1",
        velocity: vel,
      });
      if (noteTrack !== MELODY_TRACK_ID && noteTrack !== ACCOMP_TRACK_ID) {
        nextNoteTracks[newId] = noteTrack;
        tracksTouched = true;
      }
    }

    const sortedAfter = sortNoteEvents(nextEvents);
    const after: ScoreWire = {
      ...score,
      events: sortedAfter,
      event_count: sortedAfter.length,
      ...(tracksTouched ? { editor_tracks_v1: normalizeEditorTracks({ ...tracks, note_tracks: nextNoteTracks }, sortedAfter) } : {}),
    };
    const requireClean = request.require_clean !== false;
    if (requireClean) {
      const conflict = collectLiveMechanismHints(after, profile).find(issue => issue.event_ids.some(id => createdIds.has(id)));
      if (conflict) throw new Error(`候选与机芯规则冲突：${conflict.message}`);
    }
    const changes = describePhraseChanges(score, after);
    if (changes.length === 0) throw new Error("候选与当前选区完全一致，未产生变化。");
    const range = from === to ? `第 ${from} 小节` : `第 ${from}–${to} 小节`;
    const name = request.name?.trim() || `${range} · ${PHRASE_MODE_LABELS.custom}`;
    const addedCount = changes.filter(c => c.fromMidi === null).length;
    const removedCount = changes.filter(c => c.toMidi === null).length;
    return {
      before: score, after, name, request: { ...request, name }, baseRevision, changes,
      changedIds: changes.map(c => c.noteId),
      summary: `${range}，AI 自由编排（新增 ${addedCount} 音、替换移除 ${removedCount} 音）。`,
      startQ: fractionToNumber(parseFraction(score.measures[Math.max(0, from - 2)].start_q)),
      endQ: fractionToNumber(parseFraction(last.end_q)),
    };
  }

  const route = score.events.filter(note => resolveNoteTrackIdFromNormalized(tracks, note) === trackId);
  let target = sortNoteEvents(route.filter(note => inSpan(note, first, last)));
  if (request.selected_note_ids !== undefined) {
    if (mode !== "octave_up" && mode !== "octave_down") throw new Error("选中音符仅用于八度调整。");
    const ids = new Set(request.selected_note_ids);
    target = target.filter(note => ids.has(note.id));
    if (target.length === 0 || target.length !== ids.size) throw new Error("选中的音符须全部位于目标轨和当前小节范围内。");
  }
  if (!target.length) throw new Error("所选乐句在目标轨上没有音符。");
  const endsOutside = (note: NoteEventWire) =>
    cmpFraction(parseFraction(note.duration_q), subFraction(parseFraction(last.end_q), parseFraction(note.onset_q))) > 0;
  const edits = new Map<string, number | null>();
  if (mode === "thin_accompaniment") {
    const editable = target.filter(note => !(request.lock_melody && isMelody(note)));
    for (const bar of bars) thinBar(editable.filter(note => inSpan(note, bar)), bar, edits);
    for (const note of editable) if (endsOutside(note)) edits.delete(note.id);
  } else if (mode === "match_register") {
    const ref = request.reference_from_measure;
    if (!ref || !Number.isInteger(ref) || ref < 1 || ref + bars.length - 1 >= from) {
      throw new Error("请选择位于当前选区之前、与选区等长的首次乐句。");
    }
    bars.forEach((bar, i) => {
      const refBar = score.measures[ref - 1 + i];
      matchRegister(target.filter(note => inSpan(note, bar)), bar, route.filter(note => inSpan(note, refBar)), refBar, edits);
    });
  } else {
    for (const note of target) edits.set(note.id, note.midi + (mode === "octave_up" ? 12 : -12));
  }
  if (!edits.size) throw new Error(mode === "match_register" ? "两段音区已经一致。" : "这段没有可调整的音符，当前写法已保留。");
  for (const note of target) {
    if (!edits.has(note.id)) continue;
    if (request.lock_melody && isMelody(note)) throw new Error("目标包含锁定的旋律音；调整旋律音区需先解除旋律锁定。");
    if (endsOutside(note)) throw new Error("音符延伸到选区外，请扩大选区。");
  }
  const events = score.events.flatMap(note => {
    const midi = edits.get(note.id);
    if (midi === null) return [];
    return midi === undefined ? [note] : [{ ...note, midi }];
  });
  const after: ScoreWire = { ...score, events, event_count: events.length };
  if (score.editor_tracks_v1 && mode === "thin_accompaniment") {
    const noteTracks = { ...score.editor_tracks_v1.note_tracks };
    for (const id of edits.keys()) delete noteTracks[id];
    after.editor_tracks_v1 = { ...score.editor_tracks_v1, note_tracks: noteTracks };
  }
  if (mode !== "thin_accompaniment") {
    const conflict = collectLiveMechanismHints(after, profile).find(issue => issue.event_ids.some(id => edits.has(id)));
    if (conflict) throw new Error(`候选与机芯规则冲突：${conflict.message}`);
  }
  const changes = describePhraseChanges(score, after);
  const range = from === to ? `第 ${from} 小节` : `第 ${from}–${to} 小节`;
  const name = request.name?.trim() || `${range} · ${PHRASE_MODE_LABELS[mode]}`;
  const action = mode === "thin_accompaniment" ? "减少伴奏音" : "调整八度";
  return {
    before: score, after, name, request: { ...request, name }, baseRevision, changes,
    changedIds: changes.map(change => change.noteId), summary: `${range}，${action} ${changes.length} 个。`,
    startQ: fractionToNumber(parseFraction(score.measures[Math.max(0, from - 2)].start_q)),
    endQ: fractionToNumber(parseFraction(last.end_q)),
  };
}
