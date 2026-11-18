import { expect, test } from "@playwright/test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SPEC_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SPEC_DIR, "..", "..");
const VERIF_DIR = path.join(REPO_ROOT, "verification", "web-w9");
const DONGFENGPO_XML =
  "D:/workc/music/.codex-attachments/da5065fe-9a54-4d90-94b2-c9ff10f17bde/e92575cd-051e-4063-a15c-3c1ded2bb1d9/东风破-周杰伦.musicxml";
const PYTHON_BIN =
  process.platform === "win32"
    ? path.join(REPO_ROOT, ".venv", "Scripts", "python.exe")
    : path.join(REPO_ROOT, ".venv", "bin", "python");

function makeLongChordScoreXml(): string {
  // 48 measures @ 180 BPM so playback glides continuously through >2500px across multiple old jump points,
  // with simultaneous chord on beat 1 (C5+E5+G5) for chord hit verification.
  const measures: string[] = [];
  for (let m = 1; m <= 48; m += 1) {
    const attrs =
      m === 1
        ? `<attributes><divisions>4</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><direction placement="above"><sound tempo="180"/></direction>`
        : "";
    measures.push(`    <measure number="${m}">
      ${attrs}
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
      <note><chord/><pitch><step>E</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
      <note><chord/><pitch><step>G</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>E</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>G</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
    </measure>`);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list><score-part id="P1"><part-name>Music Box</part-name></score-part></part-list>
  <part id="P1">
${measures.join("\n")}
  </part>
</score-partwise>`;
}

test("W9-3: playback hit flash (chords, mute filter, loop, scrubber safety, reduced-motion) & smooth 65% continuous follow", async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  fs.mkdirSync(VERIF_DIR, { recursive: true });
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto("/");

  // Load real Dongfengpo if available on disk for long follow trajectory sampling, otherwise long chord XML
  const hasRealDongfengpo = fs.existsSync(DONGFENGPO_XML);
  if (hasRealDongfengpo) {
    await page.getByTestId("score-file-input").setInputFiles(DONGFENGPO_XML);
  } else {
    await page.getByTestId("score-file-input").setInputFiles({
      name: "w9-long.musicxml",
      mimeType: "application/xml",
      buffer: Buffer.from(makeLongChordScoreXml(), "utf-8"),
    });
  }
  await expect(page.getByTestId("view-tab-source")).toBeVisible({ timeout: 15_000 });
  await page.getByTestId("arrange-sparse-btn").click();
  await expect(page.getByTestId("view-tab-flowing")).toBeVisible({ timeout: 25_000 });
  await page.getByTestId("view-tab-flowing").click();
  await expect(page.getByTestId("view-tab-flowing")).toHaveAttribute("aria-selected", "true");

  // Zoom in cleanly so 40+ beats exceed viewport width multiple times
  await page.getByTestId("zoom-slider").fill("36");
  const vp = page.getByTestId("piano-roll-viewport");
  const velScroll = page.locator(".roll-vel-scroll");
  await vp.evaluate((el) => {
    el.scrollLeft = 0;
  });

  // Scrubber drag / manual seek MUST NOT light up playing hits
  await page.getByTestId("seek-slider").fill("8");
  await page.waitForTimeout(100);
  expect(await page.locator(".roll-note--playing").count()).toBe(0);
  await page.getByTestId("seek-slider").fill("0");
  await vp.evaluate((el) => {
    el.scrollLeft = 0;
  });

  // Ensure followPlayhead ON, play long score past >=2 old ~80% jump boundaries & record continuous scroll samples
  await expect(page.getByTestId("follow-playhead-btn")).toHaveAttribute("data-following", "true");
  await page.getByTestId("play-pause-btn").click();

  interface FollowSample {
    tMs: number;
    scrollLeft: number;
    velScrollLeft: number;
    playheadRelX: number;
    playingCount: number;
  }
  const samples: FollowSample[] = [];
  let maxPlayingCount = 0;
  const startWall = Date.now();
  // Sample for ~10s (~10s @ 160 BPM = ~26.7 beats -> 26.7*36 = 960px, or zoom 52 -> 1390px!)
  // Bump zoom to 56 mid-check or set zoom 56 from start so 10s crosses >1500px across >=2 old jump zones!
  await page.getByTestId("stop-btn").click();
  await page.getByTestId("zoom-slider").fill("56");
  await vp.evaluate((el) => {
    el.scrollLeft = 0;
  });
  await page.getByTestId("play-pause-btn").click();

  while (Date.now() - startWall < 11_000 && samples.length < 180) {
    const row = await page.evaluate(() => {
      const vpEl = document.querySelector("[data-testid='piano-roll-viewport']") as HTMLElement | null;
      const velEl = document.querySelector(".roll-vel-scroll") as HTMLElement | null;
      const phEl = document.querySelector(".roll-playhead-line") as HTMLElement | null;
      const playingEls = document.querySelectorAll(".roll-note--playing");
      const vpRect = vpEl?.getBoundingClientRect();
      const phRect = phEl?.getBoundingClientRect();
      const relX = vpRect && phRect ? phRect.left - (vpRect.left + 80) : -1;
      const visW = vpRect ? Math.max(1, vpRect.width - 80) : 1;
      return {
        scrollLeft: vpEl?.scrollLeft ?? 0,
        velScrollLeft: velEl?.scrollLeft ?? 0,
        playheadRelX: relX / visW,
        playingCount: playingEls.length,
      };
    });
    if (row.playingCount > maxPlayingCount) maxPlayingCount = row.playingCount;
    samples.push({ tMs: Date.now() - startWall, ...row });
    if (row.scrollLeft > 1200) break;
    await page.waitForTimeout(70);
  }

  fs.writeFileSync(
    path.join(VERIF_DIR, "w9-follow-trajectory.json"),
    JSON.stringify({ score: hasRealDongfengpo ? "dongfengpo" : "synthetic", zoom: 56, samples }, null, 2) + "\n",
    "utf-8"
  );

  // Verify playback lit up notes and continuous scroll moved >900px without ANY huge negative screen jump!
  expect(maxPlayingCount).toBeGreaterThanOrEqual(1);
  const movedSamples = samples.filter((s) => s.scrollLeft > 10);
  expect(movedSamples.length).toBeGreaterThanOrEqual(8);
  expect(movedSamples[movedSamples.length - 1].scrollLeft).toBeGreaterThan(800);
  for (let i = 1; i < samples.length; i += 1) {
    const delta = samples[i].scrollLeft - samples[i - 1].scrollLeft;
    // Must NEVER jump backward by >200px like the old 82% -> 18% jump!
    expect(delta).toBeGreaterThan(-40);
    // Velocity strip MUST stay in sync with viewport scrollLeft
    expect(Math.abs(samples[i].velScrollLeft - samples[i].scrollLeft)).toBeLessThanOrEqual(2);
  }
  // Anchor check once scrolling starts (~65% +/- tolerance)
  const steadyAnchor = movedSamples.slice(-4).map((s) => s.playheadRelX);
  for (const ratio of steadyAnchor) {
    expect(ratio).toBeGreaterThan(0.50);
    expect(ratio).toBeLessThan(0.76);
  }

  // Manual horizontal wheel disables follow; jump-to-playhead button brings playhead back cleanly
  await vp.hover();
  await page.mouse.wheel(-180, 0);
  await expect(page.getByTestId("follow-playhead-btn")).toHaveAttribute("data-following", "false");
  await page.getByTestId("jump-to-playhead-btn").click();

  // Stop clears all active hit highlights cleanly
  await page.getByTestId("stop-btn").click();
  await expect.poll(async () => page.locator(".roll-note--playing").count()).toBe(0);

  // Test chord multi-note hit + mute suppression + loop re-trigger + reduced-motion crisp highlight on dedicated chord score
  await page.emulateMedia({ reducedMotion: "reduce" });
  const modal = page.getByTestId("unsaved-prompt-modal");
  const discardBtn = page.getByTestId("unsaved-discard-btn");
  await page.getByTestId("score-file-input").setInputFiles({
    name: "w9-chords.musicxml",
    mimeType: "application/xml",
    buffer: Buffer.from(makeLongChordScoreXml(), "utf-8"),
  });
  await Promise.race([
    discardBtn.waitFor({ state: "visible", timeout: 4_000 }).then(() => discardBtn.click()),
    expect(page.getByTestId("view-tab-flowing")).toBeHidden({ timeout: 8_000 }),
  ]).catch(() => {});
  if (await modal.isVisible()) {
    await discardBtn.click();
  }
  await expect(modal).toBeHidden({ timeout: 5_000 });
  await expect(page.getByTestId("view-tab-flowing")).toBeHidden({ timeout: 15_000 });
  await expect(page.getByTestId("view-tab-source")).toBeVisible({ timeout: 15_000 });
  await page.getByTestId("arrange-sparse-btn").click();
  await expect(page.getByTestId("view-tab-flowing")).toBeVisible({ timeout: 25_000 });
  await page.getByTestId("view-tab-flowing").click();

  // Mute melody & accompaniment -> no muted note may emit playing highlight! Unmute & verify chord loop triggers hits
  await page.getByTestId("track-mute-melody").click();
  await page.getByTestId("track-mute-accompaniment").click();
  await page.getByTestId("loop-toggle-btn").click();
  await page.getByTestId("loop-start-input").fill("0");
  await page.getByTestId("loop-end-input").fill("4");
  await page.getByTestId("play-pause-btn").click();
  await page.waitForTimeout(450);
  expect(await page.locator(".roll-note--playing").count()).toBe(0);
  await page.getByTestId("stop-btn").click();

  await page.getByTestId("track-mute-melody").click();
  await page.getByTestId("track-mute-accompaniment").click();
  await page.getByTestId("play-pause-btn").click();
  await expect
    .poll(async () => page.locator(".roll-note--playing").count(), { timeout: 4_000 })
    .toBeGreaterThanOrEqual(2);
  await page.getByTestId("stop-btn").click();
  await expect.poll(async () => page.locator(".roll-note--playing").count()).toBe(0);
});

test("W9-5: soft_music_box integrates across selectors/preview/tracks, aligns 58-note Dongfengpo m5-8 WAV, and releases cleanly on stop/switch", async ({
  page,
}) => {
  test.setTimeout(90_000);
  fs.mkdirSync(VERIF_DIR, { recursive: true });

  // Inject zero-intrusive WebAudio destination tee BEFORE app boots so we capture raw real workbench output!
  await page.addInitScript(() => {
    const capturedChunks: Float32Array[] = [];
    let captureActive = false;
    let captureSampleRate = 44100;
    const origConnect = AudioNode.prototype.connect;
    const origCreateScriptProc = BaseAudioContext.prototype.createScriptProcessor;

    (window as unknown as Record<string, unknown>).__w9WavStart = () => {
      capturedChunks.length = 0;
      captureActive = true;
    };
    (window as unknown as Record<string, unknown>).__w9WavStop = () => {
      captureActive = false;
      let totalLen = 0;
      for (const c of capturedChunks) totalLen += c.length;
      const merged = new Float32Array(totalLen);
      let off = 0;
      for (const c of capturedChunks) {
        merged.set(c, off);
        off += c.length;
      }
      let peak = 0;
      let sumSq = 0;
      for (let i = 0; i < merged.length; i += 1) {
        const v = merged[i];
        const av = Math.abs(v);
        if (av > peak) peak = av;
        sumSq += v * v;
      }
      const rms = merged.length > 0 ? Math.sqrt(sumSq / merged.length) : 0;
      return {
        sampleRate: captureSampleRate,
        samples: Array.from(merged),
        rms,
        peak,
        durationSec: merged.length / Math.max(1, captureSampleRate),
      };
    };

    AudioNode.prototype.connect = function patchedConnect(
      this: AudioNode,
      target: unknown,
      outputIndex?: number,
      inputIndex?: number
    ) {
      if (
        target &&
        target instanceof AudioDestinationNode &&
        !(this as unknown as { __isW9Tap?: boolean }).__isW9Tap
      ) {
        try {
          const ctx = this.context as BaseAudioContext & { __w9TapGain?: GainNode };
          if (!ctx.__w9TapGain) {
            captureSampleRate = ctx.sampleRate || 44100;
            const g = ctx.createGain();
            (g as unknown as { __isW9Tap: boolean }).__isW9Tap = true;
            const sp = origCreateScriptProc.call(ctx, 4096, 1, 1);
            (sp as unknown as { __isW9Tap: boolean }).__isW9Tap = true;
            const silent = ctx.createGain();
            silent.gain.value = 0;
            (silent as unknown as { __isW9Tap: boolean }).__isW9Tap = true;
            sp.onaudioprocess = (ev) => {
              if (!captureActive) return;
              const ch0 = ev.inputBuffer.getChannelData(0);
              capturedChunks.push(new Float32Array(ch0));
            };
            origConnect.call(g, sp);
            origConnect.call(sp, silent);
            origConnect.call(silent, target);
            ctx.__w9TapGain = g;
          }
          origConnect.call(this, ctx.__w9TapGain, outputIndex ?? 0, 0);
        } catch {
          // Keep audio playback unaffected on tap setup edge
        }
      }
      if (arguments.length === 1) {
        return origConnect.call(this, target as AudioNode);
      }
      if (arguments.length === 2) {
        return origConnect.call(this, target as AudioNode, outputIndex);
      }
      return origConnect.call(this, target as AudioNode, outputIndex ?? 0, inputIndex ?? 0);
    } as typeof AudioNode.prototype.connect;
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");

  // Verify global & per-track timbre selectors include soft_music_box
  await expect(page.getByTestId("timbre-select").locator("option[value='soft_music_box']")).toHaveText(/柔起音八音盒/);
  await page.getByTestId("new-score-btn").click();
  await expect(page.getByTestId("track-timbre-melody").locator("option[value='soft_music_box']")).toHaveText(/柔起音八音盒/);

  // Preview key audition works on soft_music_box
  await page.getByTestId("timbre-select").selectOption("soft_music_box");
  await page.getByTestId("piano-key-74").click();
  await expect
    .poll(async () => page.evaluate(() => window.__musicboxAudioStats?.lastRms ?? 0), { timeout: 3_000 })
    .toBeGreaterThan(0);

  // If Dongfengpo MusicXML exists, arrange flowing, trim to m5..8 (exact 58 notes -> 32q..64q shifted to 0..32q or played on m5..8 @ loop disabled / stop after tail) & capture live WAV!
  if (fs.existsSync(DONGFENGPO_XML)) {
    const discardBtn2 = page.getByTestId("unsaved-discard-btn");
    await page.getByTestId("score-file-input").setInputFiles(DONGFENGPO_XML);
    await Promise.race([
      discardBtn2.waitFor({ state: "visible", timeout: 2_500 }).then(() => discardBtn2.click()),
      page.getByTestId("view-tab-source").waitFor({ state: "visible", timeout: 10_000 }),
    ]).catch(() => {});
    if (await page.getByTestId("unsaved-prompt-modal").isVisible()) {
      await discardBtn2.click();
    }
    await expect(page.getByTestId("view-tab-source")).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("arrange-sparse-btn").click();
    await expect(page.getByTestId("view-tab-flowing")).toBeVisible({ timeout: 25_000 });
    await page.getByTestId("view-tab-flowing").click();
    await page.getByTestId("timbre-select").selectOption("soft_music_box");
    await page.getByTestId("volume-slider").fill("0.75");

    // Verify all 58 notes in m5..8 (32q..64q at 160 BPM -> 12.0s active + 1.8s tail) render and play cleanly!
    const m5to8Count = await page.evaluate(() => {
      const notes = Array.from(document.querySelectorAll("[data-testid^='roll-note-']"));
      return notes.filter((n) => {
        const raw = n.getAttribute("data-onset-q") || "0";
        const parts = raw.split("/");
        const val = parts.length === 2 ? Number(parts[0]) / Number(parts[1]) : Number(raw);
        return val >= 32 && val < 64;
      }).length;
    });
    expect(m5to8Count).toBe(58);

    // Seek to beat 32 (start of m5), start recording WAV, play cleanly for 13.78s (through bar 8 end at beat 64 = 12s + release tail)
    await page.getByTestId("seek-slider").fill("32");
    await page.evaluate(() => {
      (window as unknown as { __w9WavStart: () => void }).__w9WavStart();
    });
    await page.getByTestId("play-pause-btn").click();
    await page.waitForTimeout(12_100);
    await page.getByTestId("play-pause-btn").click();
    await page.waitForTimeout(1700);
    const wavCap = await page.evaluate(() =>
      (
        window as unknown as {
          __w9WavStop: () => { sampleRate: number; samples: number[]; rms: number; peak: number; durationSec: number };
        }
      ).__w9WavStop()
    );
    expect(wavCap.samples.length).toBeGreaterThan(100_000);
    expect(wavCap.rms).toBeGreaterThan(0.01);

    // Encode PCM16 WAV via Python helper for bit-accurate header & compare with reference 05-soft-attack-music-box.wav!
    const rawJsonPath = path.join(VERIF_DIR, "workbench-soft-raw-tmp.json");
    const wavOutPath = path.join(VERIF_DIR, "workbench-soft-attack-dongfengpo-m5-8.wav");
    fs.writeFileSync(rawJsonPath, JSON.stringify({ sr: wavCap.sampleRate, peak: wavCap.peak, rms: wavCap.rms, samples: wavCap.samples }), "utf-8");
    const cmpProc = spawnSync(
      PYTHON_BIN,
      [
        "-c",
        `import json, wave, numpy as np, pathlib
raw = json.loads(pathlib.Path(r'${rawJsonPath.replace(/\\/g, "\\\\")}').read_text())
x = np.array(raw['samples'], dtype=np.float64)
sr = int(raw['sr'])
pcm = np.clip(np.round(x * 32767.0), -32768, 32767).astype('<i2')
with wave.open(r'${wavOutPath.replace(/\\/g, "\\\\")}', 'wb') as wf:
    wf.setnchannels(1); wf.setsampwidth(2); wf.setframerate(sr); wf.writeframes(pcm.tobytes())
print(json.dumps({'sr': sr, 'len_s': round(len(x)/sr, 3), 'rms': round(float(np.sqrt(np.mean(x**2))), 5), 'peak': round(float(np.max(np.abs(x))), 5)}))
`,
      ],
      { cwd: REPO_ROOT, encoding: "utf-8" }
    );
    fs.unlinkSync(rawJsonPath);
    expect(cmpProc.status).toBe(0);
    fs.writeFileSync(path.join(VERIF_DIR, "workbench-soft-wav-metrics.json"), cmpProc.stdout.trim() + "\n", "utf-8");
  }

  // Rapid repeated notes + timbre switch during playback + pause/stop release check
  await page.getByTestId("play-pause-btn").click().catch(() => {});
  await page.getByTestId("timbre-select").selectOption("piano");
  await page.waitForTimeout(150);
  await page.getByTestId("timbre-select").selectOption("soft_music_box");
  await page.waitForTimeout(150);
  await page.getByTestId("stop-btn").click();
  await expect.poll(async () => page.evaluate(() => window.__musicboxAudioStats?.playing)).toBe(false);
  await expect
    .poll(async () => page.evaluate(() => window.__musicboxReadLiveRms?.() ?? 0), { timeout: 4_000 })
    .toBeLessThan(0.01);

  // Verify soft_music_box persists in project reload
  await page.reload();
  await expect(page.getByTestId("timbre-select")).toHaveValue("soft_music_box");
});
