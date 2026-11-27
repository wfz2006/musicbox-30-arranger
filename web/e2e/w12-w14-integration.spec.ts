import { expect, test, type Page } from "@playwright/test";
import { buildProjectSnapshot, type ProjectV1 } from "../src/projectStore";
import { addTrackOnScore, moveNotesToTrackOnScore, updateTrackSettingsOnScore } from "../src/editorTracks";
import { newScore, type NoteEventWire } from "../src/score";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const python = path.join(root, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");

function fixture(id: string, title: string, firstMidi = 72, lastMidi = 76) {
  let score = newScore(title);
  const note = (id: string, midi: number, onset: string, role: NoteEventWire["role"]): NoteEventWire => ({
    id, midi, onset_q: onset, duration_q: "1", velocity: 100, role, source_refs: [], part: "P1", staff: "1", voice: "1",
  });
  score.events = [note("lead", firstMidi, "0", "melody"), note("back", 67, "1", "accompaniment"), note("counter", lastMidi, "3", "melody")];
  score.event_count = score.events.length;
  const changed = addTrackOnScore(score, "副旋律");
  if (!changed) throw new Error("test track");
  score = moveNotesToTrackOnScore(changed, ["counter"], "trk_1") ?? changed;
  score = updateTrackSettingsOnScore(score, "melody", { pan: -1 }) ?? score;
  score = updateTrackSettingsOnScore(score, "trk_1", { pan: 1 }) ?? score;
  return buildProjectSnapshot({ projectId: id, title, mode: "manual", source: null, variants: {}, activeScore: score,
    previewSettings: { volume: 0.65, timbre: "soft_music_box", loopEnabled: false, loopStartQ: 0, loopEndQ: 4 } });
}

async function open(page: Page, project: ProjectV1) {
  await page.getByTestId("open-project-input").setInputFiles({
    name: "fixture.musicbox.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(project)),
  });
  const discard = page.getByTestId("unsaved-discard-btn");
  const title = page.getByTestId("project-title-pill");
  await expect(page.getByTestId("open-project-input")).toHaveValue("");
  if (await discard.isVisible()) await discard.click();
  await expect(title).toContainText(project.title);
  await expect(page.getByTestId("library-save-state")).toHaveText("本地已保存");
}

async function download(page: Page, button: string, file: string) {
  const [result] = await Promise.all([page.waitForEvent("download"), page.getByTestId(button).click()]);
  await result.saveAs(file);
  return fs.readFileSync(file);
}

function peaks(bytes: Buffer, from: number, to: number) {
  const output = [0, 0];
  for (let i = Math.ceil(48_000 * from); i < Math.min(48_000 * to, (bytes.length - 44) / 4); i++) {
    for (let ch = 0; ch < 2; ch++) output[ch] = Math.max(output[ch], Math.abs(bytes.readInt16LE(44 + 4 * i + 2 * ch)));
  }
  return output;
}

test("W12-01/02/03: mixer undo, live meters, full stereo export and muted invalid note", async ({ page, browser }, info) => {
  await page.setViewportSize({ width: 1440, height: 930 });
  await page.goto("/");
  await open(page, fixture("mix-test", "三轨短谱", 72, 61));
  await page.getByTestId("workspace-mixer-tab").click();
  const gain = page.getByTestId("mix-gain-melody");
  const gainBox = (await gain.boundingBox())!;
  await page.mouse.move(gainBox.x + gainBox.width * 0.83, gainBox.y + gainBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(gainBox.x + gainBox.width * 0.73, gainBox.y + gainBox.height / 2, { steps: 6 });
  await page.mouse.up();
  await expect(gain).not.toHaveValue("0");
  await page.getByTestId("mix-undo").click();
  await expect(gain).toHaveValue("0");
  await page.getByTestId("play-pause-btn").click();
  await expect.poll(() => page.getByTestId("mix-output-melody").getAttribute("data-peak").then(Number)).toBeGreaterThan(0);
  await page.getByTestId("stop-btn").click();
  await expect.poll(() => page.getByTestId("mix-output-melody").getAttribute("data-peak").then(Number)).toBe(0);
  const full = await download(page, "mix-export-wav", info.outputPath("three-tracks.wav"));
  await page.screenshot({ path: info.outputPath("mixer.png") });
  expect(full.toString("ascii", 0, 4)).toBe("RIFF");
  expect(full.readUInt16LE(22)).toBe(2);
  expect(full.readUInt32LE(24)).toBe(48_000);
  const left = peaks(full, 0.05, 0.35);
  const right = peaks(full, 1.55, 1.85);
  expect(left[0]).toBeGreaterThan(left[1] * 8);
  expect(right[1]).toBeGreaterThan(right[0] * 8);
  await page.getByTestId("mix-mute-trk_1").click();
  const muted = await download(page, "mix-export-wav", info.outputPath("mute-counter.wav"));
  expect(peaks(muted, 1.62, 1.84)[1]).toBeLessThan(right[1] * 0.08);
  await page.getByTestId("export-menu-btn").click();
  await page.getByTestId("export-midi-btn").click();
  await expect(page.getByTestId("export-menu-btn")).toBeEnabled();
  await page.getByTestId("midi-readback-issue-item").first().click();
  await expect(page.getByTestId("midi-readback-issue-item").first()).toContainText(/pitch|61|C#4/i);
  await page.screenshot({ path: info.outputPath("muted-track-rule.png") });
  const project = info.outputPath("mix.musicbox.json");
  await download(page, "save-project-btn", project);
  const saved = JSON.parse(fs.readFileSync(project, "utf8")) as ProjectV1;
  expect(saved.active_revision.score.events).toHaveLength(3);
  expect(saved.active_revision.score.editor_tracks_v1?.tracks.find(track => track.id === "trk_1")).toMatchObject({ mute: true, pan: 1 });
  await page.getByTestId("selected-pitch-select").selectOption("60");
  await page.getByTestId("export-menu-btn").click();
  const midiPath = info.outputPath("mechanism-all-tracks.mid");
  await download(page, "export-midi-btn", midiPath);
  const exportedPitches = JSON.parse(execFileSync(python,
    ["-c", "import json,mido,sys; print(json.dumps(sorted(n.note for t in mido.MidiFile(sys.argv[1]).tracks for n in t if n.type=='note_on' and n.velocity)))", midiPath],
    { encoding: "utf-8" }));
  expect(exportedPitches).toEqual([60, 67, 72]);
  const second = await browser.newPage({ viewport: { width: 1440, height: 930 } });
  await second.goto(String(info.project.use.baseURL));
  await open(second, saved);
  await second.getByTestId("workspace-mixer-tab").click();
  await expect(second.getByTestId("mix-mute-trk_1")).toHaveAttribute("aria-pressed", "true");
  await expect(second.getByTestId("mix-pan-melody")).toHaveValue("-1");
  await second.close();
});

test("W14-01/02/03: same-title projects, archive and restore, named history, restart and portable backup", async ({ page, browser }, info) => {
  test.setTimeout(95_000);
  await page.setViewportSize({ width: 1400, height: 930 });
  const listenTo = page.getByTestId("project-version-audio");
  const library = page.getByTestId("project-library");
  const row = (id: string) => library.locator(`[data-project-id="${id}"]`);
  const show = () => page.getByTestId("project-library-open").click();
  const pitch = (expected: number) => expect(page.locator('[data-note-id="lead"]')).toHaveAttribute("data-pitch", String(expected));
  await page.goto("/");
  const first = fixture("same-a", "同名示例", 72);
  const second = fixture("same-b", "同名示例", 74);
  for (let i = 1; i <= 8; i++) await open(page, fixture(`other-${i}`, `练习 ${i}`));
  await open(page, first);
  await pitch(72);
  await open(page, second);
  await pitch(74);
  await show();
  await expect(library.getByTestId("library-row")).toHaveCount(10);
  await library.getByTestId("library-search").fill("同名");
  await expect(library.getByTestId("library-row")).toHaveCount(2);
  await row("same-a").getByTestId("library-copy").click();
  await expect(library.getByTestId("library-row")).toHaveCount(3);
  await row("same-a").getByTestId("library-rename").click();
  await row("same-a").getByTestId("library-rename-input").fill("同名示例 A");
  await row("same-a").getByTestId("library-rename-save").click();
  await expect(row("same-a")).toContainText("同名示例 A");
  await row("same-b").getByTestId("library-archive").click();
  await expect(row("same-b")).toHaveCount(0);
  await library.getByTestId("library-show-archived").click();
  await row("same-b").getByTestId("library-restore").click();
  await expect(row("same-b")).toHaveCount(0);
  await library.getByTestId("library-show-archived").click();
  await row("same-a").getByTestId("library-open").click();
  await pitch(72);
  await page.getByTestId("seek-slider").press("ArrowRight");
  await expect(page.getByTestId("playhead-readout")).toContainText("0.25q");
  await expect(page.getByTestId("library-save-state")).toHaveText("本地已保存");
  await page.reload();
  await pitch(72);
  await expect(page.getByTestId("playhead-readout")).toContainText("0.25q");
  await show();
  await row("same-b").getByTestId("library-open").click();
  await pitch(74);
  await page.getByTestId("project-versions-open").click();
  await page.getByTestId("version-name").fill("初稿");
  await page.getByTestId("version-create").click();
  await expect(page.getByTestId("version-select")).toContainText("初稿");
  await page.getByTestId("version-audition-history").click();
  await expect.poll(() => listenTo.evaluate((audio: HTMLAudioElement) => audio.duration)).toBeGreaterThan(1);
  await page.screenshot({ path: info.outputPath("named-versions.png") });
  await page.getByTestId("project-versions-close").click();
  await page.getByTestId("workspace-mixer-tab").click();
  await page.getByTestId("mix-pan-melody").press("End");
  await expect(page.getByTestId("mix-pan-melody")).toHaveValue("1");
  await page.getByTestId("project-versions-open").click();
  await page.getByTestId("version-name").fill("右声道试奏");
  await page.getByTestId("version-create").click();
  await expect(page.getByTestId("version-select").locator("option")).toHaveCount(2);
  await page.getByTestId("project-versions-close").click();
  await page.getByTestId("workspace-roll-tab").click();
  await page.getByTestId("roll-note-lead").click();
  await page.getByTestId("selected-pitch-select").selectOption("76");
  await pitch(76);
  await page.getByTestId("project-versions-open").click();
  await page.getByTestId("version-name").fill("尾稿");
  await page.getByTestId("version-create").click();
  await expect(page.getByTestId("version-select").locator("option")).toHaveCount(3);
  await page.getByTestId("version-select").selectOption({ index: 2 });
  await expect(page.getByTestId("version-diff")).toContainText("变更 1 音");
  // Delay the IndexedDB open so Escape and a second command run while restore is in flight.
  await page.evaluate(() => {
    const open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (name: string, version?: number) {
      const request = open.call(this, name, version);
      return new Proxy(request, {
        get(target, key) { return Reflect.get(target, key, target); },
        set(target, key, callback) {
          if (key === "onsuccess") {
            target.onsuccess = (event) => setTimeout(() => callback.call(target, event), 1100);
            return true;
          }
          return Reflect.set(target, key, callback, target);
        },
      });
    };
  });
  await page.getByTestId("version-restore").click();
  await expect(page.getByTestId("project-versions-close")).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("project-versions-dialog")).toBeVisible();
  await expect(page.getByTestId("version-select").locator("option")).toHaveCount(5);
  await page.getByTestId("project-versions-close").click();
  await pitch(74);
  await page.getByTestId("workspace-mixer-tab").click();
  await expect(page.getByTestId("mix-pan-melody")).toHaveValue("-1");
  const backup = info.outputPath("portable-versions.musicbox.json");
  const json = JSON.parse((await download(page, "save-project-btn", backup)).toString("utf8")) as ProjectV1;
  expect(json.named_versions).toHaveLength(5);
  expect(json.named_versions?.find(v => v.name === "恢复前的工作稿")?.snapshot.active_revision.score.editor_tracks_v1?.tracks[0].pan).toBe(1);
  const other = await browser.newPage({ viewport: { width: 1400, height: 930 } });
  await other.goto(String(info.project.use.baseURL));
  await open(other, json);
  await other.getByTestId("export-menu-btn").click();
  const restoredWav = await download(other, "export-wav-btn", info.outputPath("restored.wav"));
  expect(restoredWav.toString("ascii", 0, 4)).toBe("RIFF");
  await other.getByTestId("project-versions-open").click();
  await expect(other.getByTestId("version-select").locator("option")).toHaveCount(5);
  await other.close();
});

test("W14-03: interrupted library write can be retried without dropping the score", async ({ page }, info) => {
  await page.setViewportSize({ width: 1400, height: 930 });
  await page.goto("/");
  await open(page, fixture("quota-track", "检查保存失败"));
  await page.evaluate(() => {
    const original = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value: unknown, key: IDBValidKey) {
      if (key === "library:project:quota-track") {
        IDBObjectStore.prototype.put = original;
        throw new DOMException("simulated", "QuotaExceededError");
      }
      return original.call(this, value, key);
    };
  });
  await page.getByTestId("workspace-mixer-tab").click();
  await page.getByTestId("mix-mute-melody").click();
  await expect(page.getByTestId("autosave-error-banner")).toBeVisible();
  await expect(page.getByTestId("autosave-backup-btn")).toBeVisible();
  await expect(page.getByTestId("mix-mute-melody")).toHaveAttribute("aria-pressed", "true");
  await page.screenshot({ path: info.outputPath("write-failure.png") });
  await page.getByTestId("autosave-retry-btn").click();
  await expect(page.getByTestId("library-save-state")).toHaveText("本地已保存");
  await page.reload();
  await page.getByTestId("workspace-mixer-tab").click();
  await expect(page.getByTestId("mix-mute-melody")).toHaveAttribute("aria-pressed", "true");
});
