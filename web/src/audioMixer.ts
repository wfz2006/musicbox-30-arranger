import * as Tone from "tone";
import {
  dbToGain, normalizeTrackGainDb, normalizeTrackPan, resolveFallbackTrackIdForRole,
  type AuditionMix, type AuditionMixTrack, type MixerChannelSettings,
} from "./editorTracks";
import { createVoice, type AuditionTimbre } from "./timbres";

export interface TrackMeter {
  inputPeak: number;
  outputPeak: number;
}

export interface MixerMeterSnapshot {
  trackMeters: Record<string, TrackMeter>;
  /** Maximum absolute sample immediately before the master limiter. */
  masterPeak: number;
  masterClipped: boolean;
}

const ANALYSIS_SIZE = 1024;

export function clampVolume(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0.75;
}

export function volumeToLinearGain(volume: number): number {
  return clampVolume(volume) * 0.7;
}

export function effectiveTrackGain(track: AuditionMixTrack, volume = track.volume, gainDb = track.gainDb): number {
  return track.audible ? clampVolume(volume) * dbToGain(normalizeTrackGainDb(gainDb)) : 0;
}

export function resolveAuditionTrackId(mix: AuditionMix | null, item: { id: string; role: string }): string {
  const fallback = resolveFallbackTrackIdForRole(item.role);
  return mix && Object.hasOwn(mix.eventToTrack, item.id) ? mix.eventToTrack[item.id] : fallback;
}

function makeMeter(context: Tone.BaseContext, channels = 2, size = ANALYSIS_SIZE): Tone.Analyser {
  return new Tone.Analyser({ context, type: "waveform", size, channels });
}

function readPeak(analyser: Tone.Analyser | null): number {
  if (!analyser) return 0;
  const channels = analyser.getValue();
  let peak = 0;
  for (const channel of Array.isArray(channels) ? channels : [channels]) {
    for (const sample of channel) peak = Math.max(peak, Math.abs(sample));
  }
  return peak;
}

export function createAuditionBus(context: Tone.BaseContext, volume: number, withMeters: boolean) {
  const gain = new Tone.Gain({ context, gain: volumeToLinearGain(volume) });
  const limiter = new Tone.Limiter({ context, threshold: -1.5 });
  // Cover the 30 Hz sampling interval so short overloads remain observable.
  const inputMeter = withMeters ? makeMeter(context, 2, 2048) : null;
  const outputMeter = withMeters ? makeMeter(context) : null;
  if (inputMeter) {
    gain.connect(inputMeter);
    inputMeter.connect(limiter);
  } else {
    gain.connect(limiter);
  }
  if (outputMeter) {
    limiter.connect(outputMeter);
    outputMeter.toDestination();
  } else {
    limiter.toDestination();
  }
  return {
    gain,
    outputMeter,
    readPeak: () => readPeak(inputMeter),
    dispose() {
      gain.dispose();
      limiter.dispose();
      inputMeter?.dispose();
      outputMeter?.dispose();
    },
  };
}

export function createAuditionChannel(track: AuditionMixTrack, destination: Tone.Gain, withMeters: boolean) {
  const context = destination.context;
  const input = new Tone.Gain({ context, gain: 1 });
  const fader = new Tone.Gain({ context, gain: effectiveTrackGain(track) });
  // A mono voice feeds the panner. Compensate for equal-power center attenuation
  // so the legacy centered sound still arrives at the same level per ear.
  const panner = new Tone.Panner({ context, channelCount: 1, pan: normalizeTrackPan(track.pan) });
  const centerCompensation = new Tone.Gain({ context, gain: Math.SQRT2 });
  const beforeFader = withMeters ? makeMeter(context, 1) : null;
  const afterPan = withMeters ? makeMeter(context) : null;
  if (beforeFader) {
    input.connect(beforeFader);
    beforeFader.connect(fader);
  } else {
    input.connect(fader);
  }
  fader.connect(panner);
  panner.connect(centerCompensation);
  if (afterPan) {
    centerCompensation.connect(afterPan);
    afterPan.connect(destination);
  } else {
    centerCompensation.connect(destination);
  }
  let voice = createVoice(track.resolvedTimbre, input);
  return {
    get voice() { return voice; },
    changeVoice(timbre: AuditionTimbre) {
      if (voice.timbre === timbre) return;
      voice.dispose();
      voice = createVoice(timbre, input);
    },
    setMix(next: AuditionMixTrack, volume?: number, override?: MixerChannelSettings) {
      fader.gain.rampTo(effectiveTrackGain(next, volume, override?.gainDb ?? next.gainDb), 0.025);
      panner.pan.rampTo(normalizeTrackPan(override?.pan ?? next.pan), 0.025);
    },
    readMeters(): TrackMeter {
      return { inputPeak: readPeak(beforeFader), outputPeak: readPeak(afterPan) };
    },
    dispose() {
      voice.dispose();
      input.dispose();
      fader.dispose();
      panner.dispose();
      centerCompensation.dispose();
      beforeFader?.dispose();
      afterPan?.dispose();
    },
  };
}
