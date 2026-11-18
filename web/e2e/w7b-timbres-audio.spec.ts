import { expect, test } from "@playwright/test";

test("W7B-1: 4 local timbres emit audio, velocity dynamics affect RMS, shared key preview works, and stop/rapid-switch never resurrect audio", async ({ page }) => {
  const externalUrls: string[] = [];
  page.on("request", (req) => {
    const url = req.url();
    if (!url.startsWith("http://127.0.0.1:") && !url.startsWith("blob:") && !url.startsWith("data:")) {
      externalUrls.push(url);
    }
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");

  // Verify all 5 timbre options exist (4 W7B + soft_music_box from W9)
  const optionValues = await page
    .getByTestId("timbre-select")
    .locator("option")
    .evaluateAll((els) => els.map((e) => (e as HTMLOptionElement).value));
  expect(optionValues).toEqual(["music_box", "music_box_warm", "soft_music_box", "piano", "glockenspiel"]);

  // New score -> draw weak note (vel 24) and loud note (vel 124), verify velocity affects audible RMS
  await page.getByTestId("new-score-btn").click();
  await page.getByTestId("tool-draw-btn").click();
  const gridBox = (await page.getByTestId("piano-roll-grid").boundingBox())!;
  const row72 = page.getByTestId("roll-row-72");
  await row72.scrollIntoViewIfNeeded();
  const row72Box = (await row72.boundingBox())!;

  await page.mouse.click(gridBox.x + 2, row72Box.y + row72Box.height / 2);
  const note1 = page.getByTestId("roll-note-usr_00001");
  await expect(note1).toBeVisible();

  // Set weak velocity (24) and play briefly
  await page.getByTestId("inspector-velocity-slider").fill("24");
  await expect(note1).toHaveAttribute("data-velocity", "24");
  await page.getByTestId("volume-slider").fill("0.8");
  await page.getByTestId("timbre-select").selectOption("music_box");

  await page.getByTestId("play-pause-btn").click();
  await expect
    .poll(async () => page.evaluate(() => window.__musicboxAudioStats?.peakRms ?? 0), { timeout: 6_000 })
    .toBeGreaterThan(0.0005);
  await page.waitForTimeout(250);
  const softPeak = await page.evaluate(() => window.__musicboxAudioStats?.peakRms ?? 0);
  await page.getByTestId("stop-btn").click();
  await expect.poll(async () => page.evaluate(() => window.__musicboxAudioStats?.playing)).toBe(false);

  // Increase velocity (124) on a freshly triggered playhead from 0 -> higher RMS signal than velocity=24
  await page.getByTestId("inspector-velocity-slider").fill("124");
  await expect(note1).toHaveAttribute("data-velocity", "124");
  await page.getByTestId("timbre-select").selectOption("music_box_warm");
  await page.waitForTimeout(100);
  await page.getByTestId("seek-slider").fill("0");
  await page.getByTestId("play-pause-btn").click();
  await page.waitForTimeout(300);
  const warmStrongStats = await page.evaluate(() => window.__musicboxAudioStats);
  expect(warmStrongStats?.timbre).toBe("music_box_warm");
  expect(warmStrongStats?.peakRms ?? 0).toBeGreaterThan(softPeak);

  // Switch through piano and glockenspiel while playing -> continues cleanly without crashing
  await page.getByTestId("timbre-select").selectOption("piano");
  await page.waitForTimeout(180);
  expect(await page.evaluate(() => window.__musicboxAudioStats?.playing)).toBe(true);
  await page.getByTestId("timbre-select").selectOption("glockenspiel");
  await page.waitForTimeout(180);
  expect(await page.evaluate(() => window.__musicboxAudioStats?.timbre)).toBe("glockenspiel");

  // Stop clears playback cleanly; rapid timbre switching while stopped MUST NOT restart playback!
  await page.getByTestId("stop-btn").click();
  await expect.poll(async () => page.evaluate(() => window.__musicboxAudioStats?.playing)).toBe(false);
  await page.getByTestId("timbre-select").selectOption("music_box_warm");
  await page.getByTestId("timbre-select").selectOption("music_box");
  await page.waitForTimeout(200);
  expect(await page.evaluate(() => window.__musicboxAudioStats?.playing)).toBe(false);

  // Piano key click uses shared voice factory and keeps playing=false
  const key76 = page.getByTestId("piano-key-76");
  await key76.click();
  await expect
    .poll(async () => page.evaluate(() => window.__musicboxAudioStats?.lastRms ?? 0), { timeout: 3_000 })
    .toBeGreaterThan(0);
  expect(await page.evaluate(() => window.__musicboxAudioStats?.playing)).toBe(false);

  // Reload persistence check for music_box_warm
  await page.getByTestId("timbre-select").selectOption("music_box_warm");
  await page.waitForTimeout(250);
  await page.reload();
  await expect(page.getByTestId("timbre-select")).toHaveValue("music_box_warm");
  expect(externalUrls).toEqual([]);
});
