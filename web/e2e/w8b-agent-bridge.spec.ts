import { expect, test, type Page } from "@playwright/test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SPEC_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SPEC_DIR, "..", "..");
const VERIF_DIR = path.join(REPO_ROOT, "verification", "web-w8-b");
const PYTHON_BIN =
  process.platform === "win32"
    ? path.join(REPO_ROOT, ".venv", "Scripts", "python.exe")
    : path.join(REPO_ROOT, ".venv", "bin", "python");

interface HttpCallLog {
  step: string;
  method: string;
  path: string;
  status: number;
  ok: boolean | null;
  code: string | null;
}

const CALL_LOG: HttpCallLog[] = [];

function runSecondProcessAgent(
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
    throw new Error(`Second-process Python failed (exit=${proc.status}): ${proc.stderr || proc.stdout}`);
  }
  const parsed = JSON.parse(proc.stdout.trim()) as Record<string, unknown>;
  if (Array.isArray(parsed.log)) {
    for (const entry of parsed.log) {
      CALL_LOG.push(entry as HttpCallLog);
    }
  }
  return parsed;
}

async function seedNoteAndCopyToClipboard(page: Page): Promise<void> {
  await page.getByTestId("new-score-btn").click();
  await page.getByTestId("palette-toggle-btn").click();
  await page.getByTestId("palette-pitch-72").click();
  await page.getByTestId("insert-palette-pitch-btn").click();
  await page.getByTestId("palette-toggle-btn").click();
  await expect(page.locator("[data-testid^='roll-note-']")).toHaveCount(1);
  // Copy selected C5 into manual clipboard so we can verify AI never clobbers it
  await page.getByTestId("copy-btn").click();
  await expect(page.getByTestId("editor-notice")).toContainText("已复制 1 个音符");
}

test("W8B: loopback auth, second-process batch edits, idempotency, busy/conflict/undo pause, and isolation", async ({
  page,
  browser,
}, testInfo) => {
  fs.mkdirSync(VERIF_DIR, { recursive: true });
  await page.setViewportSize({ width: 1360, height: 840 });
  const baseUrl = String(testInfo.project.use.baseURL || "http://127.0.0.1:41736").replace(/\/$/, "");

  await page.goto("/");
  await expect(page.getByTestId("agent-collab-status-badge")).toHaveText("未开启");

  // 1) Unpaired second-process tool call rejected with 401
  const preOpen = runSecondProcessAgent(baseUrl, [
    "s1, b1 = call('POST', '/api/v1/agent/tools/get_context', {})",
    "s2, b2 = call('POST', '/api/v1/agent/window/open', {'window_id': 'fake'}, headers={'Origin': 'https://evil.example'})",
    "print(json.dumps({'pre': [s1, b1], 'evil_origin': [s2, b2], 'log': [{'step': 'unpaired', 'method': 'POST', 'path': '/api/v1/agent/tools/get_context', 'status': s1, 'ok': b1.get('ok'), 'code': b1.get('error', {}).get('code')}, {'step': 'evil_origin', 'method': 'POST', 'path': '/api/v1/agent/window/open', 'status': s2, 'ok': b2.get('ok'), 'code': b2.get('error', {}).get('code')}]}))",
  ]);
  expect((preOpen.pre as [number, Record<string, unknown>])[0]).toBe(401);
  expect((preOpen.evil_origin as [number, Record<string, unknown>])[0]).toBe(403);

  // Seed 1 note & populate clipboard on Window 1
  await seedNoteAndCopyToClipboard(page);

  // Enable pairing on Window 1
  await page.getByTestId("agent-collab-enable-btn").click();
  await expect(page.getByTestId("agent-collab-status-badge")).toHaveText("等待配对");
  const pairCode = (await page.getByTestId("agent-pair-code").textContent())?.trim() || "";
  expect(pairCode.length).toBeGreaterThanOrEqual(8);

  // 2) Second browser window cannot hijack active server pairing slot
  const context2 = await browser.newContext();
  const page2 = await context2.newPage();
  await page2.goto("/");
  await page2.getByTestId("new-score-btn").click();
  await page2.getByTestId("agent-collab-enable-btn").click();
  await expect(page2.getByTestId("global-error")).toContainText("WINDOW_ALREADY_ACTIVE");
  await expect(page2.getByTestId("agent-collab-status-badge")).toHaveText("未开启");
  await context2.close();

  // 3) Real second process: bad pair code -> real pair code -> reuse pair code rejected -> inspect -> batch edits -> idempotent retry
  const connectedStep = runSecondProcessAgent(
    baseUrl,
    [
      "log = []",
      "s_bad, b_bad = call('POST', '/api/v1/agent/connect', {'pair_code': 'BAD-00000'})",
      "log.append({'step': 'bad_pair', 'method': 'POST', 'path': '/api/v1/agent/connect', 'status': s_bad, 'ok': b_bad.get('ok'), 'code': b_bad.get('error', {}).get('code')})",
      "s_ok, b_ok = call('POST', '/api/v1/agent/connect', {'pair_code': os.environ['PAIR_CODE']})",
      "log.append({'step': 'connect', 'method': 'POST', 'path': '/api/v1/agent/connect', 'status': s_ok, 'ok': b_ok.get('ok'), 'code': None})",
      "tok = b_ok['data']['agent_token']",
      "hdr = {'Authorization': f'Bearer {tok}'}",
      "s_reuse, b_reuse = call('POST', '/api/v1/agent/connect', {'pair_code': os.environ['PAIR_CODE']})",
      "log.append({'step': 'reuse_pair', 'method': 'POST', 'path': '/api/v1/agent/connect', 'status': s_reuse, 'ok': b_reuse.get('ok'), 'code': b_reuse.get('error', {}).get('code')})",
      "s_src, b_src = call('POST', '/api/v1/agent/tools/inspect_score', {'target': 'source', 'from_measure': 1, 'to_measure': 1}, headers=hdr)",
      "log.append({'step': 'inspect_source_denied', 'method': 'POST', 'path': '/api/v1/agent/tools/inspect_score', 'status': s_src, 'ok': b_src.get('ok'), 'code': b_src.get('error', {}).get('code')})",
      "s_ctx, b_ctx = call('POST', '/api/v1/agent/tools/get_context', {}, headers=hdr)",
      "log.append({'step': 'get_context', 'method': 'POST', 'path': '/api/v1/agent/tools/get_context', 'status': s_ctx, 'ok': b_ctx.get('ok'), 'code': None})",
      "rev0 = b_ctx['data']['revision']",
      "s_ins, b_ins = call('POST', '/api/v1/agent/tools/inspect_score', {'target': 'working', 'from_measure': 1, 'to_measure': 1}, headers=hdr)",
      "log.append({'step': 'inspect_working', 'method': 'POST', 'path': '/api/v1/agent/tools/inspect_score', 'status': s_ins, 'ok': b_ins.get('ok'), 'code': None})",
      "note0_id = b_ins['data']['notes'][0]['id']",
      "batch = {",
      "  'request_id': 'w8b-req-1',",
      "  'expected_revision': rev0,",
      "  'reason': '新增第2小节旋律与伴奏',",
      "  'operations': [",
      "    {'op': 'append_measures', 'count': 1},",
      "    {'op': 'add_note', 'midi': 76, 'onset_q': '4', 'duration_q': '3/4', 'velocity': 88, 'track_id': 'melody'},",
      "    {'op': 'add_note', 'midi': 67, 'onset_q': '6', 'duration_q': '1', 'velocity': 72, 'track_id': 'accompaniment'},",
      "    {'op': 'assign_track', 'note_id': note0_id, 'track_id': 'accompaniment'}",
      "  ]",
      "}",
      "s_b1, b_b1 = call('POST', '/api/v1/agent/tools/apply_batch', batch, headers=hdr)",
      "log.append({'step': 'apply_batch_1', 'method': 'POST', 'path': '/api/v1/agent/tools/apply_batch', 'status': s_b1, 'ok': b_b1.get('ok'), 'code': b_b1.get('error', {}).get('code')})",
      "s_retry, b_retry = call('POST', '/api/v1/agent/tools/apply_batch', batch, headers=hdr)",
      "log.append({'step': 'retry_same_request_id', 'method': 'POST', 'path': '/api/v1/agent/tools/apply_batch', 'status': s_retry, 'ok': b_retry.get('ok'), 'code': None})",
      "conflict_batch = dict(batch, reason='篡改内容')",
      "s_conf, b_conf = call('POST', '/api/v1/agent/tools/apply_batch', conflict_batch, headers=hdr)",
      "log.append({'step': 'conflict_request_id', 'method': 'POST', 'path': '/api/v1/agent/tools/apply_batch', 'status': s_conf, 'ok': b_conf.get('ok'), 'code': b_conf.get('error', {}).get('code')})",
      "print(json.dumps({'agent_token': tok, 's_bad': s_bad, 's_reuse': s_reuse, 'b_src': b_src, 'rev0': rev0, 'b_b1': b_b1, 'b_retry': b_retry, 's_conf': s_conf, 'b_conf': b_conf, 'log': log}))",
    ],
    { PAIR_CODE: pairCode }
  );

  expect(connectedStep.s_bad).toBe(401);
  expect(connectedStep.s_reuse).toBe(401);
  expect((connectedStep.b_src as Record<string, Record<string, unknown>>).error.code).toBe("SOURCE_READ_NOT_ALLOWED");
  expect(connectedStep.s_conf).toBe(409);
  expect((connectedStep.b_conf as Record<string, Record<string, unknown>>).error.code).toBe("REQUEST_ID_CONFLICT");

  const b1 = connectedStep.b_b1 as { ok: boolean; data: { revision: string; created_note_ids: string[] } };
  expect(b1.ok).toBe(true);
  expect(b1.data.created_note_ids).toHaveLength(2);
  // Idempotent retry returned exact identical result with ZERO duplicate commits
  expect(connectedStep.b_retry).toEqual(connectedStep.b_b1);

  const agentToken = String(connectedStep.agent_token);
  let rev1 = b1.data.revision;

  await expect(page.getByTestId("agent-collab-status-badge")).toHaveText("已连接");
  await expect(page.locator("[data-testid^='roll-note-']")).toHaveCount(3);
  await expect(page.getByTestId("track-count-melody")).toHaveText("1");
  await expect(page.getByTestId("track-count-accompaniment")).toHaveText("2");
  await expect(page.getByTestId("agent-activity-item").first()).toContainText("新增第2小节旋律与伴奏");

  // Click locate button and capture live collab screenshot
  await page.getByTestId("agent-activity-locate-btn").first().click();
  await page.screenshot({ path: path.join(VERIF_DIR, "w8b-live-collab.png"), fullPage: false });

  // 4) User active drag guard: while pointer is down on track volume slider -> apply_batch returns EDITOR_BUSY
  const volSlider = page.getByTestId("track-volume-melody");
  const volBox = (await volSlider.boundingBox())!;
  await page.mouse.move(volBox.x + volBox.width - 10, volBox.y + volBox.height / 2);
  await page.mouse.down();
  const busyStep = runSecondProcessAgent(
    baseUrl,
    [
      "hdr = {'Authorization': f'Bearer {os.environ[\"AGENT_TOKEN\"]}'}",
      "s, b = call('POST', '/api/v1/agent/tools/apply_batch', {'request_id': 'w8b-busy-1', 'expected_revision': os.environ['REV'], 'reason': '打断拖动测试', 'operations': [{'op': 'append_measures', 'count': 1}]}, headers=hdr)",
      "print(json.dumps({'b': b, 'log': [{'step': 'editor_busy_during_drag', 'method': 'POST', 'path': '/api/v1/agent/tools/apply_batch', 'status': s, 'ok': b.get('ok'), 'code': b.get('error', {}).get('code')}]}))",
    ],
    { AGENT_TOKEN: agentToken, REV: rev1 }
  );
  await page.mouse.up();
  expect((busyStep.b as Record<string, Record<string, unknown>>).error.code).toBe("EDITOR_BUSY");
  await expect(page.locator("[data-testid^='roll-note-']")).toHaveCount(3);

  // 5) Manual user edit before agent write -> stale rev1 returns REVISION_CONFLICT
  await page.getByTestId("palette-toggle-btn").click();
  await page.getByTestId("palette-pitch-79").click();
  await page.getByTestId("insert-palette-pitch-btn").click();
  await page.getByTestId("palette-toggle-btn").click();
  await expect(page.locator("[data-testid^='roll-note-']")).toHaveCount(4);

  const staleStep = runSecondProcessAgent(
    baseUrl,
    [
      "hdr = {'Authorization': f'Bearer {os.environ[\"AGENT_TOKEN\"]}'}",
      "s, b = call('POST', '/api/v1/agent/tools/apply_batch', {'request_id': 'w8b-stale-1', 'expected_revision': os.environ['REV'], 'reason': '旧版本抢写', 'operations': [{'op': 'append_measures', 'count': 1}]}, headers=hdr)",
      "print(json.dumps({'b': b, 'log': [{'step': 'revision_conflict_after_manual_edit', 'method': 'POST', 'path': '/api/v1/agent/tools/apply_batch', 'status': s, 'ok': b.get('ok'), 'code': b.get('error', {}).get('code')}]}))",
    ],
    { AGENT_TOKEN: agentToken, REV: rev1 }
  );
  expect((staleStep.b as Record<string, Record<string, unknown>>).error.code).toBe("REVISION_CONFLICT");

  // 6) Keyboard Ctrl+Z on piano roll undoes G5 AND pauses AI automatically; paused write fails; Redo works; manual Resume advances auth epoch
  await page.getByTestId("piano-roll-stage").focus();
  await page.keyboard.press("Control+z");
  await expect(page.locator("[data-testid^='roll-note-']")).toHaveCount(3);
  await expect(page.getByTestId("agent-collab-status-badge")).toHaveText("已暂停");
  await page.screenshot({ path: path.join(VERIF_DIR, "w8b-undo-paused.png"), fullPage: false });

  const pausedStep = runSecondProcessAgent(
    baseUrl,
    [
      "hdr = {'Authorization': f'Bearer {os.environ[\"AGENT_TOKEN\"]}'}",
      "s_c, b_c = call('POST', '/api/v1/agent/tools/get_context', {}, headers=hdr)",
      "cur_rev = b_c['data']['revision']",
      "s_p, b_p = call('POST', '/api/v1/agent/tools/apply_batch', {'request_id': 'w8b-paused-1', 'expected_revision': cur_rev, 'reason': '暂停期间写入', 'operations': [{'op': 'add_note', 'midi': 81, 'onset_q': '5', 'duration_q': '1'}]}, headers=hdr)",
      "print(json.dumps({'paused_ctx': b_c['data']['paused'], 'b_p': b_p, 'pre_resume_rev': cur_rev, 'log': [{'step': 'write_while_paused', 'method': 'POST', 'path': '/api/v1/agent/tools/apply_batch', 'status': s_p, 'ok': b_p.get('ok'), 'code': b_p.get('error', {}).get('code')}]}))",
    ],
    { AGENT_TOKEN: agentToken }
  );
  expect(pausedStep.paused_ctx).toBe(true);
  expect((pausedStep.b_p as Record<string, Record<string, unknown>>).error.code).toBe("COLLAB_PAUSED");

  // Redo still works while AI remains paused; user must actively click Resume
  await page.getByTestId("redo-btn").click();
  await expect(page.locator("[data-testid^='roll-note-']")).toHaveCount(4);
  await expect(page.getByTestId("agent-collab-status-badge")).toHaveText("已暂停");

  // Clipboard from before AI edits is still preserved cleanly!
  await page.getByTestId("paste-btn").click();
  await expect(page.locator("[data-testid^='roll-note-']")).toHaveCount(5);

  // Resume, verify old pre-resume rev rejected, re-read get_context + validate passes
  await page.getByTestId("agent-collab-resume-btn").click();
  await expect(page.getByTestId("agent-collab-status-badge")).toHaveText("已连接");

  const validateStep = runSecondProcessAgent(
    baseUrl,
    [
      "hdr = {'Authorization': f'Bearer {os.environ[\"AGENT_TOKEN\"]}'}",
      "s_old, b_old = call('POST', '/api/v1/agent/tools/apply_batch', {'request_id': 'w8b-preresume', 'expected_revision': os.environ['OLD_REV'], 'reason': '跨代旧令牌', 'operations': [{'op': 'append_measures', 'count': 1}]}, headers=hdr)",
      "s_c, b_c = call('POST', '/api/v1/agent/tools/get_context', {}, headers=hdr)",
      "new_rev = b_c['data']['revision']",
      "s_v, b_v = call('POST', '/api/v1/agent/tools/validate', {'expected_revision': new_rev}, headers=hdr)",
      "print(json.dumps({'b_old': b_old, 'b_v': b_v, 'log': [{'step': 'stale_pre_resume_token', 'method': 'POST', 'path': '/api/v1/agent/tools/apply_batch', 'status': s_old, 'ok': b_old.get('ok'), 'code': b_old.get('error', {}).get('code')}, {'step': 'validate_current', 'method': 'POST', 'path': '/api/v1/agent/tools/validate', 'status': s_v, 'ok': b_v.get('ok'), 'code': None}]}))",
    ],
    { AGENT_TOKEN: agentToken, OLD_REV: String(pausedStep.pre_resume_rev) }
  );
  expect((validateStep.b_old as Record<string, Record<string, unknown>>).error.code).toBe("REVISION_CONFLICT");
  expect((validateStep.b_v as { ok: boolean }).ok).toBe(true);

  // 7) Switching view/slot (e.g., to source tab after importing) or page reload invalidates agent_token cleanly
  await page.reload();
  await expect(page.getByTestId("agent-collab-status-badge")).toHaveText("未开启");
  const afterReload = runSecondProcessAgent(
    baseUrl,
    [
      "hdr = {'Authorization': f'Bearer {os.environ[\"AGENT_TOKEN\"]}'}",
      "s, b = call('POST', '/api/v1/agent/tools/get_context', {}, headers=hdr)",
      "print(json.dumps({'s': s, 'b': b, 'log': [{'step': 'after_page_reload', 'method': 'POST', 'path': '/api/v1/agent/tools/get_context', 'status': s, 'ok': b.get('ok'), 'code': b.get('error', {}).get('code')}]}))",
    ],
    { AGENT_TOKEN: agentToken }
  );
  expect(afterReload.s).toBe(401);

  // Import minimal score -> switch from sparse/source tabs verifies view-switch session termination + playback EDITOR_BUSY
  const sampleXml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>4</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <direction placement="above"><sound tempo="120"/></direction>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>E</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>G</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
    </measure>
  </part>
</score-partwise>`;
  await page.getByTestId("score-file-input").setInputFiles({
    name: "w8b-switch.musicxml",
    mimeType: "application/xml",
    buffer: Buffer.from(sampleXml, "utf-8"),
  });
  const discardBtn = page.getByTestId("unsaved-discard-btn");
  if (await discardBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
    await discardBtn.click();
  }
  await expect(page.getByTestId("view-tab-source")).toBeVisible();
  await page.getByTestId("arrange-sparse-btn").click();
  await expect(page.getByTestId("view-tab-sparse")).toHaveAttribute("aria-selected", "true");

  await page.getByTestId("agent-collab-enable-btn").click();
  const pairCode2 = (await page.getByTestId("agent-pair-code").textContent())?.trim() || "";
  const conn2 = runSecondProcessAgent(
    baseUrl,
    [
      "s, b = call('POST', '/api/v1/agent/connect', {'pair_code': os.environ['PAIR_CODE']})",
      "tok = b['data']['agent_token']",
      "hdr = {'Authorization': f'Bearer {tok}'}",
      "_, ctx = call('POST', '/api/v1/agent/tools/get_context', {}, headers=hdr)",
      "print(json.dumps({'tok': tok, 'rev': ctx['data']['revision'], 'log': [{'step': 'connect_sparse', 'method': 'POST', 'path': '/api/v1/agent/connect', 'status': s, 'ok': b.get('ok'), 'code': None}]}))",
    ],
    { PAIR_CODE: pairCode2 }
  );
  await expect(page.getByTestId("agent-collab-status-badge")).toHaveText("已连接");

  // While audition is playing, AI writes must return EDITOR_BUSY without interrupting audio
  await page.getByTestId("play-pause-btn").click();
  const playBusy = runSecondProcessAgent(
    baseUrl,
    [
      "hdr = {'Authorization': f'Bearer {os.environ[\"AGENT_TOKEN\"]}'}",
      "s, b = call('POST', '/api/v1/agent/tools/apply_batch', {'request_id': 'w8b-play-busy', 'expected_revision': os.environ['REV'], 'reason': '试听打断校验', 'operations': [{'op': 'append_measures', 'count': 1}]}, headers=hdr)",
      "print(json.dumps({'b': b, 'log': [{'step': 'editor_busy_during_playback', 'method': 'POST', 'path': '/api/v1/agent/tools/apply_batch', 'status': s, 'ok': b.get('ok'), 'code': b.get('error', {}).get('code')}]}))",
    ],
    { AGENT_TOKEN: String(conn2.tok), REV: String(conn2.rev) }
  );
  expect((playBusy.b as Record<string, Record<string, unknown>>).error.code).toBe("EDITOR_BUSY");
  await page.getByTestId("stop-btn").click();

  // Switching slot (sparse -> flowing) terminates active AI session and invalidates agent_token
  await page.getByTestId("view-tab-flowing").click();
  await expect(page.getByTestId("agent-collab-status-badge")).toHaveText("未开启");
  const afterSwitch = runSecondProcessAgent(
    baseUrl,
    [
      "hdr = {'Authorization': f'Bearer {os.environ[\"AGENT_TOKEN\"]}'}",
      "s, b = call('POST', '/api/v1/agent/tools/get_context', {}, headers=hdr)",
      "print(json.dumps({'s': s, 'b': b, 'log': [{'step': 'after_view_switch', 'method': 'POST', 'path': '/api/v1/agent/tools/get_context', 'status': s, 'ok': b.get('ok'), 'code': b.get('error', {}).get('code')}]}))",
    ],
    { AGENT_TOKEN: String(conn2.tok) }
  );
  expect(afterSwitch.s).toBe(401);

  fs.writeFileSync(path.join(VERIF_DIR, "w8b-backend-calls.json"), JSON.stringify(CALL_LOG, null, 2) + "\n", "utf-8");
});
