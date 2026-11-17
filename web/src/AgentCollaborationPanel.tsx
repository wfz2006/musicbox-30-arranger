import React, { useEffect, useState } from "react";
import type { AgentActivityEntry, AgentWindowSessionInfo } from "./agentLink";

interface AgentCollaborationPanelProps {
  sessionInfo: AgentWindowSessionInfo | null;
  authorizedSlotLabel: string;
  collabRevisionToken: string | null;
  canEnablePairing: boolean;
  allowSourceReadDraft: boolean;
  hasSourceScore: boolean;
  activityFeed: readonly AgentActivityEntry[];
  onChangeAllowSourceRead: (allow: boolean) => void;
  onEnablePairing: () => void;
  onRegeneratePairCode: () => void;
  onPauseCollab: () => void;
  onResumeCollab: () => void;
  onDisconnectCollab: () => void;
  onLocateActivity: (entry: AgentActivityEntry) => void;
}

export const AgentCollaborationPanel: React.FC<AgentCollaborationPanelProps> = ({
  sessionInfo,
  authorizedSlotLabel,
  collabRevisionToken,
  canEnablePairing,
  allowSourceReadDraft,
  hasSourceScore,
  activityFeed,
  onChangeAllowSourceRead,
  onEnablePairing,
  onRegeneratePairCode,
  onPauseCollab,
  onResumeCollab,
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
  const badgeText =
    status === "connected"
      ? "已连接"
      : status === "paused"
        ? "已暂停"
        : status === "pairing"
          ? "等待配对"
          : "未开启";

  const badgeClass =
    status === "connected"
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
            {sessionInfo ? sessionInfo.slotLabel : authorizedSlotLabel}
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

        {!sessionInfo && (
          <>
            <p className="muted-copy">
              默认关闭。开启后生成一次性本机配对码，供外部 AI 工具在您明确授权的当前版本内实时改谱；关闭窗口、切换版本或刷新页面自动断开。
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

        {(sessionInfo?.status === "connected" || sessionInfo?.status === "paused") && (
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

        {activityFeed.length > 0 && (
          <div className="agent-activity-block" data-testid="agent-activity-feed">
            <div className="agent-activity-head">最近 AI 改谱动态</div>
            <div className="agent-activity-list">
              {activityFeed.map((item) => (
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
          </div>
        )}
      </div>
    </section>
  );
};
