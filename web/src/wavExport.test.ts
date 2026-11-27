import { describe, expect, it } from "vitest";
import { effectiveTrackGain } from "./audioMixer";
import { buildAuditionMix, updateTrackSettingsOnScore } from "./editorTracks";
import { encodeStereoPcm16 } from "./wavExport";

describe("W12 stereo mix", () => {
  it("round-trips optional mixer settings while preserving legacy gain", () => {
    const oldScore = { events: [{ id: "n", role: "melody" }] };
    const attenuated = updateTrackSettingsOnScore(oldScore, "melody", { volume: 0.55 })!;
    const revised = updateTrackSettingsOnScore(attenuated, "melody", { gainDb: -6, pan: 0.75 })!;
    const reloaded = JSON.parse(JSON.stringify(revised));
    const [oldTrack] = buildAuditionMix(attenuated, "piano").tracks;
    const [newTrack] = buildAuditionMix(reloaded, "piano").tracks;
    expect(effectiveTrackGain(oldTrack)).toBe(0.55);
    expect(newTrack.pan).toBe(0.75);
    expect(effectiveTrackGain(newTrack) / effectiveTrackGain(oldTrack)).toBeCloseTo(0.501187, 6);
    const reset = updateTrackSettingsOnScore(reloaded, "melody", { gainDb: 0, pan: 0 });
    expect(reset).toEqual(attenuated);
    expect(updateTrackSettingsOnScore(attenuated, "melody", { gainDb: 0, pan: 0 })).toBeNull();
  });

  it("writes a standard interleaved, little-endian PCM16 WAV", async () => {
    const blob = encodeStereoPcm16(new Float32Array([0.5, -1]), new Float32Array([-0.5, 2]), 48000);
    const view = new DataView(await blob.arrayBuffer());
    expect(view.getUint32(0)).toBe(0x52494646); // RIFF
    expect(view.getUint32(4, true)).toBe(44);
    expect(view.getUint32(8)).toBe(0x57415645); // WAVE
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(2);
    expect(view.getUint32(24, true)).toBe(48000);
    expect(view.getUint32(28, true)).toBe(192000);
    expect(view.getUint16(32, true)).toBe(4);
    expect(view.getUint32(40, true)).toBe(8);
    expect([44, 46, 48, 50].map(i => view.getInt16(i, true))).toEqual([16384, -16384, -32768, 32767]);
  });
});
