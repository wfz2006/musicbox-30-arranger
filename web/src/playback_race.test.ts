import { beforeEach, describe, expect, it, vi } from "vitest";
import { type ScoreWire } from "./score";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const mockState = {
  toneStartQueue: [] as Array<ReturnType<typeof deferred<void>>>,
  resumeQueue: [] as Array<ReturnType<typeof deferred<void>>>,
  contextState: "suspended" as "suspended" | "running",
  transportStartCalls: 0,
  transportStopCalls: 0,
  partStartCalls: 0,
  releasedCount: 0,
  limiterCreated: 0,
  rampCalls: [] as Array<{ target: number; dur: number }>,
  triggeredNotes: [] as Array<{ freq: number; dur: number; time: number; vel: number }>,
  triggeredFreqs: [] as number[],
  transportSeconds: 0,
  transportLoop: false,
  transportLoopStart: 0,
  transportLoopEnd: 0,
  transportBpmValue: 120,
};

vi.mock("tone", () => {
  const transport = {
    get seconds() {
      return mockState.transportSeconds;
    },
    set seconds(val: number) {
      mockState.transportSeconds = val;
    },
    get loop() {
      return mockState.transportLoop;
    },
    set loop(val: boolean) {
      mockState.transportLoop = val;
    },
    get loopStart() {
      return mockState.transportLoopStart;
    },
    set loopStart(val: number) {
      mockState.transportLoopStart = val;
    },
    get loopEnd() {
      return mockState.transportLoopEnd;
    },
    set loopEnd(val: number) {
      mockState.transportLoopEnd = val;
    },
    bpm: {
      get value() {
        return mockState.transportBpmValue;
      },
      set value(val: number) {
        mockState.transportBpmValue = val;
      },
    },
    start: vi.fn(() => {
      mockState.transportStartCalls += 1;
    }),
    stop: vi.fn(() => {
      mockState.transportStopCalls += 1;
    }),
    cancel: vi.fn(),
    clear: vi.fn(),
    scheduleOnce: vi.fn(() => 1),
  };

  class MockGain {
    gain = {
      setValueAtTime: vi.fn((target: number) => {
        mockState.rampCalls.push({ target, dur: 0 });
      }),
      rampTo: vi.fn((target: number, dur: number) => {
        mockState.rampCalls.push({ target, dur });
      }),
    };
    connect() {
      return this;
    }
    disconnect() {}
    dispose() {}
  }

  class MockLimiter {
    constructor() {
      mockState.limiterCreated += 1;
    }
    connect() {
      return this;
    }
    disconnect() {}
    dispose() {}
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
    connect() {
      return this;
    }
    releaseAll() {
      mockState.releasedCount += 1;
    }
    triggerAttackRelease(freq: number, dur: number, time: number, vel: number) {
      mockState.triggeredFreqs.push(freq);
      mockState.triggeredNotes.push({ freq, dur, time, vel });
    }
    disconnect() {}
    dispose() {}
  }

  class MockPart {
    loop = false;
    loopStart = 0;
    loopEnd = 0;
    start() {
      mockState.partStartCalls += 1;
    }
    stop() {}
    dispose() {}
  }

  return {
    start: vi.fn(() => {
      const next = mockState.toneStartQueue.shift();
      return next ? next.promise : Promise.resolve();
    }),
    getContext: vi.fn(() => ({
      get state() {
        return mockState.contextState;
      },
      rawContext: {
        get state() {
          return mockState.contextState;
        },
      },
      lookAhead: 0.05,
      resume: vi.fn(() => {
        const next = mockState.resumeQueue.shift();
        if (next) {
          return next.promise.then(() => {
            mockState.contextState = "running";
          });
        }
        mockState.contextState = "running";
        return Promise.resolve();
      }),
    })),
    getTransport: vi.fn(() => transport),
    Gain: MockGain,
    Limiter: MockLimiter,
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

import { WorkbenchPlayer } from "./playback";

function makeScore(id: string, noteCount = 4): ScoreWire {
  const events = Array.from({ length: noteCount }, (_, idx) => ({
    id: `${id}_n${idx}`,
    midi: 72 + idx,
    pitch: "C5",
    onset_q: String(idx),
    duration_q: "1/2",
    role: "melody",
    source_refs: [],
    part: "P1",
    voice: "1",
    staff: "1",
  }));
  return {
    schema_version: 1,
    source_sha256: null,
    parts: ["P1"],
    part_names: { P1: "P1" },
    total_q: "4",
    measure_count: 1,
    event_count: noteCount,
    measures: [
      {
        measure_index: 0,
        measure: "1",
        start_q: "0",
        end_q: "4",
        length_q: "4",
        nominal_q: "4",
        beats: 4,
        beat_type: 4,
        implicit: false,
      },
    ],
    tempos: [{ onset_q: "0", quarter_bpm: "120", source: "score" }],
    events,
    warnings: [],
    unsupported_issues: [],
    metadata: { title: id },
  };
}

describe("WorkbenchPlayer pending ensureAudioReady cancellation", () => {
  beforeEach(() => {
    mockState.toneStartQueue = [];
    mockState.resumeQueue = [];
    mockState.contextState = "suspended";
    mockState.transportStartCalls = 0;
    mockState.transportStopCalls = 0;
    mockState.partStartCalls = 0;
    mockState.releasedCount = 0;
    mockState.limiterCreated = 0;
    mockState.rampCalls = [];
    mockState.triggeredNotes = [];
    mockState.triggeredFreqs = [];
    mockState.transportSeconds = 0;
    const winStub = {
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
    };
    (globalThis as unknown as { window?: unknown }).window = winStub;
  });

  it("cancels pending playScoreFrom when stop() is clicked before resume() settles", async () => {
    const gate = deferred<void>();
    mockState.resumeQueue.push(gate);
    const playingChanges: boolean[] = [];

    const player = new WorkbenchPlayer({
      onPlayingChange: (v) => playingChanges.push(v),
      onPositionQuarter: () => {},
      onSignalStats: () => {},
    });

    const playPromise = player.playScoreFrom(makeScore("A", 6), 0);
    await Promise.resolve();
    player.stop();

    gate.resolve();
    await playPromise;

    expect(mockState.transportStartCalls).toBe(0);
    expect(mockState.partStartCalls).toBe(0);
    expect(player.getStats().playing).toBe(false);
    expect(player.getStats().scheduledNotes).toBe(0);
    expect(playingChanges.every((v) => v === false)).toBe(true);
    player.dispose();
  });

  it("cancels pending playScoreFrom when pause() is clicked while Tone.start() is pending", async () => {
    const startGate = deferred<void>();
    mockState.toneStartQueue.push(startGate);
    const playingChanges: boolean[] = [];

    const player = new WorkbenchPlayer({
      onPlayingChange: (v) => playingChanges.push(v),
      onPositionQuarter: () => {},
      onSignalStats: () => {},
    });

    const playPromise = player.playScoreFrom(makeScore("A", 5), 0);
    await Promise.resolve();
    player.pause();

    startGate.resolve();
    await playPromise;

    expect(mockState.transportStartCalls).toBe(0);
    expect(mockState.partStartCalls).toBe(0);
    expect(player.getStats().playing).toBe(false);
    expect(playingChanges.every((v) => v === false)).toBe(true);
    player.dispose();
  });

  it("ignores superseded older playScoreFrom after newer playScoreFrom starts", async () => {
    const gateA = deferred<void>();
    const gateB = deferred<void>();
    mockState.resumeQueue.push(gateA, gateB);

    const player = new WorkbenchPlayer({
      onPlayingChange: () => {},
      onPositionQuarter: () => {},
      onSignalStats: () => {},
    });

    const pA = player.playScoreFrom(makeScore("OldScore", 7), 0);
    await Promise.resolve();
    const pB = player.playScoreFrom(makeScore("NewScore", 2), 0);
    await Promise.resolve();

    // Release B first, so NewScore starts cleanly
    gateB.resolve();
    await pB;
    expect(player.getStats().playing).toBe(true);
    expect(player.getStats().scheduledNotes).toBe(2);

    // Late resolution of OldScore's resume must NOT overwrite NewScore or restart transport
    gateA.resolve();
    await pA;
    expect(mockState.transportStartCalls).toBe(1);
    expect(mockState.partStartCalls).toBe(1);
    expect(player.getStats().playing).toBe(true);
    expect(player.getStats().scheduledNotes).toBe(2);
    player.dispose();
  });

  it("rapid audition role switches cancel pending schedules and schedule only the final role", async () => {
    const gateMel = deferred<void>();
    const gateAcc = deferred<void>();
    mockState.resumeQueue.push(gateMel, gateAcc);

    const mixedScore = makeScore("Mixed", 3);
    mixedScore.events[0].role = "melody";
    mixedScore.events[1].role = "accompaniment";
    mixedScore.events[2].role = "accompaniment";

    const player = new WorkbenchPlayer({
      onPlayingChange: () => {},
      onPositionQuarter: () => {},
      onSignalStats: () => {},
    });

    await player.setAuditionFilter("melody");
    const pFirst = player.playScoreFrom(mixedScore, 0);
    await Promise.resolve();
    const pSecond = player.setAuditionFilter("accompaniment");
    await Promise.resolve();

    gateMel.resolve();
    await pFirst;
    expect(mockState.transportStartCalls).toBe(0);

    gateAcc.resolve();
    await pSecond;
    expect(mockState.transportStartCalls).toBe(1);
    expect(player.getStats().scheduledRoles).toEqual(["accompaniment"]);
    expect(player.getStats().scheduledEventIds).toEqual(["Mixed_n1", "Mixed_n2"]);
    player.dispose();
  });

  it("wires bus limiter, smooth volume ramp, shared key preview, and stops cleanly during rapid timbre switch", async () => {
    mockState.contextState = "running";
    const player = new WorkbenchPlayer({
      onPlayingChange: () => {},
      onPositionQuarter: () => {},
      onSignalStats: () => {},
    });

    await player.previewNote(72, 48);
    expect(mockState.limiterCreated).toBe(1);
    expect(mockState.triggeredNotes).toHaveLength(1);

    player.setVolume(0.5);
    expect(mockState.rampCalls.some((c) => c.dur > 0 && Math.abs(c.target - 0.35) < 1e-4)).toBe(true);

    const score = makeScore("TimbreResume", 4);
    await player.playScoreFrom(score, 1.5);
    expect(player.getStats().playing).toBe(true);

    // Switch to music_box_warm during playback -> releases old voice & resumes at current position,
    // then immediately stop() while ensureAudioReady/start is pending -> must NOT restart playback!
    const lateGate = deferred<void>();
    mockState.resumeQueue.push(lateGate);
    mockState.contextState = "suspended";
    const switchPromise = player.setTimbre("music_box_warm");
    await Promise.resolve();
    player.stop();
    lateGate.resolve();
    await switchPromise;

    expect(player.getStats().playing).toBe(false);
    expect(player.getStats().timbre).toBe("music_box_warm");
    expect(mockState.releasedCount).toBeGreaterThanOrEqual(2);
    player.dispose();
  });

  it("rapid timbre switch while stopped never restarts music", async () => {
    const player = new WorkbenchPlayer({
      onPlayingChange: () => {},
      onPositionQuarter: () => {},
      onSignalStats: () => {},
    });

    await player.setTimbre("music_box_warm");
    await player.setTimbre("piano");
    await player.setTimbre("glockenspiel");

    expect(mockState.transportStartCalls).toBe(0);
    expect(mockState.partStartCalls).toBe(0);
    expect(player.getStats().playing).toBe(false);
    player.dispose();
  });

  it("cancels pending previewNote when stop() runs before audio context resumes", async () => {
    const startGate = deferred<void>();
    mockState.toneStartQueue.push(startGate);
    const player = new WorkbenchPlayer({
      onPlayingChange: () => {},
      onPositionQuarter: () => {},
      onSignalStats: () => {},
    });

    const p = player.previewNote(72, 100);
    await Promise.resolve();
    player.stop();
    startGate.resolve();
    await p;

    expect(mockState.triggeredNotes).toHaveLength(0);
    player.dispose();
  });
});
