import { expect, test } from "@playwright/test";
import fs from "node:fs";

function makeTwoNoteMidi(): Buffer {
  const header = Buffer.from([
    0x4d, 0x54, 0x68, 0x64,
    0x00, 0x00, 0x00, 0x06,
    0x00, 0x01,
    0x00, 0x02,
    0x01, 0xe0,
  ]);
  const t0 = Buffer.from([
    0x00, 0xff, 0x58, 0x04, 0x04, 0x02, 0x18, 0x08,
    0x00, 0xff, 0x51, 0x03, 0x07, 0xa1, 0x20,
    0x8f, 0x00, 0xff, 0x2f, 0x00,
  ]);
  const t1 = Buffer.from([
    0x00, 0xff, 0x03, 0x04, 0x4c, 0x65, 0x61, 0x64,
    0x00, 0x90, 0x48, 0x58,
    0x83, 0x60, 0x80, 0x48, 0x00,
    0x00, 0x90, 0x4a, 0x56,
    0x83, 0x60, 0x80, 0x4a, 0x00,
    0x87, 0x40, 0xff, 0x2f, 0x00,
  ]);
  const wrap = (buf: Buffer) => {
    const h = Buffer.alloc(8);
    h.write("MTrk", 0, "ascii");
    h.writeUInt32BE(buf.length, 4);
    return Buffer.concat([h, buf]);
  };
  return Buffer.concat([header, wrap(t0), wrap(t1)]);
}

function makeThreeNoteMusicXml(firstStep: "C" | "E" | "G"): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list><score-part id="P1"><part-name>Box ${firstStep}</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>2</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <direction placement="above"><sound tempo="120"/></direction>
      <note><pitch><step>${firstStep}</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>
      <note><rest/><duration>2</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>F</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>
    </measure>
  </part>
</score-partwise>
`;
}

test("1) delayed arrange from A does not overwrite newly opened & edited B, clear B busy, or trigger validation for A", async ({ page }, testInfo) => {
  await page.goto("/");
  const midiA = testInfo.outputPath("songA.mid");
  const xmlB = testInfo.outputPath("songB.musicxml");
  fs.writeFileSync(midiA, makeTwoNoteMidi());
  fs.writeFileSync(xmlB, makeThreeNoteMusicXml("G"));

  await page.getByTestId("score-file-input").setInputFiles(midiA);
  await expect(page.getByTestId("arrange-sparse-btn")).toBeEnabled();

  let releaseArrange!: () => void;
  const arrangeGate = new Promise<void>((r) => { releaseArrange = r; });
  let resolveHeld!: () => void;
  const arrangeHeld = new Promise<void>((r) => { resolveHeld = r; });

  await page.route("**/api/v1/arrange", async (route) => {
    const res = await route.fetch();
    resolveHeld();
    await arrangeGate;
    await route.fulfill({ response: res });
  });

  await page.getByTestId("arrange-sparse-btn").click();
  await arrangeHeld;

  // Switch to valid MusicXML B while A's arrange is still pending
  await page.getByTestId("open-box-draft-input").setInputFiles(xmlB);
  await expect(page.getByTestId("source-status")).toContainText("Box G");
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "pass");
  await expect(page.getByTestId("validate-btn")).toBeEnabled();

  // Edit first note in B (G5=79 -> A6=93) and validate
  await page.getByTestId("roll-note-src_00001").click();
  await page.getByTestId("selected-pitch-select").selectOption("93");
  await page.getByTestId("validate-btn").click();
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "pass");

  const revBefore = await page.getByTestId("revision-badge").innerText();
  const validateRequestsAfterRelease: number[] = [];
  page.on("request", (req) => {
    if (new URL(req.url()).pathname === "/api/v1/validate") {
      validateRequestsAfterRelease.push(req.postDataJSON().score.event_count);
    }
  });

  const arrangeArrived = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/v1/arrange");
  releaseArrange();
  expect((await arrangeArrived).status()).toBe(200);
  await page.waitForTimeout(250);

  await expect(page.getByTestId("source-status")).toContainText("Box G");
  await expect(page.getByTestId("revision-badge")).toHaveText(revBefore);
  await expect(page.getByTestId("roll-note-src_00001")).toHaveAttribute("data-pitch", "93");
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "pass");
  expect(validateRequestsAfterRelease).toEqual([]);
});

test("2) out-of-order imports keep the last selected file and ignore stale response & busy cleanup", async ({ page }, testInfo) => {
  await page.goto("/");
  const xmlFirst = testInfo.outputPath("first.musicxml");
  const xmlSecond = testInfo.outputPath("second.musicxml");
  fs.writeFileSync(xmlFirst, makeThreeNoteMusicXml("C"));
  fs.writeFileSync(xmlSecond, makeThreeNoteMusicXml("E"));

  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((r) => { releaseFirst = r; });
  let resolveFirstHeld!: () => void;
  const firstHeld = new Promise<void>((r) => { resolveFirstHeld = r; });
  let releaseSecond!: () => void;
  const secondGate = new Promise<void>((r) => { releaseSecond = r; });
  let resolveSecondHeld!: () => void;
  const secondHeld = new Promise<void>((r) => { resolveSecondHeld = r; });

  let callIndex = 0;
  await page.route("**/api/v1/import", async (route) => {
    callIndex += 1;
    const myIndex = callIndex;
    if (myIndex === 1) {
      resolveFirstHeld();
      await firstGate;
    } else {
      resolveSecondHeld();
      await secondGate;
    }
    await route.continue();
  });

  await page.getByTestId("score-file-input").setInputFiles(xmlFirst);
  await firstHeld;

  await page.getByTestId("score-file-input").setInputFiles(xmlSecond);
  await secondHeld;

  // Release first (stale) while second is still pending -> second must remain busy, first must NOT overwrite
  releaseFirst();
  await page.waitForTimeout(150);
  await expect(page.getByTestId("source-status")).not.toContainText("Box C");
  await expect(page.getByTestId("busy-indicator")).toHaveAttribute("data-busy-kind", "importing");

  // Release second -> second wins cleanly
  releaseSecond();
  await expect(page.getByTestId("source-status")).toContainText("Box E");
  await expect(page.getByTestId("roll-note-src_00001")).toHaveAttribute("data-pitch", "76");
  await expect(page.getByTestId("busy-indicator")).toHaveAttribute("data-busy-kind", "idle");
});

test("3) failed import preserves current edited arranged score and its edits while showing the error", async ({ page }, testInfo) => {
  await page.goto("/");
  const midiA = testInfo.outputPath("valid.mid");
  const badFile = testInfo.outputPath("invalid.txt");
  fs.writeFileSync(midiA, makeTwoNoteMidi());
  fs.writeFileSync(badFile, "not a score");

  await page.getByTestId("score-file-input").setInputFiles(midiA);
  await page.getByTestId("arrange-sparse-btn").click();
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "pass");

  // Edit arranged note & validate
  const firstNote = page.locator('[data-testid^="roll-note-"]').first();
  await firstNote.click();
  await page.getByTestId("selected-pitch-select").selectOption("93");
  await page.getByTestId("validate-btn").click();
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "pass");
  const revBefore = await page.getByTestId("revision-badge").innerText();

  // Attempt invalid upload
  await page.getByTestId("score-file-input").setInputFiles(badFile);
  await expect(page.getByTestId("global-error")).toContainText("导入失败");
  await expect(page.getByTestId("revision-badge")).toHaveText(revBefore);
  await expect(firstNote).toHaveAttribute("data-pitch", "93");
  await expect(page.getByTestId("source-status")).toContainText("已生成简洁版");
});

test("4) editing target score while arrange is pending on same source prevents old arrange from overwriting the new edit, and clean arrange still applies", async ({ page }, testInfo) => {
  await page.goto("/");
  const xmlA = testInfo.outputPath("editable.musicxml");
  fs.writeFileSync(xmlA, makeThreeNoteMusicXml("C"));
  await page.getByTestId("open-box-draft-input").setInputFiles(xmlA);
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "pass");

  let releaseArrange!: () => void;
  let arrangeGate = new Promise<void>((r) => { releaseArrange = r; });
  let resolveHeld!: () => void;
  let arrangeHeld = new Promise<void>((r) => { resolveHeld = r; });
  let interceptDelay = true;

  await page.route("**/api/v1/arrange", async (route) => {
    const res = await route.fetch();
    if (interceptDelay) {
      resolveHeld();
      await arrangeGate;
    }
    await route.fulfill({ response: res });
  });

  await page.getByTestId("arrange-sparse-btn").click();
  await arrangeHeld;

  // Edit current target score while arrange for the same source is still pending
  await page.getByTestId("roll-note-src_00001").click();
  await page.getByTestId("selected-pitch-select").selectOption("93");
  const revAfterEdit = await page.getByTestId("revision-badge").innerText();
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "stale");

  // Re-validate should work cleanly on edited target while stale arrange finishes
  await page.getByTestId("validate-btn").click();
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "pass");

  const staleValidations: number[] = [];
  page.on("request", (req) => {
    if (new URL(req.url()).pathname === "/api/v1/validate") {
      staleValidations.push(1);
    }
  });

  const delayedArrived = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/v1/arrange");
  releaseArrange();
  expect((await delayedArrived).status()).toBe(200);
  await page.waitForTimeout(200);

  await expect(page.getByTestId("revision-badge")).toHaveText(revAfterEdit);
  await expect(page.getByTestId("roll-note-src_00001")).toHaveAttribute("data-pitch", "93");
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "pass");
  expect(staleValidations).toEqual([]);

  // Now run a normal uninterrupted arrange -> should apply cleanly!
  interceptDelay = false;
  await page.getByTestId("arrange-sparse-btn").click();
  await expect(page.getByTestId("revision-badge")).not.toHaveText(revAfterEdit);
  await expect(page.getByTestId("source-status")).toContainText("已生成简洁版");
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "pass");
});
