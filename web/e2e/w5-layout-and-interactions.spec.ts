import { expect, test } from "@playwright/test";
import fs from "node:fs";

function makeLongArrangeXmlWithOctaveAt75Over4(): string {
  // 10 measures of 4/4 (40q) @ 80 BPM -> with 2x time scale becomes 80q @ 160 BPM
  // Beat 75/4 = 18.75q sits inside measure 5 (starts at 16q), offset 2.75q (11/4q) at divisions=4 -> 11 divs
  // Put D7 (MIDI 98) at 75/4q so beam search octave-folds D7 -> D6 (86) at target_onset_q = "75/2" (37.5q)!
  const measures: string[] = [];
  for (let m = 1; m <= 10; m += 1) {
    const tempoTag = m === 1 ? `<direction placement="above"><sound tempo="80"/></direction>` : "";
    const attrs =
      m === 1
        ? `<attributes><divisions>4</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>`
        : "";
    if (m === 5) {
      // Bar 5 spans 16q..20q (16 divisions). Note 1 at div 0 (len 4), rest div 7, D7 at div 11 (len 4), rest div 1.
      measures.push(`    <measure number="5">
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
      <note><rest/><duration>7</duration><voice>1</voice><type>quarter</type><dot/><dot/></note>
      <note><pitch><step>D</step><octave>7</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
      <note><rest/><duration>1</duration><voice>1</voice><type>16th</type></note>
    </measure>`);
    } else if (m === 10) {
      measures.push(`    <measure number="10">
      <note><pitch><step>E</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
      <note><rest/><duration>4</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>G</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
      <note><rest/><duration>4</duration><voice>1</voice><type>quarter</type></note>
    </measure>`);
    } else {
      measures.push(`    <measure number="${m}">
      ${attrs}
      ${tempoTag}
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
      <note><rest/><duration>4</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
      <note><rest/><duration>4</duration><voice>1</voice><type>quarter</type></note>
    </measure>`);
    }
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
  <part id="P1">
${measures.join("\n")}
  </part>
</score-partwise>
`;
}

function makeShortPrecisionAndA6Xml(): string {
  // 1 bar, divisions=16:
  // A6 (93) @ 1q dur=1/4q, plus two 1/16q sibling notes C5@0 and D5@2q
  return `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list><score-part id="P1"><part-name>W5 Drag Box</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>16</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <direction placement="above"><sound tempo="120"/></direction>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>1</duration><voice>1</voice><type>64th</type></note>
      <note><rest/><duration>15</duration><voice>1</voice><type>eighth</type><dot/><dot/></note>
      <note><pitch><step>A</step><octave>6</octave></pitch><duration>4</duration><voice>1</voice><type>16th</type></note>
      <note><rest/><duration>12</duration><voice>1</voice><type>eighth</type><dot/></note>
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>1</duration><voice>1</voice><type>64th</type></note>
      <note><rest/><duration>31</duration><voice>1</voice><type>quarter</type><dot/><dot/><dot/></note>
    </measure>
  </part>
</score-partwise>
`;
}

test("W5-A: responsive workbench geometry at 1280x800, 1440x900, and 1024x768 with zero layout jump and focus restoration", async ({ page }, testInfo) => {
  const xmlPath = testInfo.outputPath("long_arrange.musicxml");
  fs.writeFileSync(xmlPath, makeLongArrangeXmlWithOctaveAt75Over4(), "utf-8");

  // 1) Check 1440x900 manual mode first
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.getByTestId("new-score-btn").click();
  await expect(page.getByTestId("source-status")).toContainText("手工编谱");
  await expect(page.getByTestId("editor-notice")).toBeVisible();
  const rulerManualY = (await page.getByTestId("timeline-ruler").boundingBox())!.y;

  // Trigger another lightweight notice (unavailable pitch click) -> ruler Y MUST NOT jump
  await page.getByTestId("tool-draw-btn").click();
  const row54Loc = page.getByTestId("roll-row-54");
  await row54Loc.scrollIntoViewIfNeeded();
  const row54 = (await row54Loc.boundingBox())!;
  const gridManual = (await page.getByTestId("piano-roll-grid").boundingBox())!;
  await page.mouse.click(gridManual.x + 20, row54.y + row54.height / 2);
  await expect(page.getByTestId("editor-notice")).toContainText("不在 30 音机芯可用音范围内");
  const rulerAfterNoticeY = (await page.getByTestId("timeline-ruler").boundingBox())!.y;
  expect(Math.abs(rulerAfterNoticeY - rulerManualY)).toBeLessThanOrEqual(1);

  // 2) Import long arranged score -> switch to flowing -> test 1280x800 strict geometry
  await page.getByTestId("score-file-input").setInputFiles(xmlPath);
  await expect(page.getByTestId("arrange-sparse-btn")).toBeVisible();
  if ((await page.getByTestId("advanced-arrange-toggle").getAttribute("aria-expanded")) !== "true") {
    await page.getByTestId("advanced-arrange-toggle").click();
  }
  await page.getByTestId("arrange-timescale-select").selectOption("2");
  await page.getByTestId("arrange-transpose-select").selectOption("0");
  await page.getByTestId("arrange-sparse-btn").click();
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "pass");
  await page.getByTestId("view-tab-flowing").click();

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.waitForTimeout(100);
  const metrics1280 = await page.evaluate(() => {
    const vp = document.querySelector('[data-testid="piano-roll-viewport"]')!;
    const ruler = document.querySelector('[data-testid="timeline-ruler"]')!;
    const flowingTab = document.querySelector('[data-testid="view-tab-flowing"]')!.getBoundingClientRect();
    const sourceTab = document.querySelector('[data-testid="view-tab-source"]')!.getBoundingClientRect();
    const vr = vp.getBoundingClientRect();
    const rr = ruler.getBoundingClientRect();
    const visibleGridBottom = Math.min(vr.bottom, window.innerHeight);
    return {
      rulerTop: rr.top,
      rollWidth: vr.width,
      visibleGridHeight: visibleGridBottom - rr.bottom,
      bodyScrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      flowingTabRatio: flowingTab.width / flowingTab.height,
      sourceTabRatio: sourceTab.width / sourceTab.height,
      titleText: document.querySelector(".brand-title")?.textContent ?? "",
    };
  });
  expect(metrics1280.rulerTop).toBeLessThanOrEqual(240);
  expect(metrics1280.rollWidth).toBeGreaterThanOrEqual(740);
  expect(metrics1280.visibleGridHeight).toBeGreaterThanOrEqual(440);
  expect(metrics1280.bodyScrollWidth).toBeLessThanOrEqual(metrics1280.innerWidth);
  expect(metrics1280.flowingTabRatio).toBeGreaterThan(1.5);
  expect(metrics1280.sourceTabRatio).toBeGreaterThan(1.5);
  expect(metrics1280.titleText).not.toContain("W3");

  // Scroll horizontally to end of score and confirm end note is visible & clickable AND keys stay sticky on left
  const tailNote = page.locator('[data-testid^="roll-note-"]').last();
  await tailNote.scrollIntoViewIfNeeded();
  await tailNote.click();
  await expect(tailNote).toHaveAttribute("data-selected", "true");
  const keysBoxAtEnd = await page.locator(".roll-keys").boundingBox();
  const vpBoxAtEnd = await page.getByTestId("piano-roll-viewport").boundingBox();
  expect(keysBoxAtEnd && vpBoxAtEnd ? Math.abs(keysBoxAtEnd.x - vpBoxAtEnd.x) : 999).toBeLessThanOrEqual(1);

  // 3) Check 1024x768 narrow drawer accessibility & focus restoration
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.waitForTimeout(100);
  const narrowMetrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(narrowMetrics.scrollWidth).toBeLessThanOrEqual(narrowMetrics.innerWidth);
  const drawerTrigger = page.getByTestId("toggle-right-drawer-btn");
  await expect(drawerTrigger).toBeVisible();
  await expect(page.getByTestId("right-inspector-panel")).toHaveCount(0);

  await drawerTrigger.click();
  await expect(page.getByTestId("right-inspector-panel")).toBeVisible();
  await expect(page.getByTestId("close-right-drawer-btn")).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(page.getByTestId("right-inspector-panel")).toHaveCount(0);
  await expect(drawerTrigger).toBeFocused();
});

test("W5-B1: drag snap-line & HUD, A6->G#6 invalid preview without silent coercion/commit, distinct resize, 1/16q preservation, and pointercancel cleanup", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  const xmlPath = testInfo.outputPath("drag_precision.musicxml");
  fs.writeFileSync(xmlPath, makeShortPrecisionAndA6Xml(), "utf-8");
  await page.getByTestId("open-box-draft-input").setInputFiles(xmlPath);
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "pass");
  await page.getByTestId("tool-select-btn").click();

  const validateCallsDuringDrag: number[] = [];
  page.on("request", (req) => {
    if (new URL(req.url()).pathname === "/api/v1/validate") {
      validateCallsDuringDrag.push(1);
    }
  });

  // 1) Grab C5 (1/16q) by left body and drag +2q horizontally -> untouched D5 stays 1/16q, own duration stays 1/16q
  const shortC5 = page.getByTestId("roll-note-src_00001");
  const shortD5 = page.getByTestId("roll-note-src_00003");
  await expect(shortC5).toHaveAttribute("data-duration-q", "1/16");
  const c5Box = (await shortC5.boundingBox())!;
  const zoom = Number(await page.getByTestId("zoom-slider").inputValue());
  await shortC5.click();
  const revBefore = await page.getByTestId("revision-badge").innerText();
  validateCallsDuringDrag.length = 0;

  await page.mouse.move(c5Box.x + 3, c5Box.y + c5Box.height / 2);
  await page.mouse.down();
  await page.mouse.move(c5Box.x + 3 + zoom * 2, c5Box.y + c5Box.height / 2, { steps: 6 });

  // During preview: HUD + snap guide + ghost visible, revision untouched, 0 validate requests
  await expect(page.getByTestId("roll-drag-hud")).toBeVisible();
  await expect(page.getByTestId("roll-drag-hud")).toHaveAttribute("data-edit-kind", "move");
  await expect(page.getByTestId("roll-drag-hud")).toHaveAttribute("data-pitch-valid", "true");
  await expect(page.getByTestId("roll-snap-guide")).toBeVisible();
  await expect(page.getByTestId("roll-drag-ghost")).toBeVisible();
  await expect(page.getByTestId("revision-badge")).toHaveText(revBefore);
  expect(validateCallsDuringDrag).toEqual([]);

  await page.mouse.up();
  await expect(page.getByTestId("roll-drag-hud")).toHaveCount(0);
  await expect(shortC5).toHaveAttribute("data-onset-q", "2");
  await expect(shortC5).toHaveAttribute("data-duration-q", "1/16");
  await expect(shortD5).toHaveAttribute("data-duration-q", "1/16");

  // Single undo reverts C5 back to 0q
  await page.getByTestId("undo-btn").click();
  await expect(shortC5).toHaveAttribute("data-onset-q", "0");

  // 2) Drag A6 (src_00002, 1/4q) vertically onto disallowed G#6 (92)
  const noteA6 = page.getByTestId("roll-note-src_00002");
  await expect(noteA6).toHaveAttribute("data-pitch", "93");
  await noteA6.scrollIntoViewIfNeeded();
  const boxA6 = (await noteA6.boundingBox())!;
  const row92 = (await page.getByTestId("roll-row-92").boundingBox())!;
  const startX = boxA6.x + 3;
  await page.mouse.move(startX, boxA6.y + boxA6.height / 2);
  await page.mouse.down();
  await page.mouse.move(startX, row92.y + row92.height / 2, { steps: 8 });

  await expect(page.getByTestId("roll-drag-hud")).toBeVisible();
  await expect(page.getByTestId("roll-drag-hud")).toHaveAttribute("data-pitch-valid", "false");
  await expect(page.getByTestId("roll-drag-hud")).toContainText("G#6");
  await expect(page.getByTestId("roll-drag-hud")).toContainText("机芯不支持");
  await expect(page.getByTestId("inspector-drag-preview")).toContainText("G#6");

  await page.mouse.up();
  // Draft keeps target unavailable pitch 92 (G#6), NOT silently coerced back to A6 or G6
  await expect(noteA6).toHaveAttribute("data-pitch", "92");
  await page.getByTestId("export-menu-btn").click();
  await page.getByTestId("export-midi-btn").click();
  await expect(page.getByTestId("midi-readback-status")).toHaveAttribute("data-status", "fail");

  // Fix back with 1 undo -> A6 restored
  await page.getByTestId("undo-btn").click();
  await expect(noteA6).toHaveAttribute("data-pitch", "93");

  // 3) pointercancel during drag clears transient HUD/ghost and commits NOTHING
  const revPreCancel = await page.getByTestId("revision-badge").innerText();
  const boxA6Again = (await noteA6.boundingBox())!;
  await page.mouse.move(boxA6Again.x + 3, boxA6Again.y + boxA6Again.height / 2);
  await page.mouse.down();
  await page.mouse.move(boxA6Again.x + 3, row92.y + row92.height / 2, { steps: 6 });
  await expect(page.getByTestId("roll-drag-hud")).toBeVisible();

  await page.evaluate(() => {
    window.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 1, bubbles: true }));
    document.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 1, bubbles: true }));
  });
  await page.mouse.up().catch(() => {});

  await expect(page.getByTestId("roll-drag-hud")).toHaveCount(0);
  await expect(page.getByTestId("roll-snap-guide")).toHaveCount(0);
  await expect(page.getByTestId("inspector-drag-preview")).toHaveCount(0);
  await expect(noteA6).toHaveAttribute("data-pitch", "93");
  await expect(page.getByTestId("revision-badge")).toHaveText(revPreCancel);

  // 4) Grab resize handle of A6 and stretch duration -> distinct resize HUD ("时值") & commits new duration
  const handleA6 = (await page.getByTestId("note-resize-handle-src_00002").boundingBox())!;
  await page.mouse.move(handleA6.x + handleA6.width / 2, handleA6.y + handleA6.height / 2);
  await page.mouse.down();
  await page.mouse.move(handleA6.x + zoom * 0.5, handleA6.y + handleA6.height / 2, { steps: 6 });
  await expect(page.getByTestId("roll-drag-hud")).toHaveAttribute("data-edit-kind", "resize");
  await expect(page.getByTestId("roll-drag-hud")).toContainText("时值");
  await page.mouse.up();
  await expect(noteA6).toHaveAttribute("data-duration-q", "3/4");
});

test("W5-B2 & W5-B3: follow-playhead, manual horizontal scroll pause, Space shortcut scoping, octave 75/2q/D6 + historical + unlocatable jumps, and repeat_gap jump", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  const xmlPath = testInfo.outputPath("long_w5_b.musicxml");
  fs.writeFileSync(xmlPath, makeLongArrangeXmlWithOctaveAt75Over4(), "utf-8");

  await page.getByTestId("score-file-input").setInputFiles(xmlPath);
  await page.getByTestId("advanced-arrange-toggle").click();
  await page.getByTestId("arrange-timescale-select").selectOption("2");
  await page.getByTestId("arrange-transpose-select").selectOption("0");
  await page.getByTestId("arrange-sparse-btn").click();
  await page.getByTestId("view-tab-flowing").click();
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "pass");

  // 1) B3: Octave adjustment button shows real 75/2q & D6 (never undefined / 0q)
  const octBtn = page.getByTestId("octave-jump-btn").first();
  await expect(octBtn).toContainText("八度@75/2q");
  await expect(octBtn).toContainText("D6");

  // Move seek away first, then click octBtn -> jumps to 37.50q AND selects & highlights matching D6 note
  await page.getByTestId("seek-slider").fill("0");
  await octBtn.click();
  await expect(page.getByTestId("playhead-readout")).toContainText("37.50q");
  await expect(page.getByTestId("selected-note-panel")).toContainText("D6");
  await expect(page.getByTestId("selected-note-panel")).toContainText("75/2");
  await expect(page.locator('[data-testid^="roll-note-"][data-selected="true"][data-onset-q="75/2"]')).toHaveCount(1);

  // Move that D6 note +1q -> original 75/2q becomes historical location marker (not falsely matching moved note)
  await page.getByTestId("onset-plus-one-btn").click();
  await expect(octBtn).toHaveAttribute("data-target-status", "historical");
  await octBtn.click();
  await expect(page.getByTestId("playhead-readout")).toContainText("37.50q");
  await expect(page.getByTestId("roll-historical-marker")).toBeVisible();
  await page.getByTestId("undo-btn").click();

  // Re-click octBtn after undo -> D6@75/2q matches and highlights again; then trigger repeat_gap & jump
  await octBtn.click();
  await expect(page.locator('[data-testid^="roll-note-"][data-selected="true"][data-onset-q="75/2"]')).toHaveCount(1);
  await page.getByTestId("copy-btn").click();
  await page.getByTestId("seek-slider").fill("38");
  await page.getByTestId("piano-roll-stage").focus();
  await page.keyboard.press("Control+v");
  await page.getByTestId("validate-btn").click();
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "fail");
  await expect(page.getByTestId("rule-issues-list")).toContainText("repeat_gap");
  await page.getByTestId("rule-issue-item").first().click();
  await expect(page.locator('[data-testid^="roll-note-"][data-selected="true"]')).toHaveCount(1);
  await page.getByTestId("undo-btn").click();
  await page.getByTestId("validate-btn").click();
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "pass");

  // Save .musicbox.json, inject legacy octave record missing target_onset_q -> renders 无可定位拍位, no jump to 0q
  const [dlProj] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("save-project-btn").click(),
  ]);
  const legacyProjPath = testInfo.outputPath("legacy_no_target.musicbox.json");
  await dlProj.saveAs(legacyProjPath);
  const legacyJson = JSON.parse(fs.readFileSync(legacyProjPath, "utf8"));
  legacyJson.arrangement_groups[0].changes.variants.flowing.melody_octave_adjustments = [
    { source_onset_q: "75/4", source_midi: 98, assigned_midi: 86, assigned_pitch: "D6" },
  ];
  fs.writeFileSync(legacyProjPath, JSON.stringify(legacyJson, null, 2));
  await page.getByTestId("open-project-input").setInputFiles(legacyProjPath);
  await expect(page.getByTestId("unlocatable-change-item").first()).toContainText("无可定位拍位");
  await expect(page.getByTestId("unlocatable-change-item").first()).toHaveAttribute("data-locatable", "false");

  // 2) B2: Long score follow playback from 0q when scrolled to far end + manual horizontal pause + jump-to-playhead
  await page.getByTestId("score-file-input").setInputFiles(xmlPath);
  await expect(page.getByTestId("project-title-pill")).toContainText("long_w5_b");
  await expect(page.getByTestId("arrange-sparse-btn")).toBeVisible();
  if ((await page.getByTestId("advanced-arrange-toggle").getAttribute("aria-expanded")) !== "true") {
    await page.getByTestId("advanced-arrange-toggle").click();
  }
  await page.getByTestId("arrange-timescale-select").selectOption("2");
  await page.getByTestId("arrange-transpose-select").selectOption("0");
  await page.getByTestId("arrange-sparse-btn").click();
  await page.getByTestId("view-tab-flowing").click();

  await page.getByTestId("stop-btn").click();
  const vp = page.getByTestId("piano-roll-viewport");
  await vp.evaluate((el) => {
    el.scrollLeft = el.scrollWidth;
  });
  const endScrollLeft = await vp.evaluate((el) => el.scrollLeft);
  expect(endScrollLeft).toBeGreaterThan(400);

  // Follow is ON by default -> starting play from 0q snaps viewport so 0q playhead is in view
  await expect(page.getByTestId("follow-playhead-btn")).toHaveAttribute("data-following", "true");
  await page.getByTestId("play-pause-btn").click();
  await expect.poll(() => vp.evaluate((el) => el.scrollLeft), { timeout: 3000 }).toBeLessThan(120);

  // Simulate manual horizontal scroll while playing -> follow pauses automatically and scroll stays at manual position
  await vp.evaluate((el) => {
    el.scrollLeft = 1400;
    el.dispatchEvent(new Event("scroll", { bubbles: true }));
  });
  await expect(page.getByTestId("follow-playhead-btn")).toHaveAttribute("data-following", "false");
  await page.waitForTimeout(350);
  const manualScrolled = await vp.evaluate((el) => el.scrollLeft);
  expect(manualScrolled).toBeGreaterThan(1000);

  // One-shot "回到播放头" scrolls back to playhead once WITHOUT re-enabling continuous follow
  await page.getByTestId("jump-to-playhead-btn").click();
  await expect.poll(() => vp.evaluate((el) => el.scrollLeft), { timeout: 3000 }).toBeLessThan(400);
  await expect(page.getByTestId("follow-playhead-btn")).toHaveAttribute("data-following", "false");

  // Re-enabling "跟随播放" restores active follow
  await page.getByTestId("follow-playhead-btn").click();
  await expect(page.getByTestId("follow-playhead-btn")).toHaveAttribute("data-following", "true");
  await page.getByTestId("stop-btn").click();

  // 3) Spacebar shortcut scoping
  await page.getByTestId("piano-roll-stage").focus();
  await page.keyboard.press("Space");
  await expect.poll(() => page.evaluate(() => window.__musicboxAudioStats?.playing === true)).toBe(true);
  await page.keyboard.press("Space");
  await expect.poll(() => page.evaluate(() => window.__musicboxAudioStats?.playing === false)).toBe(true);

  // Space inside text input must insert space and NOT start playing
  await page.getByTestId("onset-exact-input").focus();
  const prevOnsetVal = await page.getByTestId("onset-exact-input").inputValue();
  await page.keyboard.press("Space");
  expect(await page.getByTestId("onset-exact-input").inputValue()).toBe(`${prevOnsetVal} `);
  expect(await page.evaluate(() => window.__musicboxAudioStats?.playing)).toBe(false);

  // Space on a slider must NOT toggle play
  await page.getByTestId("zoom-slider").focus();
  await page.keyboard.press("Space");
  expect(await page.evaluate(() => window.__musicboxAudioStats?.playing)).toBe(false);
});

test("W5-R1: narrow drawer traps Tab/Shift+Tab dynamically, isolates background from Enter/Space, restores focus on close, and releases cleanly on wide resize", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.goto("/");

  let downloadTriggered = false;
  page.on("download", () => {
    downloadTriggered = true;
  });

  await page.getByTestId("new-score-btn").click();
  await page.getByTestId("tool-draw-btn").click();
  const row93 = page.getByTestId("roll-row-93");
  await row93.scrollIntoViewIfNeeded();
  const row93Box = (await row93.boundingBox())!;
  const gridBox = (await page.getByTestId("piano-roll-grid").boundingBox())!;
  await page.mouse.click(gridBox.x + 8, row93Box.y + row93Box.height / 2);

  const firstNote = page.getByTestId("roll-note-usr_00001");
  await expect(firstNote).toHaveAttribute("data-pitch", "93");
  await expect(firstNote).toHaveAttribute("data-selected", "true");

  const readActiveFocus = () =>
    page.evaluate(() => {
      const a = document.activeElement as HTMLElement | null;
      return {
        testId: a?.getAttribute("data-testid") ?? null,
        tag: a?.tagName ?? null,
        text: (a?.textContent || "").trim(),
        insideDrawer: Boolean(a?.closest('[data-testid="right-inspector-panel"]')),
      };
    });

  // 1) Open drawer -> modal role/label, background inert, initial focus inside drawer
  await page.getByTestId("toggle-right-drawer-btn").click();
  const drawer = page.getByTestId("right-inspector-panel");
  await expect(drawer).toHaveAttribute("role", "dialog");
  await expect(drawer).toHaveAttribute("aria-modal", "true");
  await expect(drawer).toHaveAttribute("aria-label", "音符属性与校验");
  await expect(page.getByTestId("close-right-drawer-btn")).toBeFocused();
  expect(
    await page.evaluate(() => ({
      topbarInert: document.querySelector('[data-testid="workbench-topbar"]')?.hasAttribute("inert"),
      leftInert: document.querySelector(".sidebar-left")?.hasAttribute("inert"),
      mainInert: document.querySelector(".roll-stage")?.hasAttribute("inert"),
    }))
  ).toEqual({ topbarInert: true, leftInert: true, mainInert: true });

  // 2) Forward Tab past end boundary -> cycles inside drawer & Enter never hits New/Import/Export
  const forwardTrace = [await readActiveFocus()];
  for (let i = 0; i < 20; i += 1) {
    await page.keyboard.press("Tab");
    const step = await readActiveFocus();
    forwardTrace.push(step);
    expect(step.insideDrawer, `Forward Tab step ${i + 1} escaped drawer: ${JSON.stringify(step)}`).toBe(true);
    expect(step.testId).not.toBe("new-score-btn");
  }
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("unsaved-prompt-modal")).toHaveCount(0);
  await expect(drawer).toBeVisible();
  await expect(firstNote).toHaveAttribute("data-pitch", "93");

  // 3) Backward Shift+Tab past start boundary -> wraps inside drawer to last focusable control
  const backwardTrace = [];
  for (let i = 0; i < 20; i += 1) {
    await page.keyboard.press("Shift+Tab");
    const step = await readActiveFocus();
    backwardTrace.push(step);
    expect(step.insideDrawer, `Backward Shift+Tab step ${i + 1} escaped drawer: ${JSON.stringify(step)}`).toBe(true);
  }
  expect(forwardTrace.some((s) => s.testId === "jump-to-note-panel-btn")).toBe(true);
  expect(backwardTrace.some((s) => s.text.includes("应用拍位") || s.testId === "onset-exact-input")).toBe(true);

  // 4) Dynamic pitch edit inside drawer -> focus bounds adapt and Spacebar does not trigger background roll play
  await page.getByTestId("pitch-down-btn").focus();
  await page.keyboard.press("Enter");
  await expect(firstNote).toHaveAttribute("data-pitch", "91");
  await page.keyboard.press("Tab");
  expect((await readActiveFocus()).insideDrawer).toBe(true);
  await page.getByTestId("close-right-drawer-btn").focus();
  await page.keyboard.press("Shift+Tab");
  expect((await readActiveFocus()).insideDrawer).toBe(true);
  // Restore back to A6 (93)
  await page.getByTestId("pitch-up-btn").click();
  await expect(firstNote).toHaveAttribute("data-pitch", "93");

  // 5) Escape closes drawer -> inert cleared, note + selection preserved, no save, focus restored & Space works again
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);
  await expect(page.getByTestId("toggle-right-drawer-btn")).toBeFocused();
  expect(await page.evaluate(() => document.querySelectorAll("[inert]").length)).toBe(0);
  await expect(firstNote).toHaveAttribute("data-pitch", "93");
  await expect(firstNote).toHaveAttribute("data-selected", "true");
  expect(downloadTriggered).toBe(false);

  // Normal workbench keyboard operation restored
  await page.getByTestId("piano-roll-stage").focus();
  await page.keyboard.press("Space");
  await expect.poll(() => page.evaluate(() => window.__musicboxAudioStats?.playing === true)).toBe(true);
  await page.keyboard.press("Space");
  await expect.poll(() => page.evaluate(() => window.__musicboxAudioStats?.playing === false)).toBe(true);

  // 6) Backdrop click closes drawer & restores focus cleanly with zero inert leakage
  await page.getByTestId("toggle-right-drawer-btn").click();
  await expect(page.getByTestId("close-right-drawer-btn")).toBeFocused();
  await page.getByTestId("right-drawer-backdrop").click({ position: { x: 120, y: 360 } });
  await expect(drawer).toHaveCount(0);
  await expect(page.getByTestId("toggle-right-drawer-btn")).toBeFocused();
  expect(await page.evaluate(() => document.querySelectorAll("[inert]").length)).toBe(0);

  // 7) Resize from narrow (drawer open, focused on 收起) -> wide (1280x800) removes modal trap & keeps visible focus
  await page.getByTestId("toggle-right-drawer-btn").click();
  await expect(page.getByTestId("close-right-drawer-btn")).toBeFocused();
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.getByTestId("right-drawer-backdrop")).toHaveCount(0);
  await expect(drawer).toBeVisible();
  await expect(drawer).not.toHaveAttribute("role", "dialog");
  await expect(drawer).not.toHaveAttribute("aria-modal", "true");
  expect(await page.evaluate(() => document.querySelectorAll("[inert]").length)).toBe(0);
  const postResizeFocus = await page.evaluate(() => {
    const a = document.activeElement as HTMLElement | null;
    return {
      tag: a?.tagName ?? null,
      testId: a?.getAttribute("data-testid") ?? null,
      visibleRects: a ? a.getClientRects().length : 0,
      insidePanel: Boolean(a?.closest('[data-testid="right-inspector-panel"]')),
    };
  });
  expect(postResizeFocus.tag).not.toBe("BODY");
  expect(postResizeFocus.visibleRects).toBeGreaterThan(0);
  expect(postResizeFocus.insidePanel).toBe(true);
});
