import * as Tone from "tone";
import { createAuditionBus, createAuditionChannel, effectiveTrackGain, resolveAuditionTrackId } from "./audioMixer";
import { buildAuditionMix } from "./editorTracks";
import { collectLoopScheduledEvents, filterScoreEventsForAudition, getAuditionTailEnd } from "./playback";
import { fractionToNumber, parseFraction, quarterToSeconds, type ScoreWire } from "./score";
import type { AuditionTimbre } from "./timbres";

const SAMPLE_RATE = 48_000;
const HEADER_BYTES = 44;
const BYTES_PER_FRAME = 4;
const MAX_SECONDS = 15 * 60;

export interface AuditionWavOptions {
  timbre: AuditionTimbre;
  volume: number;
  fromQ?: number;
  toQ?: number;
  maxBytes?: number;
  filter?: Parameters<typeof filterScoreEventsForAudition>[1];
}

export function encodeStereoPcm16(left: Float32Array, right: Float32Array, sampleRate: number): Blob {
  if (left.length !== right.length) throw new Error("WAV 的左右声道长度不一致。");
  const dataBytes = left.length * BYTES_PER_FRAME;
  const bytes = new Uint8Array(HEADER_BYTES + dataBytes);
  const view = new DataView(bytes.buffer);
  const label = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) bytes[offset + i] = value.charCodeAt(i);
  };
  label(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  label(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 2, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * BYTES_PER_FRAME, true);
  view.setUint16(32, BYTES_PER_FRAME, true);
  view.setUint16(34, 16, true);
  label(36, "data");
  view.setUint32(40, dataBytes, true);
  const sample = (value: number) => Math.round(Math.max(-1, Math.min(1, value)) * (value < 0 ? 32768 : 32767));
  for (let i = 0; i < left.length; i++) {
    const offset = HEADER_BYTES + i * BYTES_PER_FRAME;
    view.setInt16(offset, sample(left[i]), true);
    view.setInt16(offset + 2, sample(right[i]), true);
  }
  return new Blob([bytes], { type: "audio/wav" });
}

/** Render the same track routing and synths as live playback without changing
 * its transport or global Tone context. A bounded range plays once. */
export async function renderAuditionWav(
  score: ScoreWire,
  options: AuditionWavOptions,
  onProgress?: (ratio: number) => void,
): Promise<Blob> {
  const totalQ = fractionToNumber(parseFraction(score.total_q));
  const fromQ = options.fromQ ?? 0;
  const toQ = options.toQ ?? totalQ;
  if (!Number.isFinite(fromQ) || !Number.isFinite(toQ) || fromQ < 0 || toQ <= fromQ || toQ > totalQ) {
    throw new Error("WAV 试听范围超出谱面。");
  }
  const mix = buildAuditionMix(score, options.timbre);
  const notes = collectLoopScheduledEvents(filterScoreEventsForAudition(score, options.filter), score.tempos, fromQ, toQ);
  const writtenEnd = notes.reduce((latest, note) => Math.max(latest, note.offsetSec + note.durationSec), 0);
  const rangeEnd = options.toQ === undefined ? 0 : quarterToSeconds(toQ, score.tempos) - quarterToSeconds(fromQ, score.tempos);
  const end = Math.max(writtenEnd, rangeEnd, getAuditionTailEnd(notes, mix, options.timbre));
  // A little room for the limiter's lookahead at the end of the release.
  const duration = Math.max(0.25, end + 0.04);
  const frames = Math.ceil(duration * SAMPLE_RATE);
  const maxBytes = options.maxBytes ?? Number.POSITIVE_INFINITY;
  if (duration > MAX_SECONDS || HEADER_BYTES + frames * BYTES_PER_FRAME > maxBytes) {
    throw new Error("试听时长超出单个 WAV 文件的大小上限。请缩短导出范围。");
  }
  const context = new Tone.OfflineContext(2, frames / SAMPLE_RATE, SAMPLE_RATE);
  const bus = createAuditionBus(context, options.volume, false);
  const channels = new Map(mix.tracks.filter(track => effectiveTrackGain(track) > 0)
    .map(track => [track.id, createAuditionChannel(track, bus.gain, false)]));
  try {
    for (const note of notes) {
      const channel = channels.get(resolveAuditionTrackId(mix, note));
      channel?.voice.trigger(note.midi, note.durationSec, note.offsetSec, note.velocity);
    }
    // Tone's offline clock advances one 128-sample block per tick; report progress from
    // that clock so a long render (a 3-minute piece can take minutes) is visibly alive.
    const progressTimer = onProgress
      ? window.setInterval(() => {
          const ratio = Math.max(0, Math.min(1, context.currentTime / duration));
          onProgress(ratio);
        }, 250)
      : null;
    let rendered: Awaited<ReturnType<typeof context.render>>;
    try {
      rendered = await context.render();
    } finally {
      if (progressTimer !== null) window.clearInterval(progressTimer);
    }
    onProgress?.(1);
    try {
      return encodeStereoPcm16(rendered.getChannelData(0), rendered.getChannelData(1), rendered.sampleRate);
    } finally {
      rendered.dispose();
    }
  } finally {
    for (const channel of channels.values()) channel.dispose();
    bus.dispose();
    context.dispose();
  }
}
