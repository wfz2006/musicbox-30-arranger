import {
  addFraction,
  cmpFraction,
  ensureScoreCoversEnd,
  formatFraction,
  maxEventsEndQ,
  parseFraction,
  snapFraction,
  sortNoteEvents,
  subFraction,
  type FractionVal,
  type NoteEventWire,
  type ScoreWire,
} from "./score";

export type QuantizeDecisionCode =
  | "zero_duration_extended_to_min_grid"
  | "exceeded_source_tail"
  | "merged_same_pitch_onset";

export interface QuantizedEventChangeRow {
  id: string;
  midi: number;
  pitchName: string;
  part: string;
  origOnsetQ: string;
  qOnsetQ: string;
  origEndQ: string;
  qEndQ: string;
  origDurationQ: string;
  qDurationQ: string;
  changed: boolean;
  decisionCodes: QuantizeDecisionCode[];
  decisionMessages: string[];
}

export interface QuantizationPreview {
  gridDen: number;
  gridLabel: string;
  totalEvents: number;
  changedCount: number;
  decisionCount: number;
  offGridBeforeCount: number;
  rows: QuantizedEventChangeRow[];
  quantizedScore: ScoreWire;
}

const NOTE_NAMES = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "G#", "A", "Bb", "B"];

function midiLabel(midi: number): string {
  const pc = ((midi % 12) + 12) % 12;
  const oct = Math.floor(midi / 12) - 1;
  return `${NOTE_NAMES[pc]}${oct}`;
}

export function isOnRationalGrid(f: FractionVal, gridDen: number): boolean {
  const den = BigInt(Math.max(1, Math.round(gridDen)));
  return den % f.d === 0n;
}

export function countOffGridEvents(score: ScoreWire, gridDen = 4): number {
  let count = 0;
  for (const ev of score.events) {
    const onset = parseFraction(ev.onset_q);
    const dur = parseFraction(ev.duration_q);
    const end = addFraction(onset, dur);
    if (!isOnRationalGrid(onset, gridDen) || !isOnRationalGrid(end, gridDen)) {
      count += 1;
    }
  }
  return count;
}

/**
 * Preview explicit 1/gridDen (default 1/4q) quantization on a copy of ScoreWire.
 * Original `score` is never mutated; zero-collapsed notes expand to 1 grid unit and tail overflows
 * extend whole trailing measures matching the existing meter so zero notes are ever dropped.
 */
export function previewMidiQuantization(score: ScoreWire, gridDen = 4): QuantizationPreview {
  const den = Math.max(1, Math.round(gridDen));
  const minGridUnit: FractionVal = { n: 1n, d: BigInt(den) };
  const zero: FractionVal = { n: 0n, d: 1n };
  const origTotalQ = parseFraction(score.total_q);
  const offGridBeforeCount = countOffGridEvents(score, den);

  interface WorkingItem {
    ev: NoteEventWire;
    qOnset: FractionVal;
    qEnd: FractionVal;
    qOnsetStr: string;
    row: QuantizedEventChangeRow;
  }

  const working: WorkingItem[] = [];
  for (const ev of score.events) {
    const origOnset = parseFraction(ev.onset_q);
    const origDur = parseFraction(ev.duration_q);
    const origEnd = addFraction(origOnset, origDur);

    let qOnset = snapFraction(origOnset, den);
    if (cmpFraction(qOnset, zero) < 0) qOnset = zero;
    let qEnd = snapFraction(origEnd, den);

    const decisionCodes: QuantizeDecisionCode[] = [];
    const decisionMessages: string[] = [];

    if (cmpFraction(qEnd, qOnset) <= 0) {
      qEnd = addFraction(qOnset, minGridUnit);
      decisionCodes.push("zero_duration_extended_to_min_grid");
      decisionMessages.push(`起止落在同一 1/${den}q 网格，已向后延至 1/${den}q（保留音符）`);
    }

    if (cmpFraction(qEnd, origTotalQ) > 0) {
      decisionCodes.push("exceeded_source_tail");
      decisionMessages.push(`量化结束 ${formatFraction(qEnd)}q 超出原谱尾 ${formatFraction(origTotalQ)}q，将补足完整结尾小节（保留音符）`);
    }

    const qDur = subFraction(qEnd, qOnset);
    const qOnsetStr = formatFraction(qOnset);
    const qEndStr = formatFraction(qEnd);
    const qDurStr = formatFraction(qDur);
    const origOnsetStr = formatFraction(origOnset);
    const origEndStr = formatFraction(origEnd);
    const changed = qOnsetStr !== origOnsetStr || qEndStr !== origEndStr || decisionCodes.length > 0;

    working.push({
      ev,
      qOnset,
      qEnd,
      qOnsetStr,
      row: {
        id: ev.id,
        midi: ev.midi,
        pitchName: midiLabel(ev.midi),
        part: ev.part,
        origOnsetQ: origOnsetStr,
        qOnsetQ: qOnsetStr,
        origEndQ: origEndStr,
        qEndQ: qEndStr,
        origDurationQ: formatFraction(origDur),
        qDurationQ: qDurStr,
        changed,
        decisionCodes,
        decisionMessages,
      },
    });
  }

  // Merge exact (part, midi, qOnset) collisions conservatively while keeping all source_refs.
  const grouped = new Map<string, WorkingItem[]>();
  for (const item of working) {
    const key = `${item.ev.part}::${item.ev.midi}::${item.qOnsetStr}`;
    const list = grouped.get(key);
    if (list) {
      list.push(item);
    } else {
      grouped.set(key, [item]);
    }
  }

  const nextEvents: NoteEventWire[] = [];
  for (const grp of grouped.values()) {
    if (grp.length > 1) {
      for (const item of grp) {
        if (!item.row.decisionCodes.includes("merged_same_pitch_onset")) {
          item.row.decisionCodes.push("merged_same_pitch_onset");
          item.row.decisionMessages.push("量化后与同声部同音同拍重合，已合并保留全部原始来源");
          item.row.changed = true;
        }
      }
    }
    const primary = grp[0];
    let maxEnd = grp[0].qEnd;
    const mergedRefs = [];
    for (const item of grp) {
      if (cmpFraction(item.qEnd, maxEnd) > 0) {
        maxEnd = item.qEnd;
      }
      if (item.ev.source_refs) {
        mergedRefs.push(...item.ev.source_refs.map((r) => ({ ...r })));
      }
    }
    const finalDur = subFraction(maxEnd, primary.qOnset);
    nextEvents.push({
      ...primary.ev,
      onset_q: primary.qOnsetStr,
      duration_q: formatFraction(finalDur),
      source_refs: mergedRefs,
    });
  }

  const rows = working.map((w) => w.row).filter((r) => r.changed);
  const decisionCount = rows.filter((r) => r.decisionCodes.length > 0).length;
  const sortedEvents = sortNoteEvents(nextEvents);
  const baseCopy: ScoreWire = {
    ...score,
    measures: score.measures.map((m) => ({ ...m })),
    tempos: score.tempos.map((t) => ({ ...t })),
    events: sortedEvents,
    event_count: sortedEvents.length,
    warnings: [...(score.warnings ?? [])],
    unsupported_issues: [...(score.unsupported_issues ?? [])],
    metadata: {
      ...(score.metadata ?? {}),
      quantized_from_raw: true,
      quantization_grid: `1/${den}`,
      quantization_summary: {
        grid_den: den,
        total_events: score.events.length,
        changed_count: rows.length,
        decision_count: decisionCount,
        merged_count: score.events.length - sortedEvents.length,
      },
    },
  };

  const endQ = maxEventsEndQ(sortedEvents);
  const quantizedScore = ensureScoreCoversEnd(
    baseCopy,
    cmpFraction(endQ, origTotalQ) > 0 ? endQ : origTotalQ
  );

  return {
    gridDen: den,
    gridLabel: `1/${den}q`,
    totalEvents: score.events.length,
    changedCount: rows.length,
    decisionCount,
    offGridBeforeCount,
    rows,
    quantizedScore,
  };
}
