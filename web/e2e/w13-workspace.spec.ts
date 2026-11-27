import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const python = path.join(root, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");

function scoreFile() {
  return {
    name: "三轨十六小节.mid",
    mimeType: "audio/midi",
    buffer: execFileSync(python, ["-B", "-c", [
      "import io,mido,sys",
      "m=mido.MidiFile(type=1,ticks_per_beat=480)",
      "conductor=m.add_track(); conductor.append(mido.MetaMessage('set_tempo',tempo=500000)); conductor.append(mido.MetaMessage('time_signature',numerator=4,denominator=4))",
      "for ch,(name,pitch,starts) in enumerate([('Melody',72,[0,4,16,32,48,60]),('Bass',53,[2,18,34,50]),('Countermelody',79,[3,19,35,51])]):",
      " t=m.add_track(name); prev=0",
      " for start in starts:",
      "  now=start*480; t.append(mido.Message('note_on',channel=ch,note=pitch,velocity=82,time=now-prev)); t.append(mido.Message('note_off',channel=ch,note=pitch,time=480)); prev=now+480",
      "b=io.BytesIO(); m.save(file=b); sys.stdout.buffer.write(b.getvalue())",
    ].join("\n")], { cwd: root }),
  };
}

async function openFixture(page: Page) {
  await page.getByTestId("open-box-draft-input").setInputFiles(scoreFile());
  await expect(page.getByTestId("track-name-import_3")).toHaveText("Countermelody");
}

async function seek(page: Page) {
  return Number(await page.getByTestId("seek-slider").inputValue());
}

if (process.env.MUSICBOX_W13_RECORD === "1") {
  test.use({ video: { mode: "on", size: { width: 1280, height: 800 } } });
}

for (const viewport of [{ width: 1280, height: 800 }, { width: 1560, height: 960 }]) {
  test(`W13-01/W13-02: navigate, write, move, solo, undo and export at ${viewport.width}`, async ({ page, browser }, info) => {
    const baseline = process.env.MUSICBOX_W13_BASELINE;
    if (baseline && viewport.width === 1280) {
      const previous = await browser.newPage({ viewport });
      await previous.goto(baseline);
      await openFixture(previous);
      await previous.screenshot({ path: info.outputPath("baseline-three-track.png") });
      await previous.close();
    }

    await page.setViewportSize(viewport);
    await page.goto("/");
    await page.getByTestId("new-score-btn").click();
    await expect(page.getByTestId("selected-note-panel")).toHaveCount(0);
    await page.screenshot({ path: info.outputPath("empty.png") });
    await page.getByTestId("open-box-draft-input").setInputFiles(scoreFile());
    // The empty new score can be switched without a discard confirmation.
    const discard = page.getByTestId("unsaved-discard-btn");
    if (await discard.isVisible()) await discard.click();
    await expect(page.getByTestId("track-name-import_3")).toHaveText("Countermelody");
    await page.screenshot({ path: info.outputPath("after-three-track.png") });

    const clip = page.getByTestId("timeline-clip-import_3-2");
    await clip.dblclick();
    await expect.poll(() => seek(page)).toBe(32);
    await expect(page.getByTestId("timeline-track-import_3")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("piano-roll-stage")).toBeFocused();
    await page.getByTestId("tool-draw-btn").click();
    const grid = page.getByTestId("piano-roll-grid");
    const zoom = Number(await page.getByTestId("zoom-slider").inputValue());
    for (const [q, midi] of [[32, 64], [33, 74], [34, 76], [36, 77]]) {
      const row = page.getByTestId(`roll-row-${midi}`);
      await row.scrollIntoViewIfNeeded();
      const gridBox = (await grid.boundingBox())!;
      const box = (await row.boundingBox())!;
      await page.mouse.click(gridBox.x + q * zoom + 3, box.y + box.height / 2);
    }
    await expect(page.locator('[data-note-id^="usr_"][data-track-id="import_3"]')).toHaveCount(4);
    const moved = page.locator('[data-note-id^="usr_"][data-onset-q="33"]');
    const id = await moved.getAttribute("data-note-id");
    const note = page.getByTestId(`roll-note-${id}`);
    await page.getByTestId("tool-select-btn").click();
    await note.scrollIntoViewIfNeeded();
    const box = (await note.boundingBox())!;
    // Prior write previews have ended before measuring the drag audition.
    await expect.poll(() => page.evaluate(() => window.__musicboxAudioStats?.rms ?? 0)).toBeLessThan(0.005);
    const samplesBefore = await page.evaluate(() => window.__musicboxAudioStats?.nonZeroFrames ?? 0);
    await page.mouse.move(box.x + 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 2 + zoom, box.y + box.height / 2, { steps: 6 });
    await expect(page.getByTestId("roll-snap-guide")).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.__musicboxAudioStats?.nonZeroFrames ?? 0)).toBeGreaterThan(samplesBefore);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect(note).toHaveAttribute("data-onset-q", "33");

    await note.click();
    await page.keyboard.press("ArrowRight");
    await expect(note).not.toHaveAttribute("data-onset-q", "33");
    await page.getByTestId("track-solo-import_3").click();
    await page.getByTestId("play-pause-btn").click();
    await expect.poll(() => page.evaluate(() => window.__musicboxAudioStats?.audibleTracks)).toEqual(["import_3"]);
    await expect.poll(() => seek(page)).toBeGreaterThan(32);
    await page.getByTestId("play-pause-btn").click();
    await page.getByTestId("track-solo-import_3").click();
    await page.getByTestId("undo-btn").click();
    await page.getByTestId("undo-btn").click();
    await page.getByTestId("undo-btn").click();
    await expect(note).toHaveAttribute("data-onset-q", "33");
    await page.getByTestId("workspace-mixer-tab").click();
    await expect(page.locator("#workspace-roll")).toBeHidden();
    await page.getByTestId("workspace-roll-tab").click();
    await expect(note).toBeVisible();

    await page.getByTestId("export-menu-btn").click();
    const [download] = await Promise.all([
      page.waitForEvent("download"), page.getByTestId("export-arrangement-midi-btn").click(),
    ]);
    await download.saveAs(info.outputPath("w13-arrangement.mid"));
  });
}

test("W13-02/W13-03: keyboard clips, focus and issue navigation survive a narrow layout", async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await openFixture(page);
  const first = page.getByTestId("timeline-clip-import_2-0");
  await first.focus();
  await first.press("ArrowRight");
  const second = page.getByTestId("timeline-clip-import_2-1");
  await expect(second).toBeFocused();
  await second.press("Enter");
  await expect(page.getByTestId("piano-roll-stage")).toBeFocused();
  await expect.poll(() => seek(page)).toBe(16);
  await page.setViewportSize({ width: 1050, height: 768 });
  await expect(page.getByTestId("timeline-track-import_2")).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => seek(page)).toBe(16);
  const originalBass = page.locator('[data-note-id][data-track-id="import_2"][data-onset-q="18"]');
  await originalBass.click();
  const bass = page.getByTestId(`roll-note-${await originalBass.getAttribute("data-note-id")}`);

  const trigger = page.getByTestId("toggle-right-drawer-btn");
  await trigger.focus();
  await trigger.press("Enter");
  await expect(page.getByTestId("close-right-drawer-btn")).toBeFocused();
  const position = page.getByTestId("onset-exact-input");
  await position.fill("16");
  await position.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(bass).toHaveAttribute("data-onset-q", "18");
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.getByTestId("selected-note-panel")).toBeVisible();

  const exact = page.getByTestId("onset-exact-input");
  await exact.fill("2");
  await exact.press("Enter");
  await expect(bass).toHaveAttribute("data-onset-q", "2");
  const warning = page.getByRole("button", { name: /Bass.*定位机芯冲突/ }).first();
  await warning.click();
  await expect.poll(() => seek(page)).toBe(2);
  await expect(page.locator('[data-note-id][data-track-id="import_2"][data-has-issue="true"]')).toHaveCount(2);
  await page.screenshot({ path: info.outputPath("conflict-location.png") });
  await page.getByTestId("close-note-inspector-btn").click();
  await expect(page.getByTestId("jump-to-note-panel-btn")).toBeFocused();
  await expect(page.getByTestId("selected-note-panel")).toHaveCount(0);
  await page.getByTestId("undo-btn").click();
  await expect(bass).toHaveAttribute("data-onset-q", "18");
});

test("W13-02: AI moved notes show both positions and undo shows the return, with reduced motion", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await openFixture(page);
  const note = page.locator('[data-note-id][data-onset-q="4"][data-track-id="import_1"]');
  const id = (await note.getAttribute("data-note-id"))!;
  const byId = page.getByTestId(`roll-note-${id}`);
  await page.getByTestId("agent-collab-enable-btn").click();
  const pairCode = (await page.getByTestId("agent-pair-code").textContent())!.trim();
  const connected = await page.request.post("/api/v1/agent/connect", { data: { pair_code: pairCode } });
  expect(connected.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await connected.json()).data.agent_token };
  const ctx = await page.request.post("/api/v1/agent/tools/get_context", { headers, data: {} });
  const revision = (await ctx.json()).data.revision;
  const before = await seek(page);
  const changed = await page.request.post("/api/v1/agent/tools/apply_batch", {
    headers, data: { request_id: "w13-change", expected_revision: revision, reason: "把旋律音移到第六拍",
      operations: [{ op: "update_note", note_id: id, changes: { onset_q: "5" } }] },
  });
  expect(changed.ok()).toBe(true);
  await expect(byId).toHaveAttribute("data-onset-q", "5");
  await expect(page.getByTestId("roll-agent-previous-marker")).toBeVisible();
  await expect(byId).toHaveAttribute("data-agent-edited", "true");
  expect(await seek(page)).toBe(before);
  await page.screenshot({ path: info.outputPath("agent-move.png") });
  await page.getByTestId("undo-btn").click();
  await expect(byId).toHaveAttribute("data-onset-q", "4");
  await expect(byId).toHaveAttribute("data-agent-undo", "true");
  expect(await seek(page)).toBe(before);
  await expect(byId).not.toHaveAttribute("data-agent-undo", "true", { timeout: 4000 });
});
