import * as Tone from "tone";
import {
  fractionToNumber,
  parseFraction,
  quarterToSeconds,
  secondsToQuarter,
  type ScoreWire,
} from "./score";

export type AuditionTimbre = "music_box" | "piano";

export interface AudioSignalStats {
  timbre: AuditionTimbre;
  playing: boolean;
  lastRms: number;
  peakRms: number;
  nonZeroFrames: number;
  scheduledNotes: number;
  contextState: string;
}

export interface PlaybackCallbacks {
  onPositionQuarter: (q: number, sec: number) => void;
  onPlayingChange: (playing: boolean) => void;
  onSignalStats: (stats: AudioSignalStats) => void;
}

interface ScheduledNoteSec {
  time: number;
  midi: number;
  durationSec: number;
  velocity: number;
}

declare global {
  interface Window {
    __musicboxAudioStats?: AudioSignalStats;
  }
}

export class WorkbenchPlayer {
  private timbre: AuditionTimbre = "music_box";
  private synth: Tone.PolySynth<Tone.FMSynth | Tone.Synth> | null = null;
  private gain: Tone.Gain | null = null;
  private analyser: Tone.Analyser | null = null;
  private part: Tone.Part<ScheduledNoteSec> | null = null;
  private stopEventId: number | null = null;
  private rafId: number | null = null;
  private playToken = 0;

  private playing = false;
  private startOffsetSec = 0;
  private currentQuarter = 0;
  private activeScore: ScoreWire | null = null;
  private endTimeSec = 0;
  private scheduledNotes = 0;
  private lastRms = 0;
  private peakRms = 0;
  private nonZeroFrames = 0;
  private meterDecayUntil = 0;

  private callbacks: PlaybackCallbacks;

  constructor(callbacks: PlaybackCallbacks) {
    this.callbacks = callbacks;
    this.publishStats();
  }

  private ensureAudioGraph(): void {
    if (!this.gain) {
      this.gain = new Tone.Gain(0.45);
      this.analyser = new Tone.Analyser("waveform", 256);
      this.gain.connect(this.analyser);
      this.gain.toDestination();
    }
    if (!this.synth) {
      this.synth = this.buildSynth(this.timbre);
      this.synth.connect(this.gain);
    }
  }

  private buildSynth(timbre: AuditionTimbre): Tone.PolySynth<Tone.FMSynth | Tone.Synth> {
    if (timbre === "music_box") {
      // Bright plucked bell/steel-tine envelope (synthesized locally, zero network fetch)
      const poly = new Tone.PolySynth(Tone.FMSynth, {
        harmonicity: 3.5,
        modulationIndex: 4.5,
        oscillator: { type: "sine" },
        modulation: { type: "triangle" },
        envelope: {
          attack: 0.002,
          decay: 0.85,
          sustain: 0.02,
          release: 0.9,
        },
        modulationEnvelope: {
          attack: 0.001,
          decay: 0.14,
          sustain: 0,
          release: 0.12,
        },
      });
      poly.maxPolyphony = 24;
      return poly;
    }
    // Warm upright/felt piano local synth
    const poly = new Tone.PolySynth(Tone.Synth, {
      oscillator: { type: "triangle8" },
      envelope: {
        attack: 0.006,
        decay: 0.55,
        sustain: 0.2,
        release: 0.65,
      },
    });
    poly.maxPolyphony = 24;
    return poly;
  }

  private disposeScheduleOnly(): void {
    const transport = Tone.getTransport();
    transport.stop();
    transport.cancel(0);
    if (this.stopEventId !== null) {
      transport.clear(this.stopEventId);
      this.stopEventId = null;
    }
    if (this.part) {
      this.part.stop(0);
      this.part.dispose();
      this.part = null;
    }
    if (this.synth) {
      this.synth.releaseAll();
    }
  }

  private sampleRms(): number {
    if (!this.analyser) return 0;
    const raw = this.analyser.getValue();
    if (!(raw instanceof Float32Array) || raw.length === 0) return 0;
    let sumSq = 0;
    for (let i = 0; i < raw.length; i += 1) {
      const v = raw[i];
      sumSq += v * v;
    }
    return Math.sqrt(sumSq / raw.length);
  }

  private publishStats(): void {
    const stats: AudioSignalStats = {
      timbre: this.timbre,
      playing: this.playing,
      lastRms: this.lastRms,
      peakRms: this.peakRms,
      nonZeroFrames: this.nonZeroFrames,
      scheduledNotes: this.scheduledNotes,
      contextState: Tone.getContext().state,
    };
    window.__musicboxAudioStats = stats;
    this.callbacks.onSignalStats(stats);
  }

  private ensureMeterLoop(): void {
    if (this.rafId !== null) return;
    const tick = () => {
      const rms = this.sampleRms();
      this.lastRms = rms;
      if (rms > this.peakRms) this.peakRms = rms;
      if (rms > 1e-5) this.nonZeroFrames += 1;

      if (this.playing && this.activeScore) {
        const transport = Tone.getTransport();
        const elapsedSec = this.startOffsetSec + transport.seconds;
        const totalQ = fractionToNumber(parseFraction(this.activeScore.total_q));
        const q = secondsToQuarter(elapsedSec, this.activeScore.tempos, totalQ);
        this.currentQuarter = q;
        this.callbacks.onPositionQuarter(q, elapsedSec);
      }

      this.publishStats();

      if (this.playing || performance.now() < this.meterDecayUntil) {
        this.rafId = window.requestAnimationFrame(tick);
      } else {
        this.rafId = null;
      }
    };
    this.rafId = window.requestAnimationFrame(tick);
  }

  async setTimbre(nextTimbre: AuditionTimbre): Promise<void> {
    if (this.timbre === nextTimbre) return;
    const wasPlaying = this.playing;
    const resumeScore = this.activeScore;
    const resumeQuarter = this.currentQuarter;

    this.playToken += 1;
    this.disposeScheduleOnly();

    if (this.synth) {
      this.synth.dispose();
      this.synth = null;
    }
    this.timbre = nextTimbre;
    this.ensureAudioGraph();
    this.publishStats();

    if (wasPlaying && resumeScore) {
      await this.playScoreFrom(resumeScore, resumeQuarter);
    }
  }

  async previewNote(midi: number, durationSec = 0.35): Promise<void> {
    await Tone.start();
    this.ensureAudioGraph();
    if (!this.synth) return;
    const freq = Tone.Frequency(midi, "midi").toFrequency();
    this.synth.triggerAttackRelease(freq, durationSec, Tone.now(), 0.72);
    this.meterDecayUntil = performance.now() + 900;
    this.ensureMeterLoop();
  }

  async playScoreFrom(score: ScoreWire, startQ: number): Promise<void> {
    const token = ++this.playToken;
    await Tone.start();
    if (token !== this.playToken) return;

    this.ensureAudioGraph();
    this.disposeScheduleOnly();

    this.activeScore = score;
    const totalQ = fractionToNumber(parseFraction(score.total_q));
    const clampedStartQ = Math.max(0, Math.min(totalQ, startQ));
    const offsetSec = quarterToSeconds(clampedStartQ, score.tempos);
    this.startOffsetSec = offsetSec;
    this.currentQuarter = clampedStartQ;

    const noteItems: ScheduledNoteSec[] = [];
    let maxEnd = 0.05;
    for (const ev of score.events) {
      const onsetQ = parseFraction(ev.onset_q);
      const durQ = parseFraction(ev.duration_q);
      const onsetSec = quarterToSeconds(onsetQ, score.tempos);
      const endSec = quarterToSeconds(
        fractionToNumber(onsetQ) + fractionToNumber(durQ),
        score.tempos
      );
      if (endSec <= offsetSec) continue;
      const relTime = Math.max(0, onsetSec - offsetSec);
      const durSec = Math.max(0.08, Math.min(2.2, endSec - Math.max(onsetSec, offsetSec)));
      if (relTime + durSec > maxEnd) maxEnd = relTime + durSec;
      const vel = ev.velocity !== null && ev.velocity !== undefined ? Math.max(0.25, Math.min(1, ev.velocity / 127)) : 0.72;
      noteItems.push({
        time: relTime,
        midi: ev.midi,
        durationSec: durSec,
        velocity: vel,
      });
    }

    const totalEndSec = Math.max(0.1, quarterToSeconds(totalQ, score.tempos) - offsetSec);
    this.endTimeSec = Math.max(maxEnd, totalEndSec) + 0.2;
    this.scheduledNotes = noteItems.length;

    const synth = this.synth;
    if (!synth) return;

    const part = new Tone.Part<ScheduledNoteSec>((time, item) => {
      if (!item) return;
      const freq = Tone.Frequency(item.midi, "midi").toFrequency();
      synth.triggerAttackRelease(freq, item.durationSec, time, item.velocity);
    }, noteItems);
    part.start(0);
    this.part = part;

    const transport = Tone.getTransport();
    this.stopEventId = transport.scheduleOnce(() => {
      if (token !== this.playToken) return;
      this.stop();
    }, this.endTimeSec);

    this.playing = true;
    this.callbacks.onPlayingChange(true);
    transport.seconds = 0;
    transport.start("+0.02");
    this.ensureMeterLoop();
    this.publishStats();
  }

  pause(): void {
    this.playToken += 1;
    if (this.playing && this.activeScore) {
      const elapsedSec = this.startOffsetSec + Tone.getTransport().seconds;
      const totalQ = fractionToNumber(parseFraction(this.activeScore.total_q));
      this.currentQuarter = secondsToQuarter(elapsedSec, this.activeScore.tempos, totalQ);
      this.callbacks.onPositionQuarter(this.currentQuarter, elapsedSec);
    }
    this.playing = false;
    this.disposeScheduleOnly();
    this.meterDecayUntil = performance.now() + 300;
    this.callbacks.onPlayingChange(false);
    this.publishStats();
  }

  stop(): void {
    this.playToken += 1;
    this.playing = false;
    this.disposeScheduleOnly();
    this.startOffsetSec = 0;
    this.currentQuarter = 0;
    this.meterDecayUntil = performance.now() + 300;
    this.callbacks.onPositionQuarter(0, 0);
    this.callbacks.onPlayingChange(false);
    this.publishStats();
  }

  seekQuarter(score: ScoreWire, q: number): void {
    const totalQ = fractionToNumber(parseFraction(score.total_q));
    const clampedQ = Math.max(0, Math.min(totalQ, q));
    this.activeScore = score;
    this.currentQuarter = clampedQ;
    const sec = quarterToSeconds(clampedQ, score.tempos);
    this.callbacks.onPositionQuarter(clampedQ, sec);
    if (this.playing) {
      void this.playScoreFrom(score, clampedQ);
    }
  }

  updateScoreMetadata(score: ScoreWire): void {
    const wasPlaying = this.playing;
    if (wasPlaying) {
      this.pause();
    }
    this.activeScore = score;
  }

  dispose(): void {
    this.playToken += 1;
    this.playing = false;
    this.disposeScheduleOnly();
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.synth?.dispose();
    this.analyser?.dispose();
    this.gain?.dispose();
    this.synth = null;
    this.analyser = null;
    this.gain = null;
  }
}
