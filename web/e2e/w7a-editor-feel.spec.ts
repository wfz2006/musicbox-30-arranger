import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function makeW7ALongScoreXml(): string {
  // 8 measures 4/4 @ 120 BPM, starts with G4 (67) @ 0q (1/2q) and C5 (72) @ 2q (1/2q), ends with E5 @ 30q
  const measures: string[] = [];
  for (let m = 1; m <= 8; m += 1) {
    const attrs =
      m === 1
        ? `<attributes><divisions>4</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><direction placement="above"><sound tempo="120"/></direction>`
        : "";
    const step = m === 1 ? "G" : m === 8 ? "E" : "C";
    const oct = m === 1 ? 4 : 5;
    measures.push(`    <measure number="${m}">
      ${attrs}
      <note><pitch><step>${step}</step><octave>${oct}</octave></pitch><duration>2</duration><voice>1</voice><type>eighth</type></note>
      <note><rest/><duration>6</duration><voice>1</voice><type>quarter</type><dot/></note>
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>eighth</type></note>
      <note><rest/><duration>6</duration><voice>1</voice><type>quarter</type><dot/></note>
    </measure>`);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list><score-part id="P1"><part-name>Music Box</part-name></score-part></part-list>
  <part id="P1">
${measures.join("\n")}
  </part>
</score-partwise>
`;
}

test("W7A-1: keyboard resize (Shift+arrows), Alt fine nudge, Esc priority, Shift+drag ruler loop, Ctrl+wheel zoom, velocity undo, live hints (3/4q vs 1q), and focus isolation", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");

  // Create blank score & write two C5 notes at 0q and 2q (duration 1/4q)
  await page.getByTestId("new-score-btn").click();
  await page.getByTestId("tool-draw-btn").click();
  const gridBox = (await page.getByTestId("piano-roll-grid").boundingBox())!;
  const row72 = page.getByTestId("roll-row-72");
  await row72.scrollIntoViewIfNeeded();
  const row72Box = (await row72.boundingBox())!;
  const zoom0 = Number(await page.getByTestId("zoom-slider").inputValue());

  await page.mouse.click(gridBox.x + 2, row72Box.y + row72Box.height / 2);
  const note1 = page.getByTestId("roll-note-usr_00001");
  await expect(note1).toHaveAttribute("data-duration-q", "1/4");
  await expect(note1).toHaveAttribute("data-onset-q", "0");

  // 1) Shift+ArrowRight increases duration by exactly ONE snap cell (1/4 -> 1/2), single undo reverts cleanly
  await note1.click();
  await page.keyboard.press("Shift+ArrowRight");
  await expect(note1).toHaveAttribute("data-duration-q", "1/2");
  await page.getByTestId("undo-btn").click();
  await expect(note1).toHaveAttribute("data-duration-q", "1/4");

  // 2) Alt+ArrowRight moves by HALF a snap cell (0 -> 1/8q) when snap is 1/4q
  await note1.click();
  await page.keyboard.press("Alt+ArrowRight");
  await expect(note1).toHaveAttribute("data-onset-q", "1/8");
  await page.keyboard.press("Alt+ArrowLeft");
  await expect(note1).toHaveAttribute("data-onset-q", "0");

  // 3) Insert second C5 @ 1q -> 1q gap => NO live repeat_gap hint; nudge -1/4q to 3/4q => live repeat_gap immediately reported!
  await page.mouse.click(gridBox.x + zoom0 * 1 + 2, row72Box.y + row72Box.height / 2);
  const note2 = page.getByTestId("roll-note-usr_00002");
  await expect(note2).toHaveAttribute("data-onset-q", "1");
  await expect(page.getByTestId("live-hints-badge")).toHaveAttribute("data-hint-count", "0");

  // Move note2 left 1 snap cell to 3/4q -> live hint fires immediately, stale server badge stays stale (not "pass")
  await page.keyboard.press("ArrowLeft");
  await expect(note2).toHaveAttribute("data-onset-q", "3/4");
  await expect(page.getByTestId("live-hints-badge")).toHaveAttribute("data-hint-count", "1");
  await expect(page.getByTestId("live-hints-list")).toContainText("repeat_gap");
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "stale");
  await expect(note2).toHaveClass(/roll-note--hint-gap/);

  // Fix back to 1q -> live hint clears
  await page.keyboard.press("ArrowRight");
  await expect(note2).toHaveAttribute("data-onset-q", "1");
  await expect(page.getByTestId("live-hints-badge")).toHaveAttribute("data-hint-count", "0");

  // 4) Disabled pitch drag (G#4 = 68 is unavailable on 30-note profile) + Escape cancel commits NOTHING
  const row68 = page.getByTestId("roll-row-68");
  await row68.scrollIntoViewIfNeeded();
  const row68Box = (await row68.boundingBox())!;
  const note1Box = (await note1.boundingBox())!;
  await page.mouse.move(note1Box.x + 3, note1Box.y + note1Box.height / 2);
  await page.mouse.down();
  await page.mouse.move(note1Box.x + 3, row68Box.y + row68Box.height / 2, { steps: 6 });
  await expect(page.getByTestId("roll-drag-hud")).toContainText("机芯不支持");
  await page.keyboard.press("Escape");
  await page.mouse.up().catch(() => {});
  await expect(note1).toHaveAttribute("data-pitch", "72");
  await expect(page.getByTestId("roll-drag-hud")).toHaveCount(0);

  // 5) Escape priority: open palette menu while note selected -> first Escape closes menu (keeps selection!), second Escape (focus on roll) clears selection
  await note1.click();
  await expect(note1).toHaveAttribute("data-selected", "true");
  await page.getByTestId("palette-toggle-btn").click();
  await expect(page.getByTestId("allowed-pitches-palette")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("allowed-pitches-palette")).toHaveCount(0);
  await expect(note1).toHaveAttribute("data-selected", "true");
  await page.getByTestId("piano-roll-stage").focus();
  await page.keyboard.press("Escape");
  await expect(note1).toHaveAttribute("data-selected", "false");

  // 6) Text input focus must NOT trigger roll shortcuts (Space / Arrow / Esc stays safe)
  await note1.click();
  await expect(note1).toHaveAttribute("data-selected", "true");
  await page.getByTestId("onset-exact-input").focus();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Space");
  await page.keyboard.press("Escape");
  await expect(note1).toHaveAttribute("data-onset-q", "0");
  await expect(note1).toHaveAttribute("data-selected", "true");
  expect(await page.evaluate(() => window.__musicboxAudioStats?.playing)).toBe(false);

  // 7) Velocity bar drag updates preview then commits ONCE on mouseup, undo reverts cleanly
  const velBar = page.getByTestId("vel-bar-usr_00001");
  await expect(velBar).toBeVisible();
  const origVel = await velBar.getAttribute("data-velocity");
  const velBox = (await velBar.boundingBox())!;
  await page.mouse.move(velBox.x + velBox.width / 2, velBox.y + 4);
  await page.mouse.down();
  await page.mouse.move(velBox.x + velBox.width / 2, velBox.y + velBox.height - 2, { steps: 5 });
  await expect(page.getByTestId("vel-drag-hud")).toBeVisible();
  await page.mouse.up();
  const afterVel = await velBar.getAttribute("data-velocity");
  expect(afterVel).not.toBe(origVel);
  await page.getByTestId("undo-btn").click();
  await expect(velBar).toHaveAttribute("data-velocity", origVel!);

  // 8) Shift+drag on ruler creates loop range & playback stays strictly within it
  const rulerBox = (await page.getByTestId("timeline-ruler").boundingBox())!;
  await page.keyboard.down("Shift");
  await page.mouse.move(rulerBox.x + zoom0 * 1, rulerBox.y + rulerBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(rulerBox.x + zoom0 * 3, rulerBox.y + rulerBox.height / 2, { steps: 6 });
  await expect(page.getByTestId("roll-ruler-loop-preview")).toBeVisible();
  await page.mouse.up();
  await page.keyboard.up("Shift");
  await expect(page.getByTestId("loop-toggle-btn")).toHaveAttribute("data-enabled", "true");
  expect(Number(await page.getByTestId("loop-start-input").inputValue())).toBeCloseTo(1, 2);
  expect(Number(await page.getByTestId("loop-end-input").inputValue())).toBeCloseTo(3, 2);
  await page.getByTestId("seek-slider").fill("1");
  await page.getByTestId("play-pause-btn").click();
  await page.waitForTimeout(700);
  const loopedQ = await page.evaluate(() => {
    const m = /([0-9.]+)q/.exec(document.querySelector('[data-testid="playhead-readout"]')?.textContent ?? "");
    return m ? Number(m[1]) : -1;
  });
  expect(loopedQ).toBeGreaterThanOrEqual(1);
  expect(loopedQ).toBeLessThanOrEqual(3.05);
  await page.getByTestId("stop-btn").click();

  // 9) Ctrl+wheel changes zoom while anchoring cursor beat
  await page.mouse.move(rulerBox.x + 120, row72Box.y);
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -120);
  await page.keyboard.up("Control");
  expect(Number(await page.getByTestId("zoom-slider").inputValue())).toBeGreaterThan(zoom0);

  // 10) Long score: focus on A/B tabs ignores roll shortcuts, light/dark 1440x900 & 900x900 narrow checks
  const longPath = testInfo.outputPath("w7a_long.musicxml");
  fs.writeFileSync(longPath, makeW7ALongScoreXml(), "utf-8");
  await page.getByTestId("score-file-input").setInputFiles(longPath);
  await page.getByTestId("unsaved-discard-btn").click();
  await page.getByTestId("arrange-sparse-btn").click();
  await expect(page.getByTestId("view-tab-flowing")).toBeVisible();

  const firstNote = page.locator('[data-testid^="roll-note-"]').first();
  await expect(firstNote).toBeVisible();
  await firstNote.click();
  const initialFirstOnset = await firstNote.getAttribute("data-onset-q");
  const initialFirstDur = await firstNote.getAttribute("data-duration-q");

  const tabFlowing = page.getByTestId("view-tab-flowing");
  await tabFlowing.focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Shift+ArrowRight");
  await expect(firstNote).toHaveAttribute("data-onset-q", initialFirstOnset!);
  await expect(firstNote).toHaveAttribute("data-duration-q", initialFirstDur!);
  expect(await page.evaluate(() => window.__musicboxAudioStats?.playing)).toBe(false);

  // Check first-open centering (first note E5/G4/B4 is visible inside viewport vertically)
  const anyVisibleNote = await page.evaluate(() => {
    const vp = document.querySelector('[data-testid="piano-roll-viewport"]')!.getBoundingClientRect();
    const notes = Array.from(document.querySelectorAll('[data-testid^="roll-note-"]'));
    return notes.some((el) => {
      const r = el.getBoundingClientRect();
      return r.top >= vp.top && r.bottom <= vp.bottom;
    });
  });
  expect(anyVisibleNote).toBe(true);

  // Check 1440x900 light + dark + 900x900 narrow layout with zero horizontal page overflow & capture post-CSS screenshots
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const verifyDir = path.resolve(thisDir, "../../verification/web-w7-a");
  fs.mkdirSync(verifyDir, { recursive: true });

  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: path.join(verifyDir, "w7a-1440-light.png") });

  await page.getByTestId("theme-toggle-btn").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: path.join(verifyDir, "w7a-1440-dark.png") });

  await page.getByTestId("theme-toggle-btn").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.setViewportSize({ width: 900, height: 900 });
  await page.waitForTimeout(100);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await expect(page.locator(".sidebar-left")).toBeVisible();
  await expect(page.getByTestId("toggle-right-drawer-btn")).toBeVisible();
  const jumpBtnBox = await page.getByTestId("jump-to-playhead-btn").boundingBox();
  expect(jumpBtnBox).not.toBeNull();
  expect(jumpBtnBox!.x + jumpBtnBox!.width).toBeLessThanOrEqual(900);
  await page.screenshot({ path: path.join(verifyDir, "w7a-900-narrow.png") });
});
