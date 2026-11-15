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
import {
  addMeasureCommand,
  applyScoreMutationCommand,
  commitRevisionEdit,
  copySelectionToClipboard,
  createEditorSession,
  deleteNotesOnScore,
  insertNoteOnScore,
  moveNotesOnScore,
  pasteClipboardOnScore,
  redoEditor,
  setSingleTempoBpmCommand,
  undoEditor,
  type EditorSession,
  type NoteClipboardItem,
} from "./editorCommands";
import { createPlayheadSource, WorkbenchPianoRoll, type CommitRollMeta } from "./pianoRoll";
import {
  clampVolume,
  computeLoopWindowSec,
  WorkbenchPlayer,
  type AudioSignalStats,
  type AuditionTimbre,
} from "./playback";
import {
  buildProjectSnapshot,
  cleanFilenameOnly,
  loadRecentProject,
  parseProjectFile,
  saveProject,
  serializeProjectFile,
  type PreviewSettingsV1,
  type ProjectSourceV1,
  type ProjectV1,
} from "./projectStore";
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
  isSingleTempoScore,
  midiToName,
  normalizeFraction,
  parseFraction,
  quarterToSeconds,
  stepAllowedPitch,
  subFraction,
  type ArrangeOwnershipToken,
  type FractionVal,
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

function makeProjectId(): string {
  return `proj_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function createInitialBlankScore(): ScoreWire {
  return {
    schema_version: 1,
    source_sha256: null,
    parts: ["P1"],
    part_names: { P1: "Music Box" },
    total_q: "4",
    measure_count: 1,
    event_count: 0,
    measures: [
      {
        measure_index: 0,
        measure: "1",
        start_q: "0",
        end_q: "4",
        length_q: "4",
        nominal_q: "4",
        beats: 4,
        beat_type: 4,
        implicit: false,
      },
    ],
    tempos: [{ onset_q: "0", quarter_bpm: "120", source: "score" }],
    events: [],
    warnings: [],
    unsupported_issues: [],
    metadata: { title: "未命名八音盒作品", manual: true },
  };
}

type PendingUnsavedAction =
  | { type: "new" }
  | {
      type: "import_result";
      fileName: string;
      kind: "midi" | "musicxml";
      imported: ScoreWire;
      openMode: "auto_piano" | "box_draft";
    }
  | { type: "open_project"; project: ProjectV1 };

export const App: React.FC = () => {
  const [profile, setProfile] = useState<ProfileWire>({
    id: "musicbox-30-v1",
    pitches: FALLBACK_ALLOWED_PITCHES,
    min_bpm: 100,
    max_bpm: 220,
    min_repeat_q: "1",
  });

  const [projectId, setProjectId] = useState<string>(() => makeProjectId());
  const [projectTitle, setProjectTitle] = useState<string>("未命名八音盒作品");
  const [projectMode, setProjectMode] = useState<ProjectV1["mode"]>("manual");
  const [initialVariants, setInitialVariants] = useState<Record<string, ScoreWire>>({});
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState<boolean>(false);
  const [pendingAction, setPendingAction] = useState<PendingUnsavedAction | null>(null);
  const [autosaveError, setAutosaveError] = useState<string | null>(null);

  const [sourceFilename, setSourceFilename] = useState<string | null>(null);
  const [sourceKind, setSourceKind] = useState<"midi" | "musicxml" | null>(null);
  const [sourceScore, setSourceScore] = useState<ScoreWire | null>(null);

  const [editorSession, setEditorSession] = useState<EditorSession>(() => createEditorSession(null));
  const targetRevision = editorSession.present;
  const [activeView, setActiveView] = useState<"target" | "source">("target");

  const [melodyPart, setMelodyPart] = useState<string>("");
  const [arrangeStatusMsg, setArrangeStatusMsg] = useState<string | null>(null);
  const [arrangeSelection, setArrangeSelection] = useState<{
    transpose: number;
    timeScale: string;
    melodyPart: string;
  } | null>(null);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [editorNotice, setEditorNotice] = useState<string | null>(null);
  const [activeContextEpoch, setActiveContextEpoch] = useState<number>(0);
  const [latestImportSeq, setLatestImportSeq] = useState<number>(0);
  const [importingSeq, setImportingSeq] = useState<number | null>(null);
  const [arrangeBusy, setArrangeBusy] = useState<ArrangeOwnershipToken | null>(null);
  const [revActionBusy, setRevActionBusy] = useState<RevisionActionToken | null>(null);

  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const selectedId = selectedIds[0] ?? null;
  const [clipboard, setClipboard] = useState<NoteClipboardItem[]>([]);
  const [onsetDraft, setOnsetDraft] = useState<string>("");
  const [bpmDraft, setBpmDraft] = useState<string>("120");
  const [zoomPxPerQ, setZoomPxPerQ] = useState<number>(36);
  const [snapDen, setSnapDen] = useState<number>(4);
  const [rollTool, setRollTool] = useState<"draw" | "select">("draw");
  const [activePaletteMidi, setActivePaletteMidi] = useState<number>(72);
  const [scrollTrigger, setScrollTrigger] = useState<{
    q: number;
    midi?: number | null;
    seq: number;
  } | null>(null);

  const [timbre, setTimbre] = useState<AuditionTimbre>("music_box");
  const [volume, setVolume] = useState<number>(0.75);
  const [loopEnabled, setLoopEnabled] = useState<boolean>(false);
  const [loopStartQ, setLoopStartQ] = useState<number>(0);
  const [loopEndQ, setLoopEndQ] = useState<number>(4);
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
    volume: 0.75,
    loopEnabled: false,
    loopStartQ: 0,
    loopEndQ: 4,
  });

  const playheadSource = useMemo(() => createPlayheadSource(), []);
  const playerRef = useRef<WorkbenchPlayer | null>(null);
  const editorSessionRef = useRef<EditorSession>(editorSession);
  editorSessionRef.current = editorSession;
  const targetRevisionRef = useRef<WorkbenchRevisionState | null>(targetRevision);
  targetRevisionRef.current = targetRevision;
  const hasUnsavedChangesRef = useRef<boolean>(hasUnsavedChanges);
  hasUnsavedChangesRef.current = hasUnsavedChanges;
  const sourceScoreRef = useRef<ScoreWire | null>(sourceScore);
  sourceScoreRef.current = sourceScore;
  const ownershipRef = useRef<WorkspaceOwnership>(createInitialOwnership());

  const updateHasUnsavedChanges = useCallback((next: boolean) => {
    hasUnsavedChangesRef.current = next;
    setHasUnsavedChanges(next);
  }, []);

  const updateSourceScore = useCallback((next: ScoreWire | null) => {
    sourceScoreRef.current = next;
    setSourceScore(next);
  }, []);

  const claimImportOwnership = useCallback(() => {
    const myImportSeq = ownershipRef.current.importSeq + 1;
    ownershipRef.current = {
      ...ownershipRef.current,
      importSeq: myImportSeq,
    };
    setLatestImportSeq(myImportSeq);
    setImportingSeq(myImportSeq);
    return myImportSeq;
  }, []);
  const userInteractedRef = useRef<boolean>(false);
  const autosaveSeqRef = useRef<number>(0);
  const pendingRestoreHydrationRef = useRef<boolean>(false);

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

  const allowedSet = useMemo(() => new Set(profile.pitches), [profile.pitches]);

  const currentPreviewSettings: PreviewSettingsV1 = useMemo(
    () => ({
      timbre,
      volume,
      loopEnabled,
      loopStartQ,
      loopEndQ,
    }),
    [timbre, volume, loopEnabled, loopStartQ, loopEndQ]
  );

  const buildCurrentProjectSnapshot = useCallback((): ProjectV1 | null => {
    const activeRev = targetRevisionRef.current;
    const scoreToSave = activeRev?.score ?? sourceScore;
    if (!scoreToSave) return null;
    const srcSnap: ProjectSourceV1 | null =
      projectMode !== "manual" && sourceScore && sourceFilename && sourceKind
        ? {
            filename: sourceFilename,
            kind: sourceKind,
            score: sourceScore,
          }
        : null;
    return buildProjectSnapshot({
      projectId,
      title: projectTitle,
      mode: projectMode,
      source: srcSnap,
      variants: projectMode === "manual" ? {} : initialVariants,
      activeScore: scoreToSave,
      melodyPart,
      arrangeSelection,
      previewSettings: {
        timbre,
        volume,
        loopEnabled,
        loopStartQ,
        loopEndQ,
      },
    });
  }, [
    projectId,
    projectTitle,
    projectMode,
    sourceScore,
    sourceFilename,
    sourceKind,
    initialVariants,
    melodyPart,
    arrangeSelection,
    timbre,
    volume,
    loopEnabled,
    loopStartQ,
    loopEndQ,
  ]);

  const persistSnapshotToIdb = useCallback(async (snapshot: ProjectV1) => {
    const seq = ++autosaveSeqRef.current;
    try {
      await saveProject(snapshot);
      if (seq === autosaveSeqRef.current) {
        setAutosaveError(null);
      }
    } catch (err) {
      if (seq === autosaveSeqRef.current) {
        setAutosaveError(
          `本地自动保存失败 (${err instanceof Error ? err.message : String(err)})。请立即下载 .musicbox.json 备份以免丢失修改。`
        );
      }
    }
  }, []);

  useEffect(() => {
    if (pendingRestoreHydrationRef.current) {
      pendingRestoreHydrationRef.current = false;
      return;
    }
    if (!userInteractedRef.current) return;
    const snap = buildCurrentProjectSnapshot();
    if (!snap) return;
    void persistSnapshotToIdb(snap);
  }, [
    targetRevision,
    sourceScore,
    currentPreviewSettings,
    projectTitle,
    buildCurrentProjectSnapshot,
    persistSnapshotToIdb,
  ]);

  const validateRevisionOwned = useCallback(
    async (revState: WorkbenchRevisionState, expectedEpoch: number) => {
      const revToken: RevisionActionToken = {
        contextEpoch: expectedEpoch,
        revisionId: revState.revisionId,
      };
      setRevActionBusy(revToken);
      setEditorSession((curr) =>
        curr.present && isCurrentRevision(curr.present, revToken.revisionId)
          ? {
              ...curr,
              present: {
                ...curr.present,
                validation: { ...curr.present.validation, status: "checking" },
              },
            }
          : curr
      );
      try {
        const val = await validateRevision(revState.revisionId, revState.score);
        if (!isOwnedRevisionAction(ownershipRef.current, revToken)) {
          return;
        }
        setEditorSession((curr) => {
          if (!curr.present || !isCurrentRevision(curr.present, val.revision_id)) {
            return curr;
          }
          const updated = applyValidationResponse(curr.present, val);
          targetRevisionRef.current = updated;
          return { ...curr, present: updated };
        });
      } catch (valErr) {
        if (!isOwnedRevisionAction(ownershipRef.current, revToken)) {
          return;
        }
        if (valErr instanceof ApiError) {
          setGlobalError(`校验请求失败 [${valErr.code}]: ${valErr.message}`);
        }
      } finally {
        setRevActionBusy((curr) =>
          curr &&
          curr.contextEpoch === revToken.contextEpoch &&
          curr.revisionId === revToken.revisionId
            ? null
            : curr
        );
      }
    },
    []
  );

  const activateProject = useCallback(
    (project: ProjectV1, markClean = true) => {
      const newEpoch = ownershipRef.current.contextEpoch + 1;
      const nextImportSeq = ownershipRef.current.importSeq + 1;
      const nextArrangeSeq = ownershipRef.current.arrangeSeq + 1;

      playerRef.current?.stop();
      setGlobalError(null);
      setEditorNotice(null);
      setPendingAction(null);
      setImportingSeq(null);
      setArrangeBusy(null);
      setRevActionBusy(null);
      setArrangeStatusMsg(null);
      setActiveContextEpoch(newEpoch);
      setLatestImportSeq(nextImportSeq);

      setProjectId(project.project_id);
      setProjectTitle(project.title);
      setProjectMode(project.mode);
      setInitialVariants(project.variants ?? {});

      if (project.source) {
        setSourceFilename(project.source.filename);
        setSourceKind(project.source.kind);
        updateSourceScore(project.source.score);
      } else {
        setSourceFilename(null);
        setSourceKind(null);
        updateSourceScore(null);
      }

      setMelodyPart(project.active_revision.melody_part ?? "");
      setArrangeSelection(project.active_revision.arrange_selection ?? null);

      const ps = project.preview_settings;
      setTimbre(ps.timbre);
      setVolume(ps.volume);
      setLoopEnabled(ps.loopEnabled);
      setLoopStartQ(ps.loopStartQ);
      setLoopEndQ(ps.loopEndQ);
      if (playerRef.current) {
        void playerRef.current.setTimbre(ps.timbre);
        playerRef.current.setVolume(ps.volume);
        playerRef.current.setLoop(ps.loopEnabled, ps.loopStartQ, ps.loopEndQ);
      }

      // Always mint fresh runtime revision ID and mark stale -> re-run rules on server
      const freshRev = createRevisionState(project.active_revision.score, "stale");
      const freshSession = createEditorSession(freshRev);
      ownershipRef.current = {
        contextEpoch: newEpoch,
        importSeq: nextImportSeq,
        arrangeSeq: nextArrangeSeq,
        revisionId: freshRev.revisionId,
      };
      editorSessionRef.current = freshSession;
      targetRevisionRef.current = freshRev;
      setEditorSession(freshSession);
      setActiveView("target");
      setSelectedIds(freshRev.score.events[0] ? [freshRev.score.events[0].id] : []);
      setPlayheadQ(0);
      setPlayheadSec(0);
      playheadSource.set(0);
      updateHasUnsavedChanges(!markClean);
      setBpmDraft(freshRev.score.tempos[0]?.quarter_bpm ?? "120");
      playerRef.current?.updateScoreMetadata(freshRev.score);

      void validateRevisionOwned(freshRev, newEpoch);
    },
    [playheadSource, updateHasUnsavedChanges, updateSourceScore, validateRevisionOwned]
  );

  useEffect(() => {
    void fetchProfile()
      .then((p) => setProfile(p))
      .catch(() => {
        // Fallback already initialized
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
    player.setVolume(volume);
    player.setLoop(loopEnabled, loopStartQ, loopEndQ);
    playerRef.current = player;
    return () => {
      player.dispose();
      playerRef.current = null;
    };
  }, [playheadSource]);

  // Async IndexedDB recent-project restore on boot with race guard
  useEffect(() => {
    const mountOwnership = { ...ownershipRef.current };
    let cancelled = false;
    void loadRecentProject().then((recent) => {
      if (cancelled || !recent) return;
      if (
        userInteractedRef.current ||
        ownershipRef.current.contextEpoch !== mountOwnership.contextEpoch ||
        ownershipRef.current.importSeq !== mountOwnership.importSeq ||
        ownershipRef.current.revisionId !== mountOwnership.revisionId
      ) {
        return;
      }
      pendingRestoreHydrationRef.current = true;
      userInteractedRef.current = true;
      activateProject(recent, true);
      setEditorNotice(`已从浏览器缓存自动恢复最近工程「${recent.title}」`);
    });
    return () => {
      cancelled = true;
    };
  }, [activateProject]);

  const displayedScore: ScoreWire | null = useMemo(() => {
    if (activeView === "source" || !targetRevision) return sourceScore;
    return targetRevision.score;
  }, [activeView, sourceScore, targetRevision]);

  const isReadOnlyView = activeView === "source" || !targetRevision;

  const selectedEvent = useMemo(() => {
    if (!displayedScore || !selectedId) return null;
    return displayedScore.events.find((e) => e.id === selectedId) ?? null;
  }, [displayedScore, selectedId]);

  const outOfRangeEvents = useMemo(() => {
    if (!targetRevision) return [];
    return targetRevision.score.events.filter((ev) => !allowedSet.has(ev.midi));
  }, [targetRevision, allowedSet]);

  useEffect(() => {
    setOnsetDraft(selectedEvent?.onset_q ?? "");
  }, [selectedEvent?.id, selectedEvent?.onset_q]);

  useEffect(() => {
    if (targetRevision?.score.tempos[0]) {
      setBpmDraft(targetRevision.score.tempos[0].quarter_bpm);
    }
  }, [targetRevision?.revisionId, targetRevision?.score.tempos]);

  const totalQNum = useMemo(
    () => (displayedScore ? fractionToNumber(parseFraction(displayedScore.total_q)) : 4),
    [displayedScore]
  );

  const loopDurationSec = useMemo(() => {
    if (!displayedScore || loopEndQ <= loopStartQ) return 0;
    return computeLoopWindowSec(loopStartQ, loopEndQ, displayedScore.tempos).durationSec;
  }, [displayedScore, loopStartQ, loopEndQ]);

  const syncSessionCommit = useCallback(
    (nextSession: EditorSession, nextSelectedIds?: string[]) => {
      const present = nextSession.present;
      if (!present) return;
      userInteractedRef.current = true;
      ownershipRef.current = {
        ...ownershipRef.current,
        revisionId: present.revisionId,
      };
      editorSessionRef.current = nextSession;
      targetRevisionRef.current = present;
      setEditorSession(nextSession);
      playerRef.current?.updateScoreMetadata(present.score);
      updateHasUnsavedChanges(true);
      setEditorNotice(null);
      if (nextSelectedIds !== undefined) {
        setSelectedIds(nextSelectedIds);
      }
    },
    [updateHasUnsavedChanges]
  );

  const executeBlankNewScore = useCallback(() => {
    const blank = createInitialBlankScore();
    const newEpoch = ownershipRef.current.contextEpoch + 1;
    const nextImportSeq = ownershipRef.current.importSeq + 1;
    const nextArrangeSeq = ownershipRef.current.arrangeSeq + 1;
    const revState = createRevisionState(blank, "stale");
    const session = createEditorSession(revState);

    userInteractedRef.current = true;
    playerRef.current?.stop();
    setGlobalError(null);
    setEditorNotice("已创建空白 4/4（120 BPM）八音盒工程。");
    setPendingAction(null);
    setImportingSeq(null);
    setArrangeBusy(null);
    setRevActionBusy(null);
    setArrangeStatusMsg(null);
    setArrangeSelection(null);
    setActiveContextEpoch(newEpoch);
    setLatestImportSeq(nextImportSeq);

    setProjectId(makeProjectId());
    setProjectTitle("未命名八音盒作品");
    setProjectMode("manual");
    setInitialVariants({});
    setSourceFilename(null);
    setSourceKind(null);
    updateSourceScore(null);
    setMelodyPart("");

    ownershipRef.current = {
      contextEpoch: newEpoch,
      importSeq: nextImportSeq,
      arrangeSeq: nextArrangeSeq,
      revisionId: revState.revisionId,
    };
    editorSessionRef.current = session;
    targetRevisionRef.current = revState;
    setEditorSession(session);
    setActiveView("target");
    setSelectedIds([]);
    setPlayheadQ(0);
    setPlayheadSec(0);
    playheadSource.set(0);
    setLoopStartQ(0);
    setLoopEndQ(4);
    playerRef.current?.setLoop(loopEnabled, 0, 4);
    setBpmDraft("120");
    updateHasUnsavedChanges(false);
    playerRef.current?.updateScoreMetadata(blank);
  }, [loopEnabled, playheadSource, updateHasUnsavedChanges, updateSourceScore]);

  const commitImportedScore = useCallback(
    async (params: {
      fileName: string;
      kind: "midi" | "musicxml";
      imported: ScoreWire;
      openMode: "auto_piano" | "box_draft";
    }) => {
      const { fileName, kind, imported, openMode } = params;
      const newEpoch = ownershipRef.current.contextEpoch + 1;
      const nextArrangeSeq = ownershipRef.current.arrangeSeq + 1;
      const myImportSeq = ownershipRef.current.importSeq;

      userInteractedRef.current = true;
      playerRef.current?.stop();
      setGlobalError(null);
      setEditorNotice(null);
      setArrangeBusy(null);
      setRevActionBusy(null);
      setArrangeSelection(null);
      setProjectId(makeProjectId());
      setProjectTitle(cleanFilenameOnly(fileName, "未命名八音盒作品").replace(/\.[^.]+$/, "") || "未命名八音盒作品");
      setInitialVariants({});
      setSourceFilename(fileName);
      setSourceKind(kind);
      updateSourceScore(imported);
      setMelodyPart("");
      setPlayheadQ(0);
      setPlayheadSec(0);
      playheadSource.set(0);
      setActiveContextEpoch(newEpoch);
      updateHasUnsavedChanges(false);

      const defaultLoopEnd = Math.min(4, Math.max(1, fractionToNumber(parseFraction(imported.total_q))));
      setLoopStartQ(0);
      setLoopEndQ(defaultLoopEnd);
      playerRef.current?.setLoop(loopEnabled, 0, defaultLoopEnd);

      const openDirectAsDraft = openMode === "box_draft" || kind === "musicxml";
      if (openDirectAsDraft) {
        const revState = createRevisionState(imported, "stale");
        const session = createEditorSession(revState);
        ownershipRef.current = {
          contextEpoch: newEpoch,
          importSeq: myImportSeq,
          arrangeSeq: nextArrangeSeq,
          revisionId: revState.revisionId,
        };
        editorSessionRef.current = session;
        targetRevisionRef.current = revState;
        setProjectMode("draft_import");
        setEditorSession(session);
        setActiveView("target");
        setSelectedIds(imported.events[0] ? [imported.events[0].id] : []);
        setArrangeStatusMsg(
          openMode === "box_draft"
            ? "已作为可编辑盒谱草稿打开（保留原音及越界音；导出前仍须通过机芯校验）。"
            : null
        );
        playerRef.current?.updateScoreMetadata(imported);
        await validateRevisionOwned(revState, newEpoch);
      } else {
        const emptySess = createEditorSession(null);
        ownershipRef.current = {
          contextEpoch: newEpoch,
          importSeq: myImportSeq,
          arrangeSeq: nextArrangeSeq,
          revisionId: null,
        };
        editorSessionRef.current = emptySess;
        targetRevisionRef.current = null;
        setProjectMode("arranged");
        setEditorSession(emptySess);
        setActiveView("source");
        setSelectedIds(imported.events[0] ? [imported.events[0].id] : []);
        setArrangeStatusMsg(
          "已导入原始 MIDI（只读参考，不受 30 音机芯规则拦截）。请点击「生成简洁版」完成改编。"
        );
      }
    },
    [loopEnabled, playheadSource, updateHasUnsavedChanges, updateSourceScore, validateRevisionOwned]
  );

  const handleSaveProjectDownload = useCallback(() => {
    const snap = buildCurrentProjectSnapshot();
    if (!snap) return;
    const jsonStr = serializeProjectFile(snap);
    const blob = new Blob([jsonStr], { type: "application/json;charset=utf-8" });
    const safeName = (snap.title || "musicbox_project").replace(/[<>:"/\\|?*]+/g, "_");
    triggerBrowserDownload(blob, `${safeName}.musicbox.json`);
    updateHasUnsavedChanges(false);
    setEditorNotice(`已保存工程文件 ${safeName}.musicbox.json`);
    void persistSnapshotToIdb(snap);
  }, [buildCurrentProjectSnapshot, persistSnapshotToIdb, updateHasUnsavedChanges]);

  const handleRequestNewScore = () => {
    if (hasUnsavedChangesRef.current && (targetRevisionRef.current || sourceScoreRef.current)) {
      setPendingAction({ type: "new" });
      return;
    }
    executeBlankNewScore();
  };

  const handleUploadWithMode = async (
    e: React.ChangeEvent<HTMLInputElement>,
    openMode: "auto_piano" | "box_draft"
  ) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;

    userInteractedRef.current = true;
    const myImportSeq = claimImportOwnership();
    setGlobalError(null);

    try {
      const lower = file.name.toLowerCase();
      const kind: "midi" | "musicxml" =
        lower.endsWith(".mid") || lower.endsWith(".midi") ? "midi" : "musicxml";
      const res = await importScoreFile(file);
      if (!isOwnedImport(ownershipRef.current, myImportSeq)) {
        return;
      }

      if (hasUnsavedChangesRef.current && (targetRevisionRef.current || sourceScoreRef.current)) {
        setImportingSeq((curr) => (curr === myImportSeq ? null : curr));
        setPendingAction({
          type: "import_result",
          fileName: file.name,
          kind,
          imported: res.score,
          openMode,
        });
        return;
      }

      await commitImportedScore({
        fileName: file.name,
        kind,
        imported: res.score,
        openMode,
      });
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

  const handleOpenProjectFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;

    userInteractedRef.current = true;
    const myImportSeq = claimImportOwnership();
    setGlobalError(null);
    try {
      const text = await file.text();
      if (!isOwnedImport(ownershipRef.current, myImportSeq)) {
        return;
      }
      const parsed = parseProjectFile(text);
      if (!isOwnedImport(ownershipRef.current, myImportSeq)) {
        return;
      }
      if (hasUnsavedChangesRef.current && (targetRevisionRef.current || sourceScoreRef.current)) {
        setImportingSeq((curr) => (curr === myImportSeq ? null : curr));
        setPendingAction({ type: "open_project", project: parsed });
        return;
      }
      activateProject(parsed, true);
      setEditorNotice(`已加载工程「${parsed.title}」（已重新签发修订号并待校验）`);
    } catch (err) {
      if (!isOwnedImport(ownershipRef.current, myImportSeq)) {
        return;
      }
      setGlobalError(`打开工程失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setImportingSeq((curr) => (curr === myImportSeq ? null : curr));
    }
  };

  const resolvePendingAction = async (choice: "save" | "discard" | "cancel") => {
    const action = pendingAction;
    if (!action) return;
    if (choice === "cancel") {
      setPendingAction(null);
      return;
    }
    if (choice === "save") {
      handleSaveProjectDownload();
    }
    setPendingAction(null);
    if (action.type === "new") {
      executeBlankNewScore();
    } else if (action.type === "import_result") {
      await commitImportedScore(action);
    } else if (action.type === "open_project") {
      activateProject(action.project, true);
      setEditorNotice(`已加载工程「${action.project.title}」`);
    }
  };

  const handleArrangeSparse = async () => {
    if (!sourceScore) return;
    userInteractedRef.current = true;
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
      setProjectMode("arranged");
      setInitialVariants({ sparse: sparseScore });
      setArrangeSelection({ transpose: tr, timeScale: scale, melodyPart: chosenPart });

      const revState = createRevisionState(sparseScore, "stale");
      const session = createEditorSession(revState);
      ownershipRef.current = {
        ...ownershipRef.current,
        revisionId: revState.revisionId,
      };
      editorSessionRef.current = session;
      targetRevisionRef.current = revState;
      setEditorSession(session);
      setActiveView("target");
      setSelectedIds(sparseScore.events[0] ? [sparseScore.events[0].id] : []);
      setPlayheadQ(0);
      setPlayheadSec(0);
      playheadSource.set(0);
      updateHasUnsavedChanges(true);
      setArrangeStatusMsg(
        `已生成简洁版：主旋律=${chosenPart || "auto"}, transpose=${tr}, time_scale=${scale}, 击音=${sparseScore.event_count}`
      );
      setArrangeBusy((curr) => (curr?.arrangeSeq === myArrangeSeq ? null : curr));

      await validateRevisionOwned(revState, token.contextEpoch);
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
      const session = editorSessionRef.current;
      const current = session.present;
      if (!current) return;
      const next = applyScoreEdit(current, eventId, patch);
      if (next === current) return;
      syncSessionCommit(commitRevisionEdit(session, next));
    },
    [syncSessionCommit]
  );

  const handleCommitRollNotes = useCallback(
    (nextNotes: Parameters<typeof applyRollCommittedNotes>[1], meta?: CommitRollMeta) => {
      const session = editorSessionRef.current;
      const current = session.present;
      if (!current) return;

      if (meta?.editKind === "remove") {
        const remainingIds = new Set(nextNotes.map((n) => String(n.id)));
        const deletedIds = current.score.events
          .filter((ev) => !remainingIds.has(ev.id))
          .map((ev) => ev.id);
        if (deletedIds.length === 0) return;
        const mutRes = applyScoreMutationCommand(session, (sc) => deleteNotesOnScore(sc, deletedIds));
        if (mutRes.changed) {
          syncSessionCommit(mutRes.session, []);
        }
        return;
      }

      const next = applyRollCommittedNotes(
        current,
        nextNotes,
        profile.pitches,
        snapDen,
        meta?.baselineNotes,
        meta?.editKind
      );
      if (next === current) return;
      syncSessionCommit(commitRevisionEdit(session, next));
    },
    [profile.pitches, snapDen, syncSessionCommit]
  );

  const handleInsertNoteAtCell = useCallback(
    (midi: number, onsetQStr: string) => {
      const session = editorSessionRef.current;
      if (!session.present || isReadOnlyView) return;
      let createdId: string | null = null;
      const res = applyScoreMutationCommand(session, (sc) => {
        const ins = insertNoteOnScore(sc, {
          midi,
          onsetQ: parseFraction(onsetQStr),
          durationQ: normalizeFraction(1n, BigInt(snapDen)),
          allowedPitches: profile.pitches,
        });
        if (!ins) return null;
        createdId = ins.event.id;
        return ins.score;
      });
      if (res.changed && createdId) {
        syncSessionCommit(res.session, [createdId]);
      }
    },
    [isReadOnlyView, profile.pitches, snapDen, syncSessionCommit]
  );

  const handleDeleteSelection = useCallback(() => {
    const session = editorSessionRef.current;
    if (!session.present || isReadOnlyView || selectedIds.length === 0) return;
    const res = applyScoreMutationCommand(session, (sc) => deleteNotesOnScore(sc, selectedIds));
    if (res.changed) {
      syncSessionCommit(res.session, []);
    }
  }, [isReadOnlyView, selectedIds, syncSessionCommit]);

  const handleCopySelection = useCallback(() => {
    const current = targetRevisionRef.current;
    if (!current || selectedIds.length === 0) return;
    const items = copySelectionToClipboard(current.score, selectedIds);
    if (items.length > 0) {
      setClipboard(items);
      setEditorNotice(`已复制 ${items.length} 个音符；可将播放头定位于目标拍按 Ctrl+V 粘贴。`);
    }
  }, [selectedIds]);

  const handlePasteAtPlayhead = useCallback(() => {
    const session = editorSessionRef.current;
    if (!session.present || isReadOnlyView || clipboard.length === 0) return;
    let pastedIds: string[] = [];
    const snappedCell = Math.max(0, Math.round(playheadQ * snapDen));
    const anchorQ = normalizeFraction(BigInt(snappedCell), BigInt(snapDen));
    const res = applyScoreMutationCommand(session, (sc) => {
      const pasted = pasteClipboardOnScore(sc, clipboard, anchorQ);
      if (!pasted) return null;
      pastedIds = pasted.createdIds;
      return pasted.score;
    });
    if (res.changed) {
      syncSessionCommit(res.session, pastedIds);
    }
  }, [clipboard, isReadOnlyView, playheadQ, snapDen, syncSessionCommit]);

  const handleUndo = useCallback(() => {
    const res = undoEditor(editorSessionRef.current);
    if (!res.changed || !res.session.present) return;
    const remainingIds = new Set(res.session.present.score.events.map((e) => e.id));
    syncSessionCommit(
      res.session,
      selectedIds.filter((id) => remainingIds.has(id))
    );
  }, [selectedIds, syncSessionCommit]);

  const handleRedo = useCallback(() => {
    const res = redoEditor(editorSessionRef.current);
    if (!res.changed || !res.session.present) return;
    const remainingIds = new Set(res.session.present.score.events.map((e) => e.id));
    syncSessionCommit(
      res.session,
      selectedIds.filter((id) => remainingIds.has(id))
    );
  }, [selectedIds, syncSessionCommit]);

  const handleNudgeSelection = useCallback(
    (deltaUnits: number, den: number, deltaMidi: number) => {
      const session = editorSessionRef.current;
      if (!session.present || isReadOnlyView || selectedIds.length === 0) return;
      const deltaQ: FractionVal = normalizeFraction(BigInt(deltaUnits), BigInt(den));
      const res = applyScoreMutationCommand(session, (sc) =>
        moveNotesOnScore(sc, selectedIds, deltaQ, deltaMidi)
      );
      if (res.changed) {
        syncSessionCommit(res.session);
      }
    },
    [isReadOnlyView, selectedIds, syncSessionCommit]
  );

  const handleAddMeasure = useCallback(() => {
    const session = editorSessionRef.current;
    if (!session.present || isReadOnlyView) return;
    const res = addMeasureCommand(session);
    if (res.changed) {
      syncSessionCommit(res.session);
    }
  }, [isReadOnlyView, syncSessionCommit]);

  const handleApplyBpm = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      const session = editorSessionRef.current;
      if (!session.present || isReadOnlyView) return;
      const res = setSingleTempoBpmCommand(session, bpmDraft);
      if (res.changed) {
        syncSessionCommit(res.session);
        setGlobalError(null);
      } else {
        try {
          const v = parseFraction(bpmDraft);
          if (v.n <= 0n) setGlobalError("BPM 必须为正数。");
        } catch {
          setGlobalError(`无效 BPM 数值: '${bpmDraft}'`);
        }
      }
    },
    [bpmDraft, isReadOnlyView, syncSessionCommit]
  );

  const handleValidateCurrent = async () => {
    const rev = targetRevisionRef.current;
    if (!rev) return;
    setGlobalError(null);
    await validateRevisionOwned(rev, ownershipRef.current.contextEpoch);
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
    setEditorSession((curr) =>
      curr.present ? { ...curr, present: applyExportPending(curr.present, fmt, token.revisionId) } : curr
    );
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
      setEditorSession((curr) => {
        if (!curr.present || !isCurrentRevision(curr.present, result.revisionId)) return curr;
        const next = applyExportSuccess(curr.present, fmt, result.revisionId, result.filename);
        targetRevisionRef.current = next;
        return { ...curr, present: next };
      });
    } catch (err) {
      if (!isOwnedRevisionAction(ownershipRef.current, token)) {
        return;
      }
      const latest = targetRevisionRef.current;
      if (!isCurrentRevision(latest, token.revisionId)) return;
      if (err instanceof ApiError) {
        if (err.revisionId && !isCurrentRevision(latest, err.revisionId)) return;
        setEditorSession((curr) => {
          if (!curr.present) return curr;
          const next = applyExportFailure(curr.present, fmt, token.revisionId, {
            code: err.code,
            message: err.message,
            issues: err.issues,
          });
          targetRevisionRef.current = next;
          return { ...curr, present: next };
        });
      } else {
        setEditorSession((curr) => {
          if (!curr.present) return curr;
          const next = applyExportFailure(curr.present, fmt, token.revisionId, {
            code: "export_error",
            message: String(err),
            issues: [],
          });
          targetRevisionRef.current = next;
          return { ...curr, present: next };
        });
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
    userInteractedRef.current = true;
    setTimbre(nextTimbre);
    await playerRef.current?.setTimbre(nextTimbre);
  };

  const handleVolumeChange = (nextVol: number) => {
    userInteractedRef.current = true;
    const clamped = clampVolume(nextVol);
    setVolume(clamped);
    playerRef.current?.setVolume(clamped);
  };

  const handleLoopChange = (nextEnabled: boolean, nextStartQ: number, nextEndQ: number) => {
    userInteractedRef.current = true;
    const safeStart = Math.max(0, Number.isFinite(nextStartQ) ? nextStartQ : 0);
    const safeEnd = Math.max(safeStart, Number.isFinite(nextEndQ) ? nextEndQ : safeStart);
    setLoopEnabled(nextEnabled);
    setLoopStartQ(safeStart);
    setLoopEndQ(safeEnd);
    playerRef.current?.setLoop(nextEnabled, safeStart, safeEnd);
  };

  const jumpToIssue = (issue: IssueWire) => {
    const firstId = issue.event_ids?.[0] ?? null;
    if (firstId) setSelectedIds([firstId]);
    const onset = issue.onset_q ? fractionToNumber(parseFraction(issue.onset_q)) : 0;
    const ev = displayedScore?.events.find((e) => e.id === firstId);
    const midi = issue.midi ?? ev?.midi ?? null;
    handleSeek(onset);
    setScrollTrigger((prev) => ({ q: onset, midi, seq: (prev?.seq ?? 0) + 1 }));
  };

  const jumpToEvent = (evId: string) => {
    const ev = displayedScore?.events.find((e) => e.id === evId);
    if (!ev) return;
    const onset = fractionToNumber(parseFraction(ev.onset_q));
    setSelectedIds([ev.id]);
    handleSeek(onset);
    setScrollTrigger((prev) => ({ q: onset, midi: ev.midi, seq: (prev?.seq ?? 0) + 1 }));
  };

  const currentIssues: IssueWire[] =
    targetRevision && activeView === "target" ? targetRevision.validation.issues : [];

  return (
    <div className="workbench-shell">
      <header className="topbar">
        <div className="topbar-left">
          <div className="brand-title">
            <span className="brand-mark">30</span>
            <span>八音盒工作台 · W2</span>
          </div>

          <button
            type="button"
            className="btn btn-primary"
            data-testid="new-score-btn"
            onClick={handleRequestNewScore}
          >
            新建
          </button>

          <label className="btn upload-label" title="打开已有 MIDI 或 MusicXML 直接进入可编辑草稿">
            打开盒谱
            <input
              type="file"
              accept=".mid,.midi,.musicxml,.xml"
              data-testid="open-box-draft-input"
              onChange={(e) => void handleUploadWithMode(e, "box_draft")}
              className="sr-only"
            />
          </label>

          <label
            className="btn upload-label"
            title="打开钢琴 MIDI 生成简洁版改编，或打开 MusicXML"
          >
            导入钢琴 MIDI → 简洁版
            <input
              type="file"
              accept=".mid,.midi,.musicxml,.xml"
              data-testid="score-file-input"
              onChange={(e) => void handleUploadWithMode(e, "auto_piano")}
              className="sr-only"
            />
          </label>

          <label className="btn upload-label" title="打开 .musicbox.json 工程文件">
            打开工程
            <input
              type="file"
              accept=".json,.musicbox.json"
              data-testid="open-project-input"
              onChange={(e) => void handleOpenProjectFile(e)}
              className="sr-only"
            />
          </label>

          <button
            type="button"
            className="btn"
            data-testid="save-project-btn"
            disabled={!displayedScore}
            onClick={handleSaveProjectDownload}
          >
            保存工程 (.musicbox.json)
          </button>

          {(targetRevision || sourceFilename) && (
            <span className="file-pill" data-testid="project-title-pill" title={projectTitle}>
              {projectTitle}
              {hasUnsavedChanges ? " *" : ""}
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
              <option value="glockenspiel">钟琴 (本地合成)</option>
            </select>
          </label>
          <label className="timbre-wrap" title="试听总音量 (0–100%)">
            <span>音量</span>
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={volume}
              data-testid="volume-slider"
              className="volume-slider"
              aria-label="试听音量"
              onChange={(e) => handleVolumeChange(Number(e.target.value))}
            />
            <span className="volume-pct" data-testid="volume-readout">
              {Math.round(volume * 100)}%
            </span>
          </label>
          <div className="loop-controls" data-testid="loop-controls">
            <button
              type="button"
              className={`btn btn-small ${loopEnabled ? "btn-primary" : ""}`}
              data-testid="loop-toggle-btn"
              data-enabled={loopEnabled ? "true" : "false"}
              onClick={() => handleLoopChange(!loopEnabled, loopStartQ, loopEndQ)}
            >
              循环
            </button>
            <input
              type="number"
              min={0}
              step={0.25}
              value={loopStartQ}
              data-testid="loop-start-input"
              className="loop-input"
              aria-label="循环起点拍"
              onChange={(e) => handleLoopChange(loopEnabled, Number(e.target.value), loopEndQ)}
            />
            <span>–</span>
            <input
              type="number"
              min={0.25}
              step={0.25}
              value={loopEndQ}
              data-testid="loop-end-input"
              className="loop-input"
              aria-label="循环终点拍"
              onChange={(e) => handleLoopChange(loopEnabled, loopStartQ, Number(e.target.value))}
            />
            <span className="loop-sec-readout" data-testid="loop-duration-readout">
              ({loopDurationSec.toFixed(2)}s)
            </span>
          </div>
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

      {autosaveError && (
        <div
          className="global-banner global-banner--warn"
          role="alert"
          data-testid="autosave-error-banner"
        >
          <span>{autosaveError}</span>
          <button
            type="button"
            className="btn btn-small btn-primary"
            data-testid="autosave-backup-btn"
            onClick={handleSaveProjectDownload}
          >
            立即备份 .musicbox.json
          </button>
        </div>
      )}

      {editorNotice && (
        <div className="global-banner global-banner--info" data-testid="editor-notice">
          {editorNotice}
        </div>
      )}

      <div className="workspace-grid">
        <aside className="sidebar-left">
          <section className="panel-card" data-testid="source-status">
            <h2>1. 工程与源谱状态</h2>
            {!sourceScore && !targetRevision && (
              <p className="muted-copy">
                点击「新建」从空白开始创作，点击「打开盒谱」直接编辑现有盒谱草稿，或点击「导入钢琴 MIDI → 简洁版」运行改编。
              </p>
            )}
            {targetRevision && !sourceScore && (
              <div className="meta-list">
                <div>
                  <strong>创作模式:</strong> 空白手工编谱（无外部源谱）
                </div>
                <div>
                  <strong>音符:</strong> {targetRevision.score.event_count} ·{" "}
                  <strong>总拍:</strong> {targetRevision.score.total_q}q ·{" "}
                  <strong>小节:</strong> {targetRevision.score.measure_count}
                </div>
              </div>
            )}
            {sourceScore && (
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

            {targetRevision && !isReadOnlyView && (
              <div className="tempo-panel">
                <div className="tempo-panel-row">
                  <span>小节数: {targetRevision.score.measure_count} ({targetRevision.score.total_q}q)</span>
                  <button
                    type="button"
                    className="btn btn-small"
                    data-testid="add-measure-btn"
                    onClick={handleAddMeasure}
                  >
                    +1 小节
                  </button>
                </div>
                {isSingleTempoScore(targetRevision.score) ? (
                  <form className="inline-form" onSubmit={handleApplyBpm}>
                    <input
                      type="text"
                      value={bpmDraft}
                      data-testid="score-bpm-input"
                      aria-label="曲谱 BPM"
                      onChange={(e) => setBpmDraft(e.target.value)}
                    />
                    <button type="submit" className="btn btn-small" data-testid="apply-bpm-btn">
                      改 BPM
                    </button>
                  </form>
                ) : (
                  <div className="muted-copy" data-testid="tempo-map-readonly">
                    <strong>多速映射保留 (只读):</strong>{" "}
                    {targetRevision.score.tempos
                      .map((t) => `@${t.onset_q}q=${t.quarter_bpm}`)
                      .join(" · ")}
                  </div>
                )}
              </div>
            )}
          </section>

          <section className="panel-card" data-testid="selected-note-panel">
            <h2>
              2. 选中音符编辑 {selectedIds.length > 1 ? `(已选 ${selectedIds.length} 音)` : ""}
            </h2>
            {!selectedEvent ? (
              <p className="muted-copy">在钢琴卷帘中点击、写音或框选任意音符。</p>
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

            {!isReadOnlyView && (
              <div className="editor-actions-bar">
                <button
                  type="button"
                  className={`btn btn-small ${rollTool === "draw" ? "btn-primary" : ""}`}
                  data-testid="tool-draw-btn"
                  onClick={() => setRollTool("draw")}
                >
                  写音
                </button>
                <button
                  type="button"
                  className={`btn btn-small ${rollTool === "select" ? "btn-primary" : ""}`}
                  data-testid="tool-select-btn"
                  onClick={() => setRollTool("select")}
                >
                  框选/移动
                </button>
                <label className="snap-label">
                  <span>吸附</span>
                  <select
                    value={snapDen}
                    data-testid="snap-select"
                    onChange={(e) => setSnapDen(Number(e.target.value))}
                  >
                    <option value={2}>1/2q</option>
                    <option value={4}>1/4q</option>
                    <option value={8}>1/8q</option>
                    <option value={16}>1/16q</option>
                  </select>
                </label>
                <button
                  type="button"
                  className="btn btn-small"
                  data-testid="undo-btn"
                  disabled={editorSession.past.length === 0}
                  onClick={handleUndo}
                >
                  撤销
                </button>
                <button
                  type="button"
                  className="btn btn-small"
                  data-testid="redo-btn"
                  disabled={editorSession.future.length === 0}
                  onClick={handleRedo}
                >
                  重做
                </button>
                <button
                  type="button"
                  className="btn btn-small"
                  data-testid="copy-btn"
                  disabled={selectedIds.length === 0}
                  onClick={handleCopySelection}
                >
                  复制
                </button>
                <button
                  type="button"
                  className="btn btn-small"
                  data-testid="paste-btn"
                  disabled={clipboard.length === 0}
                  onClick={handlePasteAtPlayhead}
                >
                  粘贴 ({clipboard.length})
                </button>
                <button
                  type="button"
                  className="btn btn-small"
                  data-testid="delete-selected-btn"
                  disabled={selectedIds.length === 0}
                  onClick={handleDeleteSelection}
                >
                  删除
                </button>
              </div>
            )}

            <div className="zoom-wrap">
              <span>缩放:</span>
              <input
                type="range"
                min={14}
                max={64}
                step={2}
                value={zoomPxPerQ}
                data-testid="zoom-slider"
                onChange={(e) => setZoomPxPerQ(Number(e.target.value))}
              />
              <span>{zoomPxPerQ}px/q</span>
            </div>
          </div>

          <div className="allowed-pitches-strip" data-testid="allowed-pitches-palette">
            <span className="palette-label">30可用音 (点击试听并定位):</span>
            <div className="palette-chips">
              {profile.pitches.map((p) => (
                <button
                  key={p}
                  type="button"
                  data-testid={`palette-pitch-${p}`}
                  className={`pitch-chip ${activePaletteMidi === p ? "active" : ""}`}
                  onClick={() => {
                    setActivePaletteMidi(p);
                    void playerRef.current?.previewNote(p);
                    setScrollTrigger((prev) => ({
                      q: playheadQ,
                      midi: p,
                      seq: (prev?.seq ?? 0) + 1,
                    }));
                  }}
                >
                  {midiToName(p)}
                </button>
              ))}
            </div>
            {!isReadOnlyView && (
              <button
                type="button"
                className="btn btn-small"
                data-testid="insert-palette-pitch-btn"
                onClick={() => {
                  const cellIdx = Math.max(0, Math.round(playheadQ * snapDen));
                  const onsetStr = formatFraction(normalizeFraction(BigInt(cellIdx), BigInt(snapDen)));
                  void playerRef.current?.previewNote(activePaletteMidi);
                  handleInsertNoteAtCell(activePaletteMidi, onsetStr);
                }}
              >
                +写入 {midiToName(activePaletteMidi)} @ 播放头
              </button>
            )}
          </div>

          {!isReadOnlyView && outOfRangeEvents.length > 0 && (
            <div className="out-of-range-bar" data-testid="out-of-range-notes">
              <span>草稿含越界音 ({outOfRangeEvents.length}，保留可编辑但导出拦截):</span>
              {outOfRangeEvents.map((ev) => (
                <button
                  key={ev.id}
                  type="button"
                  data-testid={`out-of-range-chip-${ev.id}`}
                  className="btn btn-small issue-chip-btn"
                  onClick={() => jumpToEvent(ev.id)}
                >
                  {midiToName(ev.midi)} (MIDI {ev.midi}) @ {ev.onset_q}q
                </button>
              ))}
            </div>
          )}

          <div className="roll-note-banner">
            采用 <code>@audio-ui/react</code> 卷帘：禁用非 30 音行不可写入，拖动或框选（快捷键仅在卷帘聚焦时生效）不改写未操作音符精度；试听音色与音量/循环均不改变导出谱与 MIDI Program 10。
          </div>

          {!displayedScore ? (
            <div className="empty-stage">
              <p>请点击左上角「新建」「打开盒谱」或「导入钢琴 MIDI → 简洁版」开始。</p>
            </div>
          ) : (
            <WorkbenchPianoRoll
              score={displayedScore}
              allowedPitches={profile.pitches}
              readOnly={isReadOnlyView}
              selectedId={selectedId}
              selectedIds={selectedIds}
              issues={currentIssues}
              playheadSource={playheadSource}
              zoomPxPerQ={zoomPxPerQ}
              snapDen={snapDen}
              rollTool={rollTool}
              loopRange={{ enabled: loopEnabled, startQ: loopStartQ, endQ: loopEndQ }}
              scrollTrigger={scrollTrigger}
              onSelectNote={(id) => setSelectedIds(id ? [id] : [])}
              onSelectNotes={(ids) => setSelectedIds(ids)}
              onSeekQuarter={handleSeek}
              onPreviewPitch={(midi) => void playerRef.current?.previewNote(midi)}
              onCommitRollNotes={handleCommitRollNotes}
              onInsertNoteAtCell={handleInsertNoteAtCell}
              onRejectedUnavailablePitch={(midi) =>
                setEditorNotice(`${midiToName(midi)} (MIDI ${midi}) 不在 30 音机芯可用音范围内，不能直接写入。`)
              }
              onDeleteSelection={handleDeleteSelection}
              onCopySelection={handleCopySelection}
              onPasteAtPlayhead={handlePasteAtPlayhead}
              onUndo={handleUndo}
              onRedo={handleRedo}
              onNudgeSelection={handleNudgeSelection}
              onChangeLoopRange={(s, e) => handleLoopChange(true, s, e)}
            />
          )}
        </main>

        <aside className="sidebar-right">
          <section className="panel-card">
            <h2>3. 机芯规则与问题定位</h2>
            {!targetRevision ? (
              <p className="muted-copy">新建、打开草稿或生成简洁版后显示校验结果。</p>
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

      {pendingAction && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          data-testid="unsaved-prompt-modal"
        >
          <div className="modal-card">
            <h3>当前工程有未保存为 .musicbox.json 的改动</h3>
            <p className="muted-copy">
              切换前是否将当前修改导出保存为 <code>.musicbox.json</code>？选择「取消」会保留当前谱面不动。
            </p>
            <div className="modal-actions">
              <button
                type="button"
                className="btn btn-primary"
                data-testid="unsaved-save-btn"
                onClick={() => void resolvePendingAction("save")}
              >
                保存 .musicbox.json 并继续
              </button>
              <button
                type="button"
                className="btn"
                data-testid="unsaved-discard-btn"
                onClick={() => void resolvePendingAction("discard")}
              >
                放弃改动
              </button>
              <button
                type="button"
                className="btn"
                data-testid="unsaved-cancel-btn"
                onClick={() => void resolvePendingAction("cancel")}
              >
                取消
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
