import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ApiError,
  arrangeSparse,
  exportRevision,
  fetchProfile,
  importScoreFile,
  triggerBrowserDownload,
  validateRevision,
} from "./api";
import { createPlayheadSource, WorkbenchPianoRoll } from "./pianoRoll";
import { WorkbenchPlayer, type AudioSignalStats, type AuditionTimbre } from "./playback";
import {
  addFraction,
  applyExportFailure,
  applyExportPending,
  applyExportSuccess,
  applyRollCommittedNotes,
  applyScoreEdit,
  applyValidationResponse,
  createInitialOwnership,
  createRevisionState,
  formatFraction,
  fractionToNumber,
  isCurrentRevision,
  isOwnedArrange,
  isOwnedImport,
  isOwnedRevisionAction,
  midiToName,
  parseFraction,
  quarterToSeconds,
  stepAllowedPitch,
  subFraction,
  type ArrangeOwnershipToken,
  type IssueWire,
  type ProfileWire,
  type RevisionActionToken,
  type ScoreWire,
  type WorkbenchRevisionState,
  type WorkspaceOwnership,
} from "./score";

const FALLBACK_ALLOWED_PITCHES = [
  53, 55, 60, 62, 64, 65, 67, 69, 70, 71,
  72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89,
  91, 93,
];

function formatTimeSec(sec: number): string {
  const s = Math.max(0, sec);
  const mins = Math.floor(s / 60);
  const rem = s - mins * 60;
  return `${String(mins).padStart(2, "0")}:${rem.toFixed(1).padStart(4, "0")}`;
}

export const App: React.FC = () => {
  const [profile, setProfile] = useState<ProfileWire>({
    id: "musicbox-30-v1",
    pitches: FALLBACK_ALLOWED_PITCHES,
    min_bpm: 100,
    max_bpm: 220,
    min_repeat_q: "1",
  });

  const [sourceFilename, setSourceFilename] = useState<string | null>(null);
  const [sourceKind, setSourceKind] = useState<"midi" | "musicxml" | null>(null);
  const [sourceScore, setSourceScore] = useState<ScoreWire | null>(null);
  const [targetRevision, setTargetRevision] = useState<WorkbenchRevisionState | null>(null);
  const [activeView, setActiveView] = useState<"target" | "source">("target");

  const [melodyPart, setMelodyPart] = useState<string>("");
  const [arrangeStatusMsg, setArrangeStatusMsg] = useState<string | null>(null);
  const [arrangeSelection, setArrangeSelection] = useState<{
    transpose: number;
    timeScale: string;
    melodyPart: string;
  } | null>(null);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [activeContextEpoch, setActiveContextEpoch] = useState<number>(0);
  const [latestImportSeq, setLatestImportSeq] = useState<number>(0);
  const [importingSeq, setImportingSeq] = useState<number | null>(null);
  const [arrangeBusy, setArrangeBusy] = useState<ArrangeOwnershipToken | null>(null);
  const [revActionBusy, setRevActionBusy] = useState<RevisionActionToken | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [onsetDraft, setOnsetDraft] = useState<string>("");
  const [zoomPxPerQ, setZoomPxPerQ] = useState<number>(32);
  const [scrollTrigger, setScrollTrigger] = useState<{ q: number; seq: number } | null>(null);

  const [timbre, setTimbre] = useState<AuditionTimbre>("music_box");
  const [playing, setPlaying] = useState<boolean>(false);
  const [playheadQ, setPlayheadQ] = useState<number>(0);
  const [playheadSec, setPlayheadSec] = useState<number>(0);
  const [signalStats, setSignalStats] = useState<AudioSignalStats>({
    timbre: "music_box",
    playing: false,
    lastRms: 0,
    peakRms: 0,
    nonZeroFrames: 0,
    scheduledNotes: 0,
    contextState: "suspended",
  });

  const playheadSource = useMemo(() => createPlayheadSource(), []);
  const playerRef = useRef<WorkbenchPlayer | null>(null);
  const targetRevisionRef = useRef<WorkbenchRevisionState | null>(null);
  targetRevisionRef.current = targetRevision;
  const ownershipRef = useRef<WorkspaceOwnership>(createInitialOwnership());

  const isImporting = importingSeq !== null;
  const isCurrentArrangeBusy =
    arrangeBusy !== null &&
    arrangeBusy.contextEpoch === activeContextEpoch &&
    arrangeBusy.importSeq === latestImportSeq &&
    arrangeBusy.targetRevisionId === (targetRevision?.revisionId ?? null);
  const isCurrentRevActionBusy =
    revActionBusy !== null &&
    revActionBusy.contextEpoch === activeContextEpoch &&
    revActionBusy.revisionId === (targetRevision?.revisionId ?? null);
  const controlsBusy = isImporting || isCurrentArrangeBusy || isCurrentRevActionBusy;
  const busyKind = isImporting
    ? "importing"
    : isCurrentArrangeBusy
      ? "arranging"
      : isCurrentRevActionBusy
        ? "checking"
        : "idle";

  useEffect(() => {
    void fetchProfile()
      .then((p) => setProfile(p))
      .catch(() => {
        // Fallback already initialized for offline resilience
      });
  }, []);

  useEffect(() => {
    const player = new WorkbenchPlayer({
      onPositionQuarter: (q, sec) => {
        playheadSource.set(q);
        setPlayheadQ(q);
        setPlayheadSec(sec);
      },
      onPlayingChange: (nextPlaying) => setPlaying(nextPlaying),
      onSignalStats: (stats) => setSignalStats(stats),
    });
    playerRef.current = player;
    return () => {
      player.dispose();
      playerRef.current = null;
    };
  }, [playheadSource]);

  const displayedScore: ScoreWire | null = useMemo(() => {
    if (activeView === "source" || !targetRevision) return sourceScore;
    return targetRevision.score;
  }, [activeView, sourceScore, targetRevision]);

  const isReadOnlyView = activeView === "source" || !targetRevision;

  const selectedEvent = useMemo(() => {
    if (!displayedScore || !selectedId) return null;
    return displayedScore.events.find((e) => e.id === selectedId) ?? null;
  }, [displayedScore, selectedId]);

  useEffect(() => {
    setOnsetDraft(selectedEvent?.onset_q ?? "");
  }, [selectedEvent?.id, selectedEvent?.onset_q]);

  const totalQNum = useMemo(
    () => (displayedScore ? fractionToNumber(parseFraction(displayedScore.total_q)) : 0),
    [displayedScore]
  );

  const handleUploadFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;

    const myImportSeq = ownershipRef.current.importSeq + 1;
    ownershipRef.current = {
      ...ownershipRef.current,
      importSeq: myImportSeq,
    };
    setLatestImportSeq(myImportSeq);
    setGlobalError(null);
    setImportingSeq(myImportSeq);

    try {
      const lower = file.name.toLowerCase();
      const kind: "midi" | "musicxml" =
        lower.endsWith(".mid") || lower.endsWith(".midi") ? "midi" : "musicxml";
      const res = await importScoreFile(file);
      if (!isOwnedImport(ownershipRef.current, myImportSeq)) {
        return;
      }

      const imported = res.score;
      const newEpoch = ownershipRef.current.contextEpoch + 1;
      const nextArrangeSeq = ownershipRef.current.arrangeSeq + 1;
      playerRef.current?.stop();
      setArrangeBusy(null);
      setRevActionBusy(null);
      setArrangeSelection(null);
      setSourceFilename(file.name);
      setSourceKind(kind);
      setSourceScore(imported);
      setMelodyPart("");
      setPlayheadQ(0);
      setPlayheadSec(0);
      playheadSource.set(0);
      setActiveContextEpoch(newEpoch);

      if (kind === "musicxml") {
        const revState = createRevisionState(imported, "stale");
        ownershipRef.current = {
          contextEpoch: newEpoch,
          importSeq: myImportSeq,
          arrangeSeq: nextArrangeSeq,
          revisionId: revState.revisionId,
        };
        targetRevisionRef.current = revState;
        setTargetRevision(revState);
        setActiveView("target");
        setSelectedId(imported.events[0]?.id ?? null);
        setArrangeStatusMsg(null);

        const revToken: RevisionActionToken = {
          contextEpoch: newEpoch,
          revisionId: revState.revisionId,
        };
        try {
          const val = await validateRevision(revState.revisionId, revState.score);
          if (!isOwnedRevisionAction(ownershipRef.current, revToken)) {
            return;
          }
          setTargetRevision((prev) =>
            prev && isCurrentRevision(prev, val.revision_id)
              ? applyValidationResponse(prev, val)
              : prev
          );
        } catch (valErr) {
          if (!isOwnedRevisionAction(ownershipRef.current, revToken)) {
            return;
          }
          if (valErr instanceof ApiError) {
            setGlobalError(`校验请求失败 [${valErr.code}]: ${valErr.message}`);
          }
        }
      } else {
        ownershipRef.current = {
          contextEpoch: newEpoch,
          importSeq: myImportSeq,
          arrangeSeq: nextArrangeSeq,
          revisionId: null,
        };
        targetRevisionRef.current = null;
        setTargetRevision(null);
        setActiveView("source");
        setSelectedId(imported.events[0]?.id ?? null);
        setArrangeStatusMsg(
          "已导入原始 MIDI（只读参考，不受 30 音机芯规则拦截）。请点击「生成简洁版」完成改编。"
        );
      }
    } catch (err) {
      if (!isOwnedImport(ownershipRef.current, myImportSeq)) {
        return;
      }
      if (err instanceof ApiError) {
        const detail = err.issues.length > 0 ? ` (${err.issues[0].message})` : "";
        setGlobalError(`导入失败 [${err.code}]: ${err.message}${detail}`);
      } else {
        setGlobalError(`导入失败: ${String(err)}`);
      }
    } finally {
      setImportingSeq((curr) => (curr === myImportSeq ? null : curr));
    }
  };

  const handleArrangeSparse = async () => {
    if (!sourceScore) return;
    const requestedSource = sourceScore;
    const myArrangeSeq = ownershipRef.current.arrangeSeq + 1;
    ownershipRef.current = {
      ...ownershipRef.current,
      arrangeSeq: myArrangeSeq,
    };
    const token: ArrangeOwnershipToken = {
      arrangeSeq: myArrangeSeq,
      contextEpoch: ownershipRef.current.contextEpoch,
      importSeq: ownershipRef.current.importSeq,
      targetRevisionId: ownershipRef.current.revisionId,
    };

    playerRef.current?.stop();
    setGlobalError(null);
    setArrangeBusy(token);
    try {
      const options: { texture: "sparse"; melody_part?: string } = { texture: "sparse" };
      if (melodyPart) options.melody_part = melodyPart;
      const res = await arrangeSparse(requestedSource, options);
      if (!isOwnedArrange(ownershipRef.current, token)) {
        return;
      }

      const selectedCand = res.candidates?.selected;
      if (res.status !== "ok" || !res.variants.sparse) {
        setArrangeSelection(null);
        const reason =
          !Array.isArray(res.changes) && res.changes?.reason
            ? ` (${String(res.changes.reason)})`
            : "";
        setArrangeStatusMsg(
          `真实输入无可行改编解（未生成可导出目标谱）${reason}。可尝试切换主旋律声部或检查音域/速度。`
        );
        return;
      }

      playerRef.current?.stop();
      const sparseScore = res.variants.sparse;
      const tr = Number(selectedCand?.transpose_semitones ?? 0);
      const scale = String(selectedCand?.time_scale ?? "1");
      const chosenPart = String(res.candidates?.melody_part ?? melodyPart ?? "");
      setArrangeSelection({ transpose: tr, timeScale: scale, melodyPart: chosenPart });
      const revState = createRevisionState(sparseScore, "stale");
      ownershipRef.current = {
        ...ownershipRef.current,
        revisionId: revState.revisionId,
      };
      targetRevisionRef.current = revState;
      setTargetRevision(revState);
      setActiveView("target");
      setSelectedId(sparseScore.events[0]?.id ?? null);
      setPlayheadQ(0);
      setPlayheadSec(0);
      playheadSource.set(0);
      setArrangeStatusMsg(
        `已生成简洁版：主旋律=${chosenPart || "auto"}, transpose=${tr}, time_scale=${scale}, 击音=${sparseScore.event_count}`
      );
      setArrangeBusy((curr) => (curr?.arrangeSeq === myArrangeSeq ? null : curr));

      const revToken: RevisionActionToken = {
        contextEpoch: token.contextEpoch,
        revisionId: revState.revisionId,
      };
      setRevActionBusy(revToken);
      try {
        const val = await validateRevision(revState.revisionId, revState.score);
        if (!isOwnedRevisionAction(ownershipRef.current, revToken)) {
          return;
        }
        setTargetRevision((prev) =>
          prev && isCurrentRevision(prev, val.revision_id)
            ? applyValidationResponse(prev, val)
            : prev
        );
      } catch (valErr) {
        if (!isOwnedRevisionAction(ownershipRef.current, revToken)) {
          return;
        }
        if (valErr instanceof ApiError) {
          setGlobalError(`校验请求失败 [${valErr.code}]: ${valErr.message}`);
        }
      } finally {
        setRevActionBusy((curr) =>
          curr && curr.contextEpoch === revToken.contextEpoch && curr.revisionId === revToken.revisionId
            ? null
            : curr
        );
      }
    } catch (err) {
      if (!isOwnedArrange(ownershipRef.current, token)) {
        return;
      }
      if (err instanceof ApiError) {
        setGlobalError(`改编失败 [${err.code}]: ${err.message}`);
      } else {
        setGlobalError(`改编失败: ${String(err)}`);
      }
    } finally {
      setArrangeBusy((curr) => (curr?.arrangeSeq === myArrangeSeq ? null : curr));
    }
  };

  const handleEditNote = useCallback(
    (eventId: string, patch: { midi?: number; onset_q?: string; duration_q?: string }) => {
      const current = targetRevisionRef.current;
      if (!current) return;
      const next = applyScoreEdit(current, eventId, patch);
      if (next === current) return;
      ownershipRef.current = {
        ...ownershipRef.current,
        revisionId: next.revisionId,
      };
      targetRevisionRef.current = next;
      playerRef.current?.updateScoreMetadata(next.score);
      setTargetRevision(next);
    },
    []
  );

  const handleCommitRollNotes = useCallback(
    (nextNotes: Parameters<typeof applyRollCommittedNotes>[1]) => {
      const current = targetRevisionRef.current;
      if (!current) return;
      const next = applyRollCommittedNotes(current, nextNotes, profile.pitches, 4);
      if (next === current) return;
      ownershipRef.current = {
        ...ownershipRef.current,
        revisionId: next.revisionId,
      };
      targetRevisionRef.current = next;
      playerRef.current?.updateScoreMetadata(next.score);
      setTargetRevision(next);
    },
    [profile.pitches]
  );

  const handleValidateCurrent = async () => {
    const rev = targetRevisionRef.current;
    if (!rev) return;
    const token: RevisionActionToken = {
      contextEpoch: ownershipRef.current.contextEpoch,
      revisionId: rev.revisionId,
    };
    setGlobalError(null);
    setRevActionBusy(token);
    setTargetRevision((prev) =>
      prev && isCurrentRevision(prev, token.revisionId)
        ? { ...prev, validation: { ...prev.validation, status: "checking" } }
        : prev
    );
    try {
      const res = await validateRevision(token.revisionId, rev.score);
      if (!isOwnedRevisionAction(ownershipRef.current, token)) {
        return;
      }
      setTargetRevision((prev) =>
        prev && isCurrentRevision(prev, res.revision_id)
          ? applyValidationResponse(prev, res)
          : prev
      );
    } catch (err) {
      if (!isOwnedRevisionAction(ownershipRef.current, token)) {
        return;
      }
      if (err instanceof ApiError) {
        setGlobalError(`校验请求失败 [${err.code}]: ${err.message}`);
      }
    } finally {
      setRevActionBusy((curr) =>
        curr && curr.contextEpoch === token.contextEpoch && curr.revisionId === token.revisionId
          ? null
          : curr
      );
    }
  };

  const handleExportFormat = async (fmt: "midi" | "musicxml") => {
    const rev = targetRevisionRef.current;
    if (!rev) return;
    const token: RevisionActionToken = {
      contextEpoch: ownershipRef.current.contextEpoch,
      revisionId: rev.revisionId,
    };
    setGlobalError(null);
    setRevActionBusy(token);
    setTargetRevision((prev) => applyExportPending(prev ?? rev, fmt, token.revisionId));
    try {
      const result = await exportRevision(token.revisionId, rev.score, fmt);
      if (!isOwnedRevisionAction(ownershipRef.current, token)) {
        return;
      }
      const latest = targetRevisionRef.current;
      if (!isCurrentRevision(latest, token.revisionId) || !isCurrentRevision(latest, result.revisionId)) {
        return;
      }
      triggerBrowserDownload(result.blob, result.filename);
      setTargetRevision((prev) =>
        prev && isCurrentRevision(prev, result.revisionId)
          ? applyExportSuccess(prev, fmt, result.revisionId, result.filename)
          : prev
      );
    } catch (err) {
      if (!isOwnedRevisionAction(ownershipRef.current, token)) {
        return;
      }
      const latest = targetRevisionRef.current;
      if (!isCurrentRevision(latest, token.revisionId)) return;
      if (err instanceof ApiError) {
        if (err.revisionId && !isCurrentRevision(latest, err.revisionId)) return;
        setTargetRevision((prev) =>
          prev
            ? applyExportFailure(prev, fmt, token.revisionId, {
                code: err.code,
                message: err.message,
                issues: err.issues,
              })
            : prev
        );
      } else {
        setTargetRevision((prev) =>
          prev
            ? applyExportFailure(prev, fmt, token.revisionId, {
                code: "export_error",
                message: String(err),
                issues: [],
              })
            : prev
        );
      }
    } finally {
      setRevActionBusy((curr) =>
        curr && curr.contextEpoch === token.contextEpoch && curr.revisionId === token.revisionId
          ? null
          : curr
      );
    }
  };

  const handlePlayPause = async () => {
    if (!displayedScore || !playerRef.current) return;
    if (playing) {
      playerRef.current.pause();
    } else {
      await playerRef.current.playScoreFrom(displayedScore, playheadQ);
    }
  };

  const handleStop = () => {
    playerRef.current?.stop();
  };

  const handleSeek = (q: number) => {
    if (!displayedScore) return;
    const clamped = Math.max(0, Math.min(totalQNum, q));
    playheadSource.set(clamped);
    setPlayheadQ(clamped);
    setPlayheadSec(quarterToSeconds(clamped, displayedScore.tempos));
    playerRef.current?.seekQuarter(displayedScore, clamped);
  };

  const handleTimbreChange = async (nextTimbre: AuditionTimbre) => {
    setTimbre(nextTimbre);
    await playerRef.current?.setTimbre(nextTimbre);
  };

  const jumpToIssue = (issue: IssueWire) => {
    const firstId = issue.event_ids?.[0] ?? null;
    if (firstId) setSelectedId(firstId);
    const onset = issue.onset_q ? fractionToNumber(parseFraction(issue.onset_q)) : 0;
    handleSeek(onset);
    setScrollTrigger((prev) => ({ q: onset, seq: (prev?.seq ?? 0) + 1 }));
  };

  const currentIssues: IssueWire[] =
    targetRevision && activeView === "target" ? targetRevision.validation.issues : [];

  return (
    <div className="workbench-shell">
      <header className="topbar">
        <div className="topbar-left">
          <div className="brand-title">
            <span className="brand-mark">30</span>
            <span>八音盒工作台 · W1</span>
          </div>
          <label className="btn btn-primary upload-label">
            打开 MIDI / MusicXML
            <input
              type="file"
              accept=".mid,.midi,.musicxml,.xml"
              data-testid="score-file-input"
              onChange={handleUploadFile}
              className="sr-only"
            />
          </label>
          {sourceFilename && (
            <span className="file-pill" title={sourceFilename}>
              {sourceFilename} ({sourceKind?.toUpperCase()})
            </span>
          )}
        </div>

        <div className="topbar-center">
          <button
            type="button"
            className="btn"
            data-testid="play-pause-btn"
            disabled={!displayedScore}
            onClick={() => void handlePlayPause()}
          >
            {playing ? "暂停" : "播放"}
          </button>
          <button
            type="button"
            className="btn"
            data-testid="stop-btn"
            disabled={!displayedScore}
            onClick={handleStop}
          >
            停止
          </button>
          <input
            type="range"
            min={0}
            max={Math.max(1, totalQNum)}
            step={0.25}
            value={Math.min(playheadQ, Math.max(1, totalQNum))}
            disabled={!displayedScore}
            data-testid="seek-slider"
            className="seek-slider"
            aria-label="播放位置"
            onChange={(e) => handleSeek(Number(e.target.value))}
          />
          <span className="clock-readout" data-testid="playhead-readout">
            {playheadQ.toFixed(2)}q · {formatTimeSec(playheadSec)}
          </span>
          <label className="timbre-wrap">
            <span>试听音色</span>
            <select
              value={timbre}
              data-testid="timbre-select"
              onChange={(e) => void handleTimbreChange(e.target.value as AuditionTimbre)}
            >
              <option value="music_box">八音盒 (本地合成)</option>
              <option value="piano">柔和钢琴 (本地合成)</option>
            </select>
          </label>
          <div
            className="audio-meter"
            data-testid="audio-meter"
            data-rms={signalStats.lastRms.toFixed(6)}
            data-peak-rms={signalStats.peakRms.toFixed(6)}
            title="Web Audio Analyser 实时信号电平"
          >
            <div
              className="audio-meter-bar"
              style={{ width: `${Math.min(100, Math.round(signalStats.lastRms * 500))}%` }}
            />
            <span className="audio-meter-label">
              RMS {signalStats.lastRms.toFixed(3)} (峰值 {signalStats.peakRms.toFixed(3)})
            </span>
          </div>
        </div>

        <div className="topbar-right">
          <span
            className={`busy-badge busy-${busyKind}`}
            data-testid="busy-indicator"
            data-busy-kind={busyKind}
          >
            {busyKind === "importing"
              ? "正在导入…"
              : busyKind === "arranging"
                ? "正在改编…"
                : busyKind === "checking"
                  ? "处理中…"
                  : "就绪"}
          </span>
          {targetRevision && (
            <>
              <span className="rev-badge" data-testid="revision-badge">
                {targetRevision.revisionId}
              </span>
              <span
                className={`status-badge status-${targetRevision.validation.status}`}
                data-testid="rule-status-badge"
                data-status={targetRevision.validation.status}
              >
                {targetRevision.validation.status === "pass"
                  ? "规则通过"
                  : targetRevision.validation.status === "fail"
                    ? `规则错误 (${targetRevision.validation.issues.length})`
                    : targetRevision.validation.status === "checking"
                      ? "校验中…"
                      : "校验已过期"}
              </span>
              <button
                type="button"
                className="btn"
                data-testid="validate-btn"
                disabled={controlsBusy}
                onClick={() => void handleValidateCurrent()}
              >
                校验规则
              </button>
              <button
                type="button"
                className="btn btn-export"
                data-testid="export-midi-btn"
                disabled={controlsBusy}
                onClick={() => void handleExportFormat("midi")}
              >
                下载 MIDI
              </button>
              <button
                type="button"
                className="btn btn-export"
                data-testid="export-musicxml-btn"
                disabled={controlsBusy}
                onClick={() => void handleExportFormat("musicxml")}
              >
                下载 MusicXML
              </button>
            </>
          )}
        </div>
      </header>

      {globalError && (
        <div className="global-banner global-banner--error" role="alert" data-testid="global-error">
          {globalError}
        </div>
      )}

      <div className="workspace-grid">
        <aside className="sidebar-left">
          <section className="panel-card" data-testid="source-status">
            <h2>1. 源谱与改编</h2>
            {!sourceScore ? (
              <p className="muted-copy">
                请打开 `.mid` / `.midi`（走 Mido → ScoreIR → 简洁版）或已有 `.musicxml` 八音盒谱。
              </p>
            ) : (
              <div className="meta-list">
                <div>
                  <strong>音轨/声部:</strong> {sourceScore.parts.length}（
                  {sourceScore.parts.map((p) => sourceScore.part_names[p] || p).join(", ")}）
                </div>
                <div>
                  <strong>源谱音符:</strong> {sourceScore.event_count} · <strong>总拍数:</strong>{" "}
                  {sourceScore.total_q}q · <strong>小节:</strong> {sourceScore.measure_count}
                </div>
                <div>
                  <strong>速度:</strong>{" "}
                  {sourceScore.tempos.map((t) => `@${t.onset_q}q=${t.quarter_bpm}BPM`).join(" → ")}
                </div>
                {sourceScore.warnings.length > 0 && (
                  <div className="warning-box">
                    <strong>源谱提醒 ({sourceScore.warnings.length}):</strong>
                    <ul>
                      {sourceScore.warnings.slice(0, 4).map((w, idx) => (
                        <li key={idx}>{String(w.message ?? w.code ?? JSON.stringify(w))}</li>
                      ))}
                    </ul>
                  </div>
                )}

                <label className="field-row">
                  <span>主旋律声部</span>
                  <select
                    data-testid="melody-part-select"
                    value={melodyPart}
                    onChange={(e) => setMelodyPart(e.target.value)}
                  >
                    <option value="">自动选择</option>
                    {sourceScore.parts.map((p) => (
                      <option key={p} value={p}>
                        {sourceScore.part_names[p] ? `${p} · ${sourceScore.part_names[p]}` : p}
                      </option>
                    ))}
                  </select>
                </label>

                <button
                  type="button"
                  className="btn btn-primary full-width"
                  data-testid="arrange-sparse-btn"
                  disabled={controlsBusy}
                  onClick={() => void handleArrangeSparse()}
                >
                  {isCurrentArrangeBusy ? "改编中…" : "生成简洁版 (sparse)"}
                </button>

                {arrangeStatusMsg && <div className="info-box">{arrangeStatusMsg}</div>}
              </div>
            )}
          </section>

          <section className="panel-card" data-testid="selected-note-panel">
            <h2>2. 选中音符编辑</h2>
            {!selectedEvent ? (
              <p className="muted-copy">在钢琴卷帘中点击任意音符查看或移动。</p>
            ) : (
              <div className="meta-list">
                <div>
                  <strong>ID:</strong> <code>{selectedEvent.id}</code> · <strong>角色:</strong>{" "}
                  {selectedEvent.role}
                </div>
                <div>
                  <strong>当前音高:</strong> {midiToName(selectedEvent.midi)} (MIDI {selectedEvent.midi})
                </div>
                <div>
                  <strong>起音 / 时值:</strong> {selectedEvent.onset_q}q / {selectedEvent.duration_q}q
                </div>

                {!isReadOnlyView && (
                  <>
                    <div className="nudge-row">
                      <button
                        type="button"
                        className="btn btn-small"
                        data-testid="pitch-down-btn"
                        onClick={() =>
                          handleEditNote(selectedEvent.id, {
                            midi: stepAllowedPitch(selectedEvent.midi, -1, profile.pitches),
                          })
                        }
                      >
                        音高 -1
                      </button>
                      <button
                        type="button"
                        className="btn btn-small"
                        data-testid="pitch-up-btn"
                        onClick={() =>
                          handleEditNote(selectedEvent.id, {
                            midi: stepAllowedPitch(selectedEvent.midi, 1, profile.pitches),
                          })
                        }
                      >
                        音高 +1
                      </button>
                    </div>

                    <label className="field-row">
                      <span>指定 30 音高</span>
                      <select
                        data-testid="selected-pitch-select"
                        value={selectedEvent.midi}
                        onChange={(e) =>
                          handleEditNote(selectedEvent.id, { midi: Number(e.target.value) })
                        }
                      >
                        {!profile.pitches.includes(selectedEvent.midi) && (
                          <option value={selectedEvent.midi}>
                            {midiToName(selectedEvent.midi)} ({selectedEvent.midi} · 超出机芯)
                          </option>
                        )}
                        {profile.pitches.map((p) => (
                          <option key={p} value={p}>
                            {midiToName(p)} (MIDI {p})
                          </option>
                        ))}
                      </select>
                    </label>

                    <div className="nudge-row">
                      <button
                        type="button"
                        className="btn btn-small"
                        data-testid="onset-minus-one-btn"
                        onClick={() => {
                          const next = subFraction(
                            parseFraction(selectedEvent.onset_q),
                            { n: 1n, d: 1n }
                          );
                          handleEditNote(selectedEvent.id, { onset_q: formatFraction(next) });
                        }}
                      >
                        -1q
                      </button>
                      <button
                        type="button"
                        className="btn btn-small"
                        data-testid="onset-minus-half-btn"
                        onClick={() => {
                          const next = subFraction(
                            parseFraction(selectedEvent.onset_q),
                            { n: 1n, d: 2n }
                          );
                          handleEditNote(selectedEvent.id, { onset_q: formatFraction(next) });
                        }}
                      >
                        -1/2q
                      </button>
                      <button
                        type="button"
                        className="btn btn-small"
                        data-testid="onset-plus-half-btn"
                        onClick={() => {
                          const next = addFraction(
                            parseFraction(selectedEvent.onset_q),
                            { n: 1n, d: 2n }
                          );
                          handleEditNote(selectedEvent.id, { onset_q: formatFraction(next) });
                        }}
                      >
                        +1/2q
                      </button>
                      <button
                        type="button"
                        className="btn btn-small"
                        data-testid="onset-plus-one-btn"
                        onClick={() => {
                          const next = addFraction(
                            parseFraction(selectedEvent.onset_q),
                            { n: 1n, d: 1n }
                          );
                          handleEditNote(selectedEvent.id, { onset_q: formatFraction(next) });
                        }}
                      >
                        +1q
                      </button>
                    </div>

                    <form
                      className="inline-form"
                      onSubmit={(ev) => {
                        ev.preventDefault();
                        try {
                          const normalized = formatFraction(parseFraction(onsetDraft));
                          handleEditNote(selectedEvent.id, { onset_q: normalized });
                        } catch {
                          setGlobalError(`无效分数拍位: '${onsetDraft}'`);
                        }
                      }}
                    >
                      <input
                        type="text"
                        value={onsetDraft}
                        data-testid="onset-exact-input"
                        aria-label="精确起音分数拍"
                        onChange={(e) => setOnsetDraft(e.target.value)}
                      />
                      <button type="submit" className="btn btn-small">
                        应用拍位
                      </button>
                    </form>
                  </>
                )}
              </div>
            )}
          </section>
        </aside>

        <main className="roll-stage">
          <div className="stage-toolbar">
            <div className="view-tabs">
              {targetRevision && (
                <button
                  type="button"
                  className={`tab-btn ${activeView === "target" ? "active" : ""}`}
                  onClick={() => {
                    playerRef.current?.stop();
                    setActiveView("target");
                  }}
                >
                  目标八音盒谱 ({targetRevision.score.event_count} 音 · 可编辑)
                </button>
              )}
              {sourceScore && (
                <button
                  type="button"
                  className={`tab-btn ${activeView === "source" ? "active" : ""}`}
                  onClick={() => {
                    playerRef.current?.stop();
                    setActiveView("source");
                  }}
                >
                  原始源谱 ({sourceScore.event_count} 音 · 只读参照)
                </button>
              )}
            </div>

            <div className="zoom-wrap">
              <span>卷帘缩放:</span>
              <input
                type="range"
                min={14}
                max={64}
                step={2}
                value={zoomPxPerQ}
                onChange={(e) => setZoomPxPerQ(Number(e.target.value))}
              />
              <span>{zoomPxPerQ}px/q</span>
            </div>
          </div>

          <div className="roll-note-banner">
            采用 <code>@audio-ui/react</code> 连续卷帘（F3–A6）并禁用非 30 音机芯行；试听音色切换不改写导出谱及 MIDI Program 10 标记。
          </div>

          {!displayedScore ? (
            <div className="empty-stage">
              <p>请从左上角打开本地 MIDI 或 MusicXML 开始。</p>
            </div>
          ) : (
            <WorkbenchPianoRoll
              score={displayedScore}
              allowedPitches={profile.pitches}
              readOnly={isReadOnlyView}
              selectedId={selectedId}
              issues={currentIssues}
              playheadSource={playheadSource}
              zoomPxPerQ={zoomPxPerQ}
              scrollTrigger={scrollTrigger}
              onSelectNote={(id) => setSelectedId(id)}
              onSeekQuarter={handleSeek}
              onPreviewPitch={(midi) => void playerRef.current?.previewNote(midi)}
              onCommitRollNotes={handleCommitRollNotes}
            />
          )}
        </main>

        <aside className="sidebar-right">
          <section className="panel-card">
            <h2>3. 机芯规则与问题定位</h2>
            {!targetRevision ? (
              <p className="muted-copy">生成目标八音盒谱或导入 MusicXML 后显示。</p>
            ) : (
              <div className="meta-list">
                <div>
                  <strong>目标谱:</strong> {targetRevision.score.event_count} 音 ·{" "}
                  {targetRevision.score.tempos.map((t) => `${t.quarter_bpm} BPM`).join(", ")}
                </div>
                {arrangeSelection && (
                  <div className="muted-copy">
                    主旋律 {arrangeSelection.melodyPart} · 移调 {arrangeSelection.transpose} 半音 · 时值倍率{" "}
                    {arrangeSelection.timeScale}
                  </div>
                )}

                {targetRevision.validation.status === "stale" && (
                  <div className="stale-box">
                    曲谱已修改为 <code>{targetRevision.revisionId}</code>，旧校验已失效。请点击「校验规则」或直接导出前重校。
                  </div>
                )}

                <div data-testid="rule-issues-list" className="issues-list">
                  {targetRevision.validation.issues.length === 0 ? (
                    <div className="muted-copy">
                      {targetRevision.validation.status === "pass"
                        ? "全部满足 30 音、BPM 100–220 与同音 ≥1q 约束。"
                        : "暂无问题列表。"}
                    </div>
                  ) : (
                    targetRevision.validation.issues.map((issue, i) => (
                      <button
                        type="button"
                        key={`${issue.code}-${i}`}
                        data-testid="rule-issue-item"
                        className="issue-card"
                        onClick={() => jumpToIssue(issue)}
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
            <h2>4. 独立格式导出与回读</h2>
            {!targetRevision ? (
              <p className="muted-copy">导出与双格式回读状态分别独立显示。</p>
            ) : (
              <div className="readback-cards">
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
                      className="issue-card"
                      onClick={() => jumpToIssue(iss)}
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
                      className="issue-card"
                      onClick={() => jumpToIssue(iss)}
                    >
                      {iss.code}: {iss.message}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </section>
        </aside>
      </div>
    </div>
  );
};
