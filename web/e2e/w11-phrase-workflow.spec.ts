import { expect, test } from "@playwright/test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const folder = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(folder, "../..");
const python = path.join(root, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const run = promisify(execFile);

test("W11-03: a real MCP proposal can be heard, adopted, undone and reopened", async ({ page, browser }, info) => {
  await page.setViewportSize({ width: 1560, height: 960 });
  await page.goto("/");
  await page.getByTestId("new-score-btn").click();
  await page.getByTestId("agent-collab-enable-btn").click();
  const code = (await page.getByTestId("agent-pair-code").innerText()).trim();
  const client = await run(python, [path.join(folder, "helpers/w11_phrase_client.py"), String(info.project.use.baseURL)],
    { cwd: root, env: { ...process.env, MUSICBOX_TEST_PAIR: code, PYTHONUTF8: "1" } });
  expect(JSON.parse(client.stdout)).toEqual({ changed: 4, revisionPreserved: true, replayReturnedSameCandidate: true });
  fs.writeFileSync(info.outputPath("mcp-receipt.json"), client.stdout);
  const notes = page.locator("[data-note-id]");
  await expect(notes).toHaveCount(20);
  await expect(page.getByTestId("phrase-version").locator("option")).toHaveCount(1);
  await expect(page.getByTestId("phrase-adopt")).toBeEnabled();
  await page.getByTestId("phrase-preview-before").click();
  await expect.poll(() => page.evaluate(() => window.__musicboxAudioStats?.scheduledNotes ?? 0)).toBeGreaterThan(0);
  await page.getByTestId("phrase-preview-after").click();
  await expect(page.getByTestId("phrase-summary")).toContainText("4 个");
  await page.screenshot({ path: info.outputPath("w11-phrase-proposal.png") });
  await page.getByTestId("phrase-adopt").click();
  await expect(notes).toHaveCount(16);
  await page.getByTestId("phrase-undo").click();
  await expect(notes).toHaveCount(20);
  await page.getByTestId("phrase-adopt").click();
  await expect(notes).toHaveCount(16);
  const saved = info.outputPath("phrase.musicbox.json");
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("save-project-btn").click()]);
  await download.saveAs(saved);
  const pair = JSON.parse(fs.readFileSync(saved, "utf8")).phrase_comparisons[0];
  expect(pair.before.events.filter((n: {role: string}) => n.role === "melody"))
    .toEqual(pair.after.events.filter((n: {role: string}) => n.role === "melody"));
  expect(pair.after.events.filter((n: {onset_q: string}) => Number(n.onset_q) < 4))
    .toEqual(pair.before.events.filter((n: {onset_q: string}) => Number(n.onset_q) < 4));
  const reopened = await browser.newPage({ viewport: { width: 1560, height: 960 } });
  await reopened.goto(String(info.project.use.baseURL));
  await reopened.getByTestId("open-project-input").setInputFiles(saved);
  await expect(reopened.locator("[data-note-id]")).toHaveCount(16);
  await expect(reopened.getByTestId("phrase-adopt")).toHaveText("已采用");
  await reopened.getByTestId("phrase-preview-before").click();
  await expect.poll(() => reopened.evaluate(() => window.__musicboxAudioStats?.scheduledNotes ?? 0)).toBeGreaterThan(0);
  await reopened.close();
});

for (const song of [
  { key: "daoxiang", name: "稻香", from: 9, to: 12, before: 74, after: 68 },
  { key: "dongfengpo", name: "东风破", from: 5, to: 8, before: 62, after: 53 },
]) {
  test("W11-03: audition and reopen " + song.name + " with the named proposal pending", async ({ page, browser }, info) => {
    const fixture = path.join(root, "verification/web-w10", song.key + "-w10.musicbox.json");
    test.skip(!fs.existsSync(fixture), "Requires the local W10 arrangement");
    await page.setViewportSize({ width: 1560, height: 960 });
    await page.goto("/");
    await page.getByTestId("open-project-input").setInputFiles(fixture);
    await page.getByTestId("view-tab-flowing").click();
    await page.getByTestId("phrase-open").click();
    await page.getByTestId("phrase-from").fill(String(song.from));
    await page.getByTestId("phrase-to").fill(String(song.to));
    await page.getByTestId("phrase-name").fill(song.name + " · 保留旋律，减伴奏");
    await page.getByTestId("phrase-generate").click();
    await expect(page.getByTestId("phrase-adopt")).toBeEnabled();
    for (const side of ["before", "after"] as const) {
      await page.getByTestId("phrase-preview-" + side).click();
      await expect.poll(() => page.evaluate(() => window.__musicboxAudioStats?.scheduledNotes)).toBe(song[side]);
    }
    await page.getByTestId("play-pause-btn").click();
    const saved = info.outputPath(song.key + "-w11.musicbox.json");
    const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("save-project-btn").click()]);
    await download.saveAs(saved);
    const reopened = await browser.newPage({ viewport: { width: 1560, height: 960 } });
    await reopened.goto(String(info.project.use.baseURL));
    await reopened.getByTestId("open-project-input").setInputFiles(saved);
    await expect(reopened.getByTestId("phrase-adopt")).toBeEnabled();
    await reopened.getByTestId("phrase-adopt").click();
    await expect(reopened.getByTestId("phrase-adopt")).toHaveText("已采用");
    await reopened.getByTestId("phrase-undo").click();
    await expect(reopened.getByTestId("phrase-adopt")).toBeEnabled();
    await reopened.screenshot({ path: info.outputPath(song.key + "-workbench.png") });
    await reopened.close();
  });
}
