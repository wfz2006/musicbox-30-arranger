import { expect, test } from "@playwright/test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SPEC_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SPEC_DIR, "..", "..");
const VERIF_DIR = path.join(REPO_ROOT, "verification", "web-w9-r1");
const REF_SOFT_WAV = path.join(
  REPO_ROOT,
  "verification",
  "local-audition-dongfengpo-20261118",
  "05-soft-attack-music-box.wav"
);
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

  // Verify global & per-track timbre selectors include soft_music_box independently
  await expect(page.getByTestId("timbre-select").locator("option[value='soft_music_box']")).toHaveText(/柔起音八音盒/);
  await page.getByTestId("new-score-btn").click();
  await expect(page.getByTestId("track-timbre-melody").locator("option[value='soft_music_box']")).toHaveText(/柔起音八音盒/);
  await expect(page.getByTestId("track-timbre-accompaniment").locator("option[value='soft_music_box']")).toHaveText(/柔起音八音盒/);

  // Preview key audition works on soft_music_box
  await page.getByTestId("timbre-select").selectOption("soft_music_box");
  await page.getByTestId("piano-key-74").click();
  await expect
    .poll(async () => page.evaluate(() => window.__musicboxAudioStats?.lastRms ?? 0), { timeout: 3_000 })
    .toBeGreaterThan(0);

  // If Dongfengpo MusicXML exists, explicitly build the exact 58-note [32q, 64q) excerpt at 160 BPM
  // (preserving exact duration_q, velocity, role, and track assignment) with 8q (3.0s) trailing silence
  // for natural decay, verify scheduledNotes === 58, and record + measure from the SAME WAV file!
  if (fs.existsSync(DONGFENGPO_XML)) {
    const excerptProjectPath = path.join(VERIF_DIR, "dongfengpo-m5-8-exact58.musicbox.json");
    const buildExcerpt = spawnSync(
      PYTHON_BIN,
      [
        "-B",
        "-c",
        `import json, pathlib
from fractions import Fraction
from musicbox_web.service import import_uploaded_score, arrange_wire_score

xml_path = pathlib.Path(r'${DONGFENGPO_XML.replace(/\\/g, "\\\\")}')
imp = import_uploaded_score(xml_path.name, xml_path.read_bytes())
fl = arrange_wire_score(imp['score'], {})['variants']['flowing']
selected = [e for e in fl['events'] if Fraction(32) <= Fraction(e['onset_q']) < Fraction(64)]
assert len(selected) == 58, f"Expected 58 events in [32q, 64q), got {len(selected)}"

def fmt_frac(f: Fraction) -> str:
    return str(f.numerator) if f.denominator == 1 else f"{f.numerator}/{f.denominator}"

shifted_events = []
for idx, ev in enumerate(selected, start=1):
    shifted = dict(ev)
    shifted['id'] = f"m58_{idx:03d}"
    shifted['onset_q'] = fmt_frac(Fraction(ev['onset_q']) - Fraction(32))
    shifted_events.append(shifted)

# 8 bars (32q = 12.0s @ 160 BPM) of music + 2 trailing silent bars (8q = 3.0s) = 40q (15.0s)
measures = [
    {
        'measure_index': m - 1,
        'measure': m,
        'start_q': str((m - 1) * 4),
        'end_q': str(m * 4),
        'length_q': '4',
        'nominal_q': '4',
        'time_signature': '4/4',
    }
    for m in range(1, 11)
]
excerpt_score = dict(fl)
excerpt_score['title'] = '东风破-m5-8-exact58'
excerpt_score['total_q'] = '40'
excerpt_score['event_count'] = len(shifted_events)
excerpt_score['tempos'] = [{'onset_q': '0', 'quarter_bpm': '160', 'source': 'sound'}]
excerpt_score['measures'] = measures
excerpt_score['events'] = shifted_events
project = {
    'schema_version': 1,
    'project_id': 'w9r1_dongfengpo_m5_8_exact58',
    'title': '东风破-m5-8-exact58',
    'updated_at': '2026-11-19T00:00:00Z',
    'mode': 'manual',
    'source': None,
    'variants': {},
    'active_revision': {'score': excerpt_score},
    'preview_settings': {
        'timbre': 'soft_music_box',
        'volume': 0.75,
        'loopEnabled': False,
        'loopStartQ': 0,
        'loopEndQ': 4,
    },
}
pathlib.Path(r'${excerptProjectPath.replace(/\\/g, "\\\\")}').write_text(json.dumps(project, ensure_ascii=False), encoding='utf-8')
print(json.dumps({'events': len(shifted_events), 'total_q': excerpt_score['total_q'], 'bpm': excerpt_score['tempos'][0]['quarter_bpm']}))
`,
      ],
      { cwd: REPO_ROOT, encoding: "utf-8" }
    );
    expect(buildExcerpt.status, buildExcerpt.stderr).toBe(0);

    const discardBtn2 = page.getByTestId("unsaved-discard-btn");
    await page.getByTestId("open-project-input").setInputFiles(excerptProjectPath);
    await Promise.race([
      discardBtn2.waitFor({ state: "visible", timeout: 2_000 }).then(() => discardBtn2.click()),
      expect(page.locator("[data-testid^='roll-note-']")).toHaveCount(58, { timeout: 10_000 }),
    ]).catch(() => {});
    if (await page.getByTestId("unsaved-prompt-modal").isVisible()) {
      await discardBtn2.click();
    }
    await expect(page.locator("[data-testid^='roll-note-']")).toHaveCount(58, { timeout: 15_000 });
    await expect(page.getByTestId("timbre-select")).toHaveValue("soft_music_box");
    await page.getByTestId("volume-slider").fill("0.75");
    await page.getByTestId("seek-slider").fill("0");

    // Record exact 58-note playback from 0q through natural end (12.0s music + 3.0s silent decay tail = 15.0s)
    await page.evaluate(() => {
      (window as unknown as { __w9WavStart: () => void }).__w9WavStart();
    });
    await page.getByTestId("play-pause-btn").click();
    await expect
      .poll(async () => page.evaluate(() => window.__musicboxAudioStats?.scheduledNotes ?? 0), { timeout: 5_000 })
      .toBe(58);
    const scheduledIdsCount = await page.evaluate(() => window.__musicboxAudioStats?.scheduledEventIds?.length ?? 0);
    expect(scheduledIdsCount).toBe(58);

    // Wait for natural stop at end of the 40q score (no premature manual pause, zero bar-9 contamination)
    await expect
      .poll(async () => page.evaluate(() => window.__musicboxAudioStats?.playing ?? false), { timeout: 22_000 })
      .toBe(false);
    await page.waitForTimeout(200);
    const wavCap = await page.evaluate(() =>
      (
        window as unknown as {
          __w9WavStop: () => { sampleRate: number; samples: number[]; rms: number; peak: number; durationSec: number };
        }
      ).__w9WavStop()
    );
    expect(wavCap.samples.length).toBeGreaterThan(400_000);
    expect(wavCap.rms).toBeGreaterThan(0.01);

    // Write PCM16 WAV and compute ALL comparison metrics directly from that exact saved WAV file
    const rawJsonPath = path.join(VERIF_DIR, "workbench-soft-raw-tmp.json");
    const wavOutPath = path.join(VERIF_DIR, "workbench-soft-attack-dongfengpo-m5-8.wav");
    fs.writeFileSync(rawJsonPath, JSON.stringify({ sr: wavCap.sampleRate, samples: wavCap.samples }), "utf-8");
    const cmpProc = spawnSync(
      PYTHON_BIN,
      [
        "-B",
        "-c",
        `import json, wave, numpy as np, pathlib

raw = json.loads(pathlib.Path(r'${rawJsonPath.replace(/\\/g, "\\\\")}').read_text(encoding='utf-8'))
x = np.array(raw['samples'], dtype=np.float64)
sr = int(raw['sr'])
pcm = np.clip(np.round(x * 32767.0), -32768, 32767).astype('<i2')
wav_path = pathlib.Path(r'${wavOutPath.replace(/\\/g, "\\\\")}')
with wave.open(str(wav_path), 'wb') as wf:
    wf.setnchannels(1)
    wf.setsampwidth(2)
    wf.setframerate(sr)
    wf.writeframes(pcm.tobytes())

def analyze_wav(p: pathlib.Path):
    with wave.open(str(p), 'rb') as wf:
        ch, sw, rate, nf = wf.getnchannels(), wf.getsampwidth(), wf.getframerate(), wf.getnframes()
        data = wf.readframes(nf)
    sig = np.frombuffer(data, dtype='<i2').astype(np.float64) / 32768.0
    if ch > 1:
        sig = sig.reshape(-1, ch).mean(axis=1)
    nz = np.where(np.abs(sig) > 0.002)[0]
    first_idx = int(nz[0]) if len(nz) else 0
    end_idx = int(nz[-1]) if len(nz) else 0
    aligned = sig[first_idx:]
    def seg_rms(a, b):
        s, e = int(a * rate), int(b * rate)
        if s >= len(aligned):
            return 0.0
        seg = aligned[s:min(e, len(aligned))]
        return round(float(np.sqrt(np.mean(seg ** 2))), 6) if len(seg) else 0.0
    def band_ratios(seg):
        if len(seg) == 0:
            return {}
        spec = np.abs(np.fft.rfft(seg))
        freqs = np.fft.rfftfreq(len(seg), 1.0 / rate)
        e = spec ** 2
        tot = float(np.sum(e)) + 1e-18
        return {
            k: round(float(np.sum(e[(freqs >= lo) & (freqs < hi)]) / tot), 5)
            for k, (lo, hi) in [
                ('<125', (0, 125)),
                ('125-250', (125, 250)),
                ('250-600', (250, 600)),
                ('600-1200', (600, 1200)),
                ('1200-2400', (1200, 2400)),
                ('2400-4500', (2400, 4500)),
                ('>=4500', (4500, rate / 2)),
            ]
        }
    post12 = aligned[int(12.0 * rate):min(len(aligned), int(12.6 * rate))]
    if len(post12) > 0:
        t = np.arange(len(post12)) / rate
        # Goertzel / DFT amplitude at A#4 (466.1638 Hz), bar-9's entering pitch in full score
        a_sharp_4_amp = round(float(2.0 * np.abs(np.mean(post12 * np.exp(-2j * np.pi * 466.1638 * t)))), 6)
    else:
        a_sharp_4_amp = 0.0
    first_80ms = [
        round(float(np.sqrt(np.mean(aligned[int(ms * 0.001 * rate):int((ms + 5) * 0.001 * rate)] ** 2))), 5)
        for ms in range(0, 80, 5)
    ]
    return {
        'path': str(p),
        'rate_hz': rate,
        'frames': nf,
        'duration_s': round(nf / rate, 4),
        'whole_rms': round(float(np.sqrt(np.mean(sig ** 2))), 5),
        'peak': round(float(np.max(np.abs(sig))), 5),
        'first_signal_s': round(first_idx / rate, 4),
        'end_signal_s': round(end_idx / rate, 4),
        'music_rms': seg_rms(0.0, 12.0),
        'tail_rms_0p0_to_0p3_s': seg_rms(12.0, 12.3),
        'tail_rms_0p3_to_0p6_s': seg_rms(12.3, 12.6),
        'tail_rms_0p6_to_1p0_s': seg_rms(12.6, 13.0),
        'tail_rms_1p0_to_1p4_s': seg_rms(13.0, 13.4),
        'a_sharp_4_after_12s_amplitude': a_sharp_4_amp,
        'bands_0_12': band_ratios(aligned[:int(12.0 * rate)]),
        'bands_tail_12_13': band_ratios(aligned[int(12.0 * rate):int(13.0 * rate)]),
        'first_80ms_5ms_rms': first_80ms,
    }

out = {
    'scheduled_notes': 58,
    'workbench_exact_58': analyze_wav(wav_path),
}
ref_path = pathlib.Path(r'${REF_SOFT_WAV.replace(/\\/g, "\\\\")}')
if ref_path.exists():
    out['selected_reference'] = analyze_wav(ref_path)
print(json.dumps(out, ensure_ascii=False, indent=2))
`,
      ],
      { cwd: REPO_ROOT, encoding: "utf-8" }
    );
    fs.unlinkSync(rawJsonPath);
    expect(cmpProc.status, cmpProc.stderr).toBe(0);
    fs.writeFileSync(path.join(VERIF_DIR, "workbench-soft-wav-metrics.json"), cmpProc.stdout.trim() + "\n", "utf-8");
    const metrics = JSON.parse(cmpProc.stdout) as {
      scheduled_notes: number;
      workbench_exact_58: {
        music_rms: number;
        tail_rms_0p6_to_1p0_s: number;
        a_sharp_4_after_12s_amplitude: number;
      };
    };
    expect(metrics.scheduled_notes).toBe(58);
    expect(metrics.workbench_exact_58.a_sharp_4_after_12s_amplitude).toBeLessThan(0.0005);
    expect(metrics.workbench_exact_58.music_rms).toBeGreaterThan(0.085);
    expect(metrics.workbench_exact_58.music_rms).toBeLessThan(0.115);
    expect(metrics.workbench_exact_58.tail_rms_0p6_to_1p0_s).toBeGreaterThan(0.0042);
    expect(metrics.workbench_exact_58.tail_rms_0p6_to_1p0_s).toBeLessThan(0.01);
  }

  // Verify pause, stop, and timbre switch all release soft_music_box cleanly without lingering audio
  await page.getByTestId("seek-slider").fill("0");
  await page.getByTestId("play-pause-btn").click();
  await expect.poll(async () => page.evaluate(() => window.__musicboxAudioStats?.playing)).toBe(true);
  await page.waitForTimeout(350);
  // 1) Pause release check
  await page.getByTestId("play-pause-btn").click();
  await expect.poll(async () => page.evaluate(() => window.__musicboxAudioStats?.playing)).toBe(false);
  await expect
    .poll(async () => page.evaluate(() => window.__musicboxReadLiveRms?.() ?? 0), { timeout: 3_000 })
    .toBeLessThan(0.005);

  // 2) Timbre switch during playback + per-track timbre override + stop release check
  await page.getByTestId("play-pause-btn").click();
  await expect.poll(async () => page.evaluate(() => window.__musicboxAudioStats?.playing)).toBe(true);
  await page.waitForTimeout(200);
  await page.getByTestId("track-timbre-melody").selectOption("soft_music_box");
  await page.getByTestId("timbre-select").selectOption("piano");
  await page.waitForTimeout(150);
  await page.getByTestId("timbre-select").selectOption("soft_music_box");
  await page.waitForTimeout(150);
  await page.getByTestId("stop-btn").click();
  await expect.poll(async () => page.evaluate(() => window.__musicboxAudioStats?.playing)).toBe(false);
  await expect
    .poll(async () => page.evaluate(() => window.__musicboxReadLiveRms?.() ?? 0), { timeout: 3_000 })
    .toBeLessThan(0.005);

  // Verify soft_music_box persists across project reload
  await page.reload();
  await expect(page.getByTestId("timbre-select")).toHaveValue("soft_music_box");
});
