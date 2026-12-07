import * as Tone from "tone";
import { normalizeTrackGainDb, normalizeTrackPan, type AuditionMix, type MixerChannelSettings } from "./editorTracks";
import {
  clampVolume, createAuditionBus, createAuditionChannel, effectiveTrackGain,
  resolveAuditionTrackId, volumeToLinearGain, type MixerMeterSnapshot, type TrackMeter,
} from "./audioMixer";
import {
  fractionToNumber,
  parseFraction,
  quarterToSeconds,
  secondsToQuarter,
  type NoteEventWire,
  type ScoreWire,
  type TempoEventWire,
} from "./score";
import {
  AUDITION_TIMBRES,
  auditionVoiceEndSec,
  createVoice,
  normalizeAuditionTimbre,
  type AuditionTimbre,
  type AuditionVoice,
} from "./timbres";

export { AUDITION_TIMBRES, createVoice, normalizeAuditionTimbre, type AuditionTimbre, type AuditionVoice };
export { clampVolume, volumeToLinearGain, type MixerMeterSnapshot };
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
  trackCount?: number;
  activeTrackId?: string;
  audibleTracks?: string[];
  trackGains?: Record<string, number>;
  trackMeters?: Record<string, TrackMeter>;
  masterPeak?: number;
  masterClipped?: boolean;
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

export interface NoteHitEvent {
  id: string;
  midi: number;
  trackId: string;
  generation: number;
}

export interface WorkbenchPlayerCallbacks {
  onPositionQuarter: (q: number, sec: number) => void;
  onPlayingChange: (playing: boolean) => void;
  onSignalStats: (stats: AudioSignalStats) => void;
  onNoteHit?: (hit: NoteHitEvent) => void;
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

export function getAuditionTailEnd(
  items: readonly ScheduledNoteItem[], mix: AuditionMix | null, timbre: AuditionTimbre,
): number {
  const tracks = new Map(mix?.tracks.map(track => [track.id, track]));
  let end = 0;
  for (const item of items) {
    const track = tracks.get(resolveAuditionTrackId(mix, item));
    if (track && !effectiveTrackGain(track)) continue;
    end = Math.max(end, item.offsetSec + auditionVoiceEndSec(track?.resolvedTimbre ?? timbre, item.midi, item.durationSec));
  }
  return end;
}

export class WorkbenchPlayer {
  private callbacks: WorkbenchPlayerCallbacks;
  private timbre: AuditionTimbre = "music_box";
  private volume = 0.75;
  private loopEnabled = false;
  private loopStartQ = 0;
  private loopEndQ = 4;

  private bus: ReturnType<typeof createAuditionBus> | null = null;
  private get masterGain() { return this.bus?.gain ?? null; }
  private get analyser() { return this.bus?.outputMeter ?? null; }
  private voice: AuditionVoice | null = null;
  private part: Tone.Part | null = null;
  private stopEventId: number | null = null;
  private rafId: number | null = null;
  private previewProbeTimer: number | null = null;
  private previewToken = 0;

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
  private trackMix: AuditionMix | null = null;
  private activeTrackId = "melody";
  private previewTrackVolumes = new Map<string, number>();
  private mixerPreviews = new Map<string, MixerChannelSettings>();
  private trackChannels = new Map<string, ReturnType<typeof createAuditionChannel>>();
  private meterSnapshot: MixerMeterSnapshot = { trackMeters: {}, masterPeak: 0, masterClipped: false };
  private meterListeners = new Set<(snapshot: MixerMeterSnapshot) => void>();
  private lastMeterSampleAt = -Infinity;
  private clipUntil = 0;

  constructor(callbacks: WorkbenchPlayerCallbacks) {
    this.callbacks = callbacks;
    this.emitStats();
  }

  private emitStats(): void {
    const contextState = this.masterGain ? Tone.getContext().rawContext.state : "suspended";
    const trackGains: Record<string, number> | undefined = this.trackMix
      ? Object.fromEntries(
          this.trackMix.tracks.map((t) => [
            t.id,
            effectiveTrackGain(t, this.previewTrackVolumes.get(t.id), this.mixerPreviews.get(t.id)?.gainDb),
          ])
        )
      : undefined;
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
      trackCount: this.trackMix ? this.trackMix.tracks.length : 1,
      activeTrackId: this.activeTrackId,
      audibleTracks: this.trackMix
        ? this.trackMix.tracks.filter((t) => t.audible).map((t) => t.id)
        : undefined,
      trackGains,
      ...this.meterSnapshot,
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
    if (!this.bus) this.bus = createAuditionBus(ctx, this.volume, true);
    if (this.trackMix) {
      this.disposeVoice();
      this.syncTrackChannels(this.trackMix);
    } else if (!this.voice || this.voice.timbre !== this.timbre) {
      this.disposeVoice();
      this.voice = createVoice(this.timbre, this.bus.gain);
    }
  }

  private rampAudioParam(param: unknown, target: number, rampSec = 0.025): void {
    const p = param as {
      rampTo?: (val: number, time: number) => void;
      setValueAtTime?: (val: number, time: number) => void;
    } | null;
    if (!p) return;
    if (typeof p.rampTo === "function") {
      p.rampTo(target, rampSec);
    } else {
      p.setValueAtTime?.(target, Tone.now());
    }
  }

  private disposeAllTrackChannels(): void {
    for (const ch of this.trackChannels.values()) {
      ch.dispose();
    }
    this.trackChannels.clear();
  }

  private syncTrackChannels(mix: AuditionMix): void {
    if (!this.masterGain) return;
    const activeIds = new Set(mix.tracks.map((t) => t.id));
    for (const [id, ch] of this.trackChannels.entries()) {
      if (!activeIds.has(id)) {
        ch.dispose();
        this.trackChannels.delete(id);
      }
    }

    for (const track of mix.tracks) {
      const channel = this.trackChannels.get(track.id) ?? createAuditionChannel(track, this.masterGain, true);
      channel.changeVoice(track.resolvedTimbre);
      channel.setMix(track, this.previewTrackVolumes.get(track.id), this.mixerPreviews.get(track.id));
      this.trackChannels.set(track.id, channel);
    }
  }

  private disposeVoice(): void {
    if (!this.voice) return;
    try {
      this.voice.dispose();
    } catch {
      // Ignore cleanup errors during rapid switches
    }
    this.voice = null;
  }

  private clearPreviewProbe(): void {
    this.previewToken += 1;
    if (this.previewProbeTimer !== null) {
      window.clearInterval(this.previewProbeTimer);
      this.previewProbeTimer = null;
    }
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
    let sumSq = 0;
    let count = 0;
    for (const channel of Array.isArray(raw) ? raw : [raw]) {
      for (const value of channel) sumSq += value * value;
      count += channel.length;
    }
    return count ? Math.sqrt(sumSq / count) : 0;
  }

  private sampleAnalyserRms(): void {
    const now = performance.now();
    if (now - this.lastMeterSampleAt >= 33) {
      this.lastMeterSampleAt = now;
      const masterPeak = this.bus?.readPeak() ?? 0;
      if (masterPeak >= 1) this.clipUntil = now + 1200;
      this.updateMeters({
        masterPeak, masterClipped: now < this.clipUntil,
        trackMeters: Object.fromEntries([...this.trackChannels].map(([id, channel]) => [id, channel.readMeters()])),
      });
    }
    const rms = this.sampleLiveAnalyserRms();
    if (!this.analyser) return;
    this.lastRms = rms;
    if (rms > this.peakRms) this.peakRms = rms;
    if (rms > 1e-4) this.nonZeroFrames += 1;
  }

  getMeters(): MixerMeterSnapshot {
    return this.meterSnapshot;
  }

  subscribeMeters(listener: (snapshot: MixerMeterSnapshot) => void): () => void {
    this.meterListeners.add(listener);
    listener(this.meterSnapshot);
    return () => this.meterListeners.delete(listener);
  }

  private updateMeters(snapshot: MixerMeterSnapshot): void {
    this.meterSnapshot = snapshot;
    for (const listener of this.meterListeners) listener(snapshot);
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
    this.clearPreviewProbe();
    this.clipUntil = 0;
    this.lastMeterSampleAt = -Infinity;
    this.updateMeters({ trackMeters: {}, masterPeak: 0, masterClipped: false });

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
      this.voice?.releaseAll();
    } catch {
      // Ignore release errors
    }
    for (const ch of this.trackChannels.values()) {
      try {
        ch.voice.releaseAll();
      } catch {
        // Ignore release errors
      }
    }
    this.scheduledNotes = 0;
    this.scheduledRoles = [];
    this.scheduledEventIds = [];
  }

  private isTrackAudible(trackId: string): boolean {
    const mix = this.trackMix;
    if (!mix) return true;
    const cfg = mix.tracks.find((t) => t.id === trackId);
    if (!cfg) return true;
    return effectiveTrackGain(cfg, this.previewTrackVolumes.get(cfg.id), this.mixerPreviews.get(cfg.id)?.gainDb) > 1e-4;
  }

  private scheduleNoteHitDraw(
    atTime: number,
    id: string,
    midi: number,
    trackId: string,
    token: number,
    sessionHandle: { cancelled: boolean }
  ): void {
    let drawApi: { schedule?: (cb: () => void, time: number) => void } | undefined;
    try {
      drawApi = (Tone as unknown as { getDraw?: () => { schedule?: (cb: () => void, time: number) => void } })
        .getDraw?.();
    } catch {
      return;
    }
    if (!drawApi || typeof drawApi.schedule !== "function") {
      return;
    }
    drawApi.schedule(() => {
      if (token !== this.playToken || sessionHandle.cancelled || !this.isPlaying) return;
      if (this.trackMix && !this.isTrackAudible(trackId)) return;
      this.callbacks.onNoteHit?.({
        id,
        midi,
        trackId,
        generation: token,
      });
    }, atTime);
  }

  private buildTonePart(
    items: readonly ScheduledNoteItem[],
    token: number,
    sessionHandle: { cancelled: boolean }
  ): Tone.Part {
    return new Tone.Part<{
      id: string;
      time: number;
      midi: number;
      dur: number;
      vel: number;
      role: string;
    }>((time, value) => {
      if (token !== this.playToken || sessionHandle.cancelled) return;
      const mix = this.trackMix;
      const resolvedTrackId = resolveAuditionTrackId(mix, value);
      if (mix) {
        const ch = this.trackChannels.get(resolvedTrackId);
        if (ch) {
          ch.voice.trigger(value.midi, value.dur, time, value.vel);
          if (this.isTrackAudible(resolvedTrackId)) {
            this.scheduleNoteHitDraw(time, value.id, value.midi, resolvedTrackId, token, sessionHandle);
          }
          return;
        }
      }
      if (!this.voice) return;
      this.voice.trigger(value.midi, value.dur, time, value.vel);
      this.scheduleNoteHitDraw(time, value.id, value.midi, resolvedTrackId, token, sessionHandle);
    }, items.map((it) => ({
      id: it.id,
      time: it.offsetSec,
      midi: it.midi,
      dur: it.durationSec,
      vel: it.velocity,
      role: it.role,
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
    const items = collectLoopScheduledEvents(audibleEvents, score.tempos, clampedFromQ);
    // Keep natural envelope releases audible after the last written note.
    const remainingSec = Math.max(
      0.25, totalEndSec - this.playOriginSec + 0.15, getAuditionTailEnd(items, this.trackMix, this.timbre) + 0.04,
    );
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
    const normalized = normalizeAuditionTimbre(nextTimbre);
    if (normalized === this.timbre) return;
    this.timbre = normalized;

    if (this.trackMix) {
      const anySolo = this.trackMix.tracks.some((t) => t.solo);
      const updatedMix: AuditionMix = {
        ...this.trackMix,
        defaultTimbre: normalized,
        tracks: this.trackMix.tracks.map((t) => ({
          ...t,
          resolvedTimbre: t.timbre === "inherit" ? normalized : normalizeAuditionTimbre(t.timbre, normalized),
          audible: !t.mute && (!anySolo || t.solo),
        })),
      };
      this.trackMix = updatedMix;
      if (this.masterGain) {
        this.syncTrackChannels(updatedMix);
      }
      this.emitStats();
      return;
    }

    const wasPlaying = this.isPlaying || this.wantsPlaying;
    const resumeScore = this.currentScore;
    const resumeQ = this.playStartQ;

    this.cancelAllScheduled();
    this.isPlaying = false;
    this.lastRms = 0;
    if (wasPlaying) {
      this.callbacks.onPlayingChange(false);
    }
    if (this.masterGain) {
      this.disposeVoice();
      this.voice = createVoice(normalized, this.masterGain);
    }
    this.emitStats();

    if (wasPlaying && resumeScore) {
      await this.playScoreFrom(resumeScore, resumeQ);
    }
  }

  async setTrackMix(mix: AuditionMix | null, activeTrackId?: string): Promise<void> {
    if (activeTrackId) {
      this.activeTrackId = activeTrackId;
    }
    this.previewTrackVolumes.clear();
    this.mixerPreviews.clear();
    this.trackMix = mix;
    if (!mix) {
      this.disposeAllTrackChannels();
      if (this.masterGain && (!this.voice || this.voice.timbre !== this.timbre)) {
        this.disposeVoice();
        this.voice = createVoice(this.timbre, this.masterGain);
      }
      this.emitStats();
      return;
    }
    if (this.masterGain) {
      this.disposeVoice();
      this.syncTrackChannels(mix);
    }
    this.emitStats();
  }

  /**
   * Previews a single track's live audition volume smoothly without touching transport,
   * other tracks, or committed mix state.
   */
  previewTrackVolume(trackId: string, volume: number): void {
    const clamped = clampVolume(volume);
    this.previewTrackVolumes.set(trackId, clamped);
    this.applyTrackPreview(trackId);
    this.emitStats();
  }

  /** Restores live channel gain back to committed track volume after cancelled/reverted preview. */
  clearTrackVolumePreview(trackId?: string): void {
    if (trackId !== undefined) {
      this.previewTrackVolumes.delete(trackId);
    } else {
      this.previewTrackVolumes.clear();
    }
    this.applyTrackPreview(trackId);
    this.emitStats();
  }

  previewTrackMix(trackId: string, settings: MixerChannelSettings): void {
    const previous = this.mixerPreviews.get(trackId);
    this.mixerPreviews.set(trackId, {
      ...previous,
      ...(settings.gainDb !== undefined ? { gainDb: normalizeTrackGainDb(settings.gainDb) } : {}),
      ...(settings.pan !== undefined ? { pan: normalizeTrackPan(settings.pan) } : {}),
    });
    this.applyTrackPreview(trackId);
    this.emitStats();
  }

  clearTrackMixPreview(trackId?: string): void {
    if (trackId === undefined) this.mixerPreviews.clear();
    else this.mixerPreviews.delete(trackId);
    this.applyTrackPreview(trackId);
    this.emitStats();
  }

  private applyTrackPreview(trackId?: string): void {
    for (const track of this.trackMix?.tracks ?? []) {
      if (trackId === undefined || track.id === trackId) {
        this.trackChannels.get(track.id)?.setMix(track, this.previewTrackVolumes.get(track.id), this.mixerPreviews.get(track.id));
      }
    }
  }

  setActiveTrackId(trackId: string): void {
    this.activeTrackId = trackId || "melody";
    this.emitStats();
  }

  setVolume(nextVolume: number): void {
    const clamped = clampVolume(nextVolume);
    this.volume = clamped;
    if (this.masterGain) {
      this.rampAudioParam(this.masterGain.gain, volumeToLinearGain(clamped));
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

  async previewNote(midi: number, velocity = 0.85, trackId?: string): Promise<void> {
    const token = this.playToken;
    const wasColdGraph =
      !this.masterGain || (typeof window !== "undefined" && Tone.getContext().state !== "running");
    await this.ensureAudioReady();
    if (token !== this.playToken) return;
    const triggerAt = Tone.now() + (wasColdGraph ? 0.04 : 0);
    const normVel = velocity > 1 ? Math.max(0.05, Math.min(1, velocity / 127)) : Math.max(0.05, Math.min(1, velocity));

    if (this.trackMix) {
      const resolvedId = trackId || this.activeTrackId || "melody";
      const trackCfg =
        this.trackMix.tracks.find((t) => t.id === resolvedId) ?? this.trackMix.tracks[0];
      if (!trackCfg || !trackCfg.audible) {
        this.emitStats();
        return;
      }
      const ch = this.trackChannels.get(trackCfg.id);
      if (!ch) return;
      ch.voice.trigger(midi, 0.36, triggerAt, normVel);
    } else {
      if (!this.voice) return;
      this.voice.trigger(midi, 0.36, triggerAt, normVel);
    }
    this.emitStats();

    this.clearPreviewProbe();
    const myPreviewToken = this.previewToken;
    const maxSamples = wasColdGraph ? 32 : 16;
    let samples = 0;
    this.previewProbeTimer = window.setInterval(() => {
      if (myPreviewToken !== this.previewToken) {
        if (this.previewProbeTimer !== null) {
          window.clearInterval(this.previewProbeTimer);
          this.previewProbeTimer = null;
        }
        return;
      }
      this.sampleAnalyserRms();
      this.emitStats();
      samples += 1;
      if (samples >= maxSamples && this.previewProbeTimer !== null) {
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
      trackCount: this.trackMix ? this.trackMix.tracks.length : 1,
      activeTrackId: this.activeTrackId,
      audibleTracks: this.trackMix
        ? this.trackMix.tracks.filter((t) => t.audible).map((t) => t.id)
        : undefined,
      ...this.meterSnapshot,
    };
  }

  dispose(): void {
    this.wantsPlaying = false;
    this.cancelAllScheduled();
    this.clearPreviewProbe();
    this.isPlaying = false;
    this.disposeAllTrackChannels();
    this.disposeVoice();
    this.bus?.dispose();
    this.bus = null;
    this.meterListeners.clear();
  }
}
