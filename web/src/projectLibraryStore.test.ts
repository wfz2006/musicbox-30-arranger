import { describe, expect, it } from "vitest";
import { appendProjectVersion, restoreProjectVersion } from "./projectLibraryStore";
import { buildProjectSnapshot, encodeProjectFile, decodeProjectFile, type ProjectV1 } from "./projectStore";
import { newScore } from "./score";

function project(): ProjectV1 {
  const score = newScore("编曲练习");
  score.events.push({
    id: "verse", midi: 72, onset_q: "1", duration_q: "1", velocity: 73,
    part: "P1", role: "melody", voice: "1", staff: "1", source_refs: [],
  });
  score.event_count = 1;
  score.editor_tracks_v1 = {
    tracks: [{ id: "solo", name: "副旋律", timbre: "piano", volume: 0.6, solo: true, mute: false }],
    note_tracks: { verse: "solo" },
  };
  return buildProjectSnapshot({
    projectId: "practice",
    title: "编曲练习",
    mode: "arranged",
    source: { kind: "musicxml", filename: "练习.musicxml", score },
    variants: { flowing: score },
    activeScore: score,
    activeVariantKey: "flowing",
    previewSettings: { timbre: "soft_music_box", volume: 0.5, loopEnabled: true, loopStartQ: 0, loopEndQ: 4 },
    editorPosition: { playheadQ: 2, trackId: "solo", view: "flowing" },
  });
}

describe("W14 named project versions", () => {
  it("preserves project identity and forks the old draft without losing the current one", async () => {
    const before = project();
    const phase1 = appendProjectVersion(before, "初稿");
    const phase2 = appendProjectVersion({
      ...phase1,
      active_revision: { ...phase1.active_revision, score: { ...phase1.active_revision.score, events: [
        { ...phase1.active_revision.score.events[0], midi: 74, velocity: 89 },
      ] }},
      preview_settings: { ...phase1.preview_settings, volume: 0.85 },
      editor_position: { playheadQ: 3, trackId: "solo", view: "flowing" },
    }, "第二稿");
    const latest = appendProjectVersion({
      ...phase2,
      active_revision: { ...phase2.active_revision, score: { ...phase2.active_revision.score, events: [
        { ...phase2.active_revision.score.events[0], midi: 76 },
      ] }},
    }, "改稿");
    const restored = restoreProjectVersion(latest, phase1.named_versions![0].id);
    const migrated = await decodeProjectFile(await encodeProjectFile(restored));
    expect(migrated.project_id).toBe(before.project_id);
    expect(migrated.named_versions?.map(entry => entry.snapshot.active_revision.score.events[0].midi)).toEqual([72, 74, 76, 76, 72]);
    expect(migrated.named_versions?.at(-1)?.restored_from).toBe(phase1.named_versions![0].id);
    expect(migrated.named_versions?.every(entry => !("named_versions" in entry.snapshot))).toBe(true);
    expect(migrated.active_revision.score.editor_tracks_v1?.note_tracks).toEqual({ verse: "solo" });
    expect(migrated.source?.filename).toBe("练习.musicxml");
    expect(migrated.preview_settings).toEqual(before.preview_settings);
    expect(migrated.editor_position).toEqual(before.editor_position);
  });

  it("ignores nested version arrays from imported data and rejects duplicate version IDs", async () => {
    const named = appendProjectVersion(project(), "版本甲");
    const version = named.named_versions![0];
    const nested = { ...version, snapshot: { ...version.snapshot, named_versions: [version] } };
    const plain = (raw: unknown) => new Blob([JSON.stringify(raw)]);
    const output = await decodeProjectFile(plain({ ...named, named_versions: [nested] }));
    expect(output.named_versions![0].snapshot).not.toHaveProperty("named_versions");
    await expect(decodeProjectFile(plain({ ...named, named_versions: [version, version] }))).rejects.toThrow("标识无效");
  });
});
