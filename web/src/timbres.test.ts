import { describe, expect, it, vi } from "vitest";
import {
  AUDITION_TIMBRES,
  computeEffectiveVoiceVelocity,
  normalizeAuditionTimbre,
  type AuditionTimbre,
} from "./timbres";

vi.mock("tone", () => {
  class MockFilter {
    connect() {
      return this;
    }
    disconnect() {}
    dispose() {}
  }
  class MockGain {
    gain = { setValueAtTime: vi.fn(), rampTo: vi.fn(), value: 1 };
    connect() {
      return this;
    }
    disconnect() {}
    dispose() {}
  }
  class MockPolySynth {
    maxPolyphony = 24;
    calls: Array<{ freq: number; dur: number; time: number; vel: number }> = [];
    released = 0;
    connect() {
      return this;
    }
    triggerAttackRelease(freq: number, dur: number, time: number, vel: number) {
      this.calls.push({ freq, dur, time, vel });
    }
    releaseAll() {
      this.released += 1;
    }
    disconnect() {}
    dispose() {}
  }
  return {
    Filter: MockFilter,
    Gain: MockGain,
    PolySynth: MockPolySynth,
    Synth: function Synth() {},
    FMSynth: function FMSynth() {},
    Frequency: (midi: number) => ({ toFrequency: () => 440 * Math.pow(2, (midi - 69) / 12) }),
  };
});

import { createVoice } from "./timbres";

describe("timbres preset catalog and shared voice factory", () => {
  it("defines the 4 W7B presets and preserves legacy IDs via normalizeAuditionTimbre", () => {
    expect(AUDITION_TIMBRES.map((t) => t.id)).toEqual([
      "music_box",
      "music_box_warm",
      "piano",
      "glockenspiel",
    ]);
    for (const id of ["music_box", "music_box_warm", "piano", "glockenspiel"] as AuditionTimbre[]) {
      expect(normalizeAuditionTimbre(id)).toBe(id);
    }
    expect(normalizeAuditionTimbre("unknown_legacy")).toBe("music_box");
    expect(normalizeAuditionTimbre(null, "piano")).toBe("piano");
  });

  it("scales dynamics cleanly for soft vs loud velocity and balances high vs low registers", () => {
    for (const id of ["music_box", "music_box_warm", "piano", "glockenspiel"] as AuditionTimbre[]) {
      const soft = computeEffectiveVoiceVelocity(72, 24 / 127, id);
      const mid = computeEffectiveVoiceVelocity(72, 84 / 127, id);
      const loud = computeEffectiveVoiceVelocity(72, 127 / 127, id);
      expect(soft).toBeGreaterThan(0);
      expect(soft).toBeLessThan(mid);
      expect(mid).toBeLessThan(loud);
      expect(loud).toBeLessThanOrEqual(1);

      const lowGain = computeEffectiveVoiceVelocity(53, 0.85, id);
      const highGain = computeEffectiveVoiceVelocity(93, 0.85, id);
      expect(highGain).toBeLessThanOrEqual(lowGain);
    }
  });

  it("createVoice triggers, releases and disposes cleanly for every preset", () => {
    const fakeOutput = { connect: () => fakeOutput } as unknown as Parameters<typeof createVoice>[1];
    for (const spec of AUDITION_TIMBRES) {
      const voice = createVoice(spec.id, fakeOutput);
      expect(voice.timbre).toBe(spec.id);
      voice.trigger(72, 0.5, 1.0, 0.75);
      voice.releaseAll();
      voice.dispose();
    }
  });
});
