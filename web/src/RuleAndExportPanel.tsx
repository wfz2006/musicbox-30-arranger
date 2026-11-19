import React from "react";
import type { IssueWire, WorkbenchRevisionState } from "./score";

interface RuleAndExportPanelProps {
  targetRevision: WorkbenchRevisionState | null;
  liveHints: readonly IssueWire[];
  arrangeSelection: {
    transpose: number;
    timeScale: string;
    melodyPart: string;
  } | null;
  onJumpToIssue: (issue: IssueWire) => void;
}

export const RuleAndExportPanel: React.FC<RuleAndExportPanelProps> = ({
  targetRevision,
  liveHints,
  arrangeSelection,
  onJumpToIssue,
}) => {
  return (
    <>
      <section id="inspector-rules-section" className="panel-card">
        <div className="panel-card-head">
          <h2>机芯规则与定位</h2>
          {targetRevision && (
            <span className="muted-copy tabular-num">
              {targetRevision.score.event_count} 音 ·{" "}
              {targetRevision.score.tempos.map((t) => `${t.quarter_bpm} BPM`).join(", ")}
            </span>
          )}
        </div>

        {!targetRevision ? (
          <p className="muted-copy">新建、打开盒谱或生成简洁/流动版后显示校验结果。</p>
        ) : (
          <div className="meta-list">
            {arrangeSelection && (
              <div className="muted-copy">
                主旋律 {arrangeSelection.melodyPart || "auto"} · 移调 {arrangeSelection.transpose} 半音 · 时值倍率{" "}
                {arrangeSelection.timeScale}x
              </div>
            )}

            <div className="live-hints-block">
              <div className="live-hints-head">
                <strong>编辑提示（实时）</strong>
                <span className={`count-pill ${liveHints.length > 0 ? "count-pill--warn" : ""}`}>
                  {liveHints.length === 0 ? "无提醒" : `${liveHints.length} 项`}
                </span>
              </div>
              <div data-testid="live-hints-list" className="issues-list">
                {liveHints.length === 0 ? (
                  <div className="muted-copy">当前全谱音高、同音间隔 ≥1q 与速度均无实时提醒（非正式导出通过）。</div>
                ) : (
                  liveHints.map((hint, idx) => (
                    <button
                      type="button"
                      key={`live-${hint.code}-${idx}`}
                      data-testid="live-hint-item"
                      data-issue-code={hint.code}
                      className={`issue-card ${hint.code === "pitch_not_in_profile" ? "issue-card--oor" : "issue-card--gap"}`}
                      onClick={() => onJumpToIssue(hint)}
                    >
                      <div className="issue-code">
                        {hint.code === "pitch_not_in_profile" ? "⚠" : "◆"} [{hint.code}] {hint.pitch ?? ""}{" "}
                        {hint.onset_q ? `@ ${hint.onset_q}q` : ""}
                      </div>
                      <div className="issue-msg">{hint.message}</div>
                    </button>
                  ))
                )}
              </div>
            </div>

            {targetRevision.validation.status === "stale" && (
              <div className="stale-box">
                导出校验待刷新：曲谱已修改，旧结果已失效；请点击「校验规则」或直接导出前重校。
              </div>
            )}

            <div className="live-hints-head">
              <strong>导出校验（服务器权威）</strong>
            </div>
            <div data-testid="rule-issues-list" className="issues-list">
              {targetRevision.validation.issues.length === 0 ? (
                <div className="muted-copy">
                  {targetRevision.validation.status === "pass"
                    ? "服务器校验通过：全部满足 30 音、BPM 100–220 与同音 ≥1q 约束。"
                    : targetRevision.validation.status === "stale"
                      ? "尚未对当前最新改动运行服务器校验。"
                      : "暂无问题列表。"}
                </div>
              ) : (
                targetRevision.validation.issues.map((issue, i) => (
                  <button
                    type="button"
                    key={`${issue.code}-${i}`}
                    data-testid="rule-issue-item"
                    className="issue-card"
                    onClick={() => onJumpToIssue(issue)}
                  >
                    <div className="issue-code">
                      [{issue.code}] {issue.pitch ?? ""} {issue.onset_q ? `@ ${issue.onset_q}q` : ""}
                    </div>
                    <div className="issue-msg">{issue.message}</div>
                  </button>
                ))
              )}
            </div>
          </div>
        )}
      </section>

      <section className="panel-card">
        <h2>导出与回读</h2>
        <p className="muted-copy track-export-note">
          编曲 MIDI 保留编辑轨。三个出口均按全部音符校验机芯规则。
        </p>
        {!targetRevision ? (
          <p className="muted-copy">导出与 MIDI / MusicXML 回读状态分别独立显示。</p>
        ) : (
          <div className="readback-cards">
            <div className={`readback-box status-${targetRevision.readback.arrangement_midi.status}`}
              data-testid="arrangement-midi-readback-status" data-status={targetRevision.readback.arrangement_midi.status}>
              <div className="readback-title"><strong>编曲 MIDI (.mid)</strong> · {targetRevision.readback.arrangement_midi.status}</div>
              {targetRevision.readback.arrangement_midi.message && <div className="readback-msg">{targetRevision.readback.arrangement_midi.message}</div>}
              {targetRevision.readback.arrangement_midi.issues?.map((issue, i) => (
                <button type="button" key={i} className="issue-card" onClick={() => onJumpToIssue(issue)}>{issue.code}: {issue.message}</button>
              ))}
            </div>
            <div
              className={`readback-box status-${targetRevision.readback.midi.status}`}
              data-testid="midi-readback-status"
              data-status={targetRevision.readback.midi.status}
            >
              <div className="readback-title">
                <strong>MIDI (.mid)</strong> · {targetRevision.readback.midi.status}
              </div>
              {targetRevision.readback.midi.code && (
                <div className="readback-code">错误码: {targetRevision.readback.midi.code}</div>
              )}
              {targetRevision.readback.midi.message && (
                <div className="readback-msg">{targetRevision.readback.midi.message}</div>
              )}
              {targetRevision.readback.midi.issues?.map((iss, idx) => (
                <button
                  type="button"
                  key={idx}
                  data-testid="midi-readback-issue-item"
                  className="issue-card"
                  onClick={() => onJumpToIssue(iss)}
                >
                  {iss.code}: {iss.message} ({iss.event_ids.join(", ")})
                </button>
              ))}
            </div>

            <div
              className={`readback-box status-${targetRevision.readback.musicxml.status}`}
              data-testid="musicxml-readback-status"
              data-status={targetRevision.readback.musicxml.status}
            >
              <div className="readback-title">
                <strong>MusicXML (.musicxml)</strong> · {targetRevision.readback.musicxml.status}
              </div>
              {targetRevision.readback.musicxml.code && (
                <div className="readback-code">错误码: {targetRevision.readback.musicxml.code}</div>
              )}
              {targetRevision.readback.musicxml.message && (
                <div className="readback-msg">{targetRevision.readback.musicxml.message}</div>
              )}
              {targetRevision.readback.musicxml.issues?.map((iss, idx) => (
                <button
                  type="button"
                  key={idx}
                  data-testid="musicxml-readback-issue-item"
                  className="issue-card"
                  onClick={() => onJumpToIssue(iss)}
                >
                  {iss.code}: {iss.message}
                </button>
              ))}
            </div>
          </div>
        )}
      </section>
    </>
  );
};
