import { afterEach, describe, expect, it, vi } from "vitest";
import { saveClientFile } from "./api";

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
});
