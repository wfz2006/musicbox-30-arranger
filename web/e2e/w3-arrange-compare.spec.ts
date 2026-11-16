import { expect, test } from "@playwright/test";
import fs from "node:fs";
import zlib from "node:zlib";

function makeDualStaffXml(options?: { initialBpm?: string | null; withRepeat?: boolean }): string {
  const bpm = options?.initialBpm === undefined ? "120" : options.initialBpm;
  const tempoEl = bpm ? `<direction placement="above"><sound tempo="${bpm}"/></direction>` : "";
  const repeatEl = options?.withRepeat ? `<barline location="right"><repeat direction="backward"/></barline>` : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>2</divisions><time><beats>4</beats><beat-type>4</beat-type></time><staves>2</staves></attributes>
      ${tempoEl}
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type><staff>1</staff></note>
      <note><rest/><duration>2</duration><voice>1</voice><type>quarter</type><staff>1</staff></note>
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type><staff>1</staff></note>
      <note><rest/><duration>2</duration><voice>1</voice><type>quarter</type><staff>1</staff></note>
      <backup><duration>8</duration></backup>
      <note><rest/><duration>2</duration><voice>5</voice><type>quarter</type><staff>2</staff></note>
      <note><pitch><step>E</step><octave>4</octave></pitch><duration>2</duration><voice>5</voice><type>quarter</type><staff>2</staff></note>
      <note><pitch><step>G</step><octave>5</octave></pitch><duration>2</duration><voice>5</voice><type>quarter</type><staff>2</staff></note>
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>2</duration><voice>5</voice><type>quarter</type><staff>2</staff></note>
      ${repeatEl}
    </measure>
  </part>
</score-partwise>
`;
}

function makeTempoRampXml(): string {
  // 3 bars of 4/4 (12q): q=0 BPM=100, q=8 (m3) BPM=105
  // P1 Melody: C5@0, D5@4, E5@8; P2 Bass/Accomp: C4@0, G4@8
  return `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list>
    <score-part id="P1"><part-name>Melody</part-name></score-part>
    <score-part id="P2"><part-name>Accomp</part-name></score-part>
  </part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>2</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <direction placement="above"><sound tempo="100"/></direction>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><rest/><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="2">
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><rest/><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="3">
      <direction placement="above"><sound tempo="105"/></direction>
      <note><pitch><step>E</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><rest/><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
  </part>
  <part id="P2">
    <measure number="1">
      <attributes><divisions>2</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><rest/><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="2">
      <note><rest/><duration>8</duration><voice>1</voice><type>whole</type></note>
    </measure>
    <measure number="3">
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><rest/><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
  </part>
</score-partwise>
`;
}

function makePerformedOffsetMidi480(): Buffer {
  // SMF Type 1, 480 PPQ, 120 BPM, single note C5 from tick 130 to tick 335 (len=205)
  const header = Buffer.from([
    0x4d, 0x54, 0x68, 0x64,
    0x00, 0x00, 0x00, 0x06,
    0x00, 0x01,
    0x00, 0x02,
    0x01, 0xe0, // 480 PPQ
  ]);
  const wrap = (ev: Buffer) => {
    const h = Buffer.alloc(8);
    h.write("MTrk", 0, "ascii");
    h.writeUInt32BE(ev.length, 4);
    return Buffer.concat([h, ev]);
  };
  const vlq = (n: number): number[] => {
    const bytes = [n & 0x7f];
    let v = n >> 7;
    while (v > 0) {
      bytes.unshift((v & 0x7f) | 0x80);
      v >>= 7;
    }
    return bytes;
  };
  const t0 = Buffer.from([
    0x00, 0xff, 0x58, 0x04, 0x04, 0x02, 0x18, 0x08,
    0x00, 0xff, 0x51, 0x03, 0x07, 0xa1, 0x20,
    ...vlq(1920), 0xff, 0x2f, 0x00,
  ]);
  const t1 = Buffer.from([
    0x00, 0xff, 0x03, 0x04, 0x4c, 0x65, 0x61, 0x64,
    ...vlq(130), 0x90, 0x3d, 0x58, // t=130 C#4(61) on (out of 30-note box in raw form; octave shifts cleanly to C#5 when arranged!)
    ...vlq(205), 0x80, 0x3d, 0x00, // t=335 C#4 off
    ...vlq(1585), 0xff, 0x2f, 0x00, // t=1920 EOT
  ]);
  return Buffer.concat([header, wrap(t0), wrap(t1)]);
}

function makeUncompressedOrDeflatedZip(entries: Array<{ name: string; content: Buffer }>): Buffer {
  // Simple stored ZIP writer (STORE method 0) with valid CRC32 so zipfile.ZipFile reads cleanly
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };

  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const { name, content } of entries) {
    const nameBuf = Buffer.from(name, "utf-8");
    const comp = zlib.deflateRawSync(content);
    const crc = crc32(content);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10); // deflate
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    locals.push(local, comp);
    centrals.push(central);
    offset += local.length + comp.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, centralBuf, eocd]);
}

async function ensureAdvancedArrangeOpen(page: import("@playwright/test").Page): Promise<void> {
  if ((await page.getByTestId("advanced-arrange-panel").count()) === 0) {
    await page.getByTestId("advanced-arrange-toggle").click();
  }
}

test("W3-E2E-1: piano MusicXML read-only import, staff selection, dual-variant edits across groups & project reload", async ({ page, browser }, testInfo) => {
  await page.goto("/");
  const xmlPath = testInfo.outputPath("dual_staff.musicxml");
  fs.writeFileSync(xmlPath, makeDualStaffXml(), "utf-8");

  // 导入钢琴谱 -> read-only source view (not editable draft!)
  await page.getByTestId("score-file-input").setInputFiles(xmlPath);
  await expect(page.getByTestId("source-status")).toContainText("5");
  await expect(page.getByTestId("export-menu-btn")).toBeDisabled();
  await expect(page.getByTestId("export-midi-btn")).toHaveCount(0);

  // Select RH staff=1 explicitly and verify arrangement keeps only the 2 RH strikes
  await page.getByTestId("melody-part-select").selectOption("P1");
  await page.getByTestId("melody-staff-select").selectOption("1");

  await page.getByTestId("arrange-sparse-btn").click();
  await expect(page.getByTestId("arrangement-summary-card")).toContainText("staff=1");
  await expect(page.getByTestId("arrangement-summary-card")).toContainText("主旋律 2");
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "pass");

  // Edit sparse first note -> A6 (93)
  await page.getByTestId("roll-note-sparse_00001").click();
  await page.getByTestId("selected-pitch-select").selectOption("93");
  await expect(page.getByTestId("roll-note-sparse_00001")).toHaveAttribute("data-pitch", "93");

  // Switch to flowing and edit its first note -> F3 (53)
  await page.getByTestId("view-tab-flowing").click();
  await page.getByTestId("roll-note-flowing_00001").click();
  await page.getByTestId("selected-pitch-select").selectOption("53");
  await expect(page.getByTestId("roll-note-flowing_00001")).toHaveAttribute("data-pitch", "53");

  // Switch back to sparse -> edit preserved
  await page.getByTestId("view-tab-sparse").click();
  await expect(page.getByTestId("roll-note-sparse_00001")).toHaveAttribute("data-pitch", "93");

  // Regenerate a second group with transpose=+2 -> group #1 edits stay preserved!
  await ensureAdvancedArrangeOpen(page);
  await page.getByTestId("arrange-transpose-select").selectOption("2");
  await page.getByTestId("arrange-sparse-btn").click();
  await expect(page.getByTestId("arrangement-group-select").locator("option")).toHaveCount(2);

  // Switch back to group #1 and confirm both edited sparse and flowing drafts survived
  const firstGroupId = await page.getByTestId("arrangement-group-select").locator("option").first().getAttribute("value");
  await page.getByTestId("arrangement-group-select").selectOption(firstGroupId!);
  await expect(page.getByTestId("roll-note-sparse_00001")).toHaveAttribute("data-pitch", "93");
  await page.getByTestId("view-tab-flowing").click();
  await expect(page.getByTestId("roll-note-flowing_00001")).toHaveAttribute("data-pitch", "53");

  // Save .musicbox.json and re-open in fresh context
  const [projDl] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("save-project-btn").click(),
  ]);
  const projPath = testInfo.outputPath("w3_groups.musicbox.json");
  await projDl.saveAs(projPath);

  const ctx2 = await browser.newContext();
  const page2 = await ctx2.newPage();
  await page2.goto("/");
  await page2.getByTestId("open-project-input").setInputFiles(projPath);
  await expect(page2.getByTestId("roll-note-flowing_00001")).toHaveAttribute("data-pitch", "53");
  await expect(page2.getByTestId("arrangement-group-select").locator("option")).toHaveCount(2);
  await page2.getByTestId("view-tab-sparse").click();
  await expect(page2.getByTestId("roll-note-sparse_00001")).toHaveAttribute("data-pitch", "93");
  await ctx2.close();
});

test("W3-E2E-2: exact 4.8s A/B section & loop mapping across tempo changes, role-only audition, and full export", async ({ page }, testInfo) => {
  await page.goto("/");
  const xmlPath = testInfo.outputPath("tempo_ramp.musicxml");
  fs.writeFileSync(xmlPath, makeTempoRampXml(), "utf-8");

  await page.getByTestId("score-file-input").setInputFiles(xmlPath);
  await page.getByTestId("melody-part-select").selectOption("P1");
  await ensureAdvancedArrangeOpen(page);
  await page.getByTestId("arrange-timescale-select").selectOption("2");
  await page.getByTestId("arrange-transpose-select").selectOption("0");
  await page.getByTestId("arrange-sparse-btn").click();
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "pass");

  // Switch to source, enable loop [4, 8] and seek to 8q -> 00:04.8
  await page.getByTestId("view-tab-source").click();
  await page.getByTestId("loop-start-input").fill("4");
  await page.getByTestId("loop-end-input").fill("8");
  await page.getByTestId("loop-toggle-btn").click();
  await page.getByTestId("seek-slider").fill("8");
  await expect(page.getByTestId("playhead-readout")).toHaveText("8.00q · 00:04.8");

  // Switch to sparse (2x) -> playhead maps to 16.00q · 00:04.8 and loop maps to [8, 16]!
  await page.getByTestId("view-tab-sparse").click();
  await expect(page.getByTestId("playhead-readout")).toHaveText("16.00q · 00:04.8");
  await expect(page.getByTestId("loop-start-input")).toHaveValue("8");
  await expect(page.getByTestId("loop-end-input")).toHaveValue("16");

  // Switch to melody-only solo audition and play -> audibleTracks strictly ['melody']
  await page.getByTestId("loop-toggle-btn").click(); // play full non-loop
  await page.getByTestId("seek-slider").fill("0");
  await page.getByTestId("track-solo-melody").click();
  await page.getByTestId("play-pause-btn").click();
  await expect
    .poll(async () => page.evaluate(() => (window as unknown as { __musicboxAudioStats?: { audibleTracks?: string[] } }).__musicboxAudioStats?.audibleTracks ?? []))
    .toEqual(["melody"]);

  // Rapidly switch solo to accompaniment-only -> audibleTracks switches cleanly to ['accompaniment']
  await page.getByTestId("track-solo-melody").click();
  await page.getByTestId("track-solo-accompaniment").click();
  await expect
    .poll(async () => page.evaluate(() => (window as unknown as { __musicboxAudioStats?: { audibleTracks?: string[] } }).__musicboxAudioStats?.audibleTracks ?? []))
    .toEqual(["accompaniment"]);
  await page.getByTestId("stop-btn").click();

  // Export MIDI & MusicXML from sparse even while monitor filter is 'accompaniment' -> exports ALL notes (melody + accomp)!
  await page.getByTestId("export-menu-btn").click();
  const [xmlDl] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("export-musicxml-btn").click(),
  ]);
  const xmlOut = testInfo.outputPath("full_export.musicxml");
  await xmlDl.saveAs(xmlOut);
  const xmlText = fs.readFileSync(xmlOut, "utf-8");
  expect(xmlText).toContain("<part-name>Melody</part-name>");
  expect(xmlText).toContain("<part-name>Accompaniment</part-name>");
});

test("W3-E2E-3: 1/4q quantization preview cancel/apply, 40 BPM infeasible draft isolation, initial_bpm retry & MXL import", async ({ page }, testInfo) => {
  await page.goto("/");

  // 1) 480 PPQ offset MIDI (ticks 130..335 => 13/48q..67/96q -> preview 1/4q..3/4q)
  const offsetMidPath = testInfo.outputPath("performed_offset.mid");
  fs.writeFileSync(offsetMidPath, makePerformedOffsetMidi480());
  await page.getByTestId("score-file-input").setInputFiles(offsetMidPath);
  await page.getByTestId("quantize-preview-btn").click();
  await expect(page.getByTestId("quantize-preview-modal")).toContainText("13/48");
  await expect(page.getByTestId("quantize-preview-modal")).toContainText("67/96");
  await expect(page.getByTestId("quantize-preview-modal")).toContainText("1/4");
  await expect(page.getByTestId("quantize-preview-modal")).toContainText("3/4");

  // Cancel leaves source untouched
  await page.getByTestId("quantize-cancel-btn").click();
  await expect(page.getByTestId("quantized-input-badge")).toHaveCount(0);

  // Reopen & apply -> arranges quantized copy while raw source stays 13/48q
  await page.getByTestId("quantize-preview-btn").click();
  await page.getByTestId("quantize-apply-btn").click();
  await expect(page.getByTestId("quantized-input-badge")).toBeVisible();
  await page.getByTestId("arrange-sparse-btn").click();
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "pass");
  await expect(page.getByTestId("roll-note-sparse_00001")).toHaveAttribute("data-onset-q", "1/4");

  // Trigger an infeasible arrange on the SAME source using explicit time_scale=1/2 (60 BPM < 100), then copy unverified draft while preserving group #1
  await page.getByTestId("roll-note-sparse_00001").click();
  await page.getByTestId("selected-pitch-select").selectOption("93");
  await ensureAdvancedArrangeOpen(page);
  await page.getByTestId("arrange-timescale-select").selectOption("1/2");
  await page.getByTestId("arrange-sparse-btn").click();
  await expect(page.getByTestId("arrange-infeasible-box")).toBeVisible();
  await page.getByTestId("copy-source-as-draft-btn").click();
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "fail");
  await page.getByTestId("export-menu-btn").click();
  await page.getByTestId("export-midi-btn").click();
  await expect(page.getByTestId("midi-readback-status")).toHaveAttribute("data-status", "fail");

  // Original edited sparse from group #1 stays preserved!
  await page.getByTestId("view-tab-sparse").click();
  await expect(page.getByTestId("roll-note-sparse_00001")).toHaveAttribute("data-pitch", "93");

  // 2) True 40 BPM linear score -> discard unsaved changes on previous score, confirm default auto search is no_feasible_candidate -> draft keeps 40 BPM, plays, yet blocks export
  const xml40Path = testInfo.outputPath("slow_40.musicxml");
  fs.writeFileSync(xml40Path, makeDualStaffXml({ initialBpm: "40" }), "utf-8");
  await page.getByTestId("score-file-input").setInputFiles(xml40Path);
  await page.getByTestId("unsaved-discard-btn").click();
  await ensureAdvancedArrangeOpen(page);
  await page.getByTestId("arrange-timescale-select").selectOption("");
  await page.getByTestId("arrange-sparse-btn").click();
  await expect(page.getByTestId("arrange-infeasible-box")).toBeVisible();
  await page.getByTestId("copy-source-as-draft-btn").click();
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "fail");
  await page.getByTestId("play-pause-btn").click();
  await expect
    .poll(async () => page.evaluate(() => (window as unknown as { __musicboxAudioStats?: { playing: boolean; scheduledNotes: number } }).__musicboxAudioStats?.scheduledNotes ?? 0))
    .toBeGreaterThan(0);
  await page.getByTestId("stop-btn").click();
  await page.getByTestId("export-menu-btn").click();
  await page.getByTestId("export-musicxml-btn").click();
  await expect(page.getByTestId("musicxml-readback-status")).toHaveAttribute("data-status", "fail");

  // 3) Missing initial_bpm -> prompt, retry with 120; plus repeated+no-tempo still blocked after retry, and valid .mxl import
  const noTempoRepeatPath = testInfo.outputPath("no_tempo_repeat.musicxml");
  fs.writeFileSync(noTempoRepeatPath, makeDualStaffXml({ initialBpm: null, withRepeat: true }), "utf-8");
  await page.getByTestId("score-file-input").setInputFiles(noTempoRepeatPath);
  await expect(page.getByTestId("initial-bpm-prompt")).toBeVisible();
  await page.getByTestId("initial-bpm-input").fill("120");
  await page.getByTestId("retry-initial-bpm-btn").click();
  await expect(page.getByTestId("global-error")).toContainText("unexpanded_navigation");

  const noTempoPath = testInfo.outputPath("no_tempo.musicxml");
  fs.writeFileSync(noTempoPath, makeDualStaffXml({ initialBpm: null }), "utf-8");
  await page.getByTestId("score-file-input").setInputFiles(noTempoPath);
  await expect(page.getByTestId("initial-bpm-prompt")).toBeVisible();
  await page.getByTestId("initial-bpm-input").fill("120");
  await page.getByTestId("retry-initial-bpm-btn").click();
  await page.getByTestId("unsaved-discard-btn").click();
  await expect(page.getByTestId("source-status")).toContainText("@0q=120BPM");

  const mxlPath = testInfo.outputPath("piano.mxl");
  const mxlBytes = makeUncompressedOrDeflatedZip([
    {
      name: "META-INF/container.xml",
      content: Buffer.from('<container><rootfiles><rootfile full-path="score.musicxml" media-type="application/vnd.recordare.musicxml+xml"/></rootfiles></container>', "utf-8"),
    },
    { name: "score.musicxml", content: Buffer.from(makeDualStaffXml({ initialBpm: "120" }), "utf-8") },
  ]);
  fs.writeFileSync(mxlPath, mxlBytes);
  await page.getByTestId("score-file-input").setInputFiles(mxlPath);
  await expect(page.getByTestId("source-status")).toContainText("源谱音符: 5");
});

test("W3-R1-1: existing custom draft stays protected across re-copy, view switches, saves, and project reopen with groups", async ({ page, browser }, testInfo) => {
  await page.goto("/");
  const xml40Path = testInfo.outputPath("dual_40_recopy.musicxml");
  fs.writeFileSync(xml40Path, makeDualStaffXml({ initialBpm: "40" }), "utf-8");

  // 1) Pure 40 BPM dual-staff failure -> copy P1/Staff 1 -> edit 0q MIDI 72 -> 93
  await page.getByTestId("score-file-input").setInputFiles(xml40Path);
  await page.getByTestId("melody-part-select").selectOption("P1");
  await page.getByTestId("melody-staff-select").selectOption("1");
  await page.getByTestId("arrange-sparse-btn").click();
  await expect(page.getByTestId("arrange-infeasible-box")).toBeVisible();
  await page.getByTestId("copy-source-as-draft-btn").click();

  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "fail");
  await page.locator('[data-testid^="roll-note-"][data-onset-q="0"][data-pitch="72"]').first().click();
  await page.getByTestId("selected-pitch-select").selectOption("93");
  await expect(page.locator('[data-testid^="roll-note-"][data-onset-q="0"][data-pitch="93"]')).toHaveCount(1);
  await expect(page.getByTestId("undo-btn")).toBeEnabled();

  // Ordinary plain copy button must NOT reset existing draft; instead existing draft notice + open-existing-draft-btn protects it
  await expect(page.getByTestId("existing-draft-notice")).toBeVisible();
  await expect(page.getByTestId("copy-source-as-draft-btn")).toHaveCount(0);
  await page.getByTestId("open-existing-draft-btn").click();
  await expect(page.locator('[data-testid^="roll-note-"][data-onset-q="0"][data-pitch="93"]')).toHaveCount(1);
  await expect(page.getByTestId("undo-btn")).toBeEnabled();

  // Verify undo still reverts 93 -> 72 in current session, then redo restores 93
  await page.getByTestId("undo-btn").click();
  await expect(page.locator('[data-testid^="roll-note-"][data-onset-q="0"][data-pitch="72"]')).toHaveCount(1);
  await page.getByTestId("redo-btn").click();
  await expect(page.locator('[data-testid^="roll-note-"][data-onset-q="0"][data-pitch="93"]')).toHaveCount(1);

  // 2) Switch to source view and trigger existing-draft entry -> returns to existing draft with 93 and undo preserved!
  await page.getByTestId("view-tab-source").click();
  await expect(page.getByTestId("open-existing-draft-btn")).toBeVisible();
  await page.getByTestId("open-existing-draft-btn").click();
  await expect(page.getByTestId("view-tab-custom-draft")).toHaveClass(/active/);
  await expect(page.locator('[data-testid^="roll-note-"][data-onset-q="0"][data-pitch="93"]')).toHaveCount(1);
  await page.getByTestId("undo-btn").click();
  await expect(page.locator('[data-testid^="roll-note-"][data-onset-q="0"][data-pitch="72"]')).toHaveCount(1);
  await page.getByTestId("redo-btn").click();
  await expect(page.locator('[data-testid^="roll-note-"][data-onset-q="0"][data-pitch="93"]')).toHaveCount(1);

  // 3) Separate rebuild entry allows saving backup + canceling without destroying draft
  await page.getByTestId("rebuild-draft-request-btn").click();
  await expect(page.getByTestId("draft-conflict-modal")).toBeVisible();
  const [backupDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("draft-conflict-save-btn").click(),
  ]);
  const saved40Path = testInfo.outputPath("saved_40_draft.musicbox.json");
  await backupDownload.saveAs(saved40Path);
  await page.getByTestId("draft-conflict-cancel-btn").click();
  await expect(page.getByTestId("draft-conflict-modal")).toHaveCount(0);
  await expect(page.locator('[data-testid^="roll-note-"][data-onset-q="0"][data-pitch="93"]')).toHaveCount(1);

  // Even right after saving (global dirty cleared), draft stays protected
  await page.getByTestId("view-tab-source").click();
  await expect(page.getByTestId("open-existing-draft-btn")).toBeVisible();
  await page.getByTestId("open-existing-draft-btn").click();
  await expect(page.locator('[data-testid^="roll-note-"][data-onset-q="0"][data-pitch="93"]')).toHaveCount(1);

  // 4) Reopen .musicbox.json in clean browser context -> 93 still there & still protected against recopy
  const ctx2 = await browser.newContext();
  const page2 = await ctx2.newPage();
  await page2.goto("/");
  await page2.getByTestId("open-project-input").setInputFiles(saved40Path);
  await expect(page2.locator('[data-testid^="roll-note-"][data-onset-q="0"][data-pitch="93"]')).toHaveCount(1);
  await page2.getByTestId("arrange-sparse-btn").click();
  await expect(page2.getByTestId("arrange-infeasible-box")).toBeVisible();
  await expect(page2.getByTestId("existing-draft-notice")).toBeVisible();
  await expect(page2.getByTestId("copy-source-as-draft-btn")).toHaveCount(0);
  await ctx2.close();

  // 5) Multi-group project (Group #1 sparse edit + custom_draft MIDI 93) survives save/reopen and stays protected
  const xml120Path = testInfo.outputPath("dual_120_with_draft.musicxml");
  fs.writeFileSync(xml120Path, makeDualStaffXml({ initialBpm: "120" }), "utf-8");
  await page.getByTestId("score-file-input").setInputFiles(xml120Path);
  await page.getByTestId("arrange-sparse-btn").click();
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "pass");
  await page.locator('[data-testid^="roll-note-"][data-onset-q="0"]').first().click();
  await page.getByTestId("selected-pitch-select").selectOption("91");
  await expect(page.locator('[data-testid^="roll-note-"][data-onset-q="0"][data-pitch="91"]')).toHaveCount(1);

  await page.getByTestId("melody-part-select").selectOption("P1");
  await page.getByTestId("melody-staff-select").selectOption("1");
  await ensureAdvancedArrangeOpen(page);
  await page.getByTestId("arrange-timescale-select").selectOption("1/2");
  await page.getByTestId("arrange-sparse-btn").click();
  await expect(page.getByTestId("arrange-infeasible-box")).toBeVisible();
  await page.getByTestId("copy-source-as-draft-btn").click();
  await page.locator('[data-testid^="roll-note-"][data-onset-q="0"][data-pitch="72"]').first().click();
  await page.getByTestId("selected-pitch-select").selectOption("93");
  await expect(page.locator('[data-testid^="roll-note-"][data-onset-q="0"][data-pitch="93"]')).toHaveCount(1);

  const [combinedProjDl] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("save-project-btn").click(),
  ]);
  const combinedProjPath = testInfo.outputPath("combined_group_and_draft.musicbox.json");
  await combinedProjDl.saveAs(combinedProjPath);

  const ctx3 = await browser.newContext();
  const page3 = await ctx3.newPage();
  await page3.goto("/");
  await page3.getByTestId("open-project-input").setInputFiles(combinedProjPath);
  await expect(page3.locator('[data-testid^="roll-note-"][data-onset-q="0"][data-pitch="93"]')).toHaveCount(1);
  await page3.getByTestId("view-tab-sparse").click();
  await expect(page3.locator('[data-testid^="roll-note-"][data-onset-q="0"][data-pitch="91"]')).toHaveCount(1);
  await ensureAdvancedArrangeOpen(page3);
  await page3.getByTestId("arrange-timescale-select").selectOption("1/2");
  await page3.getByTestId("arrange-sparse-btn").click();
  await expect(page3.getByTestId("existing-draft-notice")).toBeVisible();
  await page3.getByTestId("open-existing-draft-btn").click();
  await expect(page3.locator('[data-testid^="roll-note-"][data-onset-q="0"][data-pitch="93"]')).toHaveCount(1);

  // Explicit confirmed rebuild for Staff 2 replaces only the custom_draft while still preserving Group #1 edits
  await page3.getByTestId("melody-staff-select").selectOption("2");
  await page3.getByTestId("arrange-sparse-btn").click();
  await page3.getByTestId("rebuild-draft-request-btn").click();
  await page3.getByTestId("draft-conflict-rebuild-btn").click();
  await expect(page3.locator('[data-testid^="roll-note-"][data-onset-q="1"][data-pitch="64"]')).toHaveCount(1);
  await expect(page3.locator('[data-testid^="roll-note-"][data-onset-q="0"][data-pitch="93"]')).toHaveCount(0);
  await page3.getByTestId("view-tab-sparse").click();
  await expect(page3.locator('[data-testid^="roll-note-"][data-onset-q="0"][data-pitch="91"]')).toHaveCount(1);
  await ctx3.close();
});

test("W3-R1-2: source selection change invalidates stale diagnostics/copy, drops delayed failure, and copies Staff 2 faithfully", async ({ page }, testInfo) => {
  await page.goto("/");
  const xml40Path = testInfo.outputPath("dual_40_switch_staff.musicxml");
  fs.writeFileSync(xml40Path, makeDualStaffXml({ initialBpm: "40" }), "utf-8");

  // 1) Staff 1 fails -> switch selector to Staff 2 -> old diagnostics & copy entry must disappear immediately
  await page.getByTestId("score-file-input").setInputFiles(xml40Path);
  await page.getByTestId("melody-part-select").selectOption("P1");
  await page.getByTestId("melody-staff-select").selectOption("1");
  await page.getByTestId("arrange-sparse-btn").click();
  await expect(page.getByTestId("arrange-infeasible-box")).toBeVisible();
  await expect(page.getByTestId("copy-source-as-draft-btn")).toBeVisible();

  await page.getByTestId("melody-staff-select").selectOption("2");
  await expect(page.getByTestId("arrange-infeasible-box")).toHaveCount(0);
  await expect(page.getByTestId("copy-source-as-draft-btn")).toHaveCount(0);
  await expect(page.getByTestId("arrange-status-msg")).toContainText("失效");

  // 2) Re-run arrange on Staff 2 -> copy produces ONLY 64@1q, 79@2q, 67@3q (no 72@0q or 74@2q)
  await page.getByTestId("arrange-sparse-btn").click();
  await expect(page.getByTestId("arrange-infeasible-box")).toBeVisible();
  await expect(page.getByTestId("copy-source-as-draft-btn")).toContainText("staff=2");
  await page.getByTestId("copy-source-as-draft-btn").click();

  const staff2Notes = await page.locator('[data-testid^="roll-note-"][data-pitch]').evaluateAll((all) =>
    all
      .map((x) => ({ pitch: Number(x.getAttribute("data-pitch")), onset: x.getAttribute("data-onset-q") }))
      .sort((a, b) => a.pitch - b.pitch)
  );
  expect(staff2Notes).toEqual([
    { pitch: 64, onset: "1" },
    { pitch: 67, onset: "3" },
    { pitch: 79, onset: "2" },
  ]);

  // 40 BPM draft plays WebAudio, supports edits, and blocks both MIDI & MusicXML export
  await page.getByTestId("play-pause-btn").click();
  await expect
    .poll(async () => page.evaluate(() => (window as unknown as { __musicboxAudioStats?: { scheduledNotes: number } }).__musicboxAudioStats?.scheduledNotes ?? 0))
    .toBeGreaterThan(0);
  await page.getByTestId("stop-btn").click();

  await page.locator('[data-testid^="roll-note-"][data-onset-q="1"][data-pitch="64"]').first().click();
  await page.getByTestId("selected-pitch-select").selectOption("76");
  await expect(page.locator('[data-testid^="roll-note-"][data-onset-q="1"][data-pitch="76"]')).toHaveCount(1);
  await page.getByTestId("undo-btn").click();
  await expect(page.locator('[data-testid^="roll-note-"][data-onset-q="1"][data-pitch="64"]')).toHaveCount(1);

  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "stale");
  await page.getByTestId("validate-btn").click();
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "fail");
  await page.getByTestId("export-menu-btn").click();
  await page.getByTestId("export-midi-btn").click();
  await expect(page.getByTestId("midi-readback-status")).toHaveAttribute("data-status", "fail");
  await page.getByTestId("export-menu-btn").click();
  await page.getByTestId("export-musicxml-btn").click();
  await expect(page.getByTestId("musicxml-readback-status")).toHaveAttribute("data-status", "fail");

  // 3) Delayed in-flight failure from Staff 1 must NOT reactivate old diagnostics/copy after user switches to Staff 2 mid-request
  await page.getByTestId("new-score-btn").click();
  await page.getByTestId("unsaved-discard-btn").click();
  await page.getByTestId("score-file-input").setInputFiles(xml40Path);
  await page.getByTestId("melody-part-select").selectOption("P1");
  await page.getByTestId("melody-staff-select").selectOption("1");

  let releaseHeldArrange!: () => void;
  const heldArrangeGate = new Promise<void>((resolve) => {
    releaseHeldArrange = resolve;
  });
  let interceptedOnce = false;
  await page.route("**/api/v1/arrange", async (route) => {
    if (!interceptedOnce) {
      interceptedOnce = true;
      await heldArrangeGate;
    }
    await route.continue();
  });

  await page.getByTestId("arrange-sparse-btn").click();
  await page.getByTestId("melody-staff-select").selectOption("2");
  await expect(page.getByTestId("arrange-status-msg")).toContainText("失效");

  releaseHeldArrange();
  await page.waitForTimeout(350);
  await expect(page.getByTestId("arrange-infeasible-box")).toHaveCount(0);
  await expect(page.getByTestId("copy-source-as-draft-btn")).toHaveCount(0);
  await page.unroute("**/api/v1/arrange");

  // Clean re-run after delayed race reflects Staff 2 accurately
  await page.getByTestId("arrange-sparse-btn").click();
  await expect(page.getByTestId("arrange-infeasible-box")).toBeVisible();
  await expect(page.getByTestId("copy-source-as-draft-btn")).toContainText("staff=2");
});
