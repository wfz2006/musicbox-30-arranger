import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

function buildValidMidiBuffer(options?: { overlap?: boolean }): Buffer {
  const overlap = options?.overlap ?? false;
  const header = Buffer.from([
    0x4d, 0x54, 0x68, 0x64, // MThd
    0x00, 0x00, 0x00, 0x06,
    0x00, 0x01, // format 1
    0x00, 0x02, // 2 tracks
    0x01, 0xe0, // 480 PPQ
  ]);

  // Track 0: 4/4, 120 BPM (500000 us/q), EOT at 1920 ticks
  const t0Events = Buffer.from([
    0x00, 0xff, 0x58, 0x04, 0x04, 0x02, 0x18, 0x08,
    0x00, 0xff, 0x51, 0x03, 0x07, 0xa1, 0x20,
    0x8f, 0x00, 0xff, 0x2f, 0x00, // delta 1920 = (0x8f << 7) | 0x00
  ]);
  const t0Header = Buffer.alloc(8);
  t0Header.write("MTrk", 0, "ascii");
  t0Header.writeUInt32BE(t0Events.length, 4);

  // Track 1: Right Hand piano notes C5@0 (vel 88), D5@480 (vel 84)
  // Running with note_on vel=0 as note_off to also cover running/vel0 behavior.
  const t1Events = overlap
    ? Buffer.from([
        0x00, 0x90, 0x48, 0x58, // t=0 C5 on
        0x83, 0x60, 0x90, 0x48, 0x58, // t=480 C5 second on before first off
        0x81, 0x70, 0x90, 0x48, 0x00, // t=720 C5 off (240)
        0x81, 0x70, 0x90, 0x48, 0x00, // t=960 C5 off (240)
        0x87, 0x40, 0xff, 0x2f, 0x00, // delta 960
      ])
    : Buffer.from([
        0x00, 0xff, 0x03, 0x05, 0x50, 0x69, 0x61, 0x6e, 0x6f, // track name "Piano"
        0x00, 0x90, 0x48, 0x58, // t=0 C5 on
        0x83, 0x60, 0x90, 0x48, 0x00, // t=480 C5 off via vel=0
        0x00, 0x90, 0x4a, 0x54, // t=480 D5 on
        0x83, 0x60, 0x80, 0x4a, 0x00, // t=960 D5 off
        0x87, 0x40, 0xff, 0x2f, 0x00, // t=1920 EOT
      ]);
  const t1Header = Buffer.alloc(8);
  t1Header.write("MTrk", 0, "ascii");
  t1Header.writeUInt32BE(t1Events.length, 4);

  return Buffer.concat([header, t0Header, t0Events, t1Header, t1Events]);
}

function buildValidMusicXml(options?: { withMidiOverlap?: boolean }): string {
  if (options?.withMidiOverlap) {
    // Voice 1: C5 at q=0 dur=3/2q (3 div of divisions=2), plus rest to end of 4/4 bar
    // Voice 2: rest 1q (2 div), C5 at q=1 dur=1/2q (1 div), rest 5 div
    // Strike gap is 1q >= 1q (passes 30-note rules and MusicXML), but overlaps in MIDI [0,3/2) & [1,3/2).
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 3.1 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">
<score-partwise version="3.1">
  <part-list>
    <score-part id="P1"><part-name>Music Box</part-name></score-part>
  </part-list>
  <part id="P1">
    <measure number="1">
      <attributes>
        <divisions>2</divisions>
        <time><beats>4</beats><beat-type>4</beat-type></time>
      </attributes>
      <direction placement="above">
        <sound tempo="120"/>
      </direction>
      <note>
        <pitch><step>C</step><octave>5</octave></pitch>
        <duration>3</duration>
        <voice>1</voice>
        <type>quarter</type><dot/>
      </note>
      <note>
        <rest/>
        <duration>5</duration>
        <voice>1</voice>
        <type>half</type><dot/>
      </note>
      <backup><duration>8</duration></backup>
      <note>
        <rest/>
        <duration>2</duration>
        <voice>2</voice>
        <type>quarter</type>
      </note>
      <note>
        <pitch><step>C</step><octave>5</octave></pitch>
        <duration>1</duration>
        <voice>2</voice>
        <type>eighth</type>
      </note>
      <note>
        <rest/>
        <duration>5</duration>
        <voice>2</voice>
        <type>half</type><dot/>
      </note>
    </measure>
  </part>
</score-partwise>
`;
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 3.1 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">
<score-partwise version="3.1">
  <part-list>
    <score-part id="P1"><part-name>Music Box</part-name></score-part>
  </part-list>
  <part id="P1">
    <measure number="1">
      <attributes>
        <divisions>2</divisions>
        <time><beats>4</beats><beat-type>4</beat-type></time>
      </attributes>
      <direction placement="above">
        <sound tempo="120"/>
      </direction>
      <note>
        <pitch><step>C</step><octave>5</octave></pitch>
        <duration>2</duration>
        <voice>1</voice>
        <type>quarter</type>
      </note>
      <note><rest/><duration>1</duration><voice>1</voice><type>eighth</type></note>
      <note>
        <pitch><step>D</step><octave>5</octave></pitch>
        <duration>2</duration>
        <voice>1</voice>
        <type>quarter</type>
      </note>
      <note>
        <rest/>
        <duration>3</duration>
        <voice>1</voice>
        <type>quarter</type><dot/>
      </note>
    </measure>
  </part>
</score-partwise>
`;
}

test("musicxml upload, web-audio signal audition, timbre switch, note edit, rule check, and dual-format export", async ({ page }, testInfo) => {
  await page.goto("/");

  // Load valid 1-measure MusicXML
  const xmlPath = testInfo.outputPath("synthetic.musicxml");
  fs.writeFileSync(xmlPath, buildValidMusicXml({ withMidiOverlap: false }), "utf-8");
  await page.getByTestId("open-box-draft-input").setInputFiles(xmlPath);

  await expect(page.getByTestId("roll-note-src_00001")).toBeVisible();
  await expect(page.getByTestId("piano-key-54")).toHaveAttribute("data-unavailable", "true");
  await expect(page.getByTestId("piano-key-54")).toBeDisabled();

  // Audition & detect real non-silent Web Audio signal, switching between 2 local timbres
  await page.getByTestId("timbre-select").selectOption("music_box");
  await page.getByTestId("play-pause-btn").click();
  await expect
    .poll(async () => page.evaluate(() => (window as unknown as { __musicboxAudioStats?: { peakRms: number } }).__musicboxAudioStats?.peakRms ?? 0), { timeout: 6_000 })
    .toBeGreaterThan(0.0005);

  await page.getByTestId("timbre-select").selectOption("piano");
  await page.waitForTimeout(250);
  await page.getByTestId("stop-btn").click();

  // Select note 1 (C5 @ 0) and edit pitch +1 step (C#5) and onset +1/2q
  await page.getByTestId("roll-note-src_00001").click();
  await page.getByTestId("pitch-up-btn").click();
  await page.getByTestId("onset-plus-half-btn").click();

  // Stale invalidation immediately applies after edit
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "stale");

  // Because m1_e1 is now C#5@1/2 and m1_e2 was D5@3/2 -> validate passes
  await page.getByTestId("validate-btn").click();
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "pass");

  // Also test rule localization when moving m1_e1 onto D5@1 (gap 1/2q to D5@3/2)
  await page.getByTestId("pitch-up-btn").click(); // C#5 -> D5
  await page.getByTestId("onset-plus-half-btn").click(); // 1/2 -> 1 (gap 1/2q < 1q to D5@3/2)
  await page.getByTestId("validate-btn").click();
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "fail");
  await expect(page.getByTestId("rule-issue-item").first()).toBeVisible();

  // Fix back to E5 @ 1/2q and re-validate
  await page.getByTestId("pitch-up-btn").click(); // D5 -> E5 (wait: Eb5=75 in chromatic octave 5!)
  await page.getByTestId("pitch-up-btn").click(); // Eb5 -> E5 (76)
  await page.getByTestId("onset-minus-half-btn").click(); // 1 -> 1/2
  await page.getByTestId("validate-btn").click();
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "pass");

  // Download MIDI and MusicXML from the SAME edited revision via export menu
  await page.getByTestId("export-menu-btn").click();
  const [midDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("export-midi-btn").click(),
  ]);
  const midOut = testInfo.outputPath("edited.mid");
  await midDownload.saveAs(midOut);
  await expect(page.getByTestId("midi-readback-status")).toHaveAttribute("data-status", "pass");

  await page.getByTestId("export-menu-btn").click();
  const [xmlDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("export-musicxml-btn").click(),
  ]);
  const xmlOut = testInfo.outputPath("edited.musicxml");
  await xmlDownload.saveAs(xmlOut);
  await expect(page.getByTestId("musicxml-readback-status")).toHaveAttribute("data-status", "pass");

  // Verify downloaded MusicXML reflects E5 and preview timbre never changed MIDI program from 10 (0x0A)
  const xmlText = fs.readFileSync(xmlOut, "utf-8");
  expect(xmlText).toContain("<step>E</step>");
  const midBytes = fs.readFileSync(midOut);
  expect(midBytes.subarray(0, 4).toString("ascii")).toBe("MThd");
  // Program Change ch 0 -> GM 10 (Music Box) is 0xC0 0x0A
  expect(midBytes.includes(Buffer.from([0xc0, 0x0a]))).toBe(true);
});

test("midi import -> sparse arrange -> audition & download both formats", async ({ page }, testInfo) => {
  await page.goto("/");
  const midiPath = testInfo.outputPath("sample.mid");
  fs.writeFileSync(midiPath, buildValidMidiBuffer());
  await page.getByTestId("score-file-input").setInputFiles(midiPath);

  await expect(page.getByTestId("arrange-sparse-btn")).toBeEnabled();
  await page.getByTestId("arrange-sparse-btn").click();
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "pass");

  await page.getByTestId("export-menu-btn").click();
  const [midDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("export-midi-btn").click(),
  ]);
  await page.getByTestId("export-menu-btn").click();
  const [xmlDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("export-musicxml-btn").click(),
  ]);
  const midOut = testInfo.outputPath("arranged.mid");
  const xmlOut = testInfo.outputPath("arranged.musicxml");
  await midDownload.saveAs(midOut);
  await xmlDownload.saveAs(xmlOut);
  expect(fs.statSync(midOut).size).toBeGreaterThan(20);
  expect(fs.readFileSync(xmlOut, "utf-8")).toContain("<score-partwise");
});

test("isolates midi_overlap failure from valid musicxml export on same revision", async ({ page }, testInfo) => {
  await page.goto("/");
  const overlapXmlPath = testInfo.outputPath("overlap.musicxml");
  fs.writeFileSync(overlapXmlPath, buildValidMusicXml({ withMidiOverlap: true }), "utf-8");
  await page.getByTestId("open-box-draft-input").setInputFiles(overlapXmlPath);

  await page.getByTestId("validate-btn").click();
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "pass");

  // Export MIDI must reject with midi_overlap while MusicXML still downloads cleanly
  await page.getByTestId("export-menu-btn").click();
  await page.getByTestId("export-midi-btn").click();
  await expect(page.getByTestId("midi-readback-status")).toHaveAttribute("data-status", "fail");
  await expect(page.getByTestId("midi-readback-status")).toContainText("midi_overlap");

  await page.getByTestId("export-menu-btn").click();
  const [xmlDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("export-musicxml-btn").click(),
  ]);
  const xmlOut = testInfo.outputPath("overlap_pass.musicxml");
  await xmlDownload.saveAs(xmlOut);
  await expect(page.getByTestId("musicxml-readback-status")).toHaveAttribute("data-status", "pass");
  expect(fs.readFileSync(xmlOut, "utf-8")).toContain("<score-partwise");
});
