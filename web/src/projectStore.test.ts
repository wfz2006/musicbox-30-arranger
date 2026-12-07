import { describe, expect, it } from "vitest";
import {
  buildProjectSnapshot,
  decodeProjectFile,
  encodeProjectFile,
  loadRecentProject,
  parseProjectFile,
  ProjectFormatError,
  saveProject,
  serializeProjectFile,
  validateAndSanitizeProject,
  type ProjectStorageAdapter,
  type ProjectV1,
} from "./projectStore";
import { newScore } from "./score";

function createMemoryStorage(): {
  adapter: ProjectStorageAdapter;
  map: Map<string, ProjectV1>;
} {
  const map = new Map<string, ProjectV1>();
  return {
    map,
    adapter: {
      async put(key, value) {
        map.set(key, value);
      },
      async get(key) {
        return map.get(key) ?? null;
      },
    },
  };
}

describe("ProjectV1 serialization, validation, and IndexedDB adapter", () => {
  it("opens legacy JSON and round-trips nine candidate groups and phrase comparisons through a compact file", async () => {
    const original = newScore("稻香");
    original.events.push({
      id: "lead", midi: 72, onset_q: "0", duration_q: "1", velocity: 88,
      part: "P1", role: "melody", voice: "1", staff: "1", source_refs: [],
    });
    const groups = Array.from({ length: 9 }, (_, i) => {
      const edited = structuredClone(original);
      edited.events[0].velocity = 70 + i;
      return {
        group_id: `g${i + 1}`, label: `方案 ${i + 1}`, created_at: "2026-11-27", options: {},
        selected: null, analysis: {}, changes: { audit: "sample".repeat(160_000) },
        snapshots: { sparse: original }, edited_variants: { sparse: edited }, active_variant: "sparse" as const,
      };
    });
    const comparison = {
      id: "cmp", name: "A/B 副歌", slotKey: "sparse:g5", fromMeasure: 1, toMeasure: 1,
      before: original, after: groups[4].edited_variants.sparse, summary: "试奏降低力度",
    };
    const snapshot = buildProjectSnapshot({
      projectId: "nine", title: "稻香", mode: "arranged", source: { filename: "稻香.mid", kind: "midi", score: original },
      variants: {}, activeScore: groups[8].edited_variants.sparse, arrangementGroups: groups, activeGroupId: "g9",
      activeVariantKey: "sparse", phraseComparisons: [comparison],
      previewSettings: { timbre: "piano", volume: 0.6, loopEnabled: false, loopStartQ: 0, loopEndQ: 4 },
    });
    const legacy = await decodeProjectFile(new Blob([JSON.stringify(snapshot, null, 2)]));
    const file = await encodeProjectFile(legacy);
    const envelope = JSON.parse(await file.text());
    expect(envelope.encoding).toBe("gzip+base64");
    expect(file.size).toBeLessThan(envelope.byte_length);
    const restored = await decodeProjectFile(file);
    expect(restored).toEqual(legacy);
    expect(restored.phrase_comparisons?.[0].name).toBe("A/B 副歌");
    expect(restored.arrangement_groups?.map(g => g.edited_variants.sparse?.events[0].velocity))
      .toEqual([70, 71, 72, 73, 74, 75, 76, 77, 78]);
    for (const malformed of [{ ...envelope, byte_length: 100 }, { ...envelope, payload: envelope.payload.slice(0, -16) }]) {
      await expect(decodeProjectFile(new Blob([JSON.stringify(malformed)]))).rejects.toThrow(ProjectFormatError);
    }
  });

  it("saves manual score with null source, empty variants, preview settings, and strips paths without trusted pass tickets", async () => {
    const score = newScore("Handmade Song");
    score.events.push({
      id: "usr_00001",
      midi: 72,
      onset_q: "0",
      duration_q: "1/2",
      role: "melody",
      source_refs: [],
      part: "P1",
      voice: "1",
      staff: "1",
    });
    score.event_count = 1;
    score.metadata = {
      ...score.metadata,
      source_path: "D:\\secret\\path\\song.musicxml",
      ref_url: "https://example.com/private",
    };

    const project = buildProjectSnapshot({
      projectId: "proj-test-1",
      title: "C:\\Users\\demo\\Music\\Handmade Song.musicbox.json",
      mode: "manual",
      source: null,
      variants: {},
      activeScore: score,
      previewSettings: {
        timbre: "glockenspiel",
        volume: 0.42,
        loopEnabled: true,
        loopStartQ: 0,
        loopEndQ: 4,
      },
    });

    const jsonText = serializeProjectFile(project);
    expect(jsonText).not.toContain("D:\\\\secret");
    expect(jsonText).not.toContain("https://example.com");
    expect(jsonText).not.toContain("C:\\\\Users");
    expect(jsonText).not.toContain("passed");

    const parsed = parseProjectFile(jsonText);
    expect(parsed.schema_version).toBe(1);
    expect(parsed.title).toBe("Handmade Song.musicbox.json");
    expect(parsed.source).toBeNull();
    expect(parsed.variants).toEqual({});
    expect(parsed.active_revision.score.events[0].id).toBe("usr_00001");
    expect(parsed.preview_settings).toEqual({
      timbre: "glockenspiel",
      volume: 0.42,
      loopEnabled: true,
      loopStartQ: 0,
      loopEndQ: 4,
    });

    const mem = createMemoryStorage();
    await saveProject(parsed, mem.adapter);
    const loaded = await loadRecentProject(mem.adapter);
    expect(loaded).not.toBeNull();
    expect(loaded!.title).toBe("Handmade Song.musicbox.json");
    expect(loaded!.preview_settings.timbre).toBe("glockenspiel");
  });

  it("rejects corrupted JSON and missing schema fields safely", () => {
    expect(() => parseProjectFile("{bad json")).toThrow(ProjectFormatError);
    expect(() =>
      parseProjectFile(JSON.stringify({ schema_version: 99, active_revision: {} }))
    ).toThrow(ProjectFormatError);
    expect(() =>
      parseProjectFile(
        JSON.stringify({
          schema_version: 1,
          active_revision: {
            score: {
              schema_version: 1,
              parts: ["P1"],
              part_names: { P1: "P1" },
              total_q: "4",
              measures: [],
              tempos: [],
              events: [{ id: "", midi: 72, onset_q: "0", duration_q: "1" }],
            },
          },
        })
      )
    ).toThrow(ProjectFormatError);
  });

  it("propagates storage failures for UI backup handling and returns null when stored entry is corrupt", async () => {
    const score = newScore();
    const project = buildProjectSnapshot({
      projectId: "proj-fail",
      title: "Fail Test",
      mode: "manual",
      source: null,
      variants: {},
      activeScore: score,
      previewSettings: {
        timbre: "music_box",
        volume: 0.75,
        loopEnabled: false,
        loopStartQ: 0,
        loopEndQ: 4,
      },
    });

    const failingStorage: ProjectStorageAdapter = {
      async put() {
        throw new Error("QuotaExceededError: Simulated IDB write failure");
      },
      async get() {
        return { corrupted: true } as unknown as ProjectV1;
      },
    };

    await expect(saveProject(project, failingStorage)).rejects.toThrow("QuotaExceededError");
    await expect(loadRecentProject(failingStorage)).resolves.toBeNull();
  });

  it("round-trips W3 multiple arrangement groups, edited sparse/flowing drafts, custom draft, and quantized source while keeping raw source untouched", () => {
    const rawSource = newScore("Raw Performed MIDI");
    rawSource.events = [
      {
        id: "src_1",
        midi: 72,
        onset_q: "13/48",
        duration_q: "41/96",
        role: "source",
        part: "T1_C0",
        voice: "1",
        staff: "1",
        source_refs: [],
      },
    ];
    rawSource.event_count = 1;

    const quantSource = newScore("Quantized Copy");
    quantSource.events = [{ ...rawSource.events[0], onset_q: "1/4", duration_q: "1/2" }];
    quantSource.event_count = 1;

    const snapSparse = newScore("G1 Sparse");
    const editedSparse = newScore("G1 Sparse Edited");
    editedSparse.events.push({
      id: "usr_00001",
      midi: 74,
      onset_q: "0",
      duration_q: "1",
      role: "melody",
      part: "P1",
      voice: "1",
      staff: "1",
      source_refs: [],
    });
    editedSparse.event_count = 1;

    const snapFlowing = newScore("G1 Flowing");
    const editedFlowing = newScore("G1 Flowing Edited");
    editedFlowing.events.push({
      id: "usr_00002",
      midi: 76,
      onset_q: "1",
      duration_q: "1",
      role: "melody",
      part: "P1",
      voice: "1",
      staff: "1",
      source_refs: [],
    });
    editedFlowing.event_count = 1;

    const customDraft = newScore("Unverified Source Copy");
    customDraft.tempos = [{ onset_q: "0", quarter_bpm: "40", source: "score" }];

    const project = buildProjectSnapshot({
      projectId: "proj-w3",
      title: "W3 Piano Project",
      mode: "arranged",
      source: { filename: "demo.mid", kind: "midi", score: rawSource },
      variants: { sparse: editedSparse, flowing: editedFlowing },
      activeScore: editedFlowing,
      melodyPart: "T1_C0",
      arrangeSelection: { transpose: 0, timeScale: "2", melodyPart: "T1_C0" },
      previewSettings: {
        timbre: "piano",
        volume: 0.8,
        loopEnabled: true,
        loopStartQ: 4,
        loopEndQ: 8,
      },
      arrangementGroups: [
        {
          group_id: "grp_1",
          label: "#1 T1_C0 · tr 0 · 2x",
          created_at: "2026-11-16T02:00:00Z",
          options: { melody_part: "T1_C0", used_quantized: true },
          selected: { transpose_semitones: 0, time_scale: "2" },
          analysis: {},
          changes: {},
          snapshots: { sparse: snapSparse, flowing: snapFlowing },
          edited_variants: { sparse: editedSparse, flowing: editedFlowing },
          active_variant: "flowing",
        },
      ],
      activeGroupId: "grp_1",
      activeVariantKey: "flowing",
      customDraft,
      quantizedSource: { grid_den: 4, changed_count: 1, score: quantSource },
    });

    const json = serializeProjectFile(project);
    const loaded = parseProjectFile(json);

    expect(loaded.source?.score.events[0].onset_q).toBe("13/48");
    expect(loaded.quantized_source?.score.events[0].onset_q).toBe("1/4");
    expect(loaded.arrangement_groups).toHaveLength(1);
    expect(loaded.arrangement_groups?.[0].edited_variants.sparse?.events[0].midi).toBe(74);
    expect(loaded.arrangement_groups?.[0].edited_variants.flowing?.events[0].midi).toBe(76);
    expect(loaded.custom_draft?.tempos[0].quarter_bpm).toBe("40");
    expect(loaded.active_group_id).toBe("grp_1");
    expect(loaded.active_variant_key).toBe("flowing");
  });

  it("persists music_box_warm and preserves legacy timbres while sanitizing invalid timbre IDs", () => {
    const score = newScore("Warm Box");
    const warmProj = buildProjectSnapshot({
      projectId: "proj-warm",
      title: "Warm Box",
      mode: "manual",
      source: null,
      variants: { target: score },
      activeScore: score,
      previewSettings: {
        timbre: "music_box_warm",
        volume: 0.65,
        loopEnabled: false,
        loopStartQ: 0,
        loopEndQ: 4,
      },
    });
    const parsedWarm = parseProjectFile(serializeProjectFile(warmProj));
    expect(parsedWarm.preview_settings.timbre).toBe("music_box_warm");

    const invalidParsed = parseProjectFile(
      serializeProjectFile({
        ...warmProj,
        preview_settings: { ...warmProj.preview_settings, timbre: "nonexistent" as unknown as "music_box" },
      })
    );
    expect(invalidParsed.preview_settings.timbre).toBe("music_box");
  });

  it("isolates editor_tracks_v1 across sparse & flowing variants while keeping source raw and opening legacy v1 cleanly", () => {
    const rawSource = newScore("Source");
    rawSource.events = [
      { id: "src_1", midi: 72, onset_q: "0", duration_q: "1", role: "melody", source_refs: [], part: "P1", voice: "1", staff: "1" },
    ];
    rawSource.event_count = 1;

    const sparse = newScore("Sparse");
    sparse.events = [
      { id: "sp_1", midi: 72, onset_q: "0", duration_q: "1/2", role: "melody", source_refs: [], part: "P1", voice: "1", staff: "1" },
    ];
    sparse.event_count = 1;
    sparse.editor_tracks_v1 = {
      tracks: [
        { id: "melody", name: "旋律", timbre: "inherit", volume: 1, mute: false, solo: false },
        { id: "accompaniment", name: "伴奏", timbre: "inherit", volume: 1, mute: false, solo: false },
        { id: "trk_sp", name: "稀疏自定义轨", timbre: "piano", volume: 0.7, mute: false, solo: false },
      ],
      note_tracks: { sp_1: "trk_sp", stale_deleted_id: "trk_sp" },
    };

    const flowing = newScore("Flowing");
    flowing.events = [
      { id: "fl_1", midi: 74, onset_q: "0", duration_q: "1/2", role: "melody", source_refs: [], part: "P1", voice: "1", staff: "1" },
    ];
    flowing.event_count = 1;

    const snap = buildProjectSnapshot({
      projectId: "proj-tracks",
      title: "Tracks",
      mode: "arranged",
      source: { filename: "src.mid", kind: "midi", score: rawSource },
      variants: { sparse, flowing },
      activeScore: sparse,
      arrangementGroups: [
        {
          group_id: "g1",
          label: "#1",
          created_at: "2026-11-17T00:00:00Z",
          options: {},
          selected: {},
          analysis: {},
          changes: {},
          snapshots: { sparse, flowing },
          edited_variants: { sparse, flowing },
          active_variant: "sparse",
        },
      ],
      activeGroupId: "g1",
      activeVariantKey: "sparse",
      previewSettings: { timbre: "music_box", volume: 0.75, loopEnabled: false, loopStartQ: 0, loopEndQ: 4 },
    });

    const parsed = parseProjectFile(serializeProjectFile(snap));
    expect("editor_tracks_v1" in parsed.source!.score).toBe(false);
    expect(parsed.arrangement_groups![0].edited_variants.sparse!.editor_tracks_v1?.tracks.map((t) => t.id)).toContain("trk_sp");
    expect(parsed.arrangement_groups![0].edited_variants.sparse!.editor_tracks_v1?.note_tracks).toEqual({ sp_1: "trk_sp" });
    expect("editor_tracks_v1" in parsed.arrangement_groups![0].edited_variants.flowing!).toBe(false);
  });

  it("preserves slashes in group labels, project titles, and named versions while still redacting real paths", () => {
    const score = newScore("3/4拍 练习");
    const snap = buildProjectSnapshot({
      projectId: "proj-slash-labels",
      title: "3/4拍 A/B 对比",
      mode: "arranged",
      source: { filename: "C:\\Users\\alice\\Music\\waltz.mid", kind: "midi", score },
      variants: { sparse: score },
      activeScore: score,
      arrangementGroups: [
        {
          group_id: "grp_1",
          label: "#1 · P1/staff=1/voice=1 · tr +0 · 1/2x · 1/4q量化副本",
          created_at: "2026-12-05T00:00:00Z",
          options: {},
          selected: {},
          analysis: {},
          changes: {},
          snapshots: { sparse: score },
          edited_variants: { sparse: score },
          active_variant: "sparse",
        },
      ],
      activeGroupId: "grp_1",
      activeVariantKey: "sparse",
      previewSettings: { timbre: "music_box", volume: 0.75, loopEnabled: false, loopStartQ: 0, loopEndQ: 4 },
      namedVersions: [
        {
          id: "ver-1",
          name: "A/B 副歌 1/2x",
          created_at: "2026-12-05T00:00:00Z",
          snapshot: {
            schema_version: 1,
            project_id: "proj-slash-labels",
            title: "3/4拍 A/B 对比",
            updated_at: "2026-12-05T00:00:00Z",
            mode: "manual",
            source: null,
            variants: {},
            active_revision: { score, arrange_selection: null },
            preview_settings: { timbre: "music_box", volume: 0.75, loopEnabled: false, loopStartQ: 0, loopEndQ: 4 },
          },
        },
      ],
    });

    const parsed = parseProjectFile(serializeProjectFile(snap));
    expect(parsed.title).toBe("3/4拍 A/B 对比");
    expect(parsed.source?.filename).toBe("waltz.mid");
    expect(parsed.arrangement_groups?.[0]?.label).toBe("#1 · P1/staff=1/voice=1 · tr +0 · 1/2x · 1/4q量化副本");
    expect(parsed.named_versions?.[0]?.name).toBe("A/B 副歌 1/2x");

    const withAbsTitle = validateAndSanitizeProject({
      ...parsed,
      title: "C:\\Users\\alice\\secret\\demo.musicbox.json",
    });
    expect(withAbsTitle.title).toBe("demo.musicbox.json");
  });

  it("rejects malformed projects with non-positive measure nominal_q or length_q", () => {
    const score = newScore("BadMeasure");
    const bad = {
      ...score,
      measures: [{ ...score.measures[0], nominal_q: "0", length_q: "0", end_q: "0" }],
    };
    expect(() =>
      buildProjectSnapshot({
        projectId: "proj-bad-measure",
        title: "BadMeasure",
        mode: "manual",
        source: null,
        variants: {},
        activeScore: bad,
        previewSettings: { timbre: "music_box", volume: 0.75, loopEnabled: false, loopStartQ: 0, loopEndQ: 4 },
      })
    ).toThrow(ProjectFormatError);
  });
});
