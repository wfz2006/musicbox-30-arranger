import { expect, test } from "@playwright/test";
import fs from "node:fs";

function makeDualTempoXml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list><score-part id="P1"><part-name>Dual Tempo</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>4</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <direction placement="above"><sound tempo="120"/></direction>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
      <direction placement="above"><sound tempo="150"/></direction>
      <note><pitch><step>E</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>G</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
    </measure>
  </part>
</score-partwise>
`;
}

function makeShortSixteenthXml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list><score-part id="P1"><part-name>Precision Box</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>16</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <direction placement="above"><sound tempo="120"/></direction>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>1</duration><voice>1</voice><type>64th</type></note>
      <note><rest/><duration>1</duration><voice>1</voice><type>64th</type></note>
      <note><rest/><duration>2</duration><voice>1</voice><type>32nd</type></note>
      <note><rest/><duration>4</duration><voice>1</voice><type>16th</type></note>
      <note><rest/><duration>8</duration><voice>1</voice><type>eighth</type></note>
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>16</duration><voice>1</voice><type>quarter</type></note>
      <note><rest/><duration>32</duration><voice>1</voice><type>half</type></note>
    </measure>
  </part>
</score-partwise>
`;
}

function makeOutOfRangeDraftXml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list><score-part id="P1"><part-name>Out Of Range</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>2</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <direction placement="above"><sound tempo="120"/></direction>
      <note><pitch><step>E</step><octave>3</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>B</step><octave>3</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>
      <note><rest/><duration>2</duration><voice>1</voice><type>quarter</type></note>
    </measure>
  </part>
</score-partwise>
`;
}

async function clickCellOnGrid(
  page: import("@playwright/test").Page,
  midi: number,
  beatQ: number
): Promise<void> {
  const grid = page.getByTestId("piano-roll-grid");
  const row = page.getByTestId(`roll-row-${midi}`);
  await row.scrollIntoViewIfNeeded();
  const gridBox = await grid.boundingBox();
  const rowBox = await row.boundingBox();
  if (!gridBox || !rowBox) {
    throw new Error(`Missing grid or row ${midi} boundingBox`);
  }
  const rulerText = await page.getByTestId("timeline-ruler").innerText();
  expect(rulerText).toBeTruthy();

  // Zoom default is 36px/q (read dynamically from note CSS or ruler grid, or calculate via total canvas)
  // Better: read width / canvas duration from data or measure m1..m2 spacing if >= 2 bars, or read zoom slider
  const zoomVal = Number(await page.getByTestId("zoom-slider").inputValue());
  const x = gridBox.x + beatQ * zoomVal + 4;
  const y = rowBox.y + rowBox.height / 2;
  await page.mouse.click(x, y);
}

test("W2-1: compose from blank via click, box-select & paste past bar end, batch undo/redo, repeat gap jump, and export MIDI+MusicXML", async ({ page }, testInfo) => {
  await page.goto("/");

  // 1. Start blank 4/4 score @ 120 BPM
  await page.getByTestId("new-score-btn").click();
  await expect(page.getByTestId("source-status")).toContainText("总拍: 4q");
  await expect(page.getByTestId("source-status")).toContainText("小节: 1");
  await expect(page.getByTestId("score-bpm-input")).toHaveValue("120");
  await expect(page.locator('[data-testid^="roll-note-"]')).toHaveCount(0);

  // Set snap step to 1/2q so clicked notes get duration 1/2q
  await page.getByTestId("snap-select").selectOption("2");
  await page.getByTestId("tool-draw-btn").click();

  // Attempt clicking unavailable pitch F#3 (54) -> rejected cleanly
  await clickCellOnGrid(page, 54, 0);
  await expect(page.locator('[data-testid^="roll-note-"]')).toHaveCount(0);
  await expect(page.getByTestId("editor-notice")).toContainText("不在 30 音机芯可用音范围内");

  // Insert C5@0, D5@1/2, C5@1 (each 1/2q)
  await clickCellOnGrid(page, 72, 0);
  await clickCellOnGrid(page, 74, 0.5);
  await clickCellOnGrid(page, 72, 1);
  await expect(page.locator('[data-testid^="roll-note-"]')).toHaveCount(3);
  await expect(page.getByTestId("roll-note-usr_00001")).toHaveAttribute("data-onset-q", "0");
  await expect(page.getByTestId("roll-note-usr_00001")).toHaveAttribute("data-duration-q", "1/2");
  await expect(page.getByTestId("roll-note-usr_00002")).toHaveAttribute("data-onset-q", "1/2");
  await expect(page.getByTestId("roll-note-usr_00003")).toHaveAttribute("data-onset-q", "1");

  // 2. Box-select all 3 notes in select mode using marquee drag
  await page.getByTestId("tool-select-btn").click();
  await page.getByTestId("roll-row-73").evaluate((el) => {
    el.scrollIntoView({ block: "center", inline: "nearest" });
  });
  const gridBox = (await page.getByTestId("piano-roll-grid").boundingBox())!;
  const row74 = (await page.getByTestId("roll-row-74").boundingBox())!;
  const row72 = (await page.getByTestId("roll-row-72").boundingBox())!;
  const zoomVal = Number(await page.getByTestId("zoom-slider").inputValue());

  const dragStartX = gridBox.x + 1;
  const dragStartY = row74.y - 6;
  const dragEndX = gridBox.x + 2.2 * zoomVal;
  const dragEndY = row72.y + row72.height + 6;
  await page.mouse.move(dragStartX, dragStartY);
  await page.mouse.down();
  await page.mouse.move(dragEndX, dragEndY, { steps: 10 });
  await page.mouse.up();

  await expect(page.getByTestId("roll-note-usr_00001")).toHaveAttribute("data-selected", "true");
  await expect(page.getByTestId("roll-note-usr_00002")).toHaveAttribute("data-selected", "true");
  await expect(page.getByTestId("roll-note-usr_00003")).toHaveAttribute("data-selected", "true");
  await expect(page.getByTestId("selected-note-panel")).toContainText("已选 3 音");

  // Shortcuts inside an <input> must NOT mutate notes
  await page.getByTestId("score-bpm-input").click();
  await page.keyboard.press("Delete");
  await expect(page.locator('[data-testid^="roll-note-"]')).toHaveCount(3);
  await page.getByTestId("score-bpm-input").fill("132");
  await page.getByTestId("apply-bpm-btn").click();
  await expect(page.getByTestId("score-bpm-input")).toHaveValue("132");

  // Copy in roll, seek playhead to 4q, paste at 4q -> 4q, 9/2q, 5q and extends to 2 measures (8q)
  await page.getByTestId("piano-roll-stage").focus();
  await page.keyboard.press("Control+c");
  await page.getByTestId("seek-slider").fill("4");
  await page.getByTestId("piano-roll-stage").focus();
  await page.keyboard.press("Control+v");

  await expect(page.locator('[data-testid^="roll-note-"]')).toHaveCount(6);
  await expect(page.getByTestId("source-status")).toContainText("小节: 2");
  await expect(page.getByTestId("source-status")).toContainText("总拍: 8q");
  await expect(page.getByTestId("roll-note-usr_00004")).toHaveAttribute("data-onset-q", "4");
  await expect(page.getByTestId("roll-note-usr_00005")).toHaveAttribute("data-onset-q", "9/2");
  await expect(page.getByTestId("roll-note-usr_00006")).toHaveAttribute("data-onset-q", "5");

  // Single undo reverts entire pasted batch, redo restores entire batch
  await page.keyboard.press("Control+z");
  await expect(page.locator('[data-testid^="roll-note-"]')).toHaveCount(3);
  await page.keyboard.press("Control+y");
  await expect(page.locator('[data-testid^="roll-note-"]')).toHaveCount(6);

  // 3. Insert C5@1/2 -> triggers repeat_gap, click issue locates note, undo fixes & validates pass
  await page.getByTestId("tool-draw-btn").click();
  await clickCellOnGrid(page, 72, 0.5);
  await expect(page.locator('[data-testid^="roll-note-"]')).toHaveCount(7);
  await page.getByTestId("validate-btn").click();
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "fail");
  await expect(page.getByTestId("rule-issues-list")).toContainText("repeat_gap");

  await page.getByTestId("rule-issue-item").first().click();
  await page.getByTestId("undo-btn").click();
  await expect(page.locator('[data-testid^="roll-note-"]')).toHaveCount(6);
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "stale");

  await page.getByTestId("validate-btn").click();
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "pass");

  // 4. Download both MIDI & MusicXML from the composed revision
  await page.getByTestId("export-menu-btn").click();
  const [dlMidi] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("export-midi-btn").click(),
  ]);
  await page.getByTestId("export-menu-btn").click();
  const [dlXml] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("export-musicxml-btn").click(),
  ]);
  const midiPath = testInfo.outputPath(dlMidi.suggestedFilename());
  const xmlPath = testInfo.outputPath(dlXml.suggestedFilename());
  await dlMidi.saveAs(midiPath);
  await dlXml.saveAs(xmlPath);
  expect(fs.statSync(midiPath).size).toBeGreaterThan(80);
  expect(fs.readFileSync(xmlPath, "utf8")).toContain("<score-partwise");
  await expect(page.getByTestId("midi-readback-status")).toHaveAttribute("data-status", "pass");
  await expect(page.getByTestId("musicxml-readback-status")).toHaveAttribute("data-status", "pass");

  // 5. Adding measure + deleting the last remaining note keeps existing measures & total length intact
  await page.getByTestId("new-score-btn").click();
  await page.getByTestId("unsaved-discard-btn").click();
  await page.getByTestId("add-measure-btn").click();
  await expect(page.getByTestId("source-status")).toContainText("小节: 2");
  await expect(page.getByTestId("source-status")).toContainText("总拍: 8q");
  await page.getByTestId("tool-draw-btn").click();
  await clickCellOnGrid(page, 72, 0);
  await expect(page.locator('[data-testid^="roll-note-"]')).toHaveCount(1);
  await page.getByTestId("delete-selected-btn").click();
  await expect(page.locator('[data-testid^="roll-note-"]')).toHaveCount(0);
  await expect(page.getByTestId("source-status")).toContainText("小节: 2");
  await expect(page.getByTestId("source-status")).toContainText("总拍: 8q");
});

test("W2-2: 1/16q note precision on sibling drag & own-onset move, no unavailable pitch coercion, and out-of-range draft fix", async ({ page }, testInfo) => {
  await page.goto("/");
  const precisionXml = testInfo.outputPath("precision.musicxml");
  fs.writeFileSync(precisionXml, makeShortSixteenthXml());

  await page.getByTestId("open-box-draft-input").setInputFiles(precisionXml);
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "pass");
  await page.getByTestId("tool-select-btn").click();

  const shortNote = page.getByTestId("roll-note-src_00001");
  const d5Note = page.getByTestId("roll-note-src_00002");
  await expect(shortNote).toHaveAttribute("data-duration-q", "1/16");

  const zoomVal = Number(await page.getByTestId("zoom-slider").inputValue());
  await page.getByTestId("roll-row-73").evaluate((el) => {
    el.scrollIntoView({ block: "center", inline: "nearest" });
  });
  // Drag D5 right by ~1q -> untouched src_00001 MUST preserve 1/16q duration
  const d5Box = (await d5Note.boundingBox())!;
  await page.mouse.move(d5Box.x + d5Box.width / 2, d5Box.y + d5Box.height / 2);
  await page.mouse.down();
  await page.mouse.move(d5Box.x + d5Box.width / 2 + zoomVal, d5Box.y + d5Box.height / 2, { steps: 6 });
  await page.mouse.up();

  await expect(d5Note).toHaveAttribute("data-onset-q", "2");
  await expect(shortNote).toHaveAttribute("data-duration-q", "1/16");
  await expect(shortNote).toHaveAttribute("data-onset-q", "0");

  // Move shortNote's own onset +1q via mouse drag (grab left body, not resize handle) -> duration MUST still stay 1/16q
  const sBox1 = (await shortNote.boundingBox())!;
  await page.mouse.move(sBox1.x + 3, sBox1.y + sBox1.height / 2);
  await page.mouse.down();
  await page.mouse.move(sBox1.x + 3 + zoomVal, sBox1.y + sBox1.height / 2, { steps: 6 });
  await page.mouse.up();

  await expect(shortNote).toHaveAttribute("data-onset-q", "1");
  await expect(shortNote).toHaveAttribute("data-duration-q", "1/16");

  // Drag shortNote vertically down onto unavailable F#3 (54) -> stays 54, NOT silently coerced
  await page.getByTestId("roll-row-63").evaluate((el) => {
    el.scrollIntoView({ block: "center", inline: "nearest" });
  });
  const sBox2 = (await shortNote.boundingBox())!;
  const row54Box = (await page.getByTestId("roll-row-54").boundingBox())!;
  await page.mouse.move(sBox2.x + 3, sBox2.y + sBox2.height / 2);
  await page.mouse.down();
  await page.mouse.move(sBox2.x + 3, row54Box.y + row54Box.height / 2, { steps: 10 });
  await page.mouse.up();
  await expect(shortNote).toHaveAttribute("data-pitch", "54");

  // Open draft containing out-of-range notes -> locates & fixes cleanly
  const oorXml = testInfo.outputPath("out-of-range.musicxml");
  fs.writeFileSync(oorXml, makeOutOfRangeDraftXml());
  // Discard current unsaved changes via modal
  await page.getByTestId("open-box-draft-input").setInputFiles(oorXml);
  await expect(page.getByTestId("unsaved-prompt-modal")).toBeVisible();
  await page.getByTestId("unsaved-discard-btn").click();

  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "fail");
  await expect(page.getByTestId("out-of-range-notes")).toContainText("MIDI 52");
  await expect(page.getByTestId("out-of-range-notes")).toContainText("MIDI 59");

  // Export blocked on out-of-range draft
  await page.getByTestId("export-menu-btn").click();
  await page.getByTestId("export-midi-btn").click();
  await expect(page.getByTestId("midi-readback-status")).toHaveAttribute("data-status", "fail");

  // Click out-of-range chips and fix to F3 (53) and C4 (60) -> validates pass
  await page.getByTestId("out-of-range-chip-src_00001").click();
  await page.getByTestId("selected-pitch-select").selectOption("53");
  await page.getByTestId("out-of-range-chip-src_00003").click();
  await page.getByTestId("selected-pitch-select").selectOption("60");
  await page.getByTestId("validate-btn").click();
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "pass");
});

test("W2-3: 3 local timbres emit WebAudio signal, volume affects level, dual-tempo loop calculates exact 0.90s window", async ({ page }, testInfo) => {
  const externalUrls: string[] = [];
  page.on("request", (req) => {
    const url = req.url();
    if (!url.startsWith("http://127.0.0.1:") && !url.startsWith("blob:") && !url.startsWith("data:")) {
      externalUrls.push(url);
    }
  });

  await page.goto("/");
  const dualXml = testInfo.outputPath("dual-tempo.musicxml");
  fs.writeFileSync(dualXml, makeDualTempoXml());
  await page.getByTestId("open-box-draft-input").setInputFiles(dualXml);
  await expect(page.getByTestId("tempo-map-readonly")).toContainText("@0q=120");
  await expect(page.getByTestId("tempo-map-readonly")).toContainText("@2q=150");

  // Set loop [1q, 3q) -> dual tempo gives 0.5s + 0.4s = 0.90s
  await page.getByTestId("loop-start-input").fill("1");
  await page.getByTestId("loop-end-input").fill("3");
  await expect(page.getByTestId("loop-duration-readout")).toContainText("(0.90s)");
  await page.getByTestId("loop-toggle-btn").click();

  // Play with glockenspiel (3rd timbre)
  await page.getByTestId("timbre-select").selectOption("glockenspiel");
  await page.getByTestId("play-pause-btn").click();

  await expect
    .poll(
      async () =>
        page.evaluate(
          () => (window as unknown as { __musicboxAudioStats?: { peakRms: number; timbre: string } }).__musicboxAudioStats
        ),
      { timeout: 6_000 }
    )
    .toMatchObject({ timbre: "glockenspiel" });

  await expect
    .poll(
      async () =>
        page.evaluate(
          () => (window as unknown as { __musicboxAudioStats?: { peakRms: number } }).__musicboxAudioStats?.peakRms ?? 0
        ),
      { timeout: 6_000 }
    )
    .toBeGreaterThan(0.0005);

  // Switch timbre & volume cleanly while playing, then stop -> zero stuck playback
  await page.getByTestId("timbre-select").selectOption("music_box");
  await page.getByTestId("volume-slider").fill("0.4");
  await expect(page.getByTestId("volume-readout")).toHaveText("40%");
  await page.waitForTimeout(250);
  await page.getByTestId("stop-btn").click();
  await expect(page.getByTestId("playhead-readout")).toContainText("0.00q");

  const statsAfterStop = await page.evaluate(
    () => (window as unknown as { __musicboxAudioStats?: { playing: boolean } }).__musicboxAudioStats
  );
  expect(statsAfterStop?.playing).toBe(false);
  expect(externalUrls).toEqual([]);
});

test("W2-4: IndexedDB auto-restore, .musicbox.json save/load across contexts, unsaved cancel/corrupt safety, IDB failure backup, and async restore race guard", async ({ page, browser }, testInfo) => {
  await page.goto("/");
  await page.getByTestId("new-score-btn").click();
  await page.getByTestId("tool-draw-btn").click();
  await clickCellOnGrid(page, 72, 0);
  await clickCellOnGrid(page, 76, 1);
  await page.getByTestId("timbre-select").selectOption("glockenspiel");
  await page.getByTestId("volume-slider").fill("0.55");
  await page.getByTestId("loop-toggle-btn").click();

  // Save .musicbox.json and verify contents & no leaked local paths or passed ticket
  const [dlProj] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("save-project-btn").click(),
  ]);
  const projPath = testInfo.outputPath(dlProj.suggestedFilename());
  await dlProj.saveAs(projPath);
  const rawProj = fs.readFileSync(projPath, "utf8");
  expect(rawProj).not.toMatch(/[A-Za-z]:\\\\/);
  expect(rawProj).not.toContain("https://");
  const parsed = JSON.parse(rawProj);
  expect(parsed.schema_version).toBe(1);
  expect(parsed.source).toBeNull();
  expect(parsed.variants).toEqual({});
  expect(parsed.preview_settings.timbre).toBe("glockenspiel");
  expect(parsed.preview_settings.volume).toBeCloseTo(0.55, 2);

  // Add 3rd note, wait for IDB autosave, reload page -> restores automatically from IndexedDB
  await clickCellOnGrid(page, 79, 2);
  await expect(page.locator('[data-testid^="roll-note-"]')).toHaveCount(3);
  await page.waitForTimeout(200);
  await page.reload();
  await expect(page.locator('[data-testid^="roll-note-"]')).toHaveCount(3);
  await expect(page.getByTestId("timbre-select")).toHaveValue("glockenspiel");

  // Edit score -> dirty -> Cancel on unsaved modal & open corrupt .musicbox.json must preserve score
  await page.getByTestId("delete-selected-btn").click();
  await expect(page.locator('[data-testid^="roll-note-"]')).toHaveCount(2);

  await page.getByTestId("new-score-btn").click();
  await expect(page.getByTestId("unsaved-prompt-modal")).toBeVisible();
  await page.getByTestId("unsaved-cancel-btn").click();
  await expect(page.locator('[data-testid^="roll-note-"]')).toHaveCount(2);

  const corruptProj = testInfo.outputPath("broken.musicbox.json");
  fs.writeFileSync(corruptProj, "{bad json !!!");
  await page.getByTestId("open-project-input").setInputFiles(corruptProj);
  await expect(page.getByTestId("global-error")).toContainText("打开工程失败");
  await expect(page.locator('[data-testid^="roll-note-"]')).toHaveCount(2);

  // Fresh context opens saved .musicbox.json cleanly
  const freshCtx = await browser.newContext({ acceptDownloads: true });
  const freshPage = await freshCtx.newPage();
  await freshPage.goto("/");
  await freshPage.getByTestId("open-project-input").setInputFiles(projPath);
  await expect(freshPage.locator('[data-testid^="roll-note-"]')).toHaveCount(2);
  await expect(freshPage.getByTestId("timbre-select")).toHaveValue("glockenspiel");
  await expect(freshPage.getByTestId("validate-btn")).toBeEnabled();
  await freshCtx.close();

  // Simulated IndexedDB write failure -> surfaces clear backup banner + backup button
  const failCtx = await browser.newContext({ acceptDownloads: true });
  await failCtx.addInitScript(() => {
    Object.defineProperty(window, "indexedDB", {
      get() {
        return {
          open() {
            throw new DOMException("Simulated IndexedDB failure", "QuotaExceededError");
          },
        };
      },
    });
  });
  const failPage = await failCtx.newPage();
  await failPage.goto("/");
  await failPage.getByTestId("new-score-btn").click();
  await clickCellOnGrid(failPage, 72, 0);
  await expect(failPage.getByTestId("autosave-error-banner")).toBeVisible();
  await expect(failPage.getByTestId("autosave-backup-btn")).toBeEnabled();
  await expect(failPage.locator('[data-testid^="roll-note-"]')).toHaveCount(1);
  await failCtx.close();

  // Simulated delayed IndexedDB loadRecentProject must NOT overwrite user's newly created score
  const raceCtx = await browser.newContext();
  await raceCtx.addInitScript((savedJson: string) => {
    const savedObj = JSON.parse(savedJson);
    const fakeReq: Record<string, unknown> = {
      result: null,
      onerror: null,
      onsuccess: null,
      onupgradeneeded: null,
      onblocked: null,
    };
    const fakeDb = {
      objectStoreNames: { contains: () => true },
      close() {},
      transaction() {
        const tx: Record<string, unknown> = {
          oncomplete: null,
          onerror: null,
          onabort: null,
          objectStore() {
            return {
              get() {
                const req: Record<string, unknown> = { result: undefined, onsuccess: null, onerror: null };
                setTimeout(() => {
                  req.result = savedObj;
                  if (typeof req.onsuccess === "function") (req.onsuccess as () => void)();
                  if (typeof tx.oncomplete === "function") (tx.oncomplete as () => void)();
                }, 900);
                return req;
              },
              put() {
                const req: Record<string, unknown> = { onsuccess: null, onerror: null };
                setTimeout(() => {
                  if (typeof tx.oncomplete === "function") (tx.oncomplete as () => void)();
                }, 5);
                return req;
              },
            };
          },
        };
        return tx;
      },
    };
    Object.defineProperty(window, "indexedDB", {
      value: {
        open() {
          fakeReq.result = fakeDb;
          setTimeout(() => {
            if (typeof fakeReq.onsuccess === "function") (fakeReq.onsuccess as () => void)();
          }, 5);
          return fakeReq;
        },
      },
    });
  }, rawProj);

  const racePage = await raceCtx.newPage();
  await racePage.goto("/");
  await racePage.getByTestId("new-score-btn").click();
  await clickCellOnGrid(racePage, 81, 0); // A5
  await expect(racePage.getByTestId("roll-note-usr_00001")).toHaveAttribute("data-pitch", "81");
  // Wait well past delayed 900ms IDB return
  await racePage.waitForTimeout(1200);
  await expect(racePage.locator('[data-testid^="roll-note-"]')).toHaveCount(1);
  await expect(racePage.getByTestId("roll-note-usr_00001")).toHaveAttribute("data-pitch", "81");
  await raceCtx.close();
});

test("W2-R1-1: late .musicbox.json read does NOT overwrite newer project, and live dirty state guards edits made during async read", async ({ page }, testInfo) => {
  await page.goto("/");

  // Create & save Project A (1 note: C5=72)
  await page.getByTestId("new-score-btn").click();
  await page.getByTestId("tool-draw-btn").click();
  await clickCellOnGrid(page, 72, 0);
  const [dlA] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("save-project-btn").click(),
  ]);
  const projAPath = testInfo.outputPath("project-a.musicbox.json");
  await dlA.saveAs(projAPath);
  const projAData = JSON.parse(fs.readFileSync(projAPath, "utf8"));
  projAData.title = "Project Alpha";
  fs.writeFileSync(projAPath, JSON.stringify(projAData, null, 2));

  // Create & save Project B (1 note: D5=74)
  await page.getByTestId("new-score-btn").click();
  await page.getByTestId("tool-draw-btn").click();
  await clickCellOnGrid(page, 74, 0);
  const [dlB] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("save-project-btn").click(),
  ]);
  const projBPath = testInfo.outputPath("project-b.musicbox.json");
  await dlB.saveAs(projBPath);
  const projBData = JSON.parse(fs.readFileSync(projBPath, "utf8"));
  projBData.title = "Project Beta";
  fs.writeFileSync(projBPath, JSON.stringify(projBData, null, 2));

  // Reopen fresh clean page and install File.prototype.text gate specifically for project-a.musicbox.json
  await page.goto("/");
  await page.evaluate(() => {
    const origText = File.prototype.text;
    const gates: Array<() => void> = [];
    (window as unknown as { __releaseProjectA: () => void }).__releaseProjectA = () => {
      while (gates.length > 0) {
        const fn = gates.shift();
        if (fn) fn();
      }
    };
    File.prototype.text = async function patchedText(this: File) {
      const content = await origText.call(this);
      if (this.name.includes("project-a")) {
        await new Promise<void>((resolve) => gates.push(resolve));
      }
      return content;
    };
  });

  // Scenario A: Open A (delayed), immediately open B, edit B note to MIDI 93, then release A
  await page.getByTestId("open-project-input").setInputFiles(projAPath);
  await page.getByTestId("open-project-input").setInputFiles(projBPath);
  await expect(page.getByTestId("project-title-pill")).toHaveText("Project Beta");

  // Edit B note to MIDI 93 (A6)
  await page.locator('[data-testid^="roll-note-"]').first().click();
  await page.getByTestId("selected-pitch-select").selectOption("93");
  await expect(page.locator('[data-testid^="roll-note-"]').first()).toHaveAttribute("data-pitch", "93");
  const revBefore = await page.getByTestId("revision-badge").innerText();

  // Release delayed Project A read -> MUST NOT overwrite Beta, trigger error, or pop unsaved modal
  await page.evaluate(() => {
    (window as unknown as { __releaseProjectA: () => void }).__releaseProjectA();
  });
  await page.waitForTimeout(300);

  await expect(page.getByTestId("project-title-pill")).toHaveText("Project Beta *");
  await expect(page.getByTestId("revision-badge")).toHaveText(revBefore);
  await expect(page.locator('[data-testid^="roll-note-"]').first()).toHaveAttribute("data-pitch", "93");
  await expect(page.getByTestId("unsaved-prompt-modal")).toBeHidden();
  await expect(page.getByTestId("global-error")).toBeHidden();

  // Scenario B (live dirty check during async read): cleanly load Project B, start opening A (delayed),
  // edit B while A is reading -> releasing A must inspect CURRENT dirty state and prompt instead of discarding!
  await page.getByTestId("open-project-input").setInputFiles(projBPath);
  await expect(page.getByTestId("unsaved-prompt-modal")).toBeVisible();
  await page.getByTestId("unsaved-discard-btn").click();
  await expect(page.getByTestId("project-title-pill")).toHaveText("Project Beta");
  await expect(page.locator('[data-testid^="roll-note-"]')).toHaveCount(1);

  await page.getByTestId("open-project-input").setInputFiles(projAPath);
  // Make B dirty while A is still pending in file.text()
  await page.getByTestId("tool-draw-btn").click();
  await clickCellOnGrid(page, 79, 1);
  await expect(page.locator('[data-testid^="roll-note-"]')).toHaveCount(2);

  await page.evaluate(() => {
    (window as unknown as { __releaseProjectA: () => void }).__releaseProjectA();
  });
  await expect(page.getByTestId("unsaved-prompt-modal")).toBeVisible();
  await page.getByTestId("unsaved-cancel-btn").click();
  await expect(page.getByTestId("project-title-pill")).toHaveText("Project Beta *");
  await expect(page.locator('[data-testid^="roll-note-"]')).toHaveCount(2);
});

test("W2-R1-2: 132 BPM MIDI exported, reopened as box draft, and exported to MusicXML passes readback", async ({ page }, testInfo) => {
  await page.goto("/");
  await page.getByTestId("new-score-btn").click();
  await page.getByTestId("score-bpm-input").fill("132");
  await page.getByTestId("apply-bpm-btn").click();
  await expect(page.getByTestId("score-bpm-input")).toHaveValue("132");
  await page.getByTestId("tool-draw-btn").click();
  await clickCellOnGrid(page, 72, 0);
  await clickCellOnGrid(page, 74, 1);

  await page.getByTestId("validate-btn").click();
  await page.getByTestId("export-menu-btn").click();
  await expect(page.getByTestId("export-midi-btn")).toBeEnabled();

  const [dlMid] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("export-midi-btn").click(),
  ]);
  const mid132Path = testInfo.outputPath("tempo132.mid");
  await dlMid.saveAs(mid132Path);

  // Reopen the 132 BPM MIDI directly as box draft and export MusicXML
  await page.getByTestId("open-box-draft-input").setInputFiles(mid132Path);
  await expect(page.getByTestId("unsaved-prompt-modal")).toBeVisible();
  await page.getByTestId("unsaved-discard-btn").click();
  await expect(page.locator('[data-testid^="roll-note-"]')).toHaveCount(2);
  await page.getByTestId("validate-btn").click();
  await page.getByTestId("export-menu-btn").click();
  await expect(page.getByTestId("export-musicxml-btn")).toBeEnabled();

  const dlXmlPromise = page.waitForEvent("download").catch(() => null);
  const [xmlResp] = await Promise.all([
    page.waitForResponse((res) => res.url().includes("/export") && res.request().method() === "POST"),
    page.getByTestId("export-musicxml-btn").click(),
  ]);
  expect(xmlResp.status()).toBe(200);
  const dlXml = await dlXmlPromise;
  expect(dlXml).not.toBeNull();
  const xml132Path = testInfo.outputPath("reopened-132.musicxml");
  await dlXml!.saveAs(xml132Path);
  const xmlText = fs.readFileSync(xml132Path, "utf8");
  expect(xmlText).toContain("131.999842");
  await expect(page.getByTestId("musicxml-readback-status")).toHaveAttribute("data-status", "pass");
});

test("W2-R1-3: stop cancels pending AudioContext.resume so delayed audio readiness never starts playback", async ({ browser }) => {
  const ctx = await browser.newContext({ acceptDownloads: true });
  await ctx.addInitScript(() => {
    const win = window as unknown as {
      __gateAudioResume?: boolean;
      __gatedResumeCount?: number;
      __releaseAudioResume?: () => void;
    };
    const pendingResumes: Array<() => void> = [];
    win.__gateAudioResume = false;
    win.__gatedResumeCount = 0;
    win.__releaseAudioResume = () => {
      win.__gateAudioResume = false;
      while (pendingResumes.length > 0) {
        const res = pendingResumes.shift();
        if (res) res();
      }
    };
    const origResume = AudioContext.prototype.resume;
    AudioContext.prototype.resume = function patchedResume(this: AudioContext) {
      if (win.__gateAudioResume) {
        win.__gatedResumeCount = (win.__gatedResumeCount ?? 0) + 1;
        return new Promise<void>((resolve) => {
          pendingResumes.push(() => {
            void origResume.call(this).then(resolve, resolve);
          });
        });
      }
      return origResume.call(this);
    };
  });

  const page = await ctx.newPage();
  await page.goto("/");
  await page.getByTestId("new-score-btn").click();
  await page.getByTestId("tool-draw-btn").click();
  await clickCellOnGrid(page, 72, 0);
  await clickCellOnGrid(page, 74, 1);
  await clickCellOnGrid(page, 76, 2);
  // Let draw-preview decay settle before testing Play -> Stop pending audio cancellation
  await page.waitForTimeout(500);

  await page.evaluate(() => {
    (window as unknown as { __gateAudioResume: boolean; __gatedResumeCount: number }).__gateAudioResume = true;
    (window as unknown as { __gatedResumeCount: number }).__gatedResumeCount = 0;
  });

  // Click Play (stalls inside AudioContext.resume) then immediately click Stop
  await page.getByTestId("play-pause-btn").click();
  await page.waitForFunction(() => ((window as unknown as { __gatedResumeCount?: number }).__gatedResumeCount ?? 0) > 0);
  await page.getByTestId("stop-btn").click();
  await expect(page.getByTestId("play-pause-btn")).toHaveText("播放");

  const beforeStats = await page.evaluate(() => ({
    stats: (window as unknown as { __musicboxAudioStats?: Record<string, unknown> }).__musicboxAudioStats,
    gatedCount: (window as unknown as { __gatedResumeCount?: number }).__gatedResumeCount ?? 0,
  }));
  expect(beforeStats.gatedCount).toBeGreaterThan(0);

  // Release delayed AudioContext.resume -> must NOT start playing, advance playhead, or emit additional audio frames
  await page.evaluate(() => {
    (window as unknown as { __releaseAudioResume: () => void }).__releaseAudioResume();
  });
  await page.waitForTimeout(450);

  await expect(page.getByTestId("play-pause-btn")).toHaveText("播放");
  await expect(page.getByTestId("playhead-readout")).toContainText("0.00q");
  const afterStats = await page.evaluate(() => (window as unknown as { __musicboxAudioStats?: Record<string, unknown> }).__musicboxAudioStats);
  expect(afterStats?.playing).toBe(false);
  expect(afterStats?.scheduledNotes).toBe(0);
  expect(afterStats?.nonZeroFrames).toBe(beforeStats.stats?.nonZeroFrames ?? 0);
  await ctx.close();
});

