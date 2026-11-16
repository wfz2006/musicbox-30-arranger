import { expect, test } from "@playwright/test";
import fs from "node:fs";

function makeTwoNoteMusicXml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list><score-part id="P1"><part-name>Music Box</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>4</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <direction placement="above"><sound tempo="120"/></direction>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>E</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
    </measure>
  </part>
</score-partwise>`;
}

function makeLegacyV1ProjectJson(): string {
  const baseMeta = { title: "Legacy v1" };
  const makeVer = (id: string, midi: number) => ({
    schema_version: 1,
    source_sha256: null,
    parts: ["P1"],
    part_names: { P1: "P1" },
    total_q: "4",
    measure_count: 1,
    event_count: 1,
    measures: [
      { measure_index: 0, measure: "1", start_q: "0", end_q: "4", length_q: "4", nominal_q: "4", beats: 4, beat_type: 4, implicit: false },
    ],
    tempos: [{ onset_q: "0", quarter_bpm: "120", source: "score" }],
    events: [
      { id, midi, onset_q: "0", duration_q: "1/2", role: "melody", source_refs: [], part: "P1", voice: "1", staff: "1" },
    ],
    warnings: [],
    unsupported_issues: [],
    metadata: baseMeta,
  });

  const sparse = makeVer("sp_01", 72);
  const flowing = makeVer("fl_01", 76);

  return JSON.stringify({
    schema_version: 1,
    project_id: "legacy-v1-proj",
    title: "legacy_v1_demo",
    updated_at: "2026-11-16T10:00:00Z",
    mode: "arranged",
    source: { filename: "legacy.musicxml", kind: "musicxml", score: makeVer("src_01", 72) },
    variants: { sparse, flowing },
    active_revision: { score: sparse, melody_part: "P1", arrange_selection: { transpose: 0, timeScale: "1", melodyPart: "P1" } },
    preview_settings: { timbre: "music_box", volume: 0.75, loopEnabled: false, loopStartQ: 0, loopEndQ: 4 },
    arrangement_groups: [
      {
        group_id: "grp_legacy",
        label: "#1 Legacy",
        created_at: "2026-11-16T10:00:00Z",
        options: { melody_part: "P1" },
        selected: { transpose_semitones: 0, time_scale: "1" },
        analysis: {},
        changes: {},
        snapshots: { sparse, flowing },
        edited_variants: { sparse, flowing },
        active_variant: "sparse",
      },
    ],
    active_group_id: "grp_legacy",
    active_variant_key: "sparse",
  });
}

test("W7C-1 & W7C-2: legacy v1 isolation, multi-note move/undo/redo, deleted-ID reuse isolation, non-empty guard, and rename Esc cancel", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");

  // 1) Open legacy v1 project without editor_tracks_v1
  const v1Path = testInfo.outputPath("legacy_v1.musicbox.json");
  fs.writeFileSync(v1Path, makeLegacyV1ProjectJson(), "utf-8");
  await page.getByTestId("open-project-input").setInputFiles(v1Path);
  await expect(page.getByTestId("tracks-mixer-panel")).toBeVisible();
  await expect(page.getByTestId("roll-note-sp_01")).toHaveAttribute("data-track-id", "melody");

  // Validate before track move -> pass
  await page.getByTestId("validate-btn").click();
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "pass");

  // Create custom track, test Escape cancel on inline rename writes nothing, then commit rename
  await page.getByTestId("add-track-btn").click();
  await expect(page.getByTestId("track-row-trk_1")).toBeVisible();
  const origTrackName = await page.getByTestId("track-name-trk_1").textContent();

  await page.getByTestId("track-rename-btn-trk_1").click();
  await page.getByTestId("track-rename-input-trk_1").fill("不应写入");
  await page.getByTestId("track-rename-input-trk_1").press("Escape");
  await expect(page.getByTestId("track-name-trk_1")).toHaveText(origTrackName!);

  await page.getByTestId("track-rename-btn-trk_1").click();
  await page.getByTestId("track-rename-input-trk_1").fill("主饰音");
  await page.getByTestId("track-rename-input-trk_1").press("Enter");
  await expect(page.getByTestId("track-name-trk_1")).toHaveText("主饰音");

  // Move sp_01 into trk_1 -> preserves 'pass' status; non-empty track delete is refused keeping sp_01!
  await page.getByTestId("roll-note-sp_01").click();
  await page.getByTestId("move-selection-track-select").selectOption("trk_1");
  await page.getByTestId("move-selection-track-btn").click();
  await expect(page.getByTestId("roll-note-sp_01")).toHaveAttribute("data-track-id", "trk_1");
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "pass");

  await page.getByTestId("track-delete-btn-trk_1").click();
  await expect(page.getByTestId("track-row-trk_1")).toBeVisible();
  await expect(page.getByTestId("editor-notice")).toContainText("先将音符移到其他轨");

  // Undo moves sp_01 back to melody, Redo restores trk_1
  await page.getByTestId("undo-btn").click();
  await expect(page.getByTestId("roll-note-sp_01")).toHaveAttribute("data-track-id", "melody");
  await page.getByTestId("redo-btn").click();
  await expect(page.getByTestId("roll-note-sp_01")).toHaveAttribute("data-track-id", "trk_1");

  // Save .musicbox.json, switch to flowing -> flowing does NOT inherit trk_1; reload keeps sparse tracks!
  const [projDl] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("save-project-btn").click(),
  ]);
  const savedV1WithTracks = testInfo.outputPath("saved_with_tracks.musicbox.json");
  await projDl.saveAs(savedV1WithTracks);

  await page.getByTestId("view-tab-flowing").click();
  await expect(page.getByTestId("track-row-trk_1")).toHaveCount(0);
  await expect(page.getByTestId("roll-note-fl_01")).toHaveAttribute("data-track-id", "melody");

  await page.getByTestId("view-tab-sparse").click();
  await expect(page.getByTestId("track-name-trk_1")).toHaveText("主饰音");
  await expect(page.getByTestId("roll-note-sp_01")).toHaveAttribute("data-track-id", "trk_1");

  // Reload saved project via file input -> restores trk_1 on sparse cleanly
  await page.getByTestId("open-project-input").setInputFiles(savedV1WithTracks);
  await expect(page.getByTestId("track-name-trk_1")).toHaveText("主饰音");
  await expect(page.getByTestId("roll-note-sp_01")).toHaveAttribute("data-track-id", "trk_1");

  // 2) Delete a usr_00001 note assigned to trk_1 -> switch to melody -> next usr_00001 MUST NOT inherit trk_1!
  await page.getByTestId("new-score-btn").click();
  await page.getByTestId("add-track-btn").click();
  await page.getByTestId("track-select-trk_1").click();
  await page.getByTestId("tool-draw-btn").click();
  const gridBox = (await page.getByTestId("piano-roll-grid").boundingBox())!;
  const row72 = page.getByTestId("roll-row-72");
  await row72.scrollIntoViewIfNeeded();
  const row72Box = (await row72.boundingBox())!;

  await page.mouse.click(gridBox.x + 2, row72Box.y + row72Box.height / 2);
  await expect(page.getByTestId("roll-note-usr_00001")).toHaveAttribute("data-track-id", "trk_1");
  await page.getByTestId("delete-selected-btn").click();
  await expect(page.getByTestId("roll-note-usr_00001")).toHaveCount(0);

  await page.getByTestId("track-select-melody").click();
  await page.mouse.click(gridBox.x + 40, row72Box.y + row72Box.height / 2);
  await expect(page.getByTestId("roll-note-usr_00001")).toHaveAttribute("data-track-id", "melody");
});

test("W7C-3: cross-track 1q repeat_gap fails validation/export even when track is muted/un-soloed, and fixing to 1q exports all tracks with full readback", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await page.getByTestId("new-score-btn").click();

  await page.getByTestId("tool-draw-btn").click();
  const gridBox = (await page.getByTestId("piano-roll-grid").boundingBox())!;
  const zoom = Number(await page.getByTestId("zoom-slider").inputValue());
  const row72 = page.getByTestId("roll-row-72");
  await row72.scrollIntoViewIfNeeded();
  const row72Box = (await row72.boundingBox())!;

  // Track 1 (melody): C5 @ 0q
  await page.mouse.click(gridBox.x + 2, row72Box.y + row72Box.height / 2);
  await expect(page.getByTestId("roll-note-usr_00001")).toHaveAttribute("data-track-id", "melody");

  // Track 2 (trk_1): C5 @ 3/4q -> violates 1q across tracks!
  await page.getByTestId("add-track-btn").click();
  await page.getByTestId("track-select-trk_1").click();
  await page.mouse.click(gridBox.x + Math.round(zoom * 0.75) + 2, row72Box.y + row72Box.height / 2);
  const note2 = page.getByTestId("roll-note-usr_00002");
  await expect(note2).toHaveAttribute("data-track-id", "trk_1");
  await expect(note2).toHaveAttribute("data-onset-q", "3/4");

  // Mute trk_1 AND solo melody -> MUST STILL FAIL mechanism check & block export!
  await page.getByTestId("track-mute-trk_1").click();
  await page.getByTestId("track-solo-melody").click();
  await expect(page.getByTestId("live-hints-badge")).toHaveAttribute("data-hint-count", "1");

  await page.getByTestId("validate-btn").click();
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "fail");

  // Nudge note2 to 1q -> passes validation even while muted/soloed, and MIDI+MusicXML export BOTH notes!
  await note2.click();
  await page.keyboard.press("ArrowRight");
  await expect(note2).toHaveAttribute("data-onset-q", "1");
  await expect(page.getByTestId("live-hints-badge")).toHaveAttribute("data-hint-count", "0");

  await page.getByTestId("validate-btn").click();
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "pass");

  await page.getByTestId("export-menu-btn").click();
  const [midDl] = await Promise.all([page.waitForEvent("download"), page.getByTestId("export-midi-btn").click()]);
  await midDl.saveAs(testInfo.outputPath("all_tracks.mid"));
  await expect(page.getByTestId("midi-readback-status")).toHaveAttribute("data-status", "pass");

  await page.getByTestId("export-menu-btn").click();
  const [xmlDl] = await Promise.all([page.waitForEvent("download"), page.getByTestId("export-musicxml-btn").click()]);
  const xmlPath = testInfo.outputPath("all_tracks.musicxml");
  await xmlDl.saveAs(xmlPath);
  await expect(page.getByTestId("musicxml-readback-status")).toHaveAttribute("data-status", "pass");

  const xmlBody = fs.readFileSync(xmlPath, "utf-8");
  const pitchMatches = xmlBody.match(/<step>C<\/step>/g) ?? [];
  expect(pitchMatches.length).toBe(2);
});

test("W7C-4: live multi-track playback responds to timbre switch, mute, and solo in real WebAudio without restarting playhead", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");

  // Load 2-note score and split across melody (music_box) and accompaniment (piano) + loop [0, 4]
  const xmlPath = testInfo.outputPath("two_track_live.musicxml");
  fs.writeFileSync(xmlPath, makeTwoNoteMusicXml(), "utf-8");
  await page.getByTestId("open-box-draft-input").setInputFiles(xmlPath);
  await page.getByTestId("loop-start-input").fill("0");
  await page.getByTestId("loop-end-input").fill("4");
  await page.getByTestId("loop-toggle-btn").click();

  await page.getByTestId("roll-note-src_00002").click();
  await page.getByTestId("move-selection-track-select").selectOption("accompaniment");
  await page.getByTestId("move-selection-track-btn").click();
  await page.getByTestId("roll-note-src_00004").click();
  await page.getByTestId("move-selection-track-select").selectOption("accompaniment");
  await page.getByTestId("move-selection-track-btn").click();

  await page.getByTestId("track-timbre-melody").selectOption("music_box");
  await page.getByTestId("track-timbre-accompaniment").selectOption("piano");
  await page.getByTestId("volume-slider").fill("0.9");

  await page.getByTestId("play-pause-btn").click();
  await expect
    .poll(async () => page.evaluate(() => window.__musicboxAudioStats?.peakRms ?? 0), { timeout: 6_000 })
    .toBeGreaterThan(0.0005);

  const qBeforeSwitch = await page.evaluate(() => {
    const m = /([0-9.]+)q/.exec(document.querySelector('[data-testid="playhead-readout"]')?.textContent ?? "");
    return m ? Number(m[1]) : -1;
  });

  // Live timbre + volume changes while playing -> continues smoothly without halting playback
  await page.getByTestId("track-timbre-melody").selectOption("music_box_warm");
  await page.getByTestId("track-volume-accompaniment").fill("0.45");
  await page.waitForTimeout(120);
  expect(await page.evaluate(() => window.__musicboxAudioStats?.playing)).toBe(true);
  const qAfterSwitch = await page.evaluate(() => {
    const m = /([0-9.]+)q/.exec(document.querySelector('[data-testid="playhead-readout"]')?.textContent ?? "");
    return m ? Number(m[1]) : -1;
  });
  expect(qAfterSwitch).toBeGreaterThan(0);
  if (qBeforeSwitch < 3.4) {
    expect(qAfterSwitch).toBeGreaterThanOrEqual(qBeforeSwitch - 0.05);
  }

  // Mute BOTH tracks -> real WebAudio signal decays to near silence while transport stays playing!
  await page.getByTestId("track-mute-melody").click();
  await page.getByTestId("track-mute-accompaniment").click();
  await expect
    .poll(async () => page.evaluate(() => (window as unknown as { __musicboxReadLiveRms?: () => number }).__musicboxReadLiveRms?.() ?? 1), { timeout: 4_000 })
    .toBeLessThan(0.0004);
  expect(await page.evaluate(() => window.__musicboxAudioStats?.playing)).toBe(true);

  // Unmute accompaniment & Solo accompaniment -> audio resumes cleanly on accompaniment only!
  await page.getByTestId("track-mute-accompaniment").click();
  await page.getByTestId("track-solo-accompaniment").click();
  await expect
    .poll(async () => page.evaluate(() => window.__musicboxAudioStats?.audibleTracks ?? []))
    .toEqual(["accompaniment"]);
  await expect
    .poll(async () => page.evaluate(() => (window as unknown as { __musicboxReadLiveRms?: () => number }).__musicboxReadLiveRms?.() ?? 0), { timeout: 4_000 })
    .toBeGreaterThan(0.0003);

  await page.getByTestId("stop-btn").click();
});

test("W7C-5: editing track config while a slow native save is pending preserves dirty flag and recovers new track config from IndexedDB", async ({ page }) => {
  await page.addInitScript(() => {
    let resolvePending: ((res: { status: string; filename?: string }) => void) | null = null;
    (window as unknown as Record<string, unknown>).__releaseSlowSave = () => {
      resolvePending?.({ status: "saved", filename: "stale_before_track_edit.musicbox.json" });
      resolvePending = null;
    };
    (window as unknown as Record<string, unknown>).pywebview = {
      api: {
        save_workbench_file: () =>
          new Promise((resolve) => {
            resolvePending = resolve;
          }),
        report_draft_state: async () => ({ accepted: true }),
      },
    };
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await page.getByTestId("new-score-btn").click();
  await page.getByTestId("palette-toggle-btn").click();
  await page.getByTestId("insert-palette-pitch-btn").click();
  await expect(page.getByTestId("project-title-pill")).toContainText("*");

  // Start slow save -> do NOT release yet
  await page.getByTestId("save-project-btn").click();

  // Mutate tracks while slow save is pending
  await page.getByTestId("add-track-btn").click();
  await page.getByTestId("track-rename-btn-trk_1").click();
  await page.getByTestId("track-rename-input-trk_1").fill("迟到保护轨");
  await page.getByTestId("track-rename-input-trk_1").press("Enter");
  await page.getByTestId("track-timbre-trk_1").selectOption("music_box_warm");
  await page.waitForTimeout(250);

  // Release stale save reply -> must keep dirty * and show notice without clearing new edits
  await page.evaluate(() => (window as unknown as { __releaseSlowSave: () => void }).__releaseSlowSave());
  await expect(page.getByTestId("editor-notice")).toContainText("较早快照已写入");
  await expect(page.getByTestId("project-title-pill")).toContainText("*");

  // Reload page -> IndexedDB draft MUST recover new track name & timbre!
  await page.reload();
  await expect(page.getByTestId("track-name-trk_1")).toHaveText("迟到保护轨");
  await expect(page.getByTestId("track-timbre-trk_1")).toHaveValue("music_box_warm");
});
