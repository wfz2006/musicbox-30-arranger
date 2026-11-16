import { expect, test } from "@playwright/test";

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
