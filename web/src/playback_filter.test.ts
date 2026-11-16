import { describe, expect, it } from "vitest";
import { filterScoreEventsForAudition } from "./playback";
import { newScore, type ScoreWire } from "./score";

function makeArrangedWire(): ScoreWire {
  const s = newScore("Arranged");
  s.parts = ["P1", "P2"];
  s.part_names = { P1: "Melody", P2: "Accompaniment" };
  s.events = [
    {
      id: "m1",
      midi: 72,
      onset_q: "0",
      duration_q: "1",
      role: "melody",
      part: "P1",
      voice: "1",
      staff: "1",
      source_refs: [],
    },
    {
      id: "a1",
      midi: 60,
      onset_q: "0",
      duration_q: "1",
      role: "accompaniment",
      part: "P2",
      voice: "1",
      staff: "1",
      source_refs: [],
    },
    {
      id: "a2",
      midi: 64,
      onset_q: "1",
      duration_q: "1",
      role: "accompaniment",
      part: "P2",
      voice: "1",
      staff: "1",
      source_refs: [],
    },
  ];
  s.event_count = 3;
  return s;
}

describe("Audition role and source stream filtering", () => {
  it("isolates melody-only, accompaniment-only, and explicit custom IDs without mutating ScoreWire", () => {
    const score = makeArrangedWire();

    const melOnly = filterScoreEventsForAudition(score, { roleFilter: "melody" });
    expect(melOnly.map((e) => e.id)).toEqual(["m1"]);

    const accOnly = filterScoreEventsForAudition(score, { roleFilter: "accompaniment" });
    expect(accOnly.map((e) => e.id)).toEqual(["a1", "a2"]);

    const customOnly = filterScoreEventsForAudition(score, {
      roleFilter: "all",
      allowedEventIds: new Set(["a2"]),
    });
    expect(customOnly.map((e) => e.id)).toEqual(["a2"]);

    // Original ScoreWire retains all 3 events intact
    expect(score.events.map((e) => e.id)).toEqual(["m1", "a1", "a2"]);
  });
});
