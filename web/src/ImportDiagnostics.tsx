import { useState } from "react";
import type { IssueWire } from "./score";

export function ImportDiagnostics({ issues, busy, retry }: {
  issues: IssueWire[];
  busy: boolean;
  retry: (choices: string[]) => void;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const options = new Map<string, string>();
  for (const issue of issues) {
    if (typeof issue.resolution === "string" && typeof issue.resolution_label === "string") {
      options.set(issue.resolution, issue.resolution_label);
    }
  }
  return (
    <section data-testid="import-diagnostics" aria-label="导入问题">
      <details open>
        <summary>查看全部 {issues.length} 处导入问题</summary>
        <ul style={{ maxHeight: "18vh", overflow: "auto" }} tabIndex={0}>
          {issues.map((issue, index) => {
            const measure = issue.measure ?? (typeof issue.measure_index === "number" ? issue.measure_index + 1 : null);
            return <li key={index}>
              {issue.part != null && <span>{String(issue.part)} · </span>}
              {measure != null && <strong>原谱第 {String(measure)} 小节 </strong>}
              {issue.offset != null && <span>（小节内 {String(issue.offset)}q）</span>}
              {issue.message}{issue.pitch && <span>（{issue.pitch}）</span>} <small>{issue.code}</small>
            </li>;
          })}
        </ul>
      </details>
      {options.size > 0 && <fieldset>
        <legend>本次导入的处理方式</legend>
        {[...options].map(([key, label]) => <label key={key} style={{display: "block"}}>
          <input type="checkbox" checked={selected.includes(key)} onChange={(event) => {
            const checked = event.currentTarget.checked;
            setSelected((previous) => checked ? [...previous, key] : previous.filter((value) => value !== key));
          }} /> {label}
        </label>)}
        <button type="button" className="btn btn-small" disabled={busy || selected.length === 0}
          onClick={() => retry(selected)}>按所选处理重新导入</button>
      </fieldset>}
      <small>也可以在原谱中修正列出的小节，再打开文件。</small>
    </section>
  );
}

export function RepeatSourceMap({ mapping }: { mapping: unknown }) {
  if (!Array.isArray(mapping) || !mapping.length) return null;
  const runs: { playStart: number; playEnd: number; first: string; last: string }[] = [];
  let previous = -2;
  for (const [index, entry] of mapping.entries()) {
    if (!entry || !Number.isInteger(entry.source_index) || entry.source_index < 0 || typeof entry.source_measure !== "string") return null;
    if (entry.source_index !== previous + 1) {
      runs.push({ playStart: index + 1, playEnd: index + 1, first: entry.source_measure, last: entry.source_measure });
    } else {
      const run = runs[runs.length - 1];
      run.playEnd = index + 1;
      run.last = entry.source_measure;
    }
    previous = entry.source_index;
  }
  return <details data-testid="repeat-source-map"><summary>反复展开 · 原谱小节对照</summary>
    {runs.map((run) => <div key={run.playStart}>播放 {run.playStart}–{run.playEnd} · 原谱 {run.first}–{run.last}</div>)}
  </details>;
}
