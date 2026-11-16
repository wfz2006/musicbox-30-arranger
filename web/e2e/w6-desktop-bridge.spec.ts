import { expect, test } from "@playwright/test";
import fs from "node:fs";

test("W6 desktop bridge: cancel or error on native save/export preserves dirty state and blocks false pass/navigation", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const queue: Array<{ status: "saved" | "cancelled" | "error"; filename?: string; error?: string }> = [];
    const calls: Array<{ kind: string; suggestedFilename: string; size: number }> = [];
    const reportedStates: Array<{ pending: boolean; failed: boolean; error?: string }> = [];
    (window as unknown as Record<string, unknown>).__mockSaveQueue = queue;
    (window as unknown as Record<string, unknown>).__mockSaveCalls = calls;
    (window as unknown as Record<string, unknown>).__mockDraftReports = reportedStates;
    (window as unknown as Record<string, unknown>).pywebview = {
      api: {
        save_workbench_file: async (
          kind: string,
          suggestedFilename: string,
          contentBase64: string
        ) => {
          calls.push({
            kind,
            suggestedFilename,
            size: contentBase64.length,
          });
          const next = queue.shift();
          return next ?? { status: "cancelled" };
        },
        report_draft_state: async (pending: boolean, failed: boolean, error?: string) => {
          reportedStates.push({ pending: Boolean(pending), failed: Boolean(failed), error });
          return { accepted: true };
        },
      },
    };
  });

  await page.goto("/");
  await page.getByTestId("new-score-btn").click();
  await page.getByTestId("palette-toggle-btn").click();
  await page.getByTestId("insert-palette-pitch-btn").click();

  await expect(page.locator('[data-testid^="roll-note-"]')).toHaveCount(1);
  await expect(page.getByTestId("project-title-pill")).toContainText("*");
  await expect(page.getByTestId("midi-readback-status")).toHaveAttribute("data-status", "idle");

  // IDB autosave transitions report_draft_state from pending=true to pending=false cleanly
  await expect
    .poll(async () => {
      return await page.evaluate(
        () => (window as unknown as { __mockDraftReports: Array<{ pending: boolean; failed: boolean }> }).__mockDraftReports
      );
    })
    .toEqual(
      expect.arrayContaining([
        expect.objectContaining({ pending: true, failed: false }),
        expect.objectContaining({ pending: false, failed: false }),
      ])
    );

  // 1) Save Project -> Native Cancel: dirty * must stay!
  await page.evaluate(() => {
    (window as unknown as { __mockSaveQueue: unknown[] }).__mockSaveQueue.push({
      status: "cancelled",
    });
  });
  await page.getByTestId("save-project-btn").click();
  await expect(page.getByTestId("editor-notice")).toContainText("已取消保存工程文件");
  await expect(page.getByTestId("project-title-pill")).toContainText("*");

  // 2) Pending Unsaved New Score -> Save -> Native Cancel: must stay on current project with 1 note!
  await page.evaluate(() => {
    (window as unknown as { __mockSaveQueue: unknown[] }).__mockSaveQueue.push({
      status: "cancelled",
    });
  });
  await page.getByTestId("new-score-btn").click();
  await expect(page.getByTestId("unsaved-prompt-modal")).toBeVisible();
  await page.getByTestId("unsaved-save-btn").click();
  // Cancelling native save keeps unsaved modal open (does not execute blank new score)
  await expect(page.getByTestId("unsaved-prompt-modal")).toBeVisible();
  await expect(page.getByTestId("editor-notice")).toContainText("已取消保存工程文件");
  await page.getByTestId("unsaved-cancel-btn").click();
  await expect(page.getByTestId("unsaved-prompt-modal")).toBeHidden();
  await expect(page.locator('[data-testid^="roll-note-"]')).toHaveCount(1);
  await expect(page.getByTestId("project-title-pill")).toContainText("*");

  // 3) Save Project -> Native Error: must show global error and keep dirty *
  await page.evaluate(() => {
    (window as unknown as { __mockSaveQueue: unknown[] }).__mockSaveQueue.push({
      status: "error",
      error: "磁盘写入被拒绝",
    });
  });
  await page.getByTestId("save-project-btn").click();
  await expect(page.getByTestId("global-error")).toContainText("磁盘写入被拒绝");
  await expect(page.getByTestId("project-title-pill")).toContainText("*");

  // 4) Export MIDI -> Native Cancel: must NOT mark midi-readback-status as pass
  await page.evaluate(() => {
    (window as unknown as { __mockSaveQueue: unknown[] }).__mockSaveQueue.push({
      status: "cancelled",
    });
  });
  await page.getByTestId("export-menu-btn").click();
  await page.getByTestId("export-midi-btn").click();
  await expect(page.getByTestId("editor-notice")).toContainText("已取消导出 MIDI");
  await expect(page.getByTestId("midi-readback-status")).toHaveAttribute("data-status", "idle");

  // 5) Export MIDI -> Native OK: now marks pass
  await page.evaluate(() => {
    (window as unknown as { __mockSaveQueue: unknown[] }).__mockSaveQueue.push({
      status: "saved",
      filename: "out.mid",
    });
  });
  await page.getByTestId("export-menu-btn").click();
  await page.getByTestId("export-midi-btn").click();
  await expect(page.getByTestId("midi-readback-status")).toHaveAttribute("data-status", "pass");
  await expect(page.getByTestId("editor-notice")).toContainText("已导出 out.mid");

  // 6) Export MusicXML -> Native Cancel: stays idle
  await page.evaluate(() => {
    (window as unknown as { __mockSaveQueue: unknown[] }).__mockSaveQueue.push({
      status: "cancelled",
    });
  });
  await page.getByTestId("export-menu-btn").click();
  await page.getByTestId("export-musicxml-btn").click();
  await expect(page.getByTestId("editor-notice")).toContainText("已取消导出 MusicXML");
  await expect(page.getByTestId("musicxml-readback-status")).toHaveAttribute("data-status", "idle");

  // 7) Save Project -> Native OK: clears dirty * and then New Score -> Unsaved Save advances after OK
  await page.evaluate(() => {
    (window as unknown as { __mockSaveQueue: unknown[] }).__mockSaveQueue.push({
      status: "saved",
      filename: "proj.musicbox.json",
    });
  });
  await page.getByTestId("save-project-btn").click();
  await expect(page.getByTestId("project-title-pill")).not.toContainText("*");
  await expect(page.getByTestId("editor-notice")).toContainText("已保存工程文件 proj.musicbox.json");

  // Make one more edit, trigger New Score -> Save -> OK, confirm it creates new blank 0-note score
  await page.getByTestId("palette-toggle-btn").click();
  await page.getByTestId("palette-pitch-74").click();
  await page.getByTestId("insert-palette-pitch-btn").click();
  await expect(page.locator('[data-testid^="roll-note-"]')).toHaveCount(2);
  await page.evaluate(() => {
    (window as unknown as { __mockSaveQueue: unknown[] }).__mockSaveQueue.push({
      status: "saved",
      filename: "proj2.musicbox.json",
    });
  });
  await page.getByTestId("new-score-btn").click();
  await page.getByTestId("unsaved-save-btn").click();
  await expect(page.locator('[data-testid^="roll-note-"]')).toHaveCount(0);

  const calls = await page.evaluate(
    () =>
      (window as unknown as { __mockSaveCalls: Array<{ kind: string; size: number }> })
        .__mockSaveCalls
  );
  expect(calls.length).toBe(8);
  expect(calls.every((c) => c.size > 0)).toBe(true);
});

async function readRecentIdbPitch(page: import("@playwright/test").Page): Promise<number | null> {
  return await page.evaluate(
    () =>
      new Promise<number | null>((resolve, reject) => {
        const request = indexedDB.open("musicbox_workbench_v1");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains("projects")) {
            db.close();
            resolve(null);
            return;
          }
          const item = db
            .transaction("projects", "readonly")
            .objectStore("projects")
            .get("recent_project");
          item.onerror = () => {
            db.close();
            reject(item.error);
          };
          item.onsuccess = () => {
            db.close();
            resolve(item.result?.active_revision?.score?.events?.[0]?.midi ?? null);
          };
        };
      })
  );
}

test("W6-R1: slow save completion preserves newer edit, keeps dirty mark, and blocks cancelled UnsavedPrompt / DraftConflict backup", async ({
  page,
}, testInfo) => {
  await page.addInitScript(() => {
    const heldSaves: Array<{
      kind: string;
      project: { active_revision?: { score?: { events?: Array<{ midi?: number }> } } };
      resolve: (outcome: { status: "saved" | "cancelled" | "error"; filename?: string; error?: string }) => void;
    }> = [];
    (window as unknown as Record<string, unknown>).__heldW6Saves = heldSaves;
    (window as unknown as Record<string, unknown>).pywebview = {
      api: {
        report_draft_state: async () => ({ accepted: true }),
        save_workbench_file: async (
          kind: string,
          _suggestedFilename: string,
          contentBase64: string
        ) => {
          const rawBytes = Uint8Array.from(atob(contentBase64), (c) => c.charCodeAt(0));
          const project = JSON.parse(new TextDecoder().decode(rawBytes));
          return await new Promise((resolve) => {
            heldSaves.push({ kind, project, resolve });
          });
        },
      },
    };
  });

  // 1) Slow save on MIDI 72 -> edit to MIDI 74 -> wait IDB=74 -> resolve old save -> IDB & reload stay 74 + dirty *
  await page.goto("/");
  await page.getByTestId("new-score-btn").click();
  await page.getByTestId("palette-toggle-btn").click();
  await page.getByTestId("insert-palette-pitch-btn").click();

  const note = page.getByTestId("roll-note-usr_00001");
  await expect(note).toHaveAttribute("data-pitch", "72");
  await expect.poll(() => readRecentIdbPitch(page)).toBe(72);

  await page.getByTestId("save-project-btn").click();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __heldW6Saves: unknown[] }).__heldW6Saves.length))
    .toBe(1);
  const firstPitch = await page.evaluate(
    () =>
      (
        window as unknown as {
          __heldW6Saves: Array<{
            project: { active_revision?: { score?: { events?: Array<{ midi?: number }> } } };
          }>;
        }
      ).__heldW6Saves[0].project.active_revision?.score?.events?.[0]?.midi
  );
  expect(firstPitch).toBe(72);

  await note.click();
  await page.getByTestId("selected-pitch-select").selectOption("74");
  await expect(note).toHaveAttribute("data-pitch", "74");
  await expect.poll(() => readRecentIdbPitch(page)).toBe(74);

  // Release delayed old save -> must keep dirty * and keep IDB at 74
  await page.evaluate(() => {
    (
      window as unknown as {
        __heldW6Saves: Array<{ resolve: (r: unknown) => void }>;
      }
    ).__heldW6Saves[0].resolve({ status: "saved", filename: "old-revision.musicbox.json" });
  });
  await expect(page.getByTestId("editor-notice")).toContainText("old-revision.musicbox.json");
  await expect(page.getByTestId("project-title-pill")).toContainText("*");
  await expect(note).toHaveAttribute("data-pitch", "74");
  await expect.poll(() => readRecentIdbPitch(page)).toBe(74);

  await page.reload();
  await expect(page.getByTestId("roll-note-usr_00001")).toHaveAttribute("data-pitch", "74");

  // 2) Cancel UnsavedPromptModal while save is pending -> late completion must NOT wipe edits to blank new score!
  await page.getByTestId("roll-note-usr_00001").click();
  await page.getByTestId("selected-pitch-select").selectOption("76");
  await expect(page.getByTestId("roll-note-usr_00001")).toHaveAttribute("data-pitch", "76");
  await page.getByTestId("new-score-btn").click();
  await expect(page.getByTestId("unsaved-prompt-modal")).toBeVisible();
  await page.getByTestId("unsaved-save-btn").click();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __heldW6Saves: unknown[] }).__heldW6Saves.length))
    .toBe(1);
  // Cancel modal while native save is still pending
  await page.getByTestId("unsaved-cancel-btn").click();
  await expect(page.getByTestId("unsaved-prompt-modal")).toBeHidden();
  await page.evaluate(() => {
    (
      window as unknown as {
        __heldW6Saves: Array<{ resolve: (r: unknown) => void }>;
      }
    ).__heldW6Saves[0].resolve({ status: "saved", filename: "cancelled-continue.musicbox.json" });
  });
  await page.waitForTimeout(150);
  await expect(page.locator('[data-testid^="roll-note-"]')).toHaveCount(1);
  await expect(page.getByTestId("roll-note-usr_00001")).toHaveAttribute("data-pitch", "76");

  // 3) Cancel & reopen DraftConflictModal while backup save is pending -> stale backup must NOT mark backupSaved!
  const xml40Path = testInfo.outputPath("infeasible_40.musicxml");
  fs.writeFileSync(
    xml40Path,
    `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>2</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <direction placement="above"><sound tempo="40"/></direction>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>
      <note><rest/><duration>6</duration><voice>1</voice><type>half</type></note>
    </measure>
  </part>
</score-partwise>
`,
    "utf-8"
  );
  // Make sure unresolved held save array is clean before part 3
  await page.getByTestId("score-file-input").setInputFiles(xml40Path);
  await expect(page.getByTestId("arrange-sparse-btn")).toBeEnabled();
  await page.getByTestId("arrange-sparse-btn").click();
  await expect(page.getByTestId("arrange-infeasible-box")).toBeVisible();
  await page.getByTestId("copy-source-as-draft-btn").click();
  await expect(page.getByTestId("existing-draft-notice")).toBeVisible();

  await page.getByTestId("rebuild-draft-request-btn").click();
  await expect(page.getByTestId("draft-conflict-modal")).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { __heldW6Saves: unknown[] }).__heldW6Saves.length = 0;
  });
  await page.getByTestId("draft-conflict-save-btn").click();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __heldW6Saves: unknown[] }).__heldW6Saves.length))
    .toBe(1);

  // Cancel and reopen DraftConflictModal while save is pending
  await page.getByTestId("draft-conflict-cancel-btn").click();
  await expect(page.getByTestId("draft-conflict-modal")).toHaveCount(0);
  await page.getByTestId("rebuild-draft-request-btn").click();
  await expect(page.getByTestId("draft-conflict-modal")).toBeVisible();

  // Resolve delayed save -> new modal instance must NOT show stale backupSaved!
  await page.evaluate(() => {
    (
      window as unknown as {
        __heldW6Saves: Array<{ resolve: (r: unknown) => void }>;
      }
    ).__heldW6Saves[0].resolve({ status: "saved", filename: "stale-conflict-backup.musicbox.json" });
  });
  await page.waitForTimeout(150);
  await expect(page.getByTestId("draft-conflict-backup-saved")).toHaveCount(0);

  // Trigger a fresh save within the current DraftConflictModal -> SHOULD show backupSaved!
  await page.evaluate(() => {
    (window as unknown as { __heldW6Saves: unknown[] }).__heldW6Saves.length = 0;
  });
  await page.getByTestId("draft-conflict-save-btn").click();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __heldW6Saves: unknown[] }).__heldW6Saves.length))
    .toBe(1);
  await page.evaluate(() => {
    (
      window as unknown as {
        __heldW6Saves: Array<{ resolve: (r: unknown) => void }>;
      }
    ).__heldW6Saves[0].resolve({ status: "saved", filename: "fresh-conflict-backup.musicbox.json" });
  });
  await expect(page.getByTestId("draft-conflict-backup-saved")).toBeVisible();
});
