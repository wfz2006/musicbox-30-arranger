import { describe, expect, it } from "vitest";
import {
  buildProjectSnapshot,
  loadRecentProject,
  parseProjectFile,
  ProjectFormatError,
  saveProject,
  serializeProjectFile,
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
});
