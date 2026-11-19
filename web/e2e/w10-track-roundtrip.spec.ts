import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const python = path.join(root, ".venv", ...(process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"]));

async function save(page: Page, action: string, destination: string) {
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId(action).click()]);
  await download.saveAs(destination);
}

function signature(filename: string) {
  return JSON.parse(execFileSync(python, ["-B", "-X", "utf8", "-c", [
    "import sys, json, runpy",
    "f = runpy.run_path('tests/test_w10_arrangement_tracks.py')['file_layout']",
    "with open(sys.argv[1], 'rb') as content: mid, rows = f(content.read())",
    "print(json.dumps([mid.type, [[name, [[c,p,str(q),str(d),v,n] for (c,p,q,d,v),n in notes.items()]] for name,notes in rows]],ensure_ascii=False))",
  ].join("\n"), filename], { cwd: root, encoding: "utf8" }));
}

function channelFixture(mode: "separate" | "shared", count: number): Buffer {
  return execFileSync(python, ["-B", "-c", [
    "import sys,mido,io",
    "m=mido.MidiFile(type=1); meta=m.add_track('Conductor'); meta.append(mido.MetaMessage('set_tempo',tempo=500000))",
    "shared=m.add_track() if sys.argv[1]=='shared' else None",
    "for i in range(int(sys.argv[2])):",
    " t=shared if shared is not None else m.add_track('Same')",
    " p=[53,55,60,62,64,65,67,69,70][i]",
    " t.append(mido.Message('note_on', channel=i,note=p,velocity=64)); t.append(mido.Message('note_off',channel=i,note=p,time=240))",
    "b=io.BytesIO();m.save(file=b);sys.stdout.buffer.write(b.getvalue())",
  ].join("\n"), mode, String(count)], { cwd: root });
}

test("A01/A02/A04: three named editing tracks survive desktop-format download, reopen and reimport", async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.getByTestId("new-score-btn").click();
  await page.getByTestId("add-track-btn").click();
  await page.getByTestId("track-rename-btn-trk_1").click();
  await page.getByTestId("track-rename-input-trk_1").fill("副旋律");
  await page.getByTestId("track-rename-input-trk_1").press("Enter");
  await page.getByTestId("add-track-btn").click();
  await page.getByTestId("snap-select").selectOption("2");
  await page.getByTestId("tool-draw-btn").click();
  const grid = page.getByTestId("piano-roll-grid");
  const unit = await grid.evaluate((el) => parseFloat(getComputedStyle(el).getPropertyValue("--timeline-unit")));
  for (const [i, [track, midi, q]] of [["melody", 72, 0], ["accompaniment", 67, 1], ["trk_1", 76, 2]].entries()) {
    await page.getByTestId(`track-select-${track}`).click();
    const row = page.getByTestId(`roll-row-${midi}`);
    await row.scrollIntoViewIfNeeded();
    const gridBox = (await grid.boundingBox())!;
    const box = (await row.boundingBox())!;
    await page.mouse.click(gridBox.x + Number(q) * unit + 2, box.y + box.height / 2);
    const note = page.getByTestId(`roll-note-usr_${String(i + 1).padStart(5, "0")}`);
    await expect(note).toHaveAttribute("data-track-id", String(track));
    await page.keyboard.press("Shift+ArrowRight");
    await expect(note).toHaveAttribute("data-duration-q", "1");
  }
  await expect(page.getByTestId("track-count-trk_2")).toHaveText("0");
  const project = info.outputPath("a01-three-tracks.musicbox.json");
  await save(page, "save-project-btn", project);
  await page.getByTestId("export-menu-btn").click();
  const legacy = info.outputPath("a01-legacy-mechanism.mid");
  await save(page, "export-midi-btn", legacy);
  expect(signature(legacy)[1]).toHaveLength(2);
  await page.getByTestId("export-menu-btn").click();
  const output = info.outputPath("a01-arrangement.mid");
  await save(page, "export-arrangement-midi-btn", output);
  const actual = signature(output);
  expect(actual).toEqual([1, [["MusicBox Meta", []], ["旋律", [[0,72,"0","1",90,1]]],
    ["伴奏", [[1,67,"1","1",90,1]]], ["副旋律", [[2,76,"2","1",90,1]]]]]);
  await page.screenshot({ path: info.outputPath("a01-three-tracks.png") });
  await page.getByTestId("open-project-input").setInputFiles(project);
  await expect(page.getByTestId("track-count-trk_2")).toHaveText("0");
  await page.getByTestId("open-box-draft-input").setInputFiles(output);
  await expect(page.getByTestId("track-name-import_3")).toHaveText("副旋律");
  await expect(page.getByTestId("track-count-import_3")).toHaveText("1");
  await page.getByTestId("export-menu-btn").click();
  const reexport = info.outputPath("a02-reimported.mid");
  await save(page, "export-arrangement-midi-btn", reexport);
  expect(signature(reexport)).toEqual(actual);
});

test("A03/A04: multichannel import and an explicit selection survive a save from the original-score tab", async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  const input = page.getByTestId("open-box-draft-input");
  await input.setInputFiles({ name: "shared.mid", mimeType: "audio/midi", buffer: channelFixture("shared", 2) });
  await expect(page.getByTestId("track-name-import_1")).toHaveText("Track 1 · Ch 1");
  await expect(page.getByTestId("track-name-import_2")).toHaveText("Track 1 · Ch 2");
  await input.setInputFiles({ name: "eight.mid", mimeType: "audio/midi", buffer: channelFixture("separate", 8) });
  await expect(page.getByTestId("track-name-import_8")).toHaveText("Same");
  await input.setInputFiles({ name: "nine.mid", mimeType: "audio/midi", buffer: channelFixture("separate", 9) });
  const picker = page.getByTestId("import-track-selection");
  await expect(picker).toBeVisible();
  await expect(page.locator("[data-note-id]")).toHaveCount(9);
  await picker.getByRole("button", { name: "选择要编辑的来源" }).click();
  await picker.getByRole("button", { name: "取消选择" }).click();
  await expect(page.locator("[data-note-id]")).toHaveCount(9);
  await picker.getByRole("button", { name: "选择要编辑的来源" }).click();
  await picker.getByRole("checkbox").nth(0).check();
  await picker.getByRole("checkbox").nth(8).check();
  await picker.getByRole("button", { name: "打开所选轨为草稿" }).click();
  await expect(page.locator("[data-note-id]")).toHaveCount(2);
  await expect(page.getByTestId("track-name-import_1")).toHaveText("Same");
  await expect(page.getByTestId("track-name-import_2")).toHaveText("Same");
  await page.getByTestId("track-rename-btn-import_2").click();
  await page.getByTestId("track-rename-input-import_2").fill("保留第九来源");
  await page.getByTestId("track-rename-input-import_2").press("Enter");
  await page.getByTestId("view-tab-source").click();
  await expect(page.locator("[data-note-id]")).toHaveCount(9);
  const project = info.outputPath("a03-selected-tracks.musicbox.json");
  await save(page, "save-project-btn", project);
  await page.getByTestId("open-project-input").setInputFiles(project);
  await expect(page.getByTestId("track-name-import_2")).toHaveText("保留第九来源");
  await expect(page.locator("[data-note-id]")).toHaveCount(2);
});

test("A04/A06: a delayed MIDI response cannot save a previous track name or mark it current", async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.getByTestId("open-box-draft-input").setInputFiles({ name: "named.mid", mimeType: "audio/midi", buffer: channelFixture("separate", 2) });
  await expect(page.getByTestId("track-name-import_2")).toHaveText("Same");
  let seen!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => { seen = resolve; });
  const proceed = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/v1/export/midi", async (route) => {
    const response = await route.fetch();
    seen();
    await proceed;
    await route.fulfill({ response });
  });
  let downloads = 0;
  page.on("download", () => { downloads += 1; });
  await page.getByTestId("export-menu-btn").click();
  await page.getByTestId("export-arrangement-midi-btn").click();
  try {
    await reached;
    await page.getByTestId("track-rename-btn-import_2").click();
    await page.getByTestId("track-rename-input-import_2").fill("当前轨名");
    await page.getByTestId("track-rename-input-import_2").press("Enter");
    release();
    await expect(page.getByTestId("editor-notice")).toContainText("请重新导出当前分轨");
    await expect(page.getByTestId("arrangement-midi-readback-status")).toHaveAttribute("data-status", "idle");
    expect(downloads).toBe(0);
  } finally { release(); }
  await page.unroute("**/api/v1/export/midi");
  await page.getByTestId("export-menu-btn").click();
  const target = info.outputPath("a04-current-track-name.mid");
  await save(page, "export-arrangement-midi-btn", target);
  expect(signature(target)[1][2][0]).toBe("当前轨名");
});
