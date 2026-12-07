import React from "react";
import type { RuntimeArrangementGroup } from "./arrangementState";
import type { QuantizationPreview } from "./quantize";
import { fractionToNumber, parseFraction, type ScoreWire } from "./score";
import {
  resolveDurationClampTarget,
  resolveOctaveAdjustmentTarget,
  type ResolvedChangeTarget,
} from "./workbenchHelpers";

interface ArrangeSummaryCardProps {
  group: RuntimeArrangementGroup;
  activeVariant: "sparse" | "flowing";
  activeTargetScore?: ScoreWire | null;
  onJumpToResolvedTarget: (
    target: Extract<ResolvedChangeTarget, { status: "matched" | "historical" }>
  ) => void;
  onAuditionMeasure: (startQ: number, endQ: number) => void;
}

const EMPTY_CHANGES: Record<string, unknown>[] = [];

function formatReadableRational(raw: unknown, maxDecimals = 1): string {
  const str = String(raw ?? "").trim();
  if (!str) return "-";
  try {
    const num = fractionToNumber(parseFraction(str));
    if (!Number.isFinite(num)) return str;
    const factor = 10 ** maxDecimals;
    const rounded = Math.round(num * factor) / factor;
    return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(maxDecimals).replace(/\.?0+$/, "");
  } catch {
    return str;
  }
}

function formatReadableBpmRange(raw: unknown): { display: string; exactTitle: string } | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const rawList = raw.map((item) => String(item ?? "").trim()).filter(Boolean);
  if (rawList.length === 0) return null;
  const formatted = rawList.map((item) => formatReadableRational(item, 1));
  const first = formatted[0];
  const last = formatted[formatted.length - 1];
  const display = first === last ? `${first} BPM` : `${first}–${last} BPM`;
  return {
    display,
    exactTitle: rawList.length > 1 && rawList[0] !== rawList[rawList.length - 1]
      ? `精确速度范围: ${rawList.join(" – ")} BPM`
      : `精确速度: ${rawList[0]} BPM`,
  };
}

function formatTransposeLabel(raw: unknown): string {
  const n = Number(raw ?? 0);
  if (!Number.isFinite(n) || n === 0) return "0 半音";
  return `${n > 0 ? "+" : ""}${n} 半音`;
}

export const ArrangeSummaryCard: React.FC<ArrangeSummaryCardProps> = ({
  group,
  activeVariant,
  activeTargetScore,
  onJumpToResolvedTarget,
  onAuditionMeasure,
}) => {
  const [expanded, setExpanded] = React.useState(false);
  const [locatedQ, setLocatedQ] = React.useState<number | null>(null);
  const sel = group.selected as Record<string, unknown> | null;
  const analysis = group.analysis as Record<string, unknown>;
  const melodySummary = (analysis.melody ?? {}) as Record<string, unknown>;
  const variantsChanges = (group.changes?.variants ?? {}) as Record<string, Record<string, unknown>>;
  const activeVarChanges = variantsChanges[activeVariant] ?? {};

  const sparseScore = group.sessions.sparse?.present?.score ?? group.snapshots.sparse;
  const flowingScore = group.sessions.flowing?.present?.score ?? group.snapshots.flowing;
  const sparseMelCount = React.useMemo(() => sparseScore?.events.filter(e => e.role === "melody").length ?? 0, [sparseScore]);
  const sparseAccCount = (sparseScore?.events.length ?? 0) - sparseMelCount;
  const flowingMelCount = React.useMemo(() => flowingScore?.events.filter(e => e.role === "melody").length ?? 0, [flowingScore]);
  const flowingAccCount = (flowingScore?.events.length ?? 0) - flowingMelCount;

  const chosenPart = String(analysis.selected_melody_part ?? group.options.resolved_part ?? "auto");
  const chosenStaff = analysis.selected_melody_staff ?? group.options.resolved_staff;
  const chosenVoice = analysis.selected_melody_voice ?? group.options.resolved_voice;
  const selScope = String(analysis.selection_scope ?? "auto_part");

  const octAdjustments = Array.isArray(activeVarChanges.melody_octave_adjustments)
    ? (activeVarChanges.melody_octave_adjustments as Array<Record<string, unknown>>)
    : EMPTY_CHANGES;
  const clampRecords = activeVarChanges.duration_clamps ?? activeVarChanges.duration_clamps_sample;
  const durationClamps = Array.isArray(clampRecords)
    ? (clampRecords as Array<Record<string, unknown>>)
    : EMPTY_CHANGES;
  const totalClamps = Number(activeVarChanges.duration_clamped_count ?? durationClamps.length);
  const originalVariant = group.snapshots[activeVariant];
  const targetScore = activeTargetScore ?? (activeVariant === "flowing" ? flowingScore : sparseScore);
  const bars = React.useMemo(() => targetScore?.measures.map(m => ({
    number: m.measure_index + 1, start: fractionToNumber(parseFraction(m.start_q)), end: fractionToNumber(parseFraction(m.end_q)),
  })) ?? [], [targetScore?.measures]);
  const located = locatedQ === null ? undefined : bars.find(bar => bar.start <= locatedQ && locatedQ < bar.end);
  // Transport ticks update the parent. Resolve against the current editorial revision only when it changes.
  const rows = React.useMemo(() => {
    function resolveRows(records: Record<string, unknown>[], resolve: typeof resolveDurationClampTarget) {
      return (expanded ? records : records.slice(0, 4)).map(record => {
        const resolved = resolve(record, targetScore);
        const bar = resolved.status === "unlocatable" ? undefined
          : bars.find(b => b.start <= resolved.targetOnsetNum && resolved.targetOnsetNum < b.end);
        const source = record.measure ?? originalVariant?.events.find(ev => ev.id === record.event_id)?.source_refs?.[0]?.measure;
        const label = `原谱 ${source ?? "未标记"} · 目标 ${bar?.number ?? "未标记"}`;
        return { record, resolved, label };
      });
    }
    return { octaves: resolveRows(octAdjustments, resolveOctaveAdjustmentTarget), clamps: resolveRows(durationClamps, resolveDurationClampTarget) };
  }, [bars, durationClamps, expanded, octAdjustments, originalVariant, targetScore]);
  function locate(target: Extract<ResolvedChangeTarget, {status: "matched" | "historical"}>) {
    setLocatedQ(target.targetOnsetNum);
    onJumpToResolvedTarget(target);
  }
  const dedupMerged = Number(activeVarChanges.simultaneous_same_pitch_merged ?? 0);
  const accStats = (activeVarChanges.accompaniment_stats ?? {}) as Record<string, unknown>;
  const harmonySum = (activeVarChanges.harmony_window_summary ?? {}) as Record<string, unknown>;
  const initBpmAssumption = analysis.initial_bpm_assumption as Record<string, unknown> | null | undefined;
  const quantSummary = analysis.quantization_summary as Record<string, unknown> | null | undefined;
  const bpmSummary = formatReadableBpmRange(sel?.scaled_bpm_range);
  const totalRecordedChanges = octAdjustments.length + durationClamps.length;
  const transposeLabel = formatTransposeLabel(sel?.transpose_semitones);
  const timeScaleLabel = `${String(sel?.time_scale ?? "1")}x`;

  return (
    <div className="summary-card" data-testid="arrangement-summary-card">
      <div className="summary-header">
        <div className="summary-header-top">
          <strong className="summary-title">改编来源与变动摘要</strong>
          <span className="summary-variant-badge">
            {activeVariant === "flowing" ? "流动版" : "简洁版"}
          </span>
        </div>
        <span className="summary-subtag">
          {selScope === "auto_part"
            ? "自动估计来源 · 同刻多音取最高"
            : "已指定来源 · 同刻多音取最高"}
        </span>
      </div>

      <div className="summary-metrics-grid">
        <div className="summary-metric-tile">
          <span className="summary-metric-label">移调 / 倍率</span>
          <span className="summary-metric-value">
            {transposeLabel} · {timeScaleLabel}
          </span>
        </div>
        <div className="summary-metric-tile" title={bpmSummary?.exactTitle}>
          <span className="summary-metric-label">目标速度</span>
          <span className="summary-metric-value">
            {bpmSummary ? bpmSummary.display : "-"}
          </span>
        </div>
        <div className="summary-metric-tile summary-metric-tile--wide">
          <span className="summary-metric-label">两版对照</span>
          <div className="summary-compare-row">
            <span className={`summary-compare-item ${activeVariant === "sparse" ? "is-active" : ""}`}>
              {sparseScore
                ? `简洁 ${sparseScore.event_count} 音 (${sparseMelCount}主+${sparseAccCount}伴)`
                : "无简洁版"}
            </span>
            <span className={`summary-compare-item ${activeVariant === "flowing" ? "is-active" : ""}`}>
              {flowingScore
                ? `流动 ${flowingScore.event_count} 音 (${flowingMelCount}主+${flowingAccCount}伴)`
                : "无流动版"}
            </span>
          </div>
        </div>
      </div>

      <div className="meta-list">
        <div className="summary-source-block">
          <span className="summary-metric-label">主旋律来源</span>
          <div className="summary-source-line">
            <span className="summary-code-tag">part={chosenPart}</span>
            {chosenStaff ? <span className="summary-code-tag">staff={String(chosenStaff)}</span> : null}
            {chosenVoice ? <span className="summary-code-tag">voice={String(chosenVoice)}</span> : null}
          </div>
          {(melodySummary.strike_count !== undefined || analysis.accompaniment_pool_count !== undefined) && (
            <div className="summary-source-stats">
              {melodySummary.strike_count !== undefined
                ? `主旋律 ${String(melodySummary.strike_count)} 次起音`
                : ""}
              {melodySummary.strike_count !== undefined && analysis.accompaniment_pool_count !== undefined
                ? " · "
                : ""}
              {analysis.accompaniment_pool_count !== undefined
                ? `伴奏源池 ${String(analysis.accompaniment_pool_count)} 音`
                : ""}
            </div>
          )}
        </div>

        {initBpmAssumption && (
          <div className="assumption-pill">
            <strong>初速前提:</strong> 用户补录 {formatReadableRational(initBpmAssumption.quarter_bpm, 1)} BPM @ 0q
          </div>
        )}
        {quantSummary && (
          <div className="assumption-pill">
            <strong>量化副本:</strong> 使用 {String(quantSummary.grid_den ? `1/${quantSummary.grid_den}q` : "1/4q")} 量化输入（调整{" "}
            {String(quantSummary.changed_count ?? 0)} 音，原谱保留原 tick）
          </div>
        )}

        {(octAdjustments.length > 0 || durationClamps.length > 0 || dedupMerged > 0) && (
          <div className="evidence-changes-block">
            <div className="evidence-changes-head">
              <div className="evidence-changes-summary">
                <strong>已记录改编取舍</strong>
                <span className="evidence-changes-counts">
                  {octAdjustments.length > 0 ? `八度折返 ${octAdjustments.length} 处` : ""}
                  {octAdjustments.length > 0 && totalClamps > 0 ? " · " : ""}
                  {totalClamps > 0 ? `缩时 ${totalClamps} 处` : ""}
                  {dedupMerged > 0 ? ` · 合并 ${dedupMerged} 处` : ""}
                </span>
              </div>
              {(octAdjustments.length > 4 || durationClamps.length > 4) && (
                <button
                  type="button"
                  className="btn btn-small summary-expand-btn"
                  aria-expanded={expanded}
                  data-testid="change-list-toggle"
                  onClick={() => setExpanded(!expanded)}
                >
                  {expanded ? "收起明细" : `展开全部 (${totalRecordedChanges})`}
                </button>
              )}
            </div>
            {durationClamps.length < totalClamps && (
              <p className="muted-copy">此旧工程保存了 {durationClamps.length} 处缩时明细。</p>
            )}
            {located && (
              <button
                type="button"
                className="btn btn-small summary-audition-btn"
                data-testid="change-audition"
                onClick={() => onAuditionMeasure(located.start, located.end)}
              >
                循环试听第 {located.number} 小节
              </button>
            )}
            <div
              className="evidence-change-list"
              style={expanded ? { maxHeight: "22rem", overflowY: "auto" } : undefined}
            >
              {rows.octaves.map(({ resolved, label }, idx) => {
                if (resolved.status === "unlocatable") {
                  return (
                    <span
                      key={`oct-${idx}`}
                      className="unlocatable-chip"
                      data-testid="unlocatable-change-item"
                      data-locatable="false"
                      title={resolved.reason}
                    >
                      八度折返: {resolved.rawPitchLabel} → {resolved.assignedPitchLabel} · 无可定位拍位 · {label}
                    </span>
                  );
                }
                const shortOnset = formatReadableRational(resolved.targetOnsetQ, 1);
                return (
                  <button
                    key={`oct-${idx}`}
                    type="button"
                    className={`evidence-change-row ${resolved.status === "historical" ? "chip-historical" : ""}`}
                    data-testid="octave-jump-btn"
                    data-locatable="true"
                    data-target-status={resolved.status}
                    data-target-onset-q={resolved.targetOnsetQ}
                    data-target-midi={resolved.assignedMidi ?? ""}
                    title={`精确起拍: ${resolved.targetOnsetQ}q`}
                    onClick={() => locate(resolved)}
                  >
                    <span className="evidence-change-main">
                      <span className="change-kind-tag change-kind-tag--octave">八度</span>
                      <span className="evidence-change-pitch">
                        {resolved.rawPitchLabel} → {resolved.assignedPitchLabel}
                      </span>
                      <span className="evidence-change-onset">@{shortOnset}q</span>
                    </span>
                    <span className="evidence-change-meta">
                      {label}
                      {resolved.status === "historical" ? " · 原落点" : ""}
                    </span>
                  </button>
                );
              })}
              {rows.clamps.map(({ record: cl, resolved, label }, idx) => {
                if (resolved.status === "unlocatable") {
                  return (
                    <span
                      key={`cl-${idx}`}
                      className="unlocatable-chip"
                      data-testid="unlocatable-change-item"
                      data-locatable="false"
                      title={resolved.reason}
                    >
                      缩时 {resolved.assignedPitchLabel} · 无可定位拍位 · {label}
                    </span>
                  );
                }
                const shortOnset = formatReadableRational(resolved.targetOnsetQ, 1);
                return (
                  <button
                    key={`cl-${idx}`}
                    type="button"
                    className={`evidence-change-row ${resolved.status === "historical" ? "chip-historical" : ""}`}
                    data-testid="clamp-jump-btn"
                    data-locatable="true"
                    data-target-status={resolved.status}
                    data-target-onset-q={resolved.targetOnsetQ}
                    title={`精确起拍: ${resolved.targetOnsetQ}q，时值 ${String(cl.clamped_from_q)}q → ${String(cl.clamped_to_q)}q`}
                    onClick={() => locate(resolved)}
                  >
                    <span className="evidence-change-main">
                      <span className="change-kind-tag change-kind-tag--clamp">缩时</span>
                      <span className="evidence-change-pitch">
                        {resolved.assignedPitchLabel} · {String(cl.clamped_from_q)}→{String(cl.clamped_to_q)}q
                      </span>
                      <span className="evidence-change-onset">@{shortOnset}q</span>
                    </span>
                    <span className="evidence-change-meta">
                      {label}
                      {resolved.status === "historical" ? " · 原落点" : ""}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {(harmonySum.total_windows !== undefined || accStats.windows_written !== undefined) && (
          <div className="summary-tech-footnote">
            <span>和声半小节窗口 {String(harmonySum.total_windows ?? accStats.windows_total ?? "-")}</span>
            {accStats.drops_for_repeat_or_slot !== undefined && (
              <span>机械避让略过 {String(accStats.drops_for_repeat_or_slot)} 次</span>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

interface QuantizePreviewModalProps {
  preview: QuantizationPreview;
  onApply: () => void;
  onCancel: () => void;
}

export const QuantizePreviewModal: React.FC<QuantizePreviewModalProps> = ({
  preview,
  onApply,
  onCancel,
}) => {
  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      data-testid="quantize-preview-modal"
    >
      <div className="modal-card modal-card--wide">
        <h3>1/{preview.gridDen}q 演奏网格量化预览</h3>
        <p className="muted-copy">
          总音符 {preview.totalEvents} · 起止发生变动 {preview.changedCount} 音 · 特殊网格决策{" "}
          {preview.decisionCount} 项。应用后仅用于生成新改编输入副本，<strong>原始源谱保留原 tick 不动</strong>；所有零时值/越尾音均保留，绝不丢音。
        </p>

        {preview.rows.length === 0 ? (
          <div className="info-box">所有音符均已精确对齐 {preview.gridLabel} 网格，无需改写。</div>
        ) : (
          <div className="quantize-table-wrap">
            <table className="quantize-table">
              <thead>
                <tr>
                  <th>音符</th>
                  <th>原起音 → 量化</th>
                  <th>原结束 → 量化</th>
                  <th>网格处理决定</th>
                </tr>
              </thead>
              <tbody>
                {preview.rows.slice(0, 60).map((row) => (
                  <tr key={row.id}>
                    <td>
                      <code>{row.id}</code> {row.pitchName}
                    </td>
                    <td>
                      {row.origOnsetQ}q → <strong>{row.qOnsetQ}q</strong>
                    </td>
                    <td>
                      {row.origEndQ}q → <strong>{row.qEndQ}q</strong>
                    </td>
                    <td>
                      {row.decisionMessages.length > 0
                        ? row.decisionMessages.join("；")
                        : "按最近 1/4q 网格对齐"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {preview.rows.length > 60 && (
              <div className="muted-copy">（共 {preview.rows.length} 条变化，表内展示前 60 条）</div>
            )}
          </div>
        )}

        <div className="modal-actions">
          <button
            type="button"
            className="btn btn-primary"
            data-testid="quantize-apply-btn"
            onClick={onApply}
          >
            应用为改编输入副本（原谱不动）
          </button>
          <button
            type="button"
            className="btn"
            data-testid="quantize-cancel-btn"
            onClick={onCancel}
          >
            取消
          </button>
        </div>
      </div>
    </div>
  );
};

interface InitialBpmPromptCardProps {
  filename: string;
  locationMsg: string;
  bpmInput: string;
  busy: boolean;
  onChangeBpm: (val: string) => void;
  onRetry: (e: React.FormEvent) => void;
  onDismiss: () => void;
}

export const InitialBpmPromptCard: React.FC<InitialBpmPromptCardProps> = ({
  filename,
  locationMsg,
  bpmInput,
  busy,
  onChangeBpm,
  onRetry,
  onDismiss,
}) => {
  return (
    <div className="global-banner global-banner--warn" data-testid="initial-bpm-prompt">
      <div className="initial-bpm-row">
        <div>
          <strong>MusicXML 缺少初始速度（0q）：</strong>「{filename}」({locationMsg})
          。请输入明确的正数四分 BPM 后重试导入（不改动其他反复/跳转阻断判定）。
        </div>
        <form className="inline-form" onSubmit={onRetry}>
          <input
            type="text"
            value={bpmInput}
            data-testid="initial-bpm-input"
            aria-label="初始四分 BPM"
            placeholder="例如 120"
            onChange={(e) => onChangeBpm(e.target.value)}
          />
          <button
            type="submit"
            className="btn btn-small btn-primary"
            data-testid="retry-initial-bpm-btn"
            disabled={busy}
          >
            补录初速并重试
          </button>
          <button type="button" className="btn btn-small" onClick={onDismiss}>
            取消
          </button>
        </form>
      </div>
    </div>
  );
};

interface DraftConflictModalProps {
  existingCount: number;
  existingOriginLabel: string;
  targetSelectionLabel: string;
  backupSaved: boolean;
  onOpenExisting: () => void;
  onSaveProjectBackup: () => void;
  onConfirmRebuild: () => void;
  onCancel: () => void;
}

export const DraftConflictModal: React.FC<DraftConflictModalProps> = ({
  existingCount,
  existingOriginLabel,
  targetSelectionLabel,
  backupSaved,
  onOpenExisting,
  onSaveProjectBackup,
  onConfirmRebuild,
  onCancel,
}) => {
  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      data-testid="draft-conflict-modal"
    >
      <div className="modal-card">
        <h3>已有未校验草稿（{existingCount} 音）</h3>
        <p className="muted-copy">
          当前工程已存在未校验草稿（原复制来源：{existingOriginLabel}）。当前工程只维护一份未校验草稿；继续重建将用「
          {targetSelectionLabel}」覆盖已有草稿及其中音符修改和撤销历史。
        </p>
        {backupSaved && (
          <div className="info-box" data-testid="draft-conflict-backup-saved">
            已导出原工程备份 <code>.musicbox.json</code>。您现在可选择确认覆盖重建，或点击「取消」保持原草稿不动。
          </div>
        )}
        <div className="modal-actions">
          <button
            type="button"
            className="btn btn-primary"
            data-testid="draft-conflict-open-btn"
            onClick={onOpenExisting}
          >
            打开已有草稿（不覆盖）
          </button>
          <button
            type="button"
            className="btn"
            data-testid="draft-conflict-save-btn"
            onClick={onSaveProjectBackup}
          >
            另存原工程 (.musicbox.json)
          </button>
          <button
            type="button"
            className="btn"
            data-testid="draft-conflict-rebuild-btn"
            onClick={onConfirmRebuild}
          >
            确认覆盖重建草稿
          </button>
          <button
            type="button"
            className="btn"
            data-testid="draft-conflict-cancel-btn"
            onClick={onCancel}
          >
            取消
          </button>
        </div>
      </div>
    </div>
  );
};
