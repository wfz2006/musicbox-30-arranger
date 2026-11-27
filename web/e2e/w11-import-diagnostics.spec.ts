import { expect, test } from "@playwright/test";

const attributes = "<attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>";
const tone = "<note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration></note>";
const grace = "<note><grace/><pitch><step>D</step><octave>5</octave></pitch></note>";
const forward = '<barline location="left"><repeat direction="forward"/></barline>';
const backward = '<barline location="right"><repeat direction="backward"/></barline>';

function fixture(measures: string[]) {
  const body = measures.map((content, i) => `<measure number="${i + 1}">${content}</measure>`).join("");
  return {
    name: "w11-import.musicxml", mimeType: "application/xml",
    buffer: Buffer.from(`<score-partwise version="4.0"><part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list><part id="P1">${body}</part></score-partwise>`),
  };
}

test("all blocked bars are visible and only the chosen interpretation is applied", async ({page}, testInfo) => {
  await page.goto("/");
  await page.getByTestId("score-file-input").setInputFiles(fixture([
    attributes + '<sound tempo="120"/>' + grace + tone, grace + tone + backward,
  ]));
  const diagnostics = page.getByTestId("import-diagnostics");
  await expect(diagnostics.locator("li")).toHaveCount(3);
  await expect(diagnostics).toContainText("原谱第 1 小节");
  await expect(diagnostics).toContainText("原谱第 2 小节");
  await page.screenshot({path: testInfo.outputPath("blocked-bars.png")});
  const retry = diagnostics.getByRole("button", {name: "按所选处理重新导入"});
  await expect(retry).toBeDisabled();
  await diagnostics.getByLabel("略过装饰小音符，保留其余音符的拍位").check();
  await retry.click();
  await expect(diagnostics.locator("li")).toHaveCount(1);
  await diagnostics.getByLabel("按纸面小节顺序演奏一次，略过跳转与反复").check();
  await retry.click();
  await expect(diagnostics).toBeHidden();
  await expect(page.getByTestId("source-status")).toContainText("源谱音符: 2");
});

test("written and playback measures appear in the unfolded repeat map", async ({page}, testInfo) => {
  await page.goto("/");
  await page.getByTestId("score-file-input").setInputFiles(fixture([
    attributes + '<sound tempo="120"/>' + tone, forward + tone, tone + backward, tone,
  ]));
  const mapping = page.getByTestId("repeat-source-map");
  await mapping.locator("summary").click();
  await expect(mapping).toContainText("播放 1–3 · 原谱 1–3");
  await expect(mapping).toContainText("播放 4–6 · 原谱 2–4");
  await page.screenshot({path: testInfo.outputPath("expanded-repeat.png")});
});
