import {
  cmpFraction,
  formatFraction,
  midiToName,
  parseFraction,
  subFraction,
  type FractionVal,
  type IssueWire,
  type NoteEventWire,
  type ProfileWire,
  type ScoreWire,
} from "./score";

function tryParseFraction(raw: string | number): FractionVal | null {
  try {
    return parseFraction(raw);
  } catch {
    return null;
  }
}

/**
 * Fast client-side editing hints against 30-note mechanism constraints.
 * Mirrors backend grouping by (MIDI, exact onset_q) and never replaces authoritative server validation.
 */
export function collectLiveMechanismHints(score: ScoreWire, profile: ProfileWire): IssueWire[] {
  const hints: IssueWire[] = [];
  if (!score.events || score.events.length === 0) {
    return hints;
  }

  const allowedSet = new Set<number>(profile.pitches);
  const minRepeatFrac = tryParseFraction(profile.min_repeat_q || "1") ?? { n: 1n, d: 1n };
  const minBpmFrac: FractionVal = { n: BigInt(Math.round(profile.min_bpm)), d: 1n };
  const maxBpmFrac: FractionVal = { n: BigInt(Math.round(profile.max_bpm)), d: 1n };

  const strikeGroups = new Map<string, { midi: number; onsetFrac: FractionVal; onsetQ: string; events: NoteEventWire[] }>();

  for (const ev of score.events) {
    const pitchLabel = midiToName(ev.midi);
    const onsetFrac = tryParseFraction(ev.onset_q);
    const onsetQ = onsetFrac ? formatFraction(onsetFrac) : ev.onset_q;

    if (!allowedSet.has(ev.midi)) {
      hints.push({
        code: "pitch_not_in_profile",
        message: `${pitchLabel} (MIDI ${ev.midi}) @ ${onsetQ}q 超出 30 音机芯范围，导出将拦截。`,
        event_ids: [ev.id],
        onset_q: onsetQ,
        midi: ev.midi,
        pitch: pitchLabel,
      });
    }

    if (onsetFrac) {
      const key = `${ev.midi}\u0000${onsetQ}`;
      const existing = strikeGroups.get(key);
      if (existing) {
        existing.events.push(ev);
      } else {
        strikeGroups.set(key, {
          midi: ev.midi,
          onsetFrac,
          onsetQ,
          events: [ev],
        });
      }
    }
  }

  for (const tempo of score.tempos) {
    const bpmFrac = tryParseFraction(tempo.quarter_bpm);
    if (bpmFrac && (cmpFraction(bpmFrac, minBpmFrac) < 0 || cmpFraction(bpmFrac, maxBpmFrac) > 0)) {
      hints.push({
        code: "tempo_out_of_range",
        message: `速度 ${tempo.quarter_bpm} BPM 超出机芯支持范围 [${profile.min_bpm}, ${profile.max_bpm}]。`,
        event_ids: [],
        onset_q: tempo.onset_q,
        quarter_bpm: tempo.quarter_bpm,
      });
    }
  }

  const orderedGroups = [...strikeGroups.values()].sort((a, b) => {
    const onsetCmp = cmpFraction(a.onsetFrac, b.onsetFrac);
    if (onsetCmp !== 0) return onsetCmp;
    return a.midi - b.midi;
  });

  const strikesByMidi = new Map<number, typeof orderedGroups>();
  for (const grp of orderedGroups) {
    if (grp.events.length > 1) {
      const pitchLabel = midiToName(grp.midi);
      hints.push({
        code: "duplicate_strike",
        message: `${pitchLabel} @ ${grp.onsetQ}q 同拍重复击音（${grp.events.length} 个音符）。`,
        event_ids: grp.events.map((e) => e.id),
        onset_q: grp.onsetQ,
        midi: grp.midi,
        pitch: pitchLabel,
      });
    }

    const list = strikesByMidi.get(grp.midi) ?? [];
    list.push(grp);
    strikesByMidi.set(grp.midi, list);
  }

  const gapHints: IssueWire[] = [];
  for (const [midiVal, points] of strikesByMidi.entries()) {
    const pitchLabel = midiToName(midiVal);
    for (let i = 1; i < points.length; i += 1) {
      const prev = points[i - 1];
      const curr = points[i];
      const gapFrac = subFraction(curr.onsetFrac, prev.onsetFrac);
      if (cmpFraction(gapFrac, minRepeatFrac) < 0) {
        const gapStr = formatFraction(gapFrac);
        const ids = [...prev.events.map((e) => e.id), ...curr.events.map((e) => e.id)];
        gapHints.push({
          code: "repeat_gap",
          message: `同音 ${pitchLabel} 在 ${prev.onsetQ}q → ${curr.onsetQ}q 间隔 ${gapStr}q (< ${formatFraction(minRepeatFrac)}q)。`,
          event_ids: ids,
          onset_q: curr.onsetQ,
          previous_onset_q: prev.onsetQ,
          gap_q: gapStr,
          midi: midiVal,
          pitch: pitchLabel,
        });
      }
    }
  }

  gapHints.sort((a, b) => {
    const fa = tryParseFraction(a.onset_q ?? "0") ?? { n: 0n, d: 1n };
    const fb = tryParseFraction(b.onset_q ?? "0") ?? { n: 0n, d: 1n };
    const cmp = cmpFraction(fa, fb);
    if (cmp !== 0) return cmp;
    return (a.midi ?? 0) - (b.midi ?? 0);
  });

  return [...hints, ...gapHints];
}
