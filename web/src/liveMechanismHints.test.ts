import { describe, expect, it } from "vitest";
import { collectLiveMechanismHints } from "./liveMechanismHints";
import { newScore, type NoteEventWire, type ProfileWire, type ScoreWire } from "./score";

const PROFILE_30: ProfileWire = {
  id: "musicbox-30-v1",
  pitches: [
    53, 55, 60, 62, 64, 65, 67, 69, 70, 71,
    72, 73, 74, 75, 76, 77, 78, 79, 80, 81,
    82, 83, 84, 85, 86, 87, 88, 89, 91, 93,
  ],
  min_bpm: 100,
  max_bpm: 220,
  min_repeat_q: "1",
};

function ev(id: string, midi: number, onset_q: string, duration_q = "1/4", role = "melody"): NoteEventWire {
  return {
    id,
    midi,
    onset_q,
    duration_q,
    role,
    source_refs: [],
    part: "P1",
    voice: "1",
    staff: "1",
  };
}

function scoreWith(events: NoteEventWire[], bpm = "120"): ScoreWire {
  const base = newScore("live hints test");
  return {
    ...base,
    tempos: [{ onset_q: "0", quarter_bpm: bpm, source: "score" }],
    events,
    event_count: events.length,
  };
}

describe("collectLiveMechanismHints", () => {
  it("reports pitch_not_in_profile, duplicate_strike, and repeat_gap separately with linked event_ids across full score", () => {
    const score = scoreWith([
      ev("e1", 72, "0", "1/4", "melody"),
      ev("e2", 72, "0", "1/4", "accompaniment"), // simultaneous strike -> duplicate_strike
      ev("e3", 72, "3/4", "1/4", "melody"), // 3/4q gap from 0q -> repeat_gap
      ev("e4", 72, "7/4", "1/4", "melody"), // exact 1q gap from 3/4q -> NO repeat_gap
      ev("e5", 92, "2", "1/4", "melody"), // G#6 outside 30-note preset -> pitch_not_in_profile
    ]);

    const hints = collectLiveMechanismHints(score, PROFILE_30);
    const dup = hints.filter((h) => h.code === "duplicate_strike");
    const gap = hints.filter((h) => h.code === "repeat_gap");
    const oor = hints.filter((h) => h.code === "pitch_not_in_profile");

    expect(dup).toHaveLength(1);
    expect(dup[0].onset_q).toBe("0");
    expect(dup[0].midi).toBe(72);
    expect(dup[0].event_ids).toEqual(["e1", "e2"]);

    expect(gap).toHaveLength(1);
    expect(gap[0].onset_q).toBe("3/4");
    expect(gap[0].previous_onset_q).toBe("0");
    expect(gap[0].gap_q).toBe("3/4");
    expect(gap[0].event_ids).toEqual(["e1", "e2", "e3"]);

    expect(oor).toHaveLength(1);
    expect(oor[0].midi).toBe(92);
    expect(oor[0].event_ids).toEqual(["e5"]);
  });

  it("treats exact 1q fractional gap as valid while flagging sub-1q across all parts, and checks tempo bounds", () => {
    const valid = scoreWith([
      ev("a", 74, "1/3"),
      ev("b", 74, "4/3"),
    ]);
    expect(collectLiveMechanismHints(valid, PROFILE_30)).toEqual([]);

    const slow = scoreWith([ev("a", 74, "0")], "99");
    const hints = collectLiveMechanismHints(slow, PROFILE_30);
    expect(hints.some((h) => h.code === "tempo_out_of_range")).toBe(true);
  });
});
