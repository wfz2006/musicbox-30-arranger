import { describe, expect, it } from "vitest";
import {
  mapLoopRangeToTarget,
  mapLoopRangeToSource,
  mapSourcePosition,
  mapTargetToSourcePosition,
} from "./compare";
import { quarterToSeconds, type TempoEventWire } from "./score";

describe("W3-B exact A/B compare mapping & tempo timeline clocks", () => {
  it("maps exact source and target quarter positions reversibly across rational time_scale", () => {
    expect(mapSourcePosition("8", "2")).toBe("16");
    expect(mapTargetToSourcePosition("16", "2")).toBe("8");

    expect(mapSourcePosition("3/2", "1/2")).toBe("3/4");
    expect(mapTargetToSourcePosition("3/4", "1/2")).toBe("3/2");

    expect(mapSourcePosition("-5", "2")).toBe("0");
    expect(() => mapSourcePosition("4", "0")).toThrow();
  });

  it("aligns seconds at mapped section anchor and uses each version's own tempo map past tempo change (W3-B acceptance case)", () => {
    const sourceTempos: TempoEventWire[] = [
      { onset_q: "0", quarter_bpm: "100", source: "score" },
      { onset_q: "8", quarter_bpm: "105", source: "score" },
    ];
    const targetTempos: TempoEventWire[] = [
      { onset_q: "0", quarter_bpm: "200", source: "score" },
      { onset_q: "16", quarter_bpm: "210", source: "score" },
    ];

    const sourceAnchorQ = "8";
    const targetStartQ = mapSourcePosition(sourceAnchorQ, "2");
    expect(targetStartQ).toBe("16");

    // Both sides start at exactly 4.8 seconds at the switch boundary (8q*60/100 === 16q*60/200 === 4.8s)
    expect(quarterToSeconds(sourceAnchorQ, sourceTempos)).toBeCloseTo(4.8, 9);
    expect(quarterToSeconds(targetStartQ, targetTempos)).toBeCloseTo(4.8, 9);

    // Past the anchor, source walks 105 BPM while target walks 210 BPM so equal mapped progress stays synchronized!
    const sourceNextQ = "10"; // +2 beats in source -> +2*60/105 s = 4.8 + 1.142857...s
    const targetNextQ = mapSourcePosition(sourceNextQ, "2"); // 20q (+4 beats @ 210 BPM -> +4*60/210 s)
    expect(targetNextQ).toBe("20");
    expect(quarterToSeconds(sourceNextQ, sourceTempos)).toBeCloseTo(4.8 + 120 / 105, 9);
    expect(quarterToSeconds(targetNextQ, targetTempos)).toBeCloseTo(4.8 + 240 / 210, 9);

    // Loop interval endpoints map reversibly too
    const tgtLoop = mapLoopRangeToTarget("4", "8", "2");
    expect(tgtLoop).toEqual({ startQ: "8", endQ: "16" });
    expect(mapLoopRangeToSource(tgtLoop.startQ, tgtLoop.endQ, "2")).toEqual({
      startQ: "4",
      endQ: "8",
    });
  });
});
