import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildAuditionMix } from "./editorTracks";
import { type ScoreWire } from "./score";
import { type AuditionTimbre } from "./timbres";

const mockState = {
  voicesCreated: [] as Array<{ timbre: string; disposed: boolean; released: number; triggers: Array<{ midi: number; at: number }> }>,
  gainsCreated: [] as Array<{ initial: number; ramps: number[] }>,
  drawSchedules: [] as Array<{ time: number; fn: () => void }>,
  partStarts: 0,
  transportStarts: 0,
  transportStops: 0,
};

vi.mock("tone", () => {
  const transport = {
    seconds: 0,
    loop: false,
    loopStart: 0,
    loopEnd: 0,
    bpm: { value: 120 },
    start: vi.fn(() => {
      mockState.transportStarts += 1;
    }),
    stop: vi.fn(() => {
      mockState.transportStops += 1;
    }),
    cancel: vi.fn(),
    clear: vi.fn(),
    scheduleOnce: vi.fn(() => 1),
  };

  class MockGain {
    gain: { setValueAtTime: ReturnType<typeof vi.fn>; rampTo: ReturnType<typeof vi.fn> };
    constructor(options: { gain?: number } = {}) {
      const init = options.gain ?? 1;
      const rec = { initial: init, ramps: [init] };
      mockState.gainsCreated.push(rec);
      this.gain = {
        setValueAtTime: vi.fn((v: number) => rec.ramps.push(v)),
        rampTo: vi.fn((v: number) => rec.ramps.push(v)),
      };
    }
    connect() {
      return this;
    }
    disconnect() {}
    dispose() {}
  }
  class MockLimiter {
    connect() {
      return this;
    }
    toDestination() {
      return this;
    }
    disconnect() {}
    dispose() {}
  }
  class MockPanner extends MockLimiter {
    pan = { rampTo: vi.fn() };
  }
  class MockAnalyser {
    connect() {
      return this;
    }
    toDestination() {
      return this;
    }
    getValue() {
      return new Float32Array(16);
    }
    disconnect() {}
    dispose() {}
  }
  class MockFilter {
    connect() {
      return this;
    }
    disconnect() {}
    dispose() {}
  }
  class MockPolySynth {
    maxPolyphony = 24;
    voiceRec = { timbre: "unknown", disposed: false, released: 0, triggers: [] as Array<{ midi: number; at: number }> };
    connect() {
      return this;
    }
    triggerAttackRelease() {}
    releaseAll() {}
    disconnect() {}
    dispose() {}
  }
  class MockPart {
    cb: (time: number, val: { id: string; midi: number; dur: number; vel: number; role: string }) => void;
    items: Array<{ time: number; id: string; midi: number; dur: number; vel: number; role: string }>;
    constructor(
      cb: (time: number, val: { id: string; midi: number; dur: number; vel: number; role: string }) => void,
      items: Array<{ time: number; id: string; midi: number; dur: number; vel: number; role: string }>
    ) {
      this.cb = cb;
      this.items = items;
    }
    start() {
      mockState.partStarts += 1;
      latestParts.push(this);
    }
    stop() {}
    dispose() {}
  }
  const latestParts: MockPart[] = [];
  (globalThis as Record<string, unknown>).__mockToneParts = latestParts;

  return {
    start: vi.fn(async () => {}),
    getContext: vi.fn(() => ({ state: "running", rawContext: { state: "running" }, resume: vi.fn(async () => {}) })),
    getTransport: vi.fn(() => transport),
    getDraw: vi.fn(() => ({
      schedule: (fn: () => void, time: number) => {
        mockState.drawSchedules.push({ fn, time });
      },
    })),
    Gain: MockGain,
    Limiter: MockLimiter,
    Panner: MockPanner,
    Analyser: MockAnalyser,
    Filter: MockFilter,
    PolySynth: MockPolySynth,
    Synth: function Synth() {},
    FMSynth: function FMSynth() {},
    Part: MockPart,
    Frequency: vi.fn((midi: number) => ({ toFrequency: () => midi * 10 })),
    now: vi.fn(() => 0),
  };
});

vi.mock("./timbres", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./timbres")>();
  return {
    ...actual,
    createVoice: vi.fn((timbre: AuditionTimbre, _output: unknown) => {
      const rec = { timbre, disposed: false, released: 0, triggers: [] as Array<{ midi: number; at: number }> };
      mockState.voicesCreated.push(rec);
      return {
        timbre,
        trigger(midi: number, _dur: number, at: number) {
          rec.triggers.push({ midi, at });
        },
        releaseAll() {
          rec.released += 1;
        },
        dispose() {
          rec.disposed = true;
        },
      };
    }),
  };
});

import { WorkbenchPlayer } from "./playback";

function makeTwoTrackScore(): ScoreWire {
  return {
    schema_version: 1,
    source_sha256: null,
    parts: ["P1"],
    part_names: { P1: "P1" },
    total_q: "4",
    measure_count: 1,
    event_count: 2,
    measures: [
      { measure_index: 0, measure: "1", start_q: "0", end_q: "4", length_q: "4", nominal_q: "4", beats: 4, beat_type: 4, implicit: false },
    ],
    tempos: [{ onset_q: "0", quarter_bpm: "120", source: "score" }],
    events: [
      { id: "n_mel", midi: 72, onset_q: "0", duration_q: "1/2", role: "melody", source_refs: [], part: "P1", voice: "1", staff: "1" },
      { id: "n_acc", midi: 60, onset_q: "1", duration_q: "1/2", role: "accompaniment", source_refs: [], part: "P1", voice: "2", staff: "2" },
    ],
    warnings: [],
    unsupported_issues: [],
    metadata: {},
    editor_tracks_v1: {
      tracks: [
        { id: "melody", name: "旋律", timbre: "music_box", volume: 1, mute: false, solo: false },
        { id: "accompaniment", name: "伴奏", timbre: "piano", volume: 0.7, mute: false, solo: false },
      ],
      note_tracks: { n_mel: "melody", n_acc: "accompaniment" },
    },
  };
}

describe("WorkbenchPlayer multi-track live mix without transport restart", () => {
  beforeEach(() => {
    mockState.voicesCreated = [];
    mockState.gainsCreated = [];
    mockState.partStarts = 0;
    mockState.transportStarts = 0;
    mockState.transportStops = 0;
    ((globalThis as Record<string, unknown>).__mockToneParts as unknown[]).length = 0;
    vi.stubGlobal("window", {
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
    });
  });

  it("changes one track timbre & volume/mute live without recreating Tone.Part or stopping other track", async () => {
    const score = makeTwoTrackScore();
    const player = new WorkbenchPlayer({
      onPlayingChange: () => {},
      onPositionQuarter: () => {},
      onSignalStats: () => {},
    });

    await player.setTrackMix(buildAuditionMix(score, "music_box"));
    await player.playScoreFrom(score, 0);
    expect(mockState.transportStarts).toBe(1);
    expect(mockState.partStarts).toBe(1);

    const melVoice1 = mockState.voicesCreated.find((v) => v.timbre === "music_box")!;
    const accVoice1 = mockState.voicesCreated.find((v) => v.timbre === "piano")!;
    expect(melVoice1).toBeTruthy();
    expect(accVoice1).toBeTruthy();

    // Update ONLY melody timbre -> music_box_warm, accompaniment volume -> 0.4 while playing!
    const nextScore: ScoreWire = {
      ...score,
      editor_tracks_v1: {
        ...score.editor_tracks_v1!,
        tracks: [
          { id: "melody", name: "旋律", timbre: "music_box_warm", volume: 1, mute: false, solo: false },
          { id: "accompaniment", name: "伴奏", timbre: "piano", volume: 0.4, mute: false, solo: false },
        ],
      },
    };
    await player.setTrackMix(buildAuditionMix(nextScore, "music_box"));

    // Must NOT restart Tone.Transport or recreate Tone.Part!
    expect(mockState.transportStarts).toBe(1);
    expect(mockState.partStarts).toBe(1);
    expect(melVoice1.disposed).toBe(true);
    expect(accVoice1.disposed).toBe(false);

    const warmVoice = mockState.voicesCreated.find((v) => v.timbre === "music_box_warm")!;
    const parts = (globalThis as Record<string, unknown>).__mockToneParts as Array<{
      cb: (t: number, v: { id: string; midi: number; dur: number; vel: number; role: string }) => void;
      items: Array<{ id: string; midi: number; dur: number; vel: number; role: string }>;
    }>;
    const part = parts[0];
    part.cb(1.0, part.items[0]);
    part.cb(1.5, part.items[1]);
    expect(warmVoice.triggers.map((x) => x.midi)).toEqual([72]);
    expect(accVoice1.triggers.map((x) => x.midi)).toEqual([60]);

    // previewNote respects track mute
    const mutedScore: ScoreWire = {
      ...nextScore,
      editor_tracks_v1: {
        ...nextScore.editor_tracks_v1!,
        tracks: [
          { id: "melody", name: "旋律", timbre: "music_box_warm", volume: 1, mute: true, solo: false },
          { id: "accompaniment", name: "伴奏", timbre: "piano", volume: 0.4, mute: false, solo: false },
        ],
      },
    };
    await player.setTrackMix(buildAuditionMix(mutedScore, "music_box"));
    const prevWarmLen = warmVoice.triggers.length;
    await player.previewNote(74, 100, "melody");
    expect(warmVoice.triggers.length).toBe(prevWarmLen);

    // Live track volume preview + rollback leaves transport/part running & restores committed gain cleanly
    let latestStats: Record<string, unknown> | undefined;
    const player2 = new WorkbenchPlayer({
      onPlayingChange: () => {},
      onPositionQuarter: () => {},
      onSignalStats: (s) => {
        latestStats = s as unknown as Record<string, unknown>;
      },
    });
    const prevTransportStarts = mockState.transportStarts;
    const prevPartStarts = mockState.partStarts;
    const gainsOffset = mockState.gainsCreated.length;
    await player2.setTrackMix(buildAuditionMix(score, "music_box"), "melody");
    await player2.playScoreFrom(score, 0);
    expect(mockState.transportStarts).toBe(prevTransportStarts + 1);
    expect(mockState.partStarts).toBe(prevPartStarts + 1);

    const p2Gains = mockState.gainsCreated.slice(gainsOffset);
    const melodyGainRec = p2Gains.find((g) => g.initial === 1 && g.ramps.length > 1)!;
    const accompGainRec = p2Gains.find((g) => g.initial === 0.7)!;
    const accRampsBefore = accompGainRec.ramps.length;

    player2.previewTrackVolume("melody", 0.2);
    expect(melodyGainRec.ramps[melodyGainRec.ramps.length - 1]).toBe(0.2);
    expect(accompGainRec.ramps.length).toBe(accRampsBefore);
    expect((latestStats?.trackGains as Record<string, number>)?.melody).toBe(0.2);
    expect(mockState.transportStarts).toBe(prevTransportStarts + 1);
    expect(mockState.partStarts).toBe(prevPartStarts + 1);

    player2.clearTrackVolumePreview("melody");
    expect(melodyGainRec.ramps[melodyGainRec.ramps.length - 1]).toBe(1);
    expect(accompGainRec.ramps.length).toBe(accRampsBefore);
    expect((latestStats?.trackGains as Record<string, number>)?.melody).toBe(1);
    player2.previewTrackMix("melody", { gainDb: -6, pan: -1 });
    expect(melodyGainRec.ramps.at(-1)).toBeCloseTo(0.501187, 6);
    player2.clearTrackMixPreview("melody");
    expect(melodyGainRec.ramps.at(-1)).toBe(1);
    expect(mockState.transportStarts).toBe(prevTransportStarts + 1);
    expect(mockState.partStarts).toBe(prevPartStarts + 1);
    player2.dispose();

    // Fallback to null frees track channels cleanly
    await player.setTrackMix(null);
    expect(warmVoice.disposed).toBe(true);
    expect(accVoice1.disposed).toBe(true);
    player.dispose();
  });

  it("schedules visual note hits via Tone.getDraw().schedule filtered by generation and mix audibility", async () => {
    mockState.drawSchedules.length = 0;
    const parts = (globalThis as Record<string, unknown>).__mockToneParts as Array<{
      cb: (t: number, v: { id: string; midi: number; dur: number; vel: number; role: string }) => void;
      items: Array<{ id: string; midi: number; dur: number; vel: number; role: string }>;
    }>;
    parts.length = 0;

    const hits: Array<{ id: string; midi: number; trackId: string; generation: number }> = [];
    const player = new WorkbenchPlayer({
      onPlayingChange: () => {},
      onPositionQuarter: () => {},
      onSignalStats: () => {},
      onNoteHit: (h) => hits.push(h),
    });

    const base = makeTwoTrackScore();
    const chordScore: ScoreWire = {
      ...base,
      event_count: 3,
      events: [
        ...base.events,
        {
          id: "mel_2",
          midi: 76,
          onset_q: "0",
          duration_q: "1",
          role: "melody",
          source_refs: [],
          part: "P1",
          voice: "1",
          staff: "1",
        },
      ],
      editor_tracks_v1: {
        tracks: [
          { id: "melody", name: "旋律", timbre: "soft_music_box", volume: 1, mute: false, solo: false },
          { id: "accompaniment", name: "伴奏", timbre: "music_box", volume: 1, mute: true, solo: false },
        ],
        note_tracks: {
          n_mel: "melody",
          mel_2: "melody",
          n_acc: "accompaniment",
        },
      },
    };

    await player.setTrackMix(buildAuditionMix(chordScore, "soft_music_box"), "melody");
    await player.playScoreFrom(chordScore, 0);
    const part = parts[parts.length - 1];
    // Fire simultaneous melody chord + muted accompaniment note at time=2.5
    for (const item of part.items) {
      part.cb(2.5, item);
    }

    // Muted accompaniment must NOT schedule draw hit; both chord melody notes DO at time=2.5
    expect(mockState.drawSchedules.map((d) => d.time)).toEqual([2.5, 2.5]);
    for (const d of mockState.drawSchedules) d.fn();
    expect(hits.map((h) => h.id)).toEqual(["n_mel", "mel_2"]);

    // Stale generation draw callback fired after stop must be ignored cleanly
    mockState.drawSchedules.length = 0;
    hits.length = 0;
    part.cb(3.0, part.items[0]);
    expect(mockState.drawSchedules).toHaveLength(1);
    player.stop();
    mockState.drawSchedules[0].fn();
    expect(hits).toHaveLength(0);
    player.dispose();
  });
});
