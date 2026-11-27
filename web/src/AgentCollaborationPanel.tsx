import React, { useEffect, useState } from "react";
import type {
  AgentActivityEntry,
  AgentDiagnosticLogEntry,
  AgentDisconnectInfo,
  AgentWindowSessionInfo,
} from "./agentLink";

interface AgentCollaborationPanelProps {
  sessionInfo: AgentWindowSessionInfo | null;
  lastDisconnect: AgentDisconnectInfo | null;
  diagnosticLogs: readonly AgentDiagnosticLogEntry[];
  authorizedSlotLabel: string;
  collabRevisionToken: string | null;
  canEnablePairing: boolean;
  allowSourceReadDraft: boolean;
  followAgentEdits: boolean;
  hasSourceScore: boolean;
  activityFeed: readonly AgentActivityEntry[];
  onChangeAllowSourceRead: (allow: boolean) => void;
  onChangeFollowAgentEdits: (follow: boolean) => void;
  onEnablePairing: () => void;
  onRegeneratePairCode: () => void;
  onPauseCollab: () => void;
  onResumeCollab: () => void;
  onRecoverCollab: () => void;
  onDisconnectCollab: () => void;
  onLocateActivity: (entry: AgentActivityEntry) => void;
}

export const AgentCollaborationPanel: React.FC<AgentCollaborationPanelProps> = ({
  sessionInfo,
  lastDisconnect,
  diagnosticLogs,
  authorizedSlotLabel,
  collabRevisionToken,
  canEnablePairing,
  allowSourceReadDraft,
  followAgentEdits,
  hasSourceScore,
  activityFeed,
  onChangeAllowSourceRead,
  onChangeFollowAgentEdits,
  onEnablePairing,
  onRegeneratePairCode,
  onPauseCollab,
  onResumeCollab,
  onRecoverCollab,
  onDisconnectCollab,
  onLocateActivity,
}) => {
  const [copiedCode, setCopiedCode] = useState<boolean>(false);
  const [remainingSec, setRemainingSec] = useState<number>(0);

  useEffect(() => {
    if (!sessionInfo?.pairCode || !sessionInfo.pairExpiresAtMs) {
      setRemainingSec(0);
      return;
    }
    const update = () => {
      const left = Math.max(0, Math.ceil((sessionInfo.pairExpiresAtMs! - Date.now()) / 1000));
      setRemainingSec(left);
    };
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [sessionInfo?.pairCode, sessionInfo?.pairExpiresAtMs]);

  const status = sessionInfo?.status ?? "off";
  const badgeText = sessionInfo?.recovering
    ? "恢复连接中"
    : sessionInfo?.sourceViewHold
      ? "原谱查看中（已暂停）"
      : status === "connected"
        ? "已连接"
        : status === "paused"
          ? "已暂停"
          : status === "pairing"
            ? "等待配对"
            : "未开启";

  const badgeClass = sessionInfo?.recovering
    ? "count-pill agent-status-pill--pairing"
    : sessionInfo?.sourceViewHold
      ? "count-pill agent-status-pill--paused"
      : status === "connected"
        ? "count-pill agent-status-pill--connected"
        : status === "paused"
          ? "count-pill agent-status-pill--paused"
          : status === "pairing"
            ? "count-pill agent-status-pill--pairing"
            : "count-pill";

  const handleCopyCode = async () => {
    if (!sessionInfo?.pairCode) return;
    try {
      await navigator.clipboard.writeText(sessionInfo.pairCode);
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 1800);
    } catch {
      // Ignore clipboard permission denials in headless browsers
    }
  };

  return (
    <section
      className="panel-card sidebar-section agent-collab-panel"
      data-testid="agent-collab-panel"
      data-agent-status={status}
    >
      <div className="panel-card-head">
        <h2>AI 协作</h2>
        <span className={badgeClass} data-testid="agent-collab-status-badge">
          {badgeText}
        </span>
      </div>

      <div className="meta-list">
        <div className="agent-collab-scope-row">
          <span>授权版本</span>
          <strong data-testid="agent-collab-slot">
            {sessionInfo ? (sessionInfo.authorizedSlotLabel ?? sessionInfo.slotLabel) : authorizedSlotLabel}
          </strong>
        </div>

        {sessionInfo && collabRevisionToken && (
          <div className="agent-collab-scope-row">
            <span>协作令牌</span>
            <code className="agent-rev-code" data-testid="agent-collab-revision">
              {collabRevisionToken.slice(0, 16)}
            </code>
          </div>
        )}

        <label className="agent-source-toggle">
          <input
            type="checkbox"
            data-testid="agent-follow-edits-checkbox"
            checked={followAgentEdits}
            onChange={(e) => onChangeFollowAgentEdits(e.target.checked)}
          />
          <span>跟随 AI 改谱</span>
        </label>

        {hasSourceScore && (
          <label className="agent-source-toggle">
            <input
              type="checkbox"
              data-testid="agent-allow-source-checkbox"
              checked={sessionInfo ? sessionInfo.allowSourceRead : allowSourceReadDraft}
              onChange={(e) => onChangeAllowSourceRead(e.target.checked)}
            />
            <span>允许本次连接读取关联原谱</span>
          </label>
        )}

        {sessionInfo?.statusNote && (
          <div className="muted-copy agent-status-note" data-testid="agent-collab-note">
            {sessionInfo.statusNote}
          </div>
        )}

        {!sessionInfo && lastDisconnect && (
          <div
            className={`agent-disconnect-box agent-disconnect-box--${lastDisconnect.category}`}
            data-testid="agent-last-disconnect"
            data-disconnect-category={lastDisconnect.category}
            data-reason-code={lastDisconnect.reasonCode}
          >
            <div className="agent-disconnect-head">
              <strong>{lastDisconnect.categoryLabel}</strong>
              <span className="tabular-num">{lastDisconnect.timestamp}</span>
            </div>
            <div className="agent-disconnect-msg">{lastDisconnect.message}</div>
            {canEnablePairing && (
              <div className="agent-actions-row">
                <button
                  type="button"
                  className="btn btn-primary btn-small"
                  data-testid="agent-repair-enable-btn"
                  onClick={onEnablePairing}
                >
                  在此版本重新配对
                </button>
              </div>
            )}
          </div>
        )}

        {!sessionInfo && (
          <>
            <p className="muted-copy">
              默认关闭。开启后生成一次性本机配对码，供外部 AI 工具在您明确授权的当前版本内实时改谱；同工程临时查看原谱会暂停写入并保留连接，返回原目标后恢复。
            </p>
            <button
              type="button"
              className="btn btn-primary btn-small full-width"
              data-testid="agent-collab-enable-btn"
              disabled={!canEnablePairing}
              title={canEnablePairing ? "开启单次配对并允许外部本机工具连接当前版" : "请先切换到可编辑的目标版本（如简洁版/流动版/空白工程）"}
              onClick={onEnablePairing}
            >
              开启 AI 配对
            </button>
          </>
        )}

        {sessionInfo?.recovering && (
          <div className="agent-actions-row">
            <button
              type="button"
              className="btn btn-primary btn-small"
              data-testid="agent-collab-recover-btn"
              onClick={onRecoverCollab}
            >
              立即恢复连接
            </button>
          </div>
        )}

        {sessionInfo?.status === "pairing" && (
          <div className="agent-pairing-box" data-testid="agent-pairing-box">
            <div className="agent-pair-label">本机单次配对码（剩余 {remainingSec}s）</div>
            <div className="agent-pair-row">
              <code className="agent-pair-code" data-testid="agent-pair-code">
                {sessionInfo.pairCode ?? "已失效"}
              </code>
              <button
                type="button"
                className="btn btn-small"
                data-testid="agent-copy-pair-btn"
                onClick={() => void handleCopyCode()}
              >
                {copiedCode ? "已复制" : "复制"}
              </button>
            </div>
            <div className="agent-actions-row">
              <button
                type="button"
                className="btn btn-small"
                data-testid="agent-refresh-pair-btn"
                onClick={onRegeneratePairCode}
              >
                刷新配对码
              </button>
              <button
                type="button"
                className="btn btn-small"
                data-testid="agent-collab-disconnect-btn"
                onClick={onDisconnectCollab}
              >
                关闭配对
              </button>
            </div>
          </div>
        )}

        {sessionInfo &&
          (sessionInfo.status === "connected" || sessionInfo.status === "paused") &&
          !sessionInfo.sourceViewHold && (
            <div className="agent-actions-row">
              {sessionInfo.status === "connected" ? (
                <button
                  type="button"
                  className="btn btn-small"
                  data-testid="agent-collab-pause-btn"
                  onClick={onPauseCollab}
                >
                  暂停写入
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary btn-small"
                  data-testid="agent-collab-resume-btn"
                  disabled={Boolean(sessionInfo.recovering)}
                  onClick={onResumeCollab}
                >
                  恢复写入
                </button>
              )}
              <button
                type="button"
                className="btn btn-small"
                data-testid="agent-collab-disconnect-btn"
                onClick={onDisconnectCollab}
              >
                断开
              </button>
            </div>
          )}

        {sessionInfo?.sourceViewHold && (
          <div className="agent-actions-row">
            <button
              type="button"
              className="btn btn-small"
              data-testid="agent-collab-disconnect-btn"
              onClick={onDisconnectCollab}
            >
              断开
            </button>
          </div>
        )}

        {diagnosticLogs.length > 0 && (
          <details className="agent-diag-details" data-testid="agent-diag-logs">
            <summary className="agent-diag-summary">连接诊断日志 ({diagnosticLogs.length})</summary>
            <div className="agent-diag-list">
              {diagnosticLogs.slice(0, 12).map((d, idx) => (
                <div key={`${d.timestamp}-${d.reasonCode}-${idx}`} className="agent-diag-row" data-reason-code={d.reasonCode}>
                  <span className="tabular-num">{d.timestamp}</span>
                  <code>{d.reasonCode}</code>
                  <span>{d.transition}</span>
                </div>
              ))}
            </div>
          </details>
        )}

        {activityFeed.length > 0 && (
          <div className="agent-activity-block" data-testid="agent-activity-feed">
            <div className="agent-activity-list">
              {activityFeed.slice(0, 1).map((item) => (
                <div
                  key={item.id}
                  data-testid="agent-activity-item"
                  data-activity-status={item.status}
                  className={`agent-activity-item agent-activity-item--${item.status}`}
                >
                  <div className="agent-activity-summary">{item.summaryText}</div>
                  <div className="agent-activity-meta">
                    <span>{item.timestamp}</span>
                    {item.focusOnsetQ !== null && (
                      <button
                        type="button"
                        className="btn btn-small agent-locate-btn"
                        data-testid="agent-activity-locate-btn"
                        onClick={() => onLocateActivity(item)}
                      >
                        定位
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
            {activityFeed.length > 1 && (
              <details>
                <summary className="agent-activity-summary-toggle">更早的 AI 改谱记录（{activityFeed.length - 1}）</summary>
                <ol className="agent-activity-history">
                  {activityFeed.slice(1).map(item => (
                    <li data-testid="agent-activity-item" key={item.id}>
                      <span>{item.summaryText}</span> <small>{item.timestamp}</small>
                      {item.focusOnsetQ !== null && <button type="button" className="btn btn-small agent-locate-btn"
                        onClick={() => onLocateActivity(item)}>定位</button>}
                    </li>
                  ))}
                </ol>
              </details>
            )}
          </div>
        )}
      </div>
    </section>
  );
};
