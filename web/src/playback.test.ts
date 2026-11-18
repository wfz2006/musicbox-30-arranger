import { describe, expect, it } from "vitest";
import {
  clampVolume,
  collectLoopScheduledEvents,
  computeLoopWindowSec,
  volumeToLinearGain,
  type AuditionTimbre,
} from "./playback";
import { type NoteEventWire, type TempoEventWire } from "./score";

function makeNote(id: string, midi: number, onset_q: string, duration_q = "1/2"): NoteEventWire {
  return {
    id,
    midi,
    onset_q,
    duration_q,
    role: "melody",
    source_refs: [],
    part: "P1",
    voice: "1",
    staff: "1",
  };
}

describe("Audition v2 loop timing and half-open [startQ, endQ) bounds", () => {
  it("maps loop [1q, 3q) on dual-tempo 120->150 BPM score to exact 0.9s window (0.5s + 0.4s)", () => {
    const tempos: TempoEventWire[] = [
      { onset_q: "0", quarter_bpm: "120", source: "score" },
      { onset_q: "2", quarter_bpm: "150", source: "score" },
    ];
    const win = computeLoopWindowSec(1, 3, tempos);
    // [1q..2q) @ 120 BPM = 0.5s; [2q..3q) @ 150 BPM = 0.4s => total 0.9s
    expect(win.startSec).toBeCloseTo(0.5, 6);
    expect(win.endSec).toBeCloseTo(1.4, 6);
    expect(win.durationSec).toBeCloseTo(0.9, 6);
  });

  it("uses half-open [startQ, endQ) and strictly excludes notes starting at endQ", () => {
    const tempos: TempoEventWire[] = [
      { onset_q: "0", quarter_bpm: "120", source: "score" },
      { onset_q: "2", quarter_bpm: "150", source: "score" },
    ];
    const events: NoteEventWire[] = [
      makeNote("before", 72, "0"),
      makeNote("at_start", 74, "1"),
      makeNote("middle", 76, "2"),
      makeNote("at_end", 79, "3"),
      makeNote("after", 81, "7/2"),
    ];

    const scheduled = collectLoopScheduledEvents(events, tempos, 1, 3);
    expect(scheduled.map((s) => s.id)).toEqual(["at_start", "middle"]);
    expect(scheduled[0].offsetSec).toBeCloseTo(0, 6);
    expect(scheduled[1].offsetSec).toBeCloseTo(0.5, 6);
    // Note strictly at endQ=3 is excluded
    expect(scheduled.some((s) => s.id === "at_end")).toBe(false);
  });

  it("clamps volume [0, 1] and accepts all five local audition timbres", () => {
    expect(clampVolume(-0.3)).toBe(0);
    expect(clampVolume(1.7)).toBe(1);
    expect(volumeToLinearGain(0)).toBe(0);
    expect(volumeToLinearGain(1)).toBeCloseTo(0.7, 6);
    const timbres: AuditionTimbre[] = ["music_box", "music_box_warm", "soft_music_box", "piano", "glockenspiel"];
    expect(timbres).toHaveLength(5);
  });
});
