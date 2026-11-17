import { expect, test, type Locator, type Page } from "@playwright/test";
import fs from "node:fs";

function makeTwoTrackMusicXml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list><score-part id="P1"><part-name>Music Box</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>4</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <direction placement="above"><sound tempo="120"/></direction>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>E</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
    </measure>
  </part>
</score-partwise>`;
}

async function dragRangeRealPointer(
  page: Page,
  slider: Locator,
  ratioEnd: number,
  options?: { release?: boolean; returnToStart?: boolean; steps?: number }
): Promise<{ before: number; afterDrag: number; inputValues: number[] }> {
  const release = options?.release ?? true;
  const returnToStart = options?.returnToStart ?? false;
  const steps = options?.steps ?? 12;

  await slider.scrollIntoViewIfNeeded();
  const before = Number(await slider.inputValue());
  await slider.evaluate((el) => {
    const win = window as unknown as { __w7r1SliderInputs?: number[] };
    win.__w7r1SliderInputs = [];
    const onInput = (ev: Event) => {
      win.__w7r1SliderInputs?.push(Number((ev.target as HTMLInputElement).value));
    };
    (el as unknown as { __w7r1Cleanup?: () => void }).__w7r1Cleanup?.();
    el.addEventListener("input", onInput);
    (el as unknown as { __w7r1Cleanup?: () => void }).__w7r1Cleanup = () => {
      el.removeEventListener("input", onInput);
    };
  });

  const box = (await slider.boundingBox())!;
  const ratioNow = await slider.evaluate((el) => {
    const inp = el as HTMLInputElement;
    return (Number(inp.value) - Number(inp.min)) / Math.max(1e-6, Number(inp.max) - Number(inp.min));
  });
  const inset = 8;
  const startX = box.x + inset + (box.width - 2 * inset) * ratioNow;
  const endX = box.x + inset + (box.width - 2 * inset) * ratioEnd;
  const midY = box.y + box.height / 2;

  await page.mouse.move(startX, midY);
  await page.mouse.down();
  await page.mouse.move(endX, midY, { steps });
  if (returnToStart) {
    await page.mouse.move(startX, midY, { steps });
  }
  if (release) {
    await page.mouse.up();
  }

  const afterDrag = Number(await slider.inputValue());
  const inputValues = await page.evaluate(
    () => ((window as unknown as { __w7r1SliderInputs?: number[] }).__w7r1SliderInputs ?? [])
  );
  await slider.evaluate((el) => {
    (el as unknown as { __w7r1Cleanup?: () => void }).__w7r1Cleanup?.();
  });

  return { before, afterDrag, inputValues };
}

test("W7R1-1: continuous pointer drags on track volume and note inspector velocity commit once, support start==end noop and keyboard", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await page.getByTestId("new-score-btn").click();
  await expect(page.getByTestId("undo-btn")).toBeDisabled();

  // Add a note (C5) -> selected with default velocity 90
  await page.getByTestId("palette-toggle-btn").click();
  await page.getByTestId("insert-palette-pitch-btn").click();
  await page.getByTestId("palette-toggle-btn").click();
  await expect(page.getByTestId("undo-btn")).toBeEnabled();

  // 1) Melody track volume: real pointer drag across >= 4 values from 100% -> ~15%
  const volSlider = page.getByTestId("track-volume-melody");
  const volDrag = await dragRangeRealPointer(page, volSlider, 0.15);
  expect(volDrag.before).toBe(1);
  expect(new Set(volDrag.inputValues).size).toBeGreaterThanOrEqual(4);
  expect(volDrag.afterDrag).toBeGreaterThanOrEqual(0.1);
  expect(volDrag.afterDrag).toBeLessThanOrEqual(0.25);

  // One Undo restores 100% (1); one Redo restores exact dragged final value
  await page.getByTestId("undo-btn").click();
  await expect(volSlider).toHaveValue("1");
  await page.getByTestId("redo-btn").click();
  await expect(volSlider).toHaveValue(String(volDrag.afterDrag));

  // Drag away and back to exact start -> ZERO extra undo entry!
  await dragRangeRealPointer(page, volSlider, 0.75, { returnToStart: true });
  await expect(volSlider).toHaveValue(String(volDrag.afterDrag));
  await page.getByTestId("undo-btn").click();
  await expect(volSlider).toHaveValue("1");

  // Keyboard interaction still commits cleanly
  await volSlider.focus();
  await volSlider.press("ArrowLeft");
  await expect(volSlider).toHaveValue("0.95");
  await page.getByTestId("undo-btn").click();
  await expect(volSlider).toHaveValue("1");

  // 2) Right inspector velocity: real pointer drag across >= 4 values from 90 -> ~19
  const velSlider = page.getByTestId("inspector-velocity-slider");
  const velReadout = page.getByTestId("inspector-velocity-val");
  await expect(velSlider).toHaveValue("90");
  await expect(velReadout).toHaveText("90");

  const velDrag = await dragRangeRealPointer(page, velSlider, 0.14);
  expect(velDrag.before).toBe(90);
  expect(new Set(velDrag.inputValues).size).toBeGreaterThanOrEqual(4);
  expect(velDrag.afterDrag).toBeGreaterThanOrEqual(14);
  expect(velDrag.afterDrag).toBeLessThanOrEqual(28);
  await expect(velReadout).toHaveText(String(velDrag.afterDrag));

  // One Undo restores 90; one Redo restores final value
  await page.getByTestId("undo-btn").click();
  await expect(velSlider).toHaveValue("90");
  await expect(velReadout).toHaveText("90");
  await page.getByTestId("redo-btn").click();
  await expect(velSlider).toHaveValue(String(velDrag.afterDrag));
  await expect(velReadout).toHaveText(String(velDrag.afterDrag));

  // Click exact start thumb -> drag away and back to start on velocity -> ZERO extra undo record!
  await page.getByTestId("undo-btn").click();
  await expect(velSlider).toHaveValue("90");
  await dragRangeRealPointer(page, velSlider, 0.25, { returnToStart: true });
  await expect(velSlider).toHaveValue("90");
  // Wait: if zero extra undo record was created, clicking Undo now reverts note insertion (note vanishes)!
  await page.getByTestId("undo-btn").click();
  await expect(page.getByTestId("roll-note-usr_00001")).toHaveCount(0);
});

test("W7R1-2: pointercancel and mid-drag target/score change roll back preview & live gain cleanly while other track keeps playing", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");

  const xmlPath = testInfo.outputPath("two_track_r1_cancel.musicxml");
  fs.writeFileSync(xmlPath, makeTwoTrackMusicXml(), "utf-8");
  await page.getByTestId("open-box-draft-input").setInputFiles(xmlPath);
  await page.getByTestId("loop-start-input").fill("0");
  await page.getByTestId("loop-end-input").fill("4");
  await page.getByTestId("loop-toggle-btn").click();

  await page.getByTestId("roll-note-src_00002").click();
  await page.getByTestId("move-selection-track-select").selectOption("accompaniment");
  await page.getByTestId("move-selection-track-btn").click();
  await page.getByTestId("roll-note-src_00001").click();

  // Clear setup history by reopening from clean state? Actually track last note state & undo availability after clean baseline
  // Start live loop playback
  await page.getByTestId("play-pause-btn").click();
  await expect
    .poll(async () => page.evaluate(() => window.__musicboxAudioStats?.peakRms ?? 0), { timeout: 6_000 })
    .toBeGreaterThan(0.0005);

  const volSlider = page.getByTestId("track-volume-melody");
  // Hold drag down to ~20% without releasing
  const dragMid = await dragRangeRealPointer(page, volSlider, 0.2, { release: false });
  expect(new Set(dragMid.inputValues).size).toBeGreaterThanOrEqual(4);
  expect(dragMid.afterDrag).toBeLessThanOrEqual(0.3);

  // Live gain previewed smoothly on melody while accompaniment stays at 1 and transport continues!
  await expect
    .poll(async () => (await page.evaluate(() => window.__musicboxAudioStats?.trackGains?.melody ?? 1)))
    .toBeLessThanOrEqual(0.3);
  expect(await page.evaluate(() => window.__musicboxAudioStats?.trackGains?.accompaniment)).toBe(1);
  expect(await page.evaluate(() => window.__musicboxAudioStats?.playing)).toBe(true);

  // Cancel gesture via pointercancel + release mouse
  await volSlider.dispatchEvent("pointercancel");
  await page.mouse.up();

  await expect(volSlider).toHaveValue("1");
  await expect
    .poll(async () => await page.evaluate(() => window.__musicboxAudioStats?.trackGains?.melody))
    .toBe(1);
  expect(await page.evaluate(() => window.__musicboxAudioStats?.playing)).toBe(true);

  // Undo step after cancelled drag MUST still undo the accompaniment move (NOT any phantom volume step!)
  await page.getByTestId("stop-btn").click();

  // Inspector velocity pointercancel reverts cleanly & leaves no history
  const velSlider = page.getByTestId("inspector-velocity-slider");
  const velReadout = page.getByTestId("inspector-velocity-val");
  const velMid = await dragRangeRealPointer(page, velSlider, 0.2, { release: false });
  expect(velMid.afterDrag).toBeLessThan(40);
  await expect(velReadout).toHaveText(String(velMid.afterDrag));

  await velSlider.dispatchEvent("pointercancel");
  await page.mouse.up();
  await expect(velSlider).toHaveValue("90");
  await expect(velReadout).toHaveText("90");

  // Single Undo MUST immediately undo the earlier move of src_00002 -> proving ZERO history from cancelled drags!
  await page.getByTestId("undo-btn").click();
  await expect(page.getByTestId("roll-note-src_00002")).toHaveAttribute("data-track-id", "melody");
  await expect(page.getByTestId("undo-btn")).toBeDisabled();

  // Target note switch mid-drag must abort preview and NEVER leak preview velocity into either note!
  await page.getByTestId("roll-note-src_00001").click();
  const velBeforeNoteSwitch = await dragRangeRealPointer(page, velSlider, 0.25, { release: false });
  expect(velBeforeNoteSwitch.afterDrag).toBeLessThan(45);
  await page.getByTestId("roll-note-src_00002").evaluate((el) => (el as HTMLElement).click());
  await expect(velSlider).toHaveValue("90");
  await expect(velReadout).toHaveText("90");
  await page.mouse.up();
  await expect(velSlider).toHaveValue("90");
  await page.getByTestId("roll-note-src_00001").click();
  await expect(velSlider).toHaveValue("90");

  // Modal / score switch mid-drag must abort preview cleanly without late commit on cancel or discard
  const velBeforeModal = await dragRangeRealPointer(page, velSlider, 0.25, { release: false });
  expect(velBeforeModal.afterDrag).toBeLessThan(45);
  await page.getByTestId("new-score-btn").evaluate((el) => (el as HTMLElement).click());
  await expect(page.getByTestId("unsaved-prompt-modal")).toBeVisible();
  await page.mouse.up();
  await page.getByTestId("unsaved-cancel-btn").click();
  await expect(velSlider).toHaveValue("90");
  await expect(page.getByTestId("undo-btn")).toBeDisabled();

  // Confirmed new-score switch mid-drag discards old score & never commits even if pointer moves left while still held
  const velBeforeScoreSwitch = await dragRangeRealPointer(page, velSlider, 0.25, { release: false });
  expect(velBeforeScoreSwitch.afterDrag).toBeLessThan(45);
  await page.getByTestId("new-score-btn").evaluate((el) => (el as HTMLElement).click());
  await expect(page.getByTestId("unsaved-prompt-modal")).toBeVisible();
  await page.mouse.move(10, 10, { steps: 4 });
  await expect(page.getByTestId("undo-btn")).toBeDisabled();
  await page.getByTestId("unsaved-discard-btn").evaluate((el) => (el as HTMLElement).click());
  await page.mouse.up();
  await expect(page.getByTestId("undo-btn")).toBeDisabled();
});

test("W7R1-3: undo of new custom track falls back activeTrackId to melody, redo keeps valid target, and direct write lands on displayed active track", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await page.getByTestId("new-score-btn").click();

  const melodyRow = page.getByTestId("track-row-melody");
  await expect(melodyRow).toHaveAttribute("data-active", "true");
  await expect(melodyRow).toContainText("当前");

  // 1) Add new empty custom track -> auto-selected -> Undo -> trk_1 vanishes, melody shows "当前" -> write note lands in melody!
  await page.getByTestId("add-track-btn").click();
  const trk1Row = page.getByTestId("track-row-trk_1");
  await expect(trk1Row).toBeVisible();
  await expect(trk1Row).toHaveAttribute("data-active", "true");
  await expect(melodyRow).toHaveAttribute("data-active", "false");

  await page.getByTestId("undo-btn").click();
  await expect(trk1Row).toHaveCount(0);
  await expect(melodyRow).toHaveAttribute("data-active", "true");
  await expect(melodyRow).toContainText("当前");
  expect(await page.evaluate(() => window.__musicboxAudioStats?.activeTrackId)).toBe("melody");

  // Re-do restores trk_1 cleanly while active track remains valid ("melody") without adding extra history
  await page.getByTestId("redo-btn").click();
  await expect(trk1Row).toBeVisible();
  await expect(melodyRow).toHaveAttribute("data-active", "true");
  await expect(melodyRow).toContainText("当前");

  // Verify Undo fallback followed by direct write places the note on the shown active track ("melody")
  await page.getByTestId("undo-btn").click();
  await expect(trk1Row).toHaveCount(0);
  await expect(melodyRow).toHaveAttribute("data-active", "true");

  await page.getByTestId("palette-toggle-btn").click();
  await page.getByTestId("insert-palette-pitch-btn").click();
  await expect(page.getByTestId("roll-note-usr_00001")).toHaveAttribute("data-track-id", "melody");

  // Conversely, when trk_1 exists and an unrelated volume edit is undone/redone, trk_1 stays active!
  await page.getByTestId("add-track-btn").click();
  await expect(trk1Row).toHaveAttribute("data-active", "true");
  await page.getByTestId("track-volume-melody").focus();
  await page.getByTestId("track-volume-melody").press("ArrowLeft");
  await expect(page.getByTestId("track-volume-melody")).toHaveValue("0.95");

  await page.getByTestId("undo-btn").click();
  await expect(page.getByTestId("track-volume-melody")).toHaveValue("1");
  await expect(trk1Row).toHaveAttribute("data-active", "true");
  await expect(trk1Row).toContainText("当前");
  expect(await page.evaluate(() => window.__musicboxAudioStats?.activeTrackId)).toBe("trk_1");
});
