import * as Tone from "tone";
import {
  fractionToNumber,
  parseFraction,
  quarterToSeconds,
  secondsToQuarter,
  type NoteEventWire,
  type ScoreWire,
  type TempoEventWire,
} from "./score";

export type AuditionTimbre = "music_box" | "piano" | "glockenspiel";
export type AuditionRoleFilter = "all" | "melody" | "accompaniment";

export function filterScoreEventsForAudition(
  score: ScoreWire,
  opts: { roleFilter?: AuditionRoleFilter; allowedEventIds?: ReadonlySet<string> | null } = {}
): NoteEventWire[] {
  const roleFilter = opts.roleFilter ?? "all";
  const allowedIds = opts.allowedEventIds ?? null;
  return score.events.filter((ev) => {
    if (allowedIds && !allowedIds.has(ev.id)) {
      return false;
    }
    if (roleFilter === "melody") {
      return ev.role === "melody";
    }
    if (roleFilter === "accompaniment") {
      return ev.role === "accompaniment";
    }
    return true;
  });
}

export interface AudioSignalStats {
  timbre: AuditionTimbre;
  playing: boolean;
  lastRms: number;
  peakRms: number;
  nonZeroFrames: number;
  scheduledNotes: number;
  contextState: string;
  volume?: number;
  loopEnabled?: boolean;
  loopStartQ?: number;
  loopEndQ?: number;
  roleFilter?: AuditionRoleFilter;
  scheduledRoles?: string[];
  scheduledEventIds?: string[];
}

export interface LoopWindowSec {
  startQ: number;
  endQ: number;
  startSec: number;
  endSec: number;
  durationSec: number;
}

export interface ScheduledNoteItem {
  id: string;
  midi: number;
  role: string;
  onsetQ: number;
  offsetSec: number;
  durationSec: number;
  velocity: number;
}

export interface WorkbenchPlayerCallbacks {
  onPositionQuarter: (q: number, sec: number) => void;
  onPlayingChange: (playing: boolean) => void;
  onSignalStats: (stats: AudioSignalStats) => void;
}

interface ActiveSynthNodes {
  synth: Tone.PolySynth;
  effect: Tone.ToneAudioNode | null;
}

export function clampVolume(vol: number): number {
  if (!Number.isFinite(vol)) return 0.75;
  return Math.max(0, Math.min(1, vol));
}

export function volumeToLinearGain(vol: number): number {
  return clampVolume(vol) * 0.7;
}

export function computeLoopWindowSec(
  startQ: number,
  endQ: number,
  tempos: readonly TempoEventWire[]
): LoopWindowSec {
  const safeStart = Math.max(0, Number.isFinite(startQ) ? startQ : 0);
  const safeEnd = Math.max(safeStart, Number.isFinite(endQ) ? endQ : safeStart);
  const startSec = quarterToSeconds(safeStart, tempos);
  const endSec = quarterToSeconds(safeEnd, tempos);
  return {
    startQ: safeStart,
    endQ: safeEnd,
    startSec,
    endSec,
    durationSec: Math.max(0, endSec - startSec),
  };
}

export function collectLoopScheduledEvents(
  events: readonly NoteEventWire[],
  tempos: readonly TempoEventWire[],
  windowStartQ: number,
  windowEndQ?: number
): ScheduledNoteItem[] {
  const baseSec = quarterToSeconds(Math.max(0, windowStartQ), tempos);
  const hasEndBound = windowEndQ !== undefined && Number.isFinite(windowEndQ);
  const eps = 1e-9;

  const out: ScheduledNoteItem[] = [];
  for (const ev of events) {
    const onsetQ = fractionToNumber(parseFraction(ev.onset_q));
    if (onsetQ < windowStartQ - eps) continue;
    // Loop interval is strictly half-open [startQ, endQ); notes at endQ belong to next cycle.
    if (hasEndBound && onsetQ >= (windowEndQ as number) - eps) continue;

    const rawDurQ = Math.max(1 / 64, fractionToNumber(parseFraction(ev.duration_q)));
    const noteStartSec = quarterToSeconds(onsetQ, tempos);
    const noteEndSec = quarterToSeconds(onsetQ + rawDurQ, tempos);
    const durSec = Math.max(0.06, Math.min(2.6, noteEndSec - noteStartSec));
    const velocity =
      ev.velocity !== null && ev.velocity !== undefined
        ? Math.max(0.1, Math.min(1, ev.velocity / 127))
        : 0.78;

    out.push({
      id: ev.id,
      midi: ev.midi,
      role: ev.role,
      onsetQ,
      offsetSec: Math.max(0, noteStartSec - baseSec),
      durationSec: durSec,
      velocity,
    });
  }
  out.sort((a, b) => a.offsetSec - b.offsetSec || a.midi - b.midi || a.id.localeCompare(b.id));
  return out;
}

export class WorkbenchPlayer {
  private callbacks: WorkbenchPlayerCallbacks;
  private timbre: AuditionTimbre = "music_box";
  private volume = 0.75;
  private loopEnabled = false;
  private loopStartQ = 0;
  private loopEndQ = 4;

  private masterGain: Tone.Gain | null = null;
  private analyser: Tone.Analyser | null = null;
  private synthNodes: ActiveSynthNodes | null = null;
  private part: Tone.Part | null = null;
  private stopEventId: number | null = null;
  private rafId: number | null = null;
  private previewProbeTimer: number | null = null;

  private currentScore: ScoreWire | null = null;
  private playOriginSec = 0;
  private playStartQ = 0;
  private isPlaying = false;
  private wantsPlaying = false;
  private playToken = 0;
  private activeSessionHandle: { cancelled: boolean } | null = null;
  private loopWindow: LoopWindowSec | null = null;

  private lastRms = 0;
  private peakRms = 0;
  private nonZeroFrames = 0;
  private scheduledNotes = 0;
  private roleFilter: AuditionRoleFilter = "all";
  private allowedEventIds: ReadonlySet<string> | null = null;
  private scheduledRoles: string[] = [];
  private scheduledEventIds: string[] = [];

  constructor(callbacks: WorkbenchPlayerCallbacks) {
    this.callbacks = callbacks;
    this.emitStats();
  }

  private emitStats(): void {
    const contextState = this.masterGain ? Tone.getContext().rawContext.state : "suspended";
    const stats: AudioSignalStats = {
      timbre: this.timbre,
      playing: this.isPlaying,
      lastRms: this.lastRms,
      peakRms: this.peakRms,
      nonZeroFrames: this.nonZeroFrames,
      scheduledNotes: this.scheduledNotes,
      contextState,
      volume: this.volume,
      loopEnabled: this.loopEnabled,
      loopStartQ: this.loopStartQ,
      loopEndQ: this.loopEndQ,
      roleFilter: this.roleFilter,
      scheduledRoles: [...this.scheduledRoles],
      scheduledEventIds: [...this.scheduledEventIds],
    };
    if (typeof window !== "undefined") {
      const win = window as unknown as {
        __musicboxAudioStats?: AudioSignalStats;
        __musicboxReadLiveRms?: () => number;
      };
      win.__musicboxAudioStats = stats;
      win.__musicboxReadLiveRms = () => this.sampleLiveAnalyserRms();
    }
    this.callbacks.onSignalStats(stats);
  }

  private async ensureAudioReady(): Promise<void> {
    await Tone.start();
    const ctx = Tone.getContext();
    if (ctx.state !== "running") {
      await ctx.resume();
    }
    if (!this.masterGain || !this.analyser) {
      this.masterGain = new Tone.Gain(volumeToLinearGain(this.volume));
      this.analyser = new Tone.Analyser("waveform", 256);
      this.masterGain.connect(this.analyser);
      this.analyser.toDestination();
    }
    if (!this.synthNodes) {
      this.synthNodes = this.buildSynthForTimbre(this.timbre);
    }
  }

  private buildSynthForTimbre(kind: AuditionTimbre): ActiveSynthNodes {
    if (!this.masterGain) {
      throw new Error("Audio gain graph not initialized.");
    }
    if (kind === "piano") {
      const filter = new Tone.Filter(2400, "lowpass").connect(this.masterGain);
      const synth = new Tone.PolySynth(Tone.Synth, {
        oscillator: { type: "triangle" },
        envelope: { attack: 0.008, decay: 0.55, sustain: 0.22, release: 0.75 },
      }).connect(filter);
      synth.maxPolyphony = 24;
      return { synth, effect: filter };
    }
    if (kind === "glockenspiel") {
      const highpass = new Tone.Filter(480, "highpass").connect(this.masterGain);
      const synth = new Tone.PolySynth(Tone.FMSynth, {
        harmonicity: 7.0,
        modulationIndex: 11.5,
        oscillator: { type: "sine" },
        modulation: { type: "sine" },
        envelope: { attack: 0.001, decay: 0.42, sustain: 0.04, release: 0.65 },
        modulationEnvelope: { attack: 0.001, decay: 0.055, sustain: 0.0, release: 0.05 },
      }).connect(highpass);
      synth.maxPolyphony = 24;
      return { synth, effect: highpass };
    }
    // music_box default
    const shelf = new Tone.Filter(360, "highpass").connect(this.masterGain);
    const synth = new Tone.PolySynth(Tone.FMSynth, {
      harmonicity: 5.5,
      modulationIndex: 4.5,
      oscillator: { type: "sine" },
      modulation: { type: "triangle" },
      envelope: { attack: 0.002, decay: 0.95, sustain: 0.0, release: 0.4 },
      modulationEnvelope: { attack: 0.001, decay: 0.14, sustain: 0.0, release: 0.05 },
    }).connect(shelf);
    synth.maxPolyphony = 24;
    return { synth, effect: shelf };
  }

  private disposeSynthNodes(): void {
    if (!this.synthNodes) return;
    try {
      this.synthNodes.synth.releaseAll();
      this.synthNodes.synth.disconnect();
      this.synthNodes.synth.dispose();
    } catch {
      // Ignore cleanup errors during rapid switches
    }
    try {
      this.synthNodes.effect?.disconnect();
      this.synthNodes.effect?.dispose();
    } catch {
      // Ignore cleanup errors during rapid switches
    }
    this.synthNodes = null;
  }

  private stopRafLoop(): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private sampleLiveAnalyserRms(): number {
    if (!this.analyser) return 0;
    const raw = this.analyser.getValue();
    const samples = Array.isArray(raw) ? raw[0] : raw;
    if (!(samples instanceof Float32Array) || samples.length === 0) return 0;

    let sumSq = 0;
    for (let i = 0; i < samples.length; i += 1) {
      const v = samples[i];
      sumSq += v * v;
    }
    return Math.sqrt(sumSq / samples.length);
  }

  private sampleAnalyserRms(): void {
    const rms = this.sampleLiveAnalyserRms();
    if (!this.analyser) return;
    this.lastRms = rms;
    if (rms > this.peakRms) this.peakRms = rms;
    if (rms > 1e-4) this.nonZeroFrames += 1;
  }

  private startRafLoop(): void {
    this.stopRafLoop();
    const tick = () => {
      if (!this.isPlaying || !this.currentScore) {
        return;
      }
      const transport = Tone.getTransport();
      this.sampleAnalyserRms();

      if (this.loopWindow && this.loopWindow.durationSec > 1e-6) {
        const rawSec = Math.max(0, transport.seconds);
        const modSec = rawSec % this.loopWindow.durationSec;
        const absSec = this.loopWindow.startSec + modSec;
        const totalQNum = fractionToNumber(parseFraction(this.currentScore.total_q));
        const q = secondsToQuarter(absSec, this.currentScore.tempos, Math.max(totalQNum, this.loopWindow.endQ));
        this.playStartQ = q;
        this.callbacks.onPositionQuarter(q, absSec);
      } else {
        const elapsedSec = Math.max(0, transport.seconds);
        const absSec = this.playOriginSec + elapsedSec;
        const totalQNum = fractionToNumber(parseFraction(this.currentScore.total_q));
        const q = secondsToQuarter(absSec, this.currentScore.tempos, totalQNum);
        this.playStartQ = q;
        this.callbacks.onPositionQuarter(q, absSec);
      }

      this.emitStats();
      this.rafId = window.requestAnimationFrame(tick);
    };
    this.rafId = window.requestAnimationFrame(tick);
  }

  private cancelAllScheduled(): void {
    this.playToken += 1;
    if (this.activeSessionHandle) {
      this.activeSessionHandle.cancelled = true;
      this.activeSessionHandle = null;
    }
    this.stopRafLoop();

    const transport = Tone.getTransport();
    if (this.stopEventId !== null) {
      transport.clear(this.stopEventId);
      this.stopEventId = null;
    }
    transport.loop = false;
    transport.stop();
    transport.cancel(0);
    transport.seconds = 0;

    if (this.part) {
      try {
        this.part.stop(0);
        this.part.dispose();
      } catch {
        // Ignore disposal errors
      }
      this.part = null;
    }
    try {
      this.synthNodes?.synth.releaseAll();
    } catch {
      // Ignore release errors
    }
    this.scheduledNotes = 0;
    this.scheduledRoles = [];
    this.scheduledEventIds = [];
  }

  private buildTonePart(
    items: readonly ScheduledNoteItem[],
    token: number,
    sessionHandle: { cancelled: boolean }
  ): Tone.Part {
    return new Tone.Part<{
      time: number;
      midi: number;
      dur: number;
      vel: number;
    }>((time, value) => {
      if (token !== this.playToken || sessionHandle.cancelled || !this.synthNodes) return;
      const freq = Tone.Frequency(value.midi, "midi").toFrequency();
      const dur =
        this.timbre === "music_box"
          ? Math.min(value.dur, 0.55)
          : this.timbre === "glockenspiel"
            ? Math.min(value.dur, 0.45)
            : value.dur;
      this.synthNodes.synth.triggerAttackRelease(freq, dur, time, value.vel);
    }, items.map((it) => ({
      time: it.offsetSec,
      midi: it.midi,
      dur: it.durationSec,
      vel: it.velocity,
    })));
  }

  private recordScheduledItems(items: readonly ScheduledNoteItem[]): void {
    this.scheduledNotes = items.length;
    this.scheduledEventIds = items.map((it) => it.id);
    this.scheduledRoles = Array.from(new Set(items.map((it) => it.role))).sort();
  }

  async playScoreFrom(score: ScoreWire, fromQ: number): Promise<void> {
    this.cancelAllScheduled();
    const token = this.playToken;
    const sessionHandle = { cancelled: false };
    this.activeSessionHandle = sessionHandle;
    this.currentScore = score;
    this.wantsPlaying = true;

    await this.ensureAudioReady();
    if (token !== this.playToken || sessionHandle.cancelled || !this.wantsPlaying) {
      return;
    }

    const totalQNum = Math.max(0, fractionToNumber(parseFraction(score.total_q)));
    const clampedFromQ = Math.max(0, Math.min(totalQNum, fromQ));
    const audibleEvents = filterScoreEventsForAudition(score, {
      roleFilter: this.roleFilter,
      allowedEventIds: this.allowedEventIds,
    });

    const transport = Tone.getTransport();
    transport.cancel(0);
    transport.stop();
    transport.seconds = 0;
    transport.bpm.value = 120;

    const activeLoop =
      this.loopEnabled && this.loopEndQ > this.loopStartQ
        ? computeLoopWindowSec(this.loopStartQ, this.loopEndQ, score.tempos)
        : null;

    if (activeLoop && activeLoop.durationSec > 1e-6) {
      this.loopWindow = activeLoop;
      this.playOriginSec = activeLoop.startSec;

      const items = collectLoopScheduledEvents(
        audibleEvents,
        score.tempos,
        activeLoop.startQ,
        activeLoop.endQ
      );
      this.recordScheduledItems(items);

      const part = this.buildTonePart(items, token, sessionHandle);

      transport.loop = true;
      transport.loopStart = 0;
      transport.loopEnd = activeLoop.durationSec;

      const startInWindowQ =
        clampedFromQ >= activeLoop.startQ - 1e-6 && clampedFromQ < activeLoop.endQ - 1e-6
          ? clampedFromQ
          : activeLoop.startQ;
      const startOffsetSec = Math.max(
        0,
        Math.min(
          activeLoop.durationSec - 1e-4,
          quarterToSeconds(startInWindowQ, score.tempos) - activeLoop.startSec
        )
      );

      this.playStartQ = startInWindowQ;
      this.callbacks.onPositionQuarter(startInWindowQ, activeLoop.startSec + startOffsetSec);

      part.start(0);
      this.part = part;
      this.isPlaying = true;
      this.callbacks.onPlayingChange(true);
      this.emitStats();
      transport.start(undefined, startOffsetSec);
      this.startRafLoop();
      return;
    }

    // Standard non-looping playback from clampedFromQ to score end
    this.loopWindow = null;
    this.playStartQ = clampedFromQ;
    this.playOriginSec = quarterToSeconds(clampedFromQ, score.tempos);
    const totalEndSec = quarterToSeconds(totalQNum, score.tempos);
    const remainingSec = Math.max(0.25, totalEndSec - this.playOriginSec + 0.15);

    const items = collectLoopScheduledEvents(audibleEvents, score.tempos, clampedFromQ);
    this.recordScheduledItems(items);

    const part = this.buildTonePart(items, token, sessionHandle);
    part.start(0);
    this.part = part;

    this.stopEventId = transport.scheduleOnce(() => {
      if (token !== this.playToken || sessionHandle.cancelled) return;
      this.cancelAllScheduled();
      this.wantsPlaying = false;
      this.isPlaying = false;
      this.lastRms = 0;
      this.callbacks.onPlayingChange(false);
      this.callbacks.onPositionQuarter(totalQNum, totalEndSec);
      this.emitStats();
    }, remainingSec);

    this.isPlaying = true;
    this.callbacks.onPlayingChange(true);
    this.emitStats();
    transport.start(undefined, 0);
    this.startRafLoop();
  }

  pause(): void {
    const score = this.currentScore;
    const savedQ = this.playStartQ;
    this.wantsPlaying = false;
    this.cancelAllScheduled();
    this.isPlaying = false;
    this.lastRms = 0;
    this.callbacks.onPlayingChange(false);
    if (score) {
      const sec = quarterToSeconds(savedQ, score.tempos);
      this.callbacks.onPositionQuarter(savedQ, sec);
    }
    this.emitStats();
  }

  stop(): void {
    this.wantsPlaying = false;
    this.cancelAllScheduled();
    this.isPlaying = false;
    this.lastRms = 0;
    this.playOriginSec = 0;
    this.playStartQ = 0;
    this.callbacks.onPlayingChange(false);
    this.callbacks.onPositionQuarter(0, 0);
    this.emitStats();
  }

  seekQuarter(score: ScoreWire, q: number): void {
    const totalQNum = Math.max(0, fractionToNumber(parseFraction(score.total_q)));
    const clamped = Math.max(0, Math.min(totalQNum, q));
    const sec = quarterToSeconds(clamped, score.tempos);
    this.currentScore = score;
    this.playStartQ = clamped;
    this.callbacks.onPositionQuarter(clamped, sec);
    if (this.isPlaying) {
      void this.playScoreFrom(score, clamped);
    }
  }

  async setTimbre(nextTimbre: AuditionTimbre): Promise<void> {
    if (nextTimbre === this.timbre) return;
    const wasPlaying = this.isPlaying;
    const resumeScore = this.currentScore;
    const resumeQ = this.playStartQ;

    this.cancelAllScheduled();
    this.isPlaying = false;
    this.lastRms = 0;
    if (wasPlaying) {
      this.callbacks.onPlayingChange(false);
    }
    this.timbre = nextTimbre;
    if (this.masterGain) {
      this.disposeSynthNodes();
      this.synthNodes = this.buildSynthForTimbre(nextTimbre);
    }
    this.emitStats();

    if (wasPlaying && resumeScore) {
      await this.playScoreFrom(resumeScore, resumeQ);
    }
  }

  setVolume(nextVolume: number): void {
    const clamped = clampVolume(nextVolume);
    this.volume = clamped;
    if (this.masterGain) {
      this.masterGain.gain.setValueAtTime(volumeToLinearGain(clamped), Tone.now());
    }
    this.emitStats();
  }

  setLoop(enabled: boolean, startQ: number, endQ: number): void {
    const safeStart = Math.max(0, Number.isFinite(startQ) ? startQ : 0);
    const safeEnd = Math.max(safeStart, Number.isFinite(endQ) ? endQ : safeStart);
    const changed =
      this.loopEnabled !== enabled ||
      Math.abs(this.loopStartQ - safeStart) > 1e-6 ||
      Math.abs(this.loopEndQ - safeEnd) > 1e-6;
    this.loopEnabled = enabled;
    this.loopStartQ = safeStart;
    this.loopEndQ = safeEnd;

    if (!changed) {
      this.emitStats();
      return;
    }

    if (this.isPlaying && this.currentScore) {
      const score = this.currentScore;
      const startFrom = enabled ? safeStart : this.playStartQ;
      void this.playScoreFrom(score, startFrom);
    } else {
      this.emitStats();
    }
  }

  updateScoreMetadata(score: ScoreWire): void {
    this.currentScore = score;
  }

  isPlayingOrPending(): boolean {
    return this.isPlaying || this.wantsPlaying;
  }

  async previewNote(midi: number): Promise<void> {
    const token = this.playToken;
    await this.ensureAudioReady();
    if (token !== this.playToken || !this.synthNodes) return;
    const freq = Tone.Frequency(midi, "midi").toFrequency();
    this.synthNodes.synth.triggerAttackRelease(freq, 0.35, Tone.now(), 0.85);
    this.emitStats();

    if (this.previewProbeTimer !== null) {
      window.clearInterval(this.previewProbeTimer);
      this.previewProbeTimer = null;
    }
    let samples = 0;
    this.previewProbeTimer = window.setInterval(() => {
      this.sampleAnalyserRms();
      this.emitStats();
      samples += 1;
      if (samples >= 10 && this.previewProbeTimer !== null) {
        window.clearInterval(this.previewProbeTimer);
        this.previewProbeTimer = null;
      }
    }, 30);
  }

  async setAuditionFilter(
    roleFilter: AuditionRoleFilter,
    allowedEventIds: ReadonlySet<string> | null = null
  ): Promise<void> {
    this.roleFilter = roleFilter;
    this.allowedEventIds = allowedEventIds;
    if (this.wantsPlaying && this.currentScore) {
      const score = this.currentScore;
      const resumeQ = this.playStartQ;
      this.cancelAllScheduled();
      this.isPlaying = false;
      this.callbacks.onPlayingChange(false);
      await this.playScoreFrom(score, resumeQ);
    } else {
      this.emitStats();
    }
  }

  getStats(): AudioSignalStats {
    const contextState =
      typeof window !== "undefined" ? Tone.getContext().rawContext.state : "suspended";
    return {
      timbre: this.timbre,
      playing: this.isPlaying,
      lastRms: this.lastRms,
      peakRms: this.peakRms,
      nonZeroFrames: this.nonZeroFrames,
      scheduledNotes: this.scheduledNotes,
      contextState,
      volume: this.volume,
      loopEnabled: this.loopEnabled,
      loopStartQ: this.loopStartQ,
      loopEndQ: this.loopEndQ,
      roleFilter: this.roleFilter,
      scheduledRoles: [...this.scheduledRoles],
      scheduledEventIds: [...this.scheduledEventIds],
    };
  }

  dispose(): void {
    this.wantsPlaying = false;
    this.cancelAllScheduled();
    if (this.previewProbeTimer !== null) {
      window.clearInterval(this.previewProbeTimer);
      this.previewProbeTimer = null;
    }
    this.isPlaying = false;
    this.disposeSynthNodes();
    try {
      this.analyser?.disconnect();
      this.analyser?.dispose();
    } catch {
      // Ignore cleanup errors
    }
    try {
      this.masterGain?.disconnect();
      this.masterGain?.dispose();
    } catch {
      // Ignore cleanup errors
    }
    this.analyser = null;
    this.masterGain = null;
  }
}
