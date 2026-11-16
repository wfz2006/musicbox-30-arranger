import { afterEach, describe, expect, it, vi } from "vitest";
import { exportRevision, saveClientFile, validateRevision } from "./api";
import { newScore } from "./score";

describe("saveClientFile desktop vs browser paths", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses desktop pywebview save bridge when available and surfaces saved, cancelled, and error outcomes", async () => {
    const saveMock = vi
      .fn()
      .mockResolvedValueOnce({ status: "saved", filename: "custom.musicbox.json" })
      .mockResolvedValueOnce({ status: "cancelled" })
      .mockResolvedValueOnce({ status: "error", error: "磁盘只读" });

    vi.stubGlobal("window", {
      pywebview: {
        api: {
          save_workbench_file: saveMock,
        },
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      setTimeout: vi.fn(),
    });

    const blob = new Blob([JSON.stringify({ ok: true })], { type: "application/json" });
    const saved = await saveClientFile(blob, "demo.musicbox.json", "project");
    expect(saved).toEqual({ status: "saved", filename: "custom.musicbox.json" });
    expect(saveMock).toHaveBeenCalledWith("project", "demo.musicbox.json", expect.any(String));

    const cancelled = await saveClientFile(blob, "demo.mid", "midi");
    expect(cancelled).toEqual({ status: "cancelled", filename: "demo.mid" });

    const errored = await saveClientFile(blob, "demo.musicxml", "musicxml");
    expect(errored).toEqual({ status: "error", filename: "demo.musicxml", error: "磁盘只读" });
  });

  it("falls back cleanly to browser Blob anchor download when desktop bridge is absent", async () => {
    const click = vi.fn();
    const appendChild = vi.fn();
    const removeChild = vi.fn();
    vi.stubGlobal("window", {
      setTimeout: vi.fn(),
    });
    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => "blob:local-test"),
      revokeObjectURL: vi.fn(),
    });
    vi.stubGlobal("document", {
      createElement: vi.fn(() => ({ click, style: {}, href: "", download: "" })),
      body: { appendChild, removeChild },
    });

    const blob = new Blob(["MIDI"], { type: "audio/midi" });
    const outcome = await saveClientFile(blob, "song.mid", "midi");
    expect(outcome).toEqual({ status: "saved", filename: "song.mid" });
    expect(click).toHaveBeenCalledOnce();
    expect(appendChild).toHaveBeenCalledOnce();
    expect(removeChild).toHaveBeenCalledOnce();
  });

  it("strips local editor_tracks_v1 before sending score payloads to validateRevision and exportRevision", async () => {
    const sentBodies: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: { body?: string }) => {
        sentBodies.push(init?.body ?? "");
        return {
          ok: true,
          headers: { get: () => null },
          json: async () => ({ revision_id: "rev_1", passed: true, issues: [] }),
          blob: async () => new Blob(["OK"]),
        };
      })
    );

    const sc = newScore("Strip Test");
    sc.editor_tracks_v1 = {
      tracks: [
        { id: "melody", name: "旋律", timbre: "inherit", volume: 1, mute: false, solo: false },
        { id: "accompaniment", name: "伴奏", timbre: "piano", volume: 0.6, mute: true, solo: false },
      ],
      note_tracks: { a: "melody" },
    };

    await validateRevision("rev_1", sc);
    await exportRevision("rev_1", sc, "midi");

    expect(sentBodies).toHaveLength(2);
    for (const raw of sentBodies) {
      const parsed = JSON.parse(raw);
      expect("editor_tracks_v1" in parsed.score).toBe(false);
    }
  });
});
