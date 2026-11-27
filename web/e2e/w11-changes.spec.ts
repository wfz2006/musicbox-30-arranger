import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ScoreWire } from "../src/score";

const folder = path.dirname(fileURLToPath(import.meta.url));
const source = path.join(process.env.MUSICBOX_PIANO_LIBRARY || path.resolve(folder, "../../../_source_piano_scores"), "稻香-钢琴原谱.musicxml");

function quarter(value: string) {
  const [numerator, denominator = 1] = value.split("/").map(Number);
  return numerator / denominator;
}

interface Clamp {
  event_id: string; onset_q: string; measure: string; pitch: string;
}

test("W11-04: 稻香 full clamp report links the fifth and final event and loops their bars", async ({page}, info) => {
  test.skip(!fs.existsSync(source), "The local W11 piano score library is required.");
  await page.setViewportSize({width: 1680, height: 1050});
  await page.goto("/");
  await page.getByTestId("score-file-input").setInputFiles(source);
  await page.getByTestId("melody-part-select").selectOption("P1");
  await page.getByTestId("melody-staff-select").selectOption("1");
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith("/api/v1/arrange") && r.request().method() === "POST"),
    page.getByTestId("arrange-sparse-btn").click(),
  ]);
  expect(response.ok()).toBe(true);
  const result = await response.json();
  const changes = result.changes.variants.flowing;
  const clamps: Clamp[] = changes.duration_clamps;
  const score: ScoreWire = result.variants.flowing;
  expect(clamps.length).toBeGreaterThan(25);
  expect(clamps.length).toBe(changes.duration_clamped_count);
  expect(changes.duration_clamps_sample).toHaveLength(25);

  await page.getByTestId("view-tab-flowing").click();
  const report = page.getByTestId("arrangement-summary-card");
  await expect(report).toContainText(`同音重击缩时值 ${clamps.length} 处`);
  const items = report.getByTestId("clamp-jump-btn");
  await expect(items).toHaveCount(4);
  await report.getByTestId("change-list-toggle").click();
  await expect(items).toHaveCount(clamps.length);
  expect(await items.evaluateAll(nodes => nodes.map(n => n.getAttribute("data-target-onset-q"))))
    .toEqual(clamps.map(c => c.onset_q));

  const observations = [];
  for (const index of [4, clamps.length - 1]) {
    const record = clamps[index];
    const event = score.events.find(e => e.id === record.event_id)!;
    const onset = quarter(event.onset_q);
    const measure = score.measures.find(m => quarter(m.start_q) <= onset && onset < quarter(m.end_q))!;
    const number = measure.measure_index + 1;
    const sourceMeasure = event.source_refs![0].measure;
    expect(record.measure).toBe(sourceMeasure);
    await expect(items.nth(index)).toContainText(`原谱 ${sourceMeasure} · 目标 ${number}`);
    await items.nth(index).click();
    await expect(page.getByTestId("selected-note-panel").locator("code")).toHaveText(event.id);
    await expect(page.getByTestId("roll-note-" + event.id)).toHaveAttribute("data-selected","true");
    await expect(page.getByTestId("playhead-readout")).toContainText(onset.toFixed(2) + "q");
    const audition = report.getByTestId("change-audition");
    await expect(audition).toHaveText(`循环试听第 ${number} 小节`);
    await audition.click();
    await expect(page.getByTestId("loop-toggle-btn")).toHaveAttribute("data-enabled", "true");
    const start = quarter(measure.start_q);
    const end = quarter(measure.end_q);
    await expect(page.getByTestId("loop-start-input")).toHaveValue(String(start));
    await expect(page.getByTestId("loop-end-input")).toHaveValue(String(end));
    const observed = await page.evaluate(async ({start, end}) => {
      const win = window as Window & { __musicboxReadLiveRms?: () => number };
      const readout = document.querySelector('[data-testid="playhead-readout"]')!;
      let previous = start;
      let peak = 0;
      const deadline = performance.now() + 8500;
      while (performance.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 35));
        const current = parseFloat(readout.textContent || "");
        peak = Math.max(peak, win.__musicboxReadLiveRms?.() ?? 0);
        if (previous > (start + end) / 2 && current >= start && current < previous - 0.5) {
          return {from: previous, to: current, peak};
        }
        previous = current;
      }
      throw new Error(`Playhead did not wrap in ${start}–${end}q. Last position ${previous}q, peak RMS ${peak}`);
    }, {start, end});
    expect(observed.peak).toBeGreaterThan(0);
    observations.push({position: index + 1, id: event.id, sourceMeasure, targetMeasure: number, onset, start, end, ...observed});
    await items.nth(index).scrollIntoViewIfNeeded();
    await page.screenshot({path: info.outputPath(`clamp-${index+1}.png`)});
    await page.getByTestId("stop-btn").click();
  }
  const last = items.last();
  await last.click();
  await page.getByTestId("delete-selected-btn").click();
  await expect(last).toHaveAttribute("data-target-status", "historical");
  await last.click();
  await expect(page.getByTestId("roll-historical-marker")).toHaveAttribute("title", new RegExp(clamps.at(-1)!.onset_q + "q"));
  await expect(page.getByTestId("editor-notice")).toContainText("已定位历史改编落点");
  fs.writeFileSync(info.outputPath("verified-changes.json"), JSON.stringify({
    source: path.basename(source), part: "P1", staff: "1", variant: "flowing",
    total: clamps.length, sample: changes.duration_clamps_sample.length, observations, deletedTargetLocatedHistorically: true,
  }, null, 2));
});
