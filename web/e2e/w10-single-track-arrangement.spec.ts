import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const python = path.join(root, ".venv", ...(process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"]));
const midi = () => execFileSync(python, ["-B", "-c", "import runpy,sys; sys.stdout.buffer.write(runpy.run_path('tests/test_w10_arrangement_tracks.py')['golden_midi']())"], { cwd: root });

test("B01/B02/A06: hear source roles, keep locked corrections, ignore a stale analysis and generate both variants", async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.getByTestId("score-file-input").setInputFiles({ name: "golden-single-track.mid", mimeType: "audio/midi", buffer: midi() });
  await page.getByTestId("voice-analyze-btn").click({ timeout: 9000 });
  const notes = page.locator("[data-note-id]");
  const g = notes.and(page.locator('[data-pitch="67"][data-onset-q="6"]'));
  const e = notes.and(page.locator('[data-pitch="76"][data-onset-q="6"]'));
  const correctedBass = notes.and(page.locator('[data-pitch="64"][data-onset-q="4"]'));
  await expect(g).toHaveAttribute("data-voice-role", "melody");
  await expect(e).toHaveAttribute("data-voice-role", "accompaniment");
  await page.getByTestId("source-audition-scope-select").selectOption("bass");
  await page.getByTestId("play-pause-btn").click();
  await expect.poll(() => page.evaluate(() => window.__musicboxAudioStats?.scheduledNotes)).toBe(4);
  await page.getByTestId("play-pause-btn").click();
  await correctedBass.click();
  await page.getByTestId("voice-assign-bass").click();
  await page.getByTestId("voice-lock-btn").click();
  await expect(correctedBass).toHaveAttribute("data-voice-locked", "true");
  await page.getByTestId("voice-undo-btn").click();
  await expect(correctedBass).toHaveAttribute("data-voice-locked", "false");
  await page.getByTestId("voice-redo-btn").click();
  await expect(correctedBass).toHaveAttribute("data-voice-locked", "true");
  const sourceOnly = info.outputPath("b02-source-only-with-lock.musicbox.json");
  const [sourceDownload] = await Promise.all([page.waitForEvent("download"), page.getByTestId("save-project-btn").click()]);
  await sourceDownload.saveAs(sourceOnly);
  await page.getByTestId("open-project-input").setInputFiles(sourceOnly);
  await expect(page.getByTestId("voice-analyze-btn")).toBeVisible();
  await expect(correctedBass).toHaveAttribute("data-voice-locked", "true");
  let allow!: () => void;
  let arrived!: () => void;
  const request = new Promise<void>((resolve) => { arrived = resolve; });
  const release = new Promise<void>((resolve) => { allow = resolve; });
  await page.route("**/api/v1/analyze-voices", async (route) => {
    const result = await route.fetch();
    arrived();
    await release;
    await route.fulfill({ response: result });
  });
  await page.getByTestId("voice-analyze-btn").click();
  try {
    await request;
    const f = notes.and(page.locator('[data-pitch="53"][data-onset-q="5"]'));
    await f.click();
    await page.getByTestId("voice-assign-accompaniment").click();
    await page.getByTestId("voice-lock-btn").click();
    const response = page.waitForResponse("**/api/v1/analyze-voices");
    allow();
    await response;
    await expect(f).toHaveAttribute("data-voice-role", "accompaniment");
  } finally {
    allow();
  }
  for (const [voice, note] of [["melody", g], ["accompaniment", e]] as const) {
    await note.click();
    await page.getByTestId(`voice-assign-${voice}`).click();
    await page.getByTestId("voice-lock-btn").click();
    await expect(note).toHaveAttribute("data-voice-locked", "true");
  }
  await page.getByTestId("advanced-arrange-toggle").click();
  await page.getByTestId("arrange-timescale-select").selectOption("1");
  await page.getByTestId("arrange-transpose-select").selectOption("0");
  await page.screenshot({ path: info.outputPath("b02-voice-roles.png") });
  const arranged = page.waitForResponse("**/api/v1/arrange");
  await page.getByTestId("voice-generate-btn").click();
  const reply = await arranged;
  expect(reply.ok()).toBe(true);
  const result = await reply.json();
  expect(result.status).toBe("ok");
  expect(Object.keys(result.variants).sort()).toEqual(["flowing", "sparse"]);
  for (const variant of Object.values(result.variants) as any[]) {
    expect(variant.events.filter((n: any) => n.role === "melody" && n.onset_q === "6").map((n: any) => n.original_midi)).toEqual([67]);
  }
  const project = info.outputPath("b02-corrected.musicbox.json");
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("save-project-btn").click()]);
  await download.saveAs(project);
  const json = JSON.parse(fs.readFileSync(project, "utf8"));
  expect(Object.values(json.source_roles_v1.overrides).filter((v: any) => v.locked)).toHaveLength(4);
  await page.reload();
  await page.getByTestId("open-project-input").setInputFiles(project);
  await page.getByTestId("view-tab-source").click();
  await expect(correctedBass).toHaveAttribute("data-voice-locked", "true");
});
