import * as Tone from "tone";

export type AuditionTimbre = "music_box" | "music_box_warm" | "soft_music_box" | "piano" | "glockenspiel";

export interface TimbrePresetInfo {
  id: AuditionTimbre;
  label: string;
  description: string;
}

export const SOFT_MUSIC_BOX_ENVELOPE = {
  mainAttackSec: 0.013,
  modulationIndex: 3.4,
  afterResonanceAttackLowSec: 0.028,
  afterResonanceAttackHighSec: 0.019,
  afterResonanceDecayLowSec: 7.1,
  afterResonanceDecayHighSec: 4.9,
  afterResonanceHoldLowSec: 4.2,
  afterResonanceHoldHighSec: 3.1,
  afterResonanceReleaseLowSec: 0.28,
  afterResonanceReleaseHighSec: 0.25,
  lowRegisterCutoffMidi: 67,
} as const;

export const AUDITION_TIMBRES: readonly TimbrePresetInfo[] = [
  {
    id: "music_box",
    label: "清亮八音盒",
    description: "短拨齿清晰起音、高频泛音干脆收敛，和弦与快速重复分明（默认）",
  },
  {
    id: "music_box_warm",
    label: "柔和八音盒",
    description: "略圆润拨齿起音与木质箱体共鸣，适合长时间试听",
  },
  {
    id: "soft_music_box",
    label: "柔起音八音盒",
    description: "13ms柔起音拨齿、轻闷击与低音28ms/中高音19ms余振，兼顾清晰与久听余韵",
  },
  {
    id: "piano",
    label: "钢琴",
    description: "全音域均衡琴声对照，适于对比原谱与和声",
  },
  {
    id: "glockenspiel",
    label: "钟琴",
    description: "明亮金属敲击音色，已平整高音区尖刺与响度",
  },
] as const;

const TIMBRE_ID_SET = new Set<string>(AUDITION_TIMBRES.map((t) => t.id));

export function normalizeAuditionTimbre(
  raw: unknown,
  fallback: AuditionTimbre = "music_box"
): AuditionTimbre {
  if (typeof raw === "string" && TIMBRE_ID_SET.has(raw)) {
    return raw as AuditionTimbre;
  }
  return fallback;
}

export interface AuditionVoice {
  readonly timbre: AuditionTimbre;
  trigger(midi: number, durationSec: number, at: number, velocity: number): void;
  releaseAll(): void;
  dispose(): void;
}

/**
 * Computes effective linear gain factor in (0, 1] combining expressive MIDI velocity
 * scaling and per-timbre register balance (warming F3..G4 tines and taming C6..A6 peaks).
 */
export function computeEffectiveVoiceVelocity(
  midi: number,
  rawVelocity: number,
  timbre: AuditionTimbre
): number {
  const safeVel = Number.isFinite(rawVelocity) ? Math.max(0.05, Math.min(1, rawVelocity)) : 0.75;
  const velCurveExp =
    timbre === "piano"
      ? 1.45
      : timbre === "music_box"
        ? 1.35
        : timbre === "soft_music_box"
          ? 1.32
          : timbre === "music_box_warm"
            ? 1.3
            : 1.25;
  const shapedVel = Math.pow(safeVel, velCurveExp);

  // Subtle register loudness trim across F3 (53) .. A6 (93)
  let registerFactor = 1.0;
  if (timbre === "soft_music_box") {
    if (midi <= 67) {
      registerFactor = 0.98;
    } else if (midi >= 80) {
      registerFactor = Math.max(0.76, 1.0 - (midi - 79) * 0.017);
    }
  } else if (timbre === "music_box" || timbre === "music_box_warm") {
    if (midi <= 67) {
      registerFactor = 1.06;
    } else if (midi >= 80) {
      registerFactor = Math.max(0.72, 1.0 - (midi - 79) * 0.02);
    }
  } else if (timbre === "glockenspiel") {
    if (midi <= 67) {
      registerFactor = 1.0;
    } else if (midi >= 78) {
      registerFactor = Math.max(0.68, 1.0 - (midi - 77) * 0.021);
    }
  } else {
    // piano balanced across range
    if (midi >= 84) {
      registerFactor = Math.max(0.78, 1.0 - (midi - 83) * 0.018);
    }
  }

  return Math.max(0.04, Math.min(1, shapedVel * registerFactor));
}

function clampDurationForTimbre(timbre: AuditionTimbre, rawSec: number): number {
  const safeSec = Number.isFinite(rawSec) ? Math.max(0.06, rawSec) : 0.3;
  if (timbre === "soft_music_box") {
    return Math.min(Math.max(safeSec, 0.16), 0.85);
  }
  if (timbre === "music_box") {
    return Math.min(Math.max(safeSec, 0.12), 0.58);
  }
  if (timbre === "music_box_warm") {
    return Math.min(Math.max(safeSec, 0.14), 0.68);
  }
  if (timbre === "glockenspiel") {
    return Math.min(Math.max(safeSec, 0.12), 0.46);
  }
  return Math.max(safeSec, 0.08);
}

export function auditionVoiceEndSec(timbre: AuditionTimbre, midi: number, durationSec: number): number {
  const gate = clampDurationForTimbre(timbre, durationSec);
  switch (timbre) {
    case "soft_music_box": {
      const low = midi <= SOFT_MUSIC_BOX_ENVELOPE.lowRegisterCutoffMidi;
      const hold = low ? SOFT_MUSIC_BOX_ENVELOPE.afterResonanceHoldLowSec : SOFT_MUSIC_BOX_ENVELOPE.afterResonanceHoldHighSec;
      const release = low ? SOFT_MUSIC_BOX_ENVELOPE.afterResonanceReleaseLowSec : SOFT_MUSIC_BOX_ENVELOPE.afterResonanceReleaseHighSec;
      return Math.max(gate, hold) + release;
    }
    case "music_box": return gate + 0.30;
    case "music_box_warm": return gate + 0.44;
    case "glockenspiel": return gate + 0.54;
    case "piano": return gate + 0.68;
  }
}

function safeDisconnectDispose(node: { disconnect?: () => void; dispose?: () => void } | null | undefined): void {
  if (!node) return;
  try {
    node.disconnect?.();
    node.dispose?.();
  } catch {
    // Ignore teardown errors during rapid switches
  }
}

/**
 * Shared local Tone.js voice factory used identically by both timeline playback
 * and keyboard/note preview, and reproducible in WebAudio offline captures.
 */
export function createVoice(timbre: AuditionTimbre, output: Tone.ToneAudioNode): AuditionVoice {
  const normalized = normalizeAuditionTimbre(timbre);
  const context = output.context;
  const gain = (value: number) => new Tone.Gain({ gain: value, context });
  const filter = (frequency: number, type: BiquadFilterType) => new Tone.Filter({ frequency, type, context });
  const fm = (options: ConstructorParameters<typeof Tone.FMSynth>[0]) =>
    new Tone.PolySynth({ voice: Tone.FMSynth, options, context, maxPolyphony: 24 });
  const ownedNodes: Array<{ disconnect?: () => void; dispose?: () => void }> = [];

  let synth: Tone.PolySynth;

  const extraSynths: Tone.PolySynth[] = [];
  let resLowSynth: Tone.PolySynth | null = null;
  let resHighSynth: Tone.PolySynth | null = null;

  if (normalized === "soft_music_box") {
    const voiceGain = gain(0.62).connect(output);
    const bodyPeak = new Tone.Filter({
      context,
      type: "peaking",
      frequency: 260,
      Q: 0.65,
      gain: 1.8,
    }).connect(voiceGain);
    const softLp = filter(4200, "lowpass").connect(bodyPeak);
    const thumpHp = filter(85, "highpass").connect(softLp);
    const mainGain = gain(0.74).connect(thumpHp);
    synth = fm({
      harmonicity: 3.5,
      modulationIndex: SOFT_MUSIC_BOX_ENVELOPE.modulationIndex,
      oscillator: { type: "sine" },
      modulation: { type: "sine" },
      envelope: {
        attack: SOFT_MUSIC_BOX_ENVELOPE.mainAttackSec,
        decay: 0.92,
        sustain: 0.0,
        release: 0.24,
      },
      modulationEnvelope: {
        attack: 0.008,
        decay: 0.048,
        sustain: 0.0,
        release: 0.03,
      },
    }).connect(mainGain);
    const resLp = filter(1850, "lowpass").connect(thumpHp);
    const resGain = gain(0.44).connect(resLp);
    resLowSynth = new Tone.PolySynth({ voice: Tone.Synth, context, options: {
      oscillator: { type: "sine" },
      envelope: {
        attack: SOFT_MUSIC_BOX_ENVELOPE.afterResonanceAttackLowSec,
        decay: SOFT_MUSIC_BOX_ENVELOPE.afterResonanceDecayLowSec,
        sustain: 0.0,
        release: SOFT_MUSIC_BOX_ENVELOPE.afterResonanceReleaseLowSec,
      },
    } }).connect(resGain);

    resHighSynth = new Tone.PolySynth({ voice: Tone.Synth, context, options: {
      oscillator: { type: "sine" },
      envelope: {
        attack: SOFT_MUSIC_BOX_ENVELOPE.afterResonanceAttackHighSec,
        decay: SOFT_MUSIC_BOX_ENVELOPE.afterResonanceDecayHighSec,
        sustain: 0.0,
        release: SOFT_MUSIC_BOX_ENVELOPE.afterResonanceReleaseHighSec,
      },
    } }).connect(resGain);

    extraSynths.push(resLowSynth, resHighSynth);
    ownedNodes.push(
      synth,
      resLowSynth,
      resHighSynth,
      resGain,
      resLp,
      mainGain,
      thumpHp,
      softLp,
      bodyPeak,
      voiceGain
    );
  } else if (normalized === "music_box_warm") {
    const voiceGain = gain(0.78).connect(output);
    const bodyPeak = new Tone.Filter({
      context,
      type: "peaking",
      frequency: 520,
      Q: 0.85,
      gain: 2.8,
    }).connect(voiceGain);
    const warmLp = filter(1650, "lowpass").connect(bodyPeak);
    const subHp = filter(90, "highpass").connect(warmLp);
    synth = fm({
      harmonicity: 2.0,
      modulationIndex: 1.5,
      oscillator: { type: "sine" },
      modulation: { type: "sine" },
      envelope: { attack: 0.009, decay: 0.90, sustain: 0.0, release: 0.44 },
      modulationEnvelope: { attack: 0.004, decay: 0.045, sustain: 0.0, release: 0.03 },
    }).connect(subHp);
    ownedNodes.push(synth, subHp, warmLp, bodyPeak, voiceGain);
  } else if (normalized === "piano") {
    const voiceGain = gain(0.92).connect(output);
    const warmBody = new Tone.Filter({
      context,
      type: "peaking",
      frequency: 440,
      Q: 0.8,
      gain: 1.8,
    }).connect(voiceGain);
    const damperLp = filter(2600, "lowpass").connect(warmBody);
    const rumbleHp = filter(75, "highpass").connect(damperLp);
    synth = fm({
      harmonicity: 1.0,
      modulationIndex: 1.5,
      oscillator: { type: "triangle" },
      modulation: { type: "sine" },
      envelope: { attack: 0.005, decay: 0.65, sustain: 0.24, release: 0.68 },
      modulationEnvelope: { attack: 0.002, decay: 0.14, sustain: 0.04, release: 0.2 },
    }).connect(rumbleHp);
    ownedNodes.push(synth, rumbleHp, damperLp, warmBody, voiceGain);
  } else if (normalized === "glockenspiel") {
    const voiceGain = gain(1.12).connect(output);
    const trebleLp = filter(6200, "lowpass").connect(voiceGain);
    const bodyHp = filter(260, "highpass").connect(trebleLp);
    synth = fm({
      harmonicity: 5.2,
      modulationIndex: 7.2,
      oscillator: { type: "sine" },
      modulation: { type: "sine" },
      envelope: { attack: 0.001, decay: 0.56, sustain: 0.03, release: 0.54 },
      modulationEnvelope: { attack: 0.001, decay: 0.055, sustain: 0.0, release: 0.04 },
    }).connect(bodyHp);
    ownedNodes.push(synth, bodyHp, trebleLp, voiceGain);
  } else {
    // music_box (bright default): sharp short comb pluck + decaying metallic bite + air cap
    const voiceGain = gain(1.06).connect(output);
    const tinePeak = new Tone.Filter({
      context,
      type: "peaking",
      frequency: 2800,
      Q: 1.0,
      gain: 3.8,
    }).connect(voiceGain);
    const airLp = filter(7200, "lowpass").connect(tinePeak);
    const subHp = filter(120, "highpass").connect(airLp);
    synth = fm({
      harmonicity: 3.5,
      modulationIndex: 7.5,
      oscillator: { type: "sine" },
      modulation: { type: "triangle" },
      envelope: { attack: 0.0012, decay: 0.80, sustain: 0.0, release: 0.30 },
      modulationEnvelope: { attack: 0.001, decay: 0.055, sustain: 0.015, release: 0.03 },
    }).connect(subHp);
    ownedNodes.push(synth, subHp, airLp, tinePeak, voiceGain);
  }

  return {
    timbre: normalized,
    trigger(midi: number, durationSec: number, at: number, velocity: number) {
      const freq = Tone.Frequency(midi, "midi").toFrequency();
      const effDur = clampDurationForTimbre(normalized, durationSec);
      const effVel = computeEffectiveVoiceVelocity(midi, velocity, normalized);
      if (resLowSynth && resHighSynth) {
        // Music-box tines ring freely through natural decay instead of choking on short written note gates;
        // explicit stop/pause/timbre-switch still cuts promptly via releaseAll() with short release.
        const mainGate = Math.max(effDur, 0.72);
        synth.triggerAttackRelease(freq, mainGate, at, effVel);
        if (midi <= SOFT_MUSIC_BOX_ENVELOPE.lowRegisterCutoffMidi) {
          const lowGate = Math.max(effDur, SOFT_MUSIC_BOX_ENVELOPE.afterResonanceHoldLowSec);
          resLowSynth.triggerAttackRelease(freq, lowGate, at, effVel);
        } else {
          const highGate = Math.max(effDur, SOFT_MUSIC_BOX_ENVELOPE.afterResonanceHoldHighSec);
          resHighSynth.triggerAttackRelease(freq, highGate, at, effVel);
        }
        return;
      }
      synth.triggerAttackRelease(freq, effDur, at, effVel);
    },
    releaseAll() {
      try {
        synth.releaseAll();
      } catch {
        // Ignore release errors when context is closing
      }
      for (const extra of extraSynths) {
        try {
          extra.releaseAll();
        } catch {
          // Ignore release errors when context is closing
        }
      }
    },
    dispose() {
      this.releaseAll();
      for (const node of ownedNodes) {
        safeDisconnectDispose(node);
      }
    },
  };
}
