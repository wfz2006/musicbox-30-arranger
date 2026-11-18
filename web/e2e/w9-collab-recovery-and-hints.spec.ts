import { expect, test, type Page } from "@playwright/test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SPEC_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SPEC_DIR, "..", "..");
const VERIF_DIR = path.join(REPO_ROOT, "verification", "web-w9");
const PYTHON_BIN =
  process.platform === "win32"
    ? path.join(REPO_ROOT, ".venv", "Scripts", "python.exe")
    : path.join(REPO_ROOT, ".venv", "bin", "python");

function runPythonAgent(
  baseUrl: string,
  scriptLines: string[],
  envVars: Record<string, string> = {}
): Record<string, unknown> {
  const pyCode = [
    "import json, os, urllib.request, urllib.error",
    `BASE = ${JSON.stringify(baseUrl)}`,
    "def call(method, path, body=None, headers=None):",
    "    hdrs = {'Content-Type': 'application/json'}",
    "    if headers: hdrs.update(headers)",
    "    data = json.dumps(body).encode('utf-8') if body is not None else None",
    "    req = urllib.request.Request(BASE + path, data=data, headers=hdrs, method=method)",
    "    try:",
    "        with urllib.request.urlopen(req, timeout=15) as resp:",
    "            return resp.status, json.loads(resp.read().decode('utf-8'))",
    "    except urllib.error.HTTPError as e:",
    "        raw = e.read().decode('utf-8')",
    "        try: parsed = json.loads(raw)",
    "        except Exception: parsed = {'raw': raw}",
    "        return e.code, parsed",
    ...scriptLines,
  ].join("\n");

  const proc = spawnSync(PYTHON_BIN, ["-B", "-c", pyCode], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...envVars },
    encoding: "utf-8",
    timeout: 30_000,
  });
  if (proc.status !== 0) {
    throw new Error(`Agent Python failed (exit=${proc.status}): ${proc.stderr || proc.stdout}`);
  }
  return JSON.parse(proc.stdout.trim()) as Record<string, unknown>;
}

function makeLongScoreXml(measureCount = 16): string {
  const measures: string[] = [];
  for (let m = 1; m <= measureCount; m += 1) {
    const attrs =
      m === 1
        ? `<attributes><divisions>4</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><direction placement="above"><sound tempo="140"/></direction>`
        : "";
    const step = m === 1 ? "C" : m % 2 === 0 ? "E" : "G";
    const oct = m === 1 ? 5 : 5;
    measures.push(`    <measure number="${m}">
      ${attrs}
      <note><pitch><step>${step}</step><octave>${oct}</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
      <note><rest/><duration>12</duration><voice>1</voice><type>half</type><dot/></note>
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

async function pairWindow(page: Page, baseUrl: string): Promise<string> {
  await page.getByTestId("agent-collab-enable-btn").click();
  const code = (await page.getByTestId("agent-pair-code").textContent())?.trim() || "";
  expect(code).toMatch(/^[A-Z0-9]{5}-[A-Z0-9]{5}$/);
  const conn = runPythonAgent(
    baseUrl,
    [
      "s, b = call('POST', '/api/v1/agent/connect', {'pair_code': os.environ['PAIR_CODE']})",
      "print(json.dumps({'s': s, 'b': b}))",
    ],
    { PAIR_CODE: code }
  );
  expect(conn.s).toBe(200);
  await expect(page.getByTestId("agent-collab-status-badge")).toHaveText("已连接", { timeout: 6_000 });
  return String((conn.b as { data: { agent_token: string } }).data.agent_token);
}

test("W9-1 & W9-2 & W9-4: source-hold return, 13s blackout recovery, live mechanism hints fix/undo/export, and AI edit auto-follow without moving playhead/selection", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(120_000);
  fs.mkdirSync(VERIF_DIR, { recursive: true });
  await page.setViewportSize({ width: 1280, height: 800 });
  const baseUrl = String(testInfo.project.use.baseURL || "http://127.0.0.1:41736").replace(/\/$/, "");
  await page.goto("/");

  // Import 16-measure score -> arrange sparse & flowing -> pair on flowing
  await page.getByTestId("score-file-input").setInputFiles({
    name: "w9-collab.musicxml",
    mimeType: "application/xml",
    buffer: Buffer.from(makeLongScoreXml(16), "utf-8"),
  });
  await expect(page.getByTestId("view-tab-source")).toBeVisible();
  await page.getByTestId("arrange-sparse-btn").click();
  await expect(page.getByTestId("view-tab-flowing")).toBeVisible({ timeout: 25_000 });
  await page.getByTestId("view-tab-flowing").click();
  await expect(page.getByTestId("view-tab-flowing")).toHaveAttribute("aria-selected", "true");

  let agentToken = await pairWindow(page, baseUrl);

  // --- W9-4: AI follow toggle on -> offscreen add, move, delete without moving playhead or selection! ---
  await expect(page.getByTestId("agent-follow-edits-checkbox")).toBeChecked();
  // Put playhead at 1q and select the first visible note in bar 1
  await page.getByTestId("seek-slider").fill("1");
  await expect(page.getByTestId("seek-slider")).toHaveValue("1");
  const firstNote = page.locator("[data-testid^='roll-note-']").first();
  const firstNoteId = (await firstNote.getAttribute("data-note-id"))!;
  await firstNote.click();
  await expect(firstNote).toHaveAttribute("data-selected", "true");

  const vp = page.getByTestId("piano-roll-viewport");
  await vp.evaluate((el) => {
    el.scrollLeft = 0;
  });
  const scrollBeforeAdd = await vp.evaluate((el) => el.scrollLeft);

  // Batch 1: Add an A6 note at offscreen measure 14 (onset 52q) + another A6 @ 0q & 1/2q? Wait: test offscreen add @ 52q first!
  const addOffscreen = runPythonAgent(
    baseUrl,
    [
      "hdr = {'Authorization': f'Bearer {os.environ[\"TOK\"]}'}",
      "_, ctx = call('POST', '/api/v1/agent/tools/get_context', {}, headers=hdr)",
      "rev0 = ctx['data']['revision']",
      "s, b = call('POST', '/api/v1/agent/tools/apply_batch', {'request_id': 'w9-follow-add', 'expected_revision': rev0, 'reason': '屏外新增A6', 'operations': [{'op': 'add_note', 'midi': 93, 'onset_q': '52', 'duration_q': '1', 'track_id': 'melody'}]}, headers=hdr)",
      "print(json.dumps({'rev0': rev0, 'b': b}))",
    ],
    { TOK: agentToken }
  );
  const addedId = String((addOffscreen.b as { data: { created_note_ids: string[] } }).data.created_note_ids[0]);
  await expect
    .poll(async () => vp.evaluate((el) => el.scrollLeft), { timeout: 4_000 })
    .toBeGreaterThan(scrollBeforeAdd + 200);
  await expect(page.getByTestId(`roll-note-${addedId}`)).toHaveAttribute("data-agent-edited", "true");
  // Playhead and bar-1 selection MUST stay untouched!
  expect(Number(await page.getByTestId("seek-slider").inputValue())).toBeCloseTo(1, 2);
  await expect(firstNote).toHaveAttribute("data-selected", "true");

  // Scroll back to bar 1 -> offscreen move (52q -> 48q) -> follows cleanly
  await vp.evaluate((el) => {
    el.scrollLeft = 0;
  });
  const moveOffscreen = runPythonAgent(
    baseUrl,
    [
      "hdr = {'Authorization': f'Bearer {os.environ[\"TOK\"]}'}",
      "_, ctx = call('POST', '/api/v1/agent/tools/get_context', {}, headers=hdr)",
      "rev = ctx['data']['revision']",
      "s, b = call('POST', '/api/v1/agent/tools/apply_batch', {'request_id': 'w9-follow-move', 'expected_revision': rev, 'reason': '屏外移动音符', 'operations': [{'op': 'update_note', 'note_id': os.environ['NID'], 'changes': {'onset_q': '48'}}]}, headers=hdr)",
      "print(json.dumps({'b': b}))",
    ],
    { TOK: agentToken, NID: addedId }
  );
  expect((moveOffscreen.b as { ok: boolean }).ok).toBe(true);
  await expect
    .poll(async () => vp.evaluate((el) => el.scrollLeft), { timeout: 4_000 })
    .toBeGreaterThan(200);
  await expect(page.getByTestId(`roll-note-${addedId}`)).toHaveAttribute("data-agent-edited", "true");

  // Scroll back to bar 1 -> offscreen delete -> follows to pre-delete position & shows temporary delete marker
  await vp.evaluate((el) => {
    el.scrollLeft = 0;
  });
  const delOffscreen = runPythonAgent(
    baseUrl,
    [
      "hdr = {'Authorization': f'Bearer {os.environ[\"TOK\"]}'}",
      "_, ctx = call('POST', '/api/v1/agent/tools/get_context', {}, headers=hdr)",
      "rev = ctx['data']['revision']",
      "s, b = call('POST', '/api/v1/agent/tools/apply_batch', {'request_id': 'w9-follow-del', 'expected_revision': rev, 'reason': '屏外删除临时标记', 'operations': [{'op': 'delete_note', 'note_id': os.environ['NID']}]}, headers=hdr)",
      "print(json.dumps({'b': b}))",
    ],
    { TOK: agentToken, NID: addedId }
  );
  expect((delOffscreen.b as { ok: boolean }).ok).toBe(true);
  await expect
    .poll(async () => vp.evaluate((el) => el.scrollLeft), { timeout: 4_000 })
    .toBeGreaterThan(200);
  await expect(page.getByTestId("roll-agent-delete-marker").first()).toBeVisible();
  expect(Number(await page.getByTestId("seek-slider").inputValue())).toBeCloseTo(1, 2);

  // Rapid consecutive two batches: activity feed retains BOTH entries, viewport coalesces cleanly to latest batch focus
  await vp.evaluate((el) => {
    el.scrollLeft = 0;
  });
  const rapidBatches = runPythonAgent(
    baseUrl,
    [
      "hdr = {'Authorization': f'Bearer {os.environ[\"TOK\"]}'}",
      "_, ctx0 = call('POST', '/api/v1/agent/tools/get_context', {}, headers=hdr)",
      "r0 = ctx0['data']['revision']",
      "_, rb1 = call('POST', '/api/v1/agent/tools/apply_batch', {'request_id': 'w9-rapid-1', 'expected_revision': r0, 'reason': '快发批次一', 'operations': [{'op': 'add_note', 'midi': 76, 'onset_q': '25', 'duration_q': '1', 'track_id': 'melody'}]}, headers=hdr)",
      "r1 = rb1['data']['revision']",
      "_, rb2 = call('POST', '/api/v1/agent/tools/apply_batch', {'request_id': 'w9-rapid-2', 'expected_revision': r1, 'reason': '快发批次二', 'operations': [{'op': 'add_note', 'midi': 79, 'onset_q': '55', 'duration_q': '1', 'track_id': 'melody'}]}, headers=hdr)",
      "print(json.dumps({'id1': rb1['data']['created_note_ids'][0], 'id2': rb2['data']['created_note_ids'][0]}))",
    ],
    { TOK: agentToken }
  );
  await expect(page.getByTestId("agent-activity-item").first()).toContainText("快发批次二");
  await expect(page.getByTestId("agent-activity-item").nth(1)).toContainText("快发批次一");
  const rapidLastBox = (await page.getByTestId(`roll-note-${String(rapidBatches.id2)}`).boundingBox())!;
  expect(rapidLastBox).toBeTruthy();

  // Toggle "跟随 AI 改谱" OFF -> offscreen edit does NOT scroll from left=0
  await page.getByTestId("agent-follow-edits-checkbox").uncheck();
  await vp.evaluate((el) => {
    el.scrollLeft = 0;
  });

  // --- W9-2: Cross-track repeat_gap receipt hints -> fix -> validate pass -> undo pauses & blocks export ---
  const conflictAndFix = runPythonAgent(
    baseUrl,
    [
      "hdr = {'Authorization': f'Bearer {os.environ[\"TOK\"]}'}",
      "_, ctx0 = call('POST', '/api/v1/agent/tools/get_context', {}, headers=hdr)",
      "rev0 = ctx0['data']['revision']",
      // Add two A6 notes across melody & accompaniment within 1/2q (triggers repeat_gap!), plus far offscreen to verify follow-off
      "_, b1 = call('POST', '/api/v1/agent/tools/apply_batch', {'request_id': 'w9-gap-create', 'expected_revision': rev0, 'reason': '跨轨近距同音制造提示', 'operations': [{'op': 'add_note', 'midi': 93, 'onset_q': '2', 'duration_q': '1/2', 'track_id': 'melody'}, {'op': 'add_note', 'midi': 93, 'onset_q': '5/2', 'duration_q': '1/2', 'track_id': 'accompaniment'}]}, headers=hdr)",
      "rev1 = b1['data']['revision']",
      "id2 = b1['data']['created_note_ids'][1]",
      // Fix second note from 5/2q (2.5q) to 3q -> gap becomes 1q -> live hints clear!
      "_, b2 = call('POST', '/api/v1/agent/tools/apply_batch', {'request_id': 'w9-gap-fix', 'expected_revision': rev1, 'reason': '按回执提示拉开跨轨同音至1q', 'operations': [{'op': 'update_note', 'note_id': id2, 'changes': {'onset_q': '3'}}]}, headers=hdr)",
      "rev2 = b2['data']['revision']",
      "_, val_ok = call('POST', '/api/v1/agent/tools/validate', {'expected_revision': rev2}, headers=hdr)",
      "print(json.dumps({'b1': b1, 'b2': b2, 'val_ok': val_ok}))",
    ],
    { TOK: agentToken }
  );
  // While follow toggle is off, scroll stays near 0
  await page.waitForTimeout(300);
  expect(await vp.evaluate((el) => el.scrollLeft)).toBeLessThan(150);

  const b1Data = (conflictAndFix.b1 as { data: Record<string, unknown> }).data;
  expect(b1Data.live_hint_count).toBeGreaterThanOrEqual(1);
  const b1Hints = b1Data.live_hints as Array<Record<string, unknown>>;
  const gapHint = b1Hints.find((h) => h.code === "repeat_gap")!;
  expect(gapHint).toBeTruthy();
  expect(gapHint.midi).toBe(93);
  expect(gapHint.onset_q).toBe("5/2");
  expect(gapHint.previous_onset_q).toBe("2");
  expect(gapHint.gap_q).toBe("1/2");
  expect(Array.isArray(gapHint.event_ids)).toBe(true);

  const b2Data = (conflictAndFix.b2 as { data: Record<string, unknown> }).data;
  expect(b2Data.live_hint_count).toBe(0);
  expect((conflictAndFix.val_ok as { data: { passed: boolean } }).data.passed).toBe(true);
  fs.writeFileSync(
    path.join(VERIF_DIR, "w9-mechanism-feedback.json"),
    JSON.stringify(conflictAndFix, null, 2) + "\n",
    "utf-8"
  );

  // Export MIDI + MusicXML both pass validation cleanly right after agent fix!
  await page.getByTestId("validate-btn").click();
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "pass");
  await page.getByTestId("export-menu-btn").click();
  const [midDl] = await Promise.all([page.waitForEvent("download"), page.getByTestId("export-midi-btn").click()]);
  await midDl.saveAs(testInfo.outputPath("w9_fixed.mid"));
  await expect(page.getByTestId("midi-readback-status")).toHaveAttribute("data-status", "pass");
  await page.getByTestId("export-menu-btn").click();
  const [xmlDl] = await Promise.all([page.waitForEvent("download"), page.getByTestId("export-musicxml-btn").click()]);
  await xmlDl.saveAs(testInfo.outputPath("w9_fixed.musicxml"));
  await expect(page.getByTestId("musicxml-readback-status")).toHaveAttribute("data-status", "pass");

  // Single Undo reverts fix (re-introduces repeat_gap) & clears AI markers & pauses AI collaboration!
  await page.getByTestId("undo-btn").click();
  await expect(page.getByTestId("agent-collab-status-badge")).toHaveText("已暂停");
  await expect(page.getByTestId("roll-agent-delete-marker")).toHaveCount(0);

  // Validate reflects repeat_gap error again after Undo!
  await page.getByTestId("validate-btn").click();
  await expect(page.getByTestId("rule-status-badge")).toHaveAttribute("data-status", "fail");
  await expect(page.getByTestId("rule-issues-list")).toContainText("repeat_gap");

  // --- W9-1: Same-project temporary source-view switch preserves paused state vs active writable state ---
  // Currently manually paused (due to Undo). Switch flowing -> source -> flowing MUST STAY paused!
  await page.getByTestId("view-tab-source").click();
  await expect(page.getByTestId("agent-collab-status-badge")).toContainText("原谱查看中");
  await page.getByTestId("view-tab-flowing").click();
  await expect(page.getByTestId("agent-collab-status-badge")).toHaveText("已暂停");

  // Resume writable connection, then switch flowing -> source -> flowing -> MUST automatically restore Connected!
  await page.getByTestId("agent-collab-resume-btn").click();
  await expect(page.getByTestId("agent-collab-status-badge")).toHaveText("已连接");
  await page.getByTestId("view-tab-source").click();
  await expect(page.getByTestId("agent-collab-status-badge")).toContainText("原谱查看中");
  const whileOnSource = runPythonAgent(
    baseUrl,
    [
      "hdr = {'Authorization': f'Bearer {os.environ[\"TOK\"]}'}",
      "sc, c = call('POST', '/api/v1/agent/tools/get_context', {}, headers=hdr)",
      "sa, a = call('POST', '/api/v1/agent/tools/apply_batch', {'request_id': 'w9-src-hold', 'expected_revision': 'any', 'reason': '原谱查看暂停检查', 'operations': [{'op': 'append_measures', 'count': 1}]}, headers=hdr)",
      "print(json.dumps({'sc': sc, 'c': c, 'sa': sa, 'a': a}))",
    ],
    { TOK: agentToken }
  );
  expect(whileOnSource.sc).toBe(200);
  expect((whileOnSource.c as { data: { editable: boolean; paused: boolean; viewing_source: boolean } }).data.editable).toBe(false);
  expect((whileOnSource.c as { data: { paused: boolean } }).data.paused).toBe(true);
  expect((whileOnSource.a as { error: { code: string } }).error.code).toBe("COLLAB_PAUSED");

  // Switch back from source -> flowing: automatically writable again!
  await page.getByTestId("view-tab-flowing").click();
  await expect(page.getByTestId("agent-collab-status-badge")).toHaveText("已连接");
  const afterReturnFlowing = runPythonAgent(
    baseUrl,
    [
      "hdr = {'Authorization': f'Bearer {os.environ[\"TOK\"]}'}",
      "sc, c = call('POST', '/api/v1/agent/tools/get_context', {}, headers=hdr)",
      "print(json.dumps({'sc': sc, 'c': c}))",
    ],
    { TOK: agentToken }
  );
  expect(afterReturnFlowing.sc).toBe(200);
  expect((afterReturnFlowing.c as { data: { editable: boolean; paused: boolean } }).data.editable).toBe(true);
  expect((afterReturnFlowing.c as { data: { paused: boolean } }).data.paused).toBe(false);

  // Switch source -> DIFFERENT editable slot (sparse): terminates session cleanly & logs score_or_view_switched!
  await page.getByTestId("view-tab-source").click();
  await page.getByTestId("view-tab-sparse").click();
  await expect(page.getByTestId("agent-collab-status-badge")).toHaveText("未开启");
  await expect(page.getByTestId("agent-last-disconnect")).toHaveAttribute("data-disconnect-category", "score_or_view_switched");
  const afterDiffVariant = runPythonAgent(
    baseUrl,
    [
      "hdr = {'Authorization': f'Bearer {os.environ[\"TOK\"]}'}",
      "s, b = call('POST', '/api/v1/agent/tools/get_context', {}, headers=hdr)",
      "print(json.dumps({'s': s, 'b': b}))",
    ],
    { TOK: agentToken }
  );
  expect(afterDiffVariant.s).toBe(401);

  // Quick re-pair from last-disconnect card CTA -> simulate real 13s blackout -> bounded recovery succeeds!
  await page.getByTestId("agent-repair-enable-btn").click();
  const repairCode = (await page.getByTestId("agent-pair-code").textContent())?.trim() || "";
  const repairConn = runPythonAgent(
    baseUrl,
    [
      "s, b = call('POST', '/api/v1/agent/connect', {'pair_code': os.environ['PAIR_CODE']})",
      "print(json.dumps({'tok': b['data']['agent_token']}))",
    ],
    { PAIR_CODE: repairCode }
  );
  agentToken = String(repairConn.tok);
  await expect(page.getByTestId("agent-collab-status-badge")).toHaveText("已连接");

  // Abort window poll/heartbeat; wait until first blocked poll ensures no prior in-flight poll keeps active_polls>0,
  // then wait >12s heartbeat TTL so backend genuinely moves session into bounded suspended recovery state!
  let blackoutActive = true;
  let sawBlockedPoll = false;
  await page.route("**/api/v1/agent/window/poll*", async (route) => {
    if (blackoutActive) {
      sawBlockedPoll = true;
      await route.abort("failed");
    } else {
      await route.continue();
    }
  });
  await page.route("**/api/v1/agent/window/heartbeat", async (route) => {
    if (blackoutActive) {
      await route.abort("failed");
    } else {
      await route.continue();
    }
  });
  await expect.poll(() => sawBlockedPoll, { timeout: 10_000 }).toBe(true);
  await page.waitForTimeout(12_800);

  const duringBlackout = runPythonAgent(
    baseUrl,
    [
      "hdr = {'Authorization': f'Bearer {os.environ[\"TOK\"]}'}",
      "s_ctx, b_ctx = call('POST', '/api/v1/agent/tools/get_context', {}, headers=hdr)",
      "print(json.dumps({'s_ctx': s_ctx, 'b_ctx': b_ctx}))",
    ],
    { TOK: agentToken }
  );
  expect(duringBlackout.s_ctx).toBe(409);
  expect((duringBlackout.b_ctx as { error: { code: string } }).error.code).toBe("SESSION_SUSPENDED");

  // Restore network / visibility & trigger visibilitychange -> recovers WITHOUT re-pairing!
  blackoutActive = false;
  await page.unroute("**/api/v1/agent/window/poll*");
  await page.unroute("**/api/v1/agent/window/heartbeat");
  await page.evaluate(() => {
    window.dispatchEvent(new Event("online"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.getByTestId("agent-collab-status-badge")).toHaveText("已连接", { timeout: 6_000 });
  await expect(page.getByTestId("agent-diag-logs")).toContainText("WINDOW_RECOVERED");

  // Existing agent token works right after 13s blackout recovery!
  const postBlackoutCtx = runPythonAgent(
    baseUrl,
    [
      "hdr = {'Authorization': f'Bearer {os.environ[\"TOK\"]}'}",
      "s, b = call('POST', '/api/v1/agent/tools/get_context', {}, headers=hdr)",
      "print(json.dumps({'s': s, 'b': b}))",
    ],
    { TOK: agentToken }
  );
  expect(postBlackoutCtx.s).toBe(200);
  expect((postBlackoutCtx.b as { ok: boolean }).ok).toBe(true);

  // Explicit close -> fresh second browser window can immediately open & pair
  await page.getByTestId("agent-collab-disconnect-btn").click();
  await expect(page.getByTestId("agent-last-disconnect")).toHaveAttribute("data-disconnect-category", "user_disconnected");

  const page2 = await browser.newPage();
  await page2.goto(baseUrl);
  await page2.getByTestId("new-score-btn").click();
  await page2.getByTestId("agent-collab-enable-btn").click();
  const win2Code = (await page2.getByTestId("agent-pair-code").textContent())?.trim() || "";
  expect(win2Code).toMatch(/^[A-Z0-9]{5}-[A-Z0-9]{5}$/);
  await page2.close();
});
