import { describe, expect, it, vi } from "vitest";
import {
  AUDITION_TIMBRES,
  computeEffectiveVoiceVelocity,
  normalizeAuditionTimbre,
  SOFT_MUSIC_BOX_ENVELOPE,
  type AuditionTimbre,
} from "./timbres";

const mockToneCalls = {
  polyConfigs: [] as Array<{ ctorName: string; options: Record<string, unknown>; triggers: Array<{ freq: number; dur: number; time: number; vel: number }>; released: number; disposed: number }>,
};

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
    rec: (typeof mockToneCalls.polyConfigs)[number];
    constructor(config?: { voice?: { name?: string }; options?: Record<string, unknown> }) {
      this.rec = {
        ctorName: config?.voice?.name ?? "Unknown",
        options: config?.options ?? {},
        triggers: [],
        released: 0,
        disposed: 0,
      };
      mockToneCalls.polyConfigs.push(this.rec);
    }
    connect() {
      return this;
    }
    triggerAttackRelease(freq: number, dur: number, time: number, vel: number) {
      this.calls.push({ freq, dur, time, vel });
      this.rec.triggers.push({ freq, dur, time, vel });
    }
    releaseAll() {
      this.released += 1;
      this.rec.released += 1;
    }
    disconnect() {}
    dispose() {
      this.rec.disposed += 1;
    }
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
  it("defines all 5 presets including soft_music_box and preserves legacy IDs via normalizeAuditionTimbre", () => {
    expect(AUDITION_TIMBRES.map((t) => t.id)).toEqual([
      "music_box",
      "music_box_warm",
      "soft_music_box",
      "piano",
      "glockenspiel",
    ]);
    for (const id of ["music_box", "music_box_warm", "soft_music_box", "piano", "glockenspiel"] as AuditionTimbre[]) {
      expect(normalizeAuditionTimbre(id)).toBe(id);
    }
    expect(normalizeAuditionTimbre("unknown_legacy")).toBe("music_box");
    expect(normalizeAuditionTimbre(null, "piano")).toBe("piano");
  });

  it("scales dynamics cleanly for soft vs loud velocity and balances high vs low registers", () => {
    for (const id of ["music_box", "music_box_warm", "soft_music_box", "piano", "glockenspiel"] as AuditionTimbre[]) {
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

  it("createVoice builds dual-layer soft_music_box with 13ms main attack, 3.4 FM index, and 28ms/19ms after-resonance", () => {
    mockToneCalls.polyConfigs.length = 0;
    expect(SOFT_MUSIC_BOX_ENVELOPE.mainAttackSec).toBeCloseTo(0.013, 6);
    expect(SOFT_MUSIC_BOX_ENVELOPE.modulationIndex).toBeCloseTo(3.4, 6);
    expect(SOFT_MUSIC_BOX_ENVELOPE.afterResonanceAttackLowSec).toBeCloseTo(0.028, 6);
    expect(SOFT_MUSIC_BOX_ENVELOPE.afterResonanceAttackHighSec).toBeCloseTo(0.019, 6);

    const fakeOutput = { connect: () => fakeOutput } as unknown as Parameters<typeof createVoice>[1];
    const softVoice = createVoice("soft_music_box", fakeOutput);
    expect(mockToneCalls.polyConfigs).toHaveLength(3);
    const [mainCfg, lowResCfg, highResCfg] = mockToneCalls.polyConfigs;
    expect(mainCfg.options.modulationIndex).toBeCloseTo(3.4, 6);
    expect((mainCfg.options.envelope as { attack: number }).attack).toBeCloseTo(0.013, 6);
    expect((lowResCfg.options.envelope as { attack: number }).attack).toBeCloseTo(0.028, 6);
    expect((highResCfg.options.envelope as { attack: number }).attack).toBeCloseTo(0.019, 6);

    // Trigger simultaneous low bass note (G3=55) and mid/high melody note (D5=74)
    softVoice.trigger(55, 0.25, 1.0, 0.8);
    softVoice.trigger(74, 0.25, 1.0, 0.8);
    expect(mainCfg.triggers).toHaveLength(2);
    expect(lowResCfg.triggers).toHaveLength(1);
    expect(highResCfg.triggers).toHaveLength(1);
    // Natural tine ring holds long enough for tail decay without choking on short 1/8 note gates,
    // while explicit release remains short for clean stop/pause/timbre-switch cutoff.
    expect(lowResCfg.triggers[0].dur).toBeGreaterThanOrEqual(SOFT_MUSIC_BOX_ENVELOPE.afterResonanceHoldLowSec);
    expect(highResCfg.triggers[0].dur).toBeGreaterThanOrEqual(SOFT_MUSIC_BOX_ENVELOPE.afterResonanceHoldHighSec);
    expect((lowResCfg.options.envelope as { release: number }).release).toBeLessThanOrEqual(0.4);
    expect((highResCfg.options.envelope as { release: number }).release).toBeLessThanOrEqual(0.4);

    softVoice.releaseAll();
    expect(mainCfg.released).toBe(1);
    expect(lowResCfg.released).toBe(1);
    expect(highResCfg.released).toBe(1);

    softVoice.dispose();
    expect(mainCfg.disposed).toBe(1);
    expect(lowResCfg.disposed).toBe(1);
    expect(highResCfg.disposed).toBe(1);

    for (const spec of AUDITION_TIMBRES) {
      const voice = createVoice(spec.id, fakeOutput);
      expect(voice.timbre).toBe(spec.id);
      voice.trigger(72, 0.5, 1.0, 0.75);
      voice.releaseAll();
      voice.dispose();
    }
  });
});
