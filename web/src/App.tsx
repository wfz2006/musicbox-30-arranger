import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ApiError,
  arrangeScoreRequest,
  exportRevision,
  fetchProfile,
  importScoreFile,
  triggerBrowserDownload,
  validateRevision,
} from "./api";
import {
  buildUnverifiedDraftFromSource,
  createRuntimeGroupFromArrangeResponse,
  formatMelodySelectionLabel,
  hydrateGroupsFromProject,
  melodySelectionsEqual,
  readDraftCopiedSelectionLabel,
  serializeGroupsForProject,
  type ActiveViewSlot,
  type InfeasibleArrangeInfo,
  type MelodySelectionSnapshot,
  type RuntimeArrangementGroup,
} from "./arrangementState";
import { mapLoopRangeToSource, mapLoopRangeToTarget, mapSourcePosition, mapTargetToSourcePosition } from "./compare";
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
  type AuditionRoleFilter,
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
  type ProjectQuantizedSourceV1,
  type ProjectSourceV1,
  type ProjectV1,
} from "./projectStore";
import { countOffGridEvents, previewMidiQuantization, type QuantizationPreview } from "./quantize";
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
  filterSourceEventsForSelection,
  formatFraction,
  fractionToNumber,
  isCurrentRevision,
  isOwnedArrange,
  isOwnedImport,
  isOwnedRevisionAction,
  isSingleTempoScore,
  midiToName,
  normalizeFraction,
  numberToFraction,
  parseFraction,
  quarterToSeconds,
  stepAllowedPitch,
  subFraction,
  summarizeSourceStreams,
  type ArrangeOwnershipToken,
  type FractionVal,
  type IssueWire,
  type ProfileWire,
  type RevisionActionToken,
  type ScoreWire,
  type WorkbenchRevisionState,
  type WorkspaceOwnership,
} from "./score";
import { ArrangeSummaryCard, DraftConflictModal, InitialBpmPromptCard, QuantizePreviewModal } from "./W3Panels";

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
  const [activeView, setActiveView] = useState<ActiveViewSlot>("target");

  const [melodyPart, setMelodyPart] = useState<string>("");
  const [melodyStaff, setMelodyStaff] = useState<string>("");
  const [melodyVoice, setMelodyVoice] = useState<string>("");
  const [explicitTranspose, setExplicitTranspose] = useState<string>("");
  const [explicitTimeScale, setExplicitTimeScale] = useState<string>("");

  const [arrangementGroups, setArrangementGroups] = useState<RuntimeArrangementGroup[]>([]);
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null);
  const [customDraftSession, setCustomDraftSession] = useState<EditorSession | null>(null);
  const [quantizedSource, setQuantizedSource] = useState<ProjectQuantizedSourceV1 | null>(null);
  const [quantizePreview, setQuantizePreview] = useState<QuantizationPreview | null>(null);
  const [pendingInitialBpmPrompt, setPendingInitialBpmPrompt] = useState<{
    file: File;
    openMode: "auto_piano" | "box_draft";
    locationMsg: string;
    bpmDraft: string;
    importSeq: number;
  } | null>(null);
  const [infeasibleInfo, setInfeasibleInfo] = useState<InfeasibleArrangeInfo | null>(null);
  const [draftConflictOpen, setDraftConflictOpen] = useState<boolean>(false);
  const [draftConflictBackupSaved, setDraftConflictBackupSaved] = useState<boolean>(false);

  const [targetAuditionRole, setTargetAuditionRole] = useState<AuditionRoleFilter>("all");
  const [sourceAuditionScope, setSourceAuditionScope] = useState<"all" | "selected">("all");

  const [arrangeStatusMsg, setArrangeStatusMsg] = useState<string | null>(null);
  const [arrangeSelection, setArrangeSelection] = useState<{
    transpose: number;
    timeScale: string;
    melodyPart: string;
    melodyStaff?: string;
    melodyVoice?: string;
  } | null>(null);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [editorNotice, setEditorNotice] = useState<string | null>(null);
  const [activeContextEpoch, setActiveContextEpoch] = useState<number>(0);
  const [latestImportSeq, setLatestImportSeq] = useState<number>(0);
  const [latestSelectionSeq, setLatestSelectionSeq] = useState<number>(0);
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
  const activeViewRef = useRef<ActiveViewSlot>(activeView);
  activeViewRef.current = activeView;
  const arrangementGroupsRef = useRef<RuntimeArrangementGroup[]>(arrangementGroups);
  arrangementGroupsRef.current = arrangementGroups;
  const activeGroupIdRef = useRef<string | null>(activeGroupId);
  activeGroupIdRef.current = activeGroupId;
  const boxSessionRef = useRef<EditorSession | null>(null);
  const customDraftSessionRef = useRef<EditorSession | null>(customDraftSession);
  customDraftSessionRef.current = customDraftSession;
  const quantizedSourceRef = useRef<ProjectQuantizedSourceV1 | null>(quantizedSource);
  quantizedSourceRef.current = quantizedSource;
  const sourceAnchorQRef = useRef<string>("0");
  const sourceLoopRangeRef = useRef<{ startQ: string; endQ: string }>({ startQ: "0", endQ: "4" });
  const activeViewScaleRef = useRef<string>("1");
  const melodySelectionRef = useRef<{ part: string; staff: string; voice: string }>({
    part: "",
    staff: "",
    voice: "",
  });
  melodySelectionRef.current = { part: melodyPart, staff: melodyStaff, voice: melodyVoice };
  const targetAuditionRoleRef = useRef<AuditionRoleFilter>(targetAuditionRole);
  targetAuditionRoleRef.current = targetAuditionRole;
  const sourceAuditionScopeRef = useRef<"all" | "selected">(sourceAuditionScope);
  sourceAuditionScopeRef.current = sourceAuditionScope;
  const ownershipRef = useRef<WorkspaceOwnership>(createInitialOwnership());

  const activeGroup = useMemo(
    () => arrangementGroups.find((g) => g.groupId === activeGroupId) ?? null,
    [arrangementGroups, activeGroupId]
  );

  const sourceStreamInfo = useMemo(
    () => (sourceScore ? summarizeSourceStreams(sourceScore) : null),
    [sourceScore]
  );

  const offGridSourceCount = useMemo(
    () => (sourceScore ? countOffGridEvents(sourceScore, 4) : 0),
    [sourceScore]
  );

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
    (arrangeBusy.selectionSeq ?? 0) === latestSelectionSeq &&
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

  const flushActiveSlotToRefs = useCallback(
    (
      slot: ActiveViewSlot = activeViewRef.current,
      groupId: string | null = activeGroupIdRef.current,
      sess: EditorSession = editorSessionRef.current
    ): RuntimeArrangementGroup[] => {
      const currGroups = arrangementGroupsRef.current;
      if (slot === "target") {
        boxSessionRef.current = sess;
        return currGroups;
      }
      if (slot === "custom_draft") {
        customDraftSessionRef.current = sess;
        setCustomDraftSession(sess);
        return currGroups;
      }
      if ((slot === "sparse" || slot === "flowing") && groupId) {
        const nextGroups = currGroups.map((g) =>
          g.groupId === groupId
            ? {
                ...g,
                sessions: { ...g.sessions, [slot]: sess },
                lastActiveVariant: slot,
              }
            : g
        );
        arrangementGroupsRef.current = nextGroups;
        setArrangementGroups(nextGroups);
        return nextGroups;
      }
      return currGroups;
    },
    []
  );

  const buildCurrentProjectSnapshot = useCallback((): ProjectV1 | null => {
    const groups = arrangementGroupsRef.current.map((g) => {
      if (
        (activeViewRef.current === "sparse" || activeViewRef.current === "flowing") &&
        g.groupId === activeGroupIdRef.current &&
        editorSessionRef.current.present
      ) {
        return {
          ...g,
          sessions: { ...g.sessions, [activeViewRef.current]: editorSessionRef.current },
          lastActiveVariant: activeViewRef.current,
        };
      }
      return g;
    });
    const customSess =
      activeViewRef.current === "custom_draft" && editorSessionRef.current.present
        ? editorSessionRef.current
        : customDraftSessionRef.current;

    const activeRev = targetRevisionRef.current;
    const grp = groups.find((g) => g.groupId === activeGroupIdRef.current) ?? groups[groups.length - 1] ?? null;
    const fallbackGroupScore =
      grp?.sessions[grp.lastActiveVariant]?.present?.score ??
      grp?.sessions.sparse?.present?.score ??
      grp?.sessions.flowing?.present?.score ??
      null;
    const scoreToSave = activeRev?.score ?? fallbackGroupScore ?? sourceScoreRef.current;
    if (!scoreToSave) return null;

    const srcSnap: ProjectSourceV1 | null =
      projectMode !== "manual" && sourceScoreRef.current && sourceFilename && sourceKind
        ? {
            filename: sourceFilename,
            kind: sourceKind,
            score: sourceScoreRef.current,
          }
        : null;

    const activeVariantsRecord: Record<string, ScoreWire> = {};
    if (grp) {
      const sp = grp.sessions.sparse?.present?.score ?? grp.snapshots.sparse;
      const fl = grp.sessions.flowing?.present?.score ?? grp.snapshots.flowing;
      if (sp) activeVariantsRecord.sparse = sp;
      if (fl) activeVariantsRecord.flowing = fl;
    } else if (projectMode !== "manual") {
      Object.assign(activeVariantsRecord, initialVariants);
    }

    const activeVarKey =
      activeViewRef.current === "custom_draft"
        ? "custom_draft"
        : activeViewRef.current === "sparse" || activeViewRef.current === "flowing"
          ? activeViewRef.current
          : grp?.lastActiveVariant ?? null;

    return buildProjectSnapshot({
      projectId,
      title: projectTitle,
      mode: projectMode,
      source: srcSnap,
      variants: projectMode === "manual" ? {} : activeVariantsRecord,
      activeScore: scoreToSave,
      melodyPart,
      ...(melodyStaff ? { melodyStaff } : {}),
      ...(melodyVoice ? { melodyVoice } : {}),
      arrangeSelection,
      previewSettings: {
        timbre,
        volume,
        loopEnabled,
        loopStartQ,
        loopEndQ,
      },
      arrangementGroups: projectMode === "manual" ? undefined : serializeGroupsForProject(groups),
      activeGroupId: grp?.groupId ?? activeGroupIdRef.current,
      activeVariantKey: activeVarKey,
      customDraft: customSess?.present?.score ?? null,
      quantizedSource: quantizedSourceRef.current,
    });
  }, [
    projectId,
    projectTitle,
    projectMode,
    sourceFilename,
    sourceKind,
    initialVariants,
    melodyPart,
    melodyStaff,
    melodyVoice,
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

  const applyAuditionFilterForSlot = useCallback(
    async (
      slot: ActiveViewSlot,
      targetRole: AuditionRoleFilter = targetAuditionRoleRef.current,
      sourceScope: "all" | "selected" = sourceAuditionScopeRef.current,
      sel = melodySelectionRef.current,
      srcScore = sourceScoreRef.current
    ) => {
      const player = playerRef.current;
      if (!player) return;
      if (slot === "source") {
        if (sourceScope === "selected" && srcScore) {
          const ids = filterSourceEventsForSelection(srcScore, {
            part: sel.part || undefined,
            staff: sel.staff || undefined,
            voice: sel.voice || undefined,
          });
          await player.setAuditionFilter("all", ids);
        } else {
          await player.setAuditionFilter("all", null);
        }
        return;
      }
      if (slot === "sparse" || slot === "flowing") {
        await player.setAuditionFilter(targetRole, null);
        return;
      }
      await player.setAuditionFilter("all", null);
    },
    []
  );

  const switchViewSlot = useCallback(
    async (
      nextSlot: ActiveViewSlot,
      options?: {
        nextGroupId?: string | null;
        overrideGroups?: RuntimeArrangementGroup[];
        overrideCustomSession?: EditorSession | null;
        skipFlush?: boolean;
        resetAnchorToZero?: boolean;
      }
    ) => {
      const wasPlaying = playerRef.current?.isPlayingOrPending() ?? false;
      if (wasPlaying) {
        playerRef.current?.pause();
      }

      const groupsAfterFlush = options?.skipFlush
        ? (options.overrideGroups ?? arrangementGroupsRef.current)
        : flushActiveSlotToRefs(activeViewRef.current, activeGroupIdRef.current, editorSessionRef.current);

      const resolvedGroupId =
        options?.nextGroupId !== undefined ? options.nextGroupId : activeGroupIdRef.current;
      const targetGroup = groupsAfterFlush.find((g) => g.groupId === resolvedGroupId) ?? null;

      let nextSession: EditorSession = createEditorSession(null);
      if (nextSlot === "source") {
        nextSession = createEditorSession(null);
      } else if (nextSlot === "target") {
        nextSession = boxSessionRef.current ?? createEditorSession(null);
      } else if (nextSlot === "custom_draft") {
        nextSession = options?.overrideCustomSession ?? customDraftSessionRef.current ?? createEditorSession(null);
      } else if (nextSlot === "sparse" || nextSlot === "flowing") {
        nextSession = targetGroup?.sessions[nextSlot] ?? createEditorSession(null);
      }

      const nextScale =
        nextSlot === "sparse" || nextSlot === "flowing"
          ? String(targetGroup?.selected?.time_scale ?? "1")
          : "1";

      activeViewRef.current = nextSlot;
      setActiveView(nextSlot);
      if (resolvedGroupId !== activeGroupIdRef.current) {
        activeGroupIdRef.current = resolvedGroupId;
        setActiveGroupId(resolvedGroupId);
      }

      if (nextSlot === "sparse" || nextSlot === "flowing") {
        if (targetGroup && targetGroup.lastActiveVariant !== nextSlot) {
          const updated = groupsAfterFlush.map((g) =>
            g.groupId === targetGroup.groupId ? { ...g, lastActiveVariant: nextSlot } : g
          );
          arrangementGroupsRef.current = updated;
          setArrangementGroups(updated);
        }
      }

      const nextRev = nextSession.present;
      ownershipRef.current = {
        ...ownershipRef.current,
        revisionId: nextRev?.revisionId ?? null,
      };
      editorSessionRef.current = nextSession;
      targetRevisionRef.current = nextRev;
      setEditorSession(nextSession);
      setSelectedIds((prev) => {
        const score = nextRev?.score ?? sourceScoreRef.current;
        if (!score) return [];
        const valid = prev.filter((id) => score.events.some((ev) => ev.id === id));
        return valid.length > 0 ? valid : score.events[0] ? [score.events[0].id] : [];
      });

      const nextScore = nextRev?.score ?? sourceScoreRef.current;
      activeViewScaleRef.current = nextScale;

      if (options?.resetAnchorToZero) {
        sourceAnchorQRef.current = "0";
      }
      const mappedQStr = mapSourcePosition(sourceAnchorQRef.current, nextScale);
      const totalNum = nextScore ? Math.max(0, fractionToNumber(parseFraction(nextScore.total_q))) : 4;
      const mappedQNum = Math.max(0, Math.min(totalNum, fractionToNumber(parseFraction(mappedQStr))));
      const mappedSec = nextScore ? quarterToSeconds(mappedQNum, nextScore.tempos) : 0;

      const mappedLoop = mapLoopRangeToTarget(
        sourceLoopRangeRef.current.startQ,
        sourceLoopRangeRef.current.endQ,
        nextScale
      );
      const nextLoopStartNum = Math.max(0, fractionToNumber(parseFraction(mappedLoop.startQ)));
      const nextLoopEndNum = Math.max(nextLoopStartNum, fractionToNumber(parseFraction(mappedLoop.endQ)));
      setLoopStartQ(nextLoopStartNum);
      setLoopEndQ(nextLoopEndNum);
      playerRef.current?.setLoop(loopEnabled, nextLoopStartNum, nextLoopEndNum);

      await applyAuditionFilterForSlot(
        nextSlot,
        targetAuditionRoleRef.current,
        sourceAuditionScopeRef.current,
        melodySelectionRef.current,
        sourceScoreRef.current
      );

      playheadSource.set(mappedQNum);
      setPlayheadQ(mappedQNum);
      setPlayheadSec(mappedSec);
      if (nextScore && playerRef.current) {
        playerRef.current.updateScoreMetadata(nextScore);
        if (wasPlaying) {
          void playerRef.current.playScoreFrom(nextScore, mappedQNum);
        } else {
          playerRef.current.seekQuarter(nextScore, mappedQNum);
        }
      }

      if (nextRev && (nextRev.validation.status === "idle" || nextRev.validation.status === "stale")) {
        void validateRevisionOwned(nextRev, ownershipRef.current.contextEpoch);
      }
    },
    [applyAuditionFilterForSlot, flushActiveSlotToRefs, loopEnabled, playheadSource, validateRevisionOwned]
  );

  const activateProject = useCallback(
    (project: ProjectV1, markClean = true) => {
      const newEpoch = ownershipRef.current.contextEpoch + 1;
      const nextImportSeq = ownershipRef.current.importSeq + 1;
      const nextArrangeSeq = ownershipRef.current.arrangeSeq + 1;
      const nextSelectionSeq = ownershipRef.current.selectionSeq + 1;

      playerRef.current?.stop();
      setGlobalError(null);
      setEditorNotice(null);
      setPendingAction(null);
      setPendingInitialBpmPrompt(null);
      setQuantizePreview(null);
      setInfeasibleInfo(null);
      setDraftConflictOpen(false);
      setDraftConflictBackupSaved(false);
      setImportingSeq(null);
      setArrangeBusy(null);
      setRevActionBusy(null);
      setArrangeStatusMsg(null);
      setActiveContextEpoch(newEpoch);
      setLatestImportSeq(nextImportSeq);
      setLatestSelectionSeq(nextSelectionSeq);

      setProjectId(project.project_id);
      setProjectTitle(project.title);
      setProjectMode(project.mode);
      setInitialVariants(project.variants ?? {});
      setExplicitTranspose("");
      setExplicitTimeScale("");

      if (project.source) {
        setSourceFilename(project.source.filename);
        setSourceKind(project.source.kind);
        updateSourceScore(project.source.score);
      } else {
        setSourceFilename(null);
        setSourceKind(null);
        updateSourceScore(null);
      }

      const qs = project.quantized_source ?? null;
      quantizedSourceRef.current = qs;
      setQuantizedSource(qs);

      const mPart = project.active_revision.melody_part ?? "";
      const mStaff = project.active_revision.melody_staff ?? project.active_revision.arrange_selection?.melodyStaff ?? "";
      const mVoice = project.active_revision.melody_voice ?? project.active_revision.arrange_selection?.melodyVoice ?? "";
      setMelodyPart(mPart);
      setMelodyStaff(mStaff);
      setMelodyVoice(mVoice);
      melodySelectionRef.current = { part: mPart, staff: mStaff, voice: mVoice };
      setArrangeSelection(project.active_revision.arrange_selection ?? null);

      const groups = hydrateGroupsFromProject(
        project.arrangement_groups,
        project.variants,
        project.active_revision.arrange_selection
      );
      if (!project.arrangement_groups?.length && project.mode === "arranged" && groups.length === 1) {
        const legacyRev = createRevisionState(project.active_revision.score, "stale");
        groups[0].sessions.sparse = createEditorSession(legacyRev);
      }
      arrangementGroupsRef.current = groups;
      setArrangementGroups(groups);

      const customSess = project.custom_draft
        ? createEditorSession(createRevisionState(project.custom_draft, "stale"))
        : null;
      customDraftSessionRef.current = customSess;
      setCustomDraftSession(customSess);

      let initialSlot: ActiveViewSlot = "target";
      let chosenGroupId: string | null = null;
      let initialSess: EditorSession;
      if (project.mode === "manual" || project.mode === "draft_import" || (groups.length === 0 && !customSess)) {
        const freshRev = createRevisionState(project.active_revision.score, "stale");
        initialSess = createEditorSession(freshRev);
        boxSessionRef.current = initialSess;
        initialSlot = "target";
      } else if (project.active_variant_key === "custom_draft" && customSess) {
        initialSess = customSess;
        chosenGroupId = project.active_group_id ?? groups[groups.length - 1]?.groupId ?? null;
        initialSlot = "custom_draft";
      } else if (groups.length === 0 && customSess) {
        initialSess = customSess;
        chosenGroupId = null;
        initialSlot = "custom_draft";
        boxSessionRef.current = null;
      } else {
        const targetGrp =
          groups.find((g) => g.groupId === project.active_group_id) ?? groups[groups.length - 1] ?? null;
        chosenGroupId = targetGrp?.groupId ?? null;
        const preferFlowing =
          project.active_variant_key === "flowing" || targetGrp?.lastActiveVariant === "flowing";
        const chosenSlot = preferFlowing && targetGrp?.sessions.flowing ? "flowing" : "sparse";
        initialSlot = chosenSlot;
        initialSess = targetGrp?.sessions[chosenSlot] ?? createEditorSession(createRevisionState(project.active_revision.score, "stale"));
        boxSessionRef.current = null;
      }

      activeGroupIdRef.current = chosenGroupId;
      setActiveGroupId(chosenGroupId);
      activeViewRef.current = initialSlot;
      setActiveView(initialSlot);

      const activeGrpObj = groups.find((g) => g.groupId === chosenGroupId) ?? null;
      const initialScale =
        initialSlot === "sparse" || initialSlot === "flowing"
          ? String(activeGrpObj?.selected?.time_scale ?? "1")
          : "1";
      activeViewScaleRef.current = initialScale;
      sourceAnchorQRef.current = "0";

      const ps = project.preview_settings;
      sourceLoopRangeRef.current = mapLoopRangeToSource(
        formatFraction(numberToFraction(ps.loopStartQ, 480)),
        formatFraction(numberToFraction(ps.loopEndQ, 480)),
        initialScale
      );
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

      const freshRev = initialSess.present!;
      ownershipRef.current = {
        contextEpoch: newEpoch,
        importSeq: nextImportSeq,
        arrangeSeq: nextArrangeSeq,
        selectionSeq: nextSelectionSeq,
        revisionId: freshRev.revisionId,
      };
      editorSessionRef.current = initialSess;
      targetRevisionRef.current = freshRev;
      setEditorSession(initialSess);
      setSelectedIds(freshRev.score.events[0] ? [freshRev.score.events[0].id] : []);
      setPlayheadQ(0);
      setPlayheadSec(0);
      playheadSource.set(0);
      updateHasUnsavedChanges(!markClean);
      setBpmDraft(freshRev.score.tempos[0]?.quarter_bpm ?? "120");
      playerRef.current?.updateScoreMetadata(freshRev.score);
      void applyAuditionFilterForSlot(initialSlot);
      void validateRevisionOwned(freshRev, newEpoch);
    },
    [applyAuditionFilterForSlot, playheadSource, updateHasUnsavedChanges, updateSourceScore, validateRevisionOwned]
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
        try {
          sourceAnchorQRef.current = mapTargetToSourcePosition(
            formatFraction(numberToFraction(q, 480)),
            activeViewScaleRef.current
          );
        } catch {
          // Ignore defensive mapping edge errors
        }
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

      // Keep corresponding W3 slot / custom draft synchronized in memory
      if (
        (activeViewRef.current === "sparse" || activeViewRef.current === "flowing") &&
        activeGroupIdRef.current
      ) {
        const nextGroups = arrangementGroupsRef.current.map((g) =>
          g.groupId === activeGroupIdRef.current
            ? { ...g, sessions: { ...g.sessions, [activeViewRef.current]: nextSession } }
            : g
        );
        arrangementGroupsRef.current = nextGroups;
        setArrangementGroups(nextGroups);
      } else if (activeViewRef.current === "custom_draft") {
        customDraftSessionRef.current = nextSession;
        setCustomDraftSession(nextSession);
      } else if (activeViewRef.current === "target") {
        boxSessionRef.current = nextSession;
      }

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
    const nextSelectionSeq = ownershipRef.current.selectionSeq + 1;
    const revState = createRevisionState(blank, "stale");
    const session = createEditorSession(revState);

    userInteractedRef.current = true;
    playerRef.current?.stop();
    setGlobalError(null);
    setEditorNotice("已创建空白 4/4（120 BPM）八音盒工程。");
    setPendingAction(null);
    setPendingInitialBpmPrompt(null);
    setQuantizePreview(null);
    setInfeasibleInfo(null);
    setDraftConflictOpen(false);
    setDraftConflictBackupSaved(false);
    setImportingSeq(null);
    setArrangeBusy(null);
    setRevActionBusy(null);
    setArrangeStatusMsg(null);
    setArrangeSelection(null);
    setActiveContextEpoch(newEpoch);
    setLatestImportSeq(nextImportSeq);
    setLatestSelectionSeq(nextSelectionSeq);

    setProjectId(makeProjectId());
    setProjectTitle("未命名八音盒作品");
    setProjectMode("manual");
    setInitialVariants({});
    arrangementGroupsRef.current = [];
    setArrangementGroups([]);
    activeGroupIdRef.current = null;
    setActiveGroupId(null);
    customDraftSessionRef.current = null;
    setCustomDraftSession(null);
    boxSessionRef.current = session;
    quantizedSourceRef.current = null;
    setQuantizedSource(null);

    setSourceFilename(null);
    setSourceKind(null);
    updateSourceScore(null);
    setMelodyPart("");
    setMelodyStaff("");
    setMelodyVoice("");
    setExplicitTranspose("");
    setExplicitTimeScale("");

    ownershipRef.current = {
      contextEpoch: newEpoch,
      importSeq: nextImportSeq,
      arrangeSeq: nextArrangeSeq,
      selectionSeq: nextSelectionSeq,
      revisionId: revState.revisionId,
    };
    editorSessionRef.current = session;
    targetRevisionRef.current = revState;
    setEditorSession(session);
    activeViewRef.current = "target";
    setActiveView("target");
    activeViewScaleRef.current = "1";
    sourceAnchorQRef.current = "0";
    sourceLoopRangeRef.current = { startQ: "0", endQ: "4" };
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
    void applyAuditionFilterForSlot("target");
  }, [applyAuditionFilterForSlot, loopEnabled, playheadSource, updateHasUnsavedChanges, updateSourceScore]);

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
      const nextSelectionSeq = ownershipRef.current.selectionSeq + 1;
      const myImportSeq = ownershipRef.current.importSeq;

      userInteractedRef.current = true;
      playerRef.current?.stop();
      setGlobalError(null);
      setEditorNotice(null);
      setPendingInitialBpmPrompt(null);
      setQuantizePreview(null);
      setInfeasibleInfo(null);
      setDraftConflictOpen(false);
      setDraftConflictBackupSaved(false);
      setArrangeBusy(null);
      setRevActionBusy(null);
      setArrangeSelection(null);
      setLatestSelectionSeq(nextSelectionSeq);
      setProjectId(makeProjectId());
      setProjectTitle(cleanFilenameOnly(fileName, "未命名八音盒作品").replace(/\.[^.]+$/, "") || "未命名八音盒作品");
      setInitialVariants({});
      arrangementGroupsRef.current = [];
      setArrangementGroups([]);
      activeGroupIdRef.current = null;
      setActiveGroupId(null);
      customDraftSessionRef.current = null;
      setCustomDraftSession(null);
      quantizedSourceRef.current = null;
      setQuantizedSource(null);

      setSourceFilename(fileName);
      setSourceKind(kind);
      updateSourceScore(imported);
      setMelodyPart("");
      setMelodyStaff("");
      setMelodyVoice("");
      setExplicitTranspose("");
      setExplicitTimeScale("");
      melodySelectionRef.current = { part: "", staff: "", voice: "" };
      setTargetAuditionRole("all");
      targetAuditionRoleRef.current = "all";
      setSourceAuditionScope("all");
      sourceAuditionScopeRef.current = "all";

      activeViewScaleRef.current = "1";
      sourceAnchorQRef.current = "0";
      setPlayheadQ(0);
      setPlayheadSec(0);
      playheadSource.set(0);
      setActiveContextEpoch(newEpoch);
      updateHasUnsavedChanges(false);

      const defaultLoopEnd = Math.min(4, Math.max(1, fractionToNumber(parseFraction(imported.total_q))));
      sourceLoopRangeRef.current = {
        startQ: "0",
        endQ: formatFraction(numberToFraction(defaultLoopEnd, 480)),
      };
      setLoopStartQ(0);
      setLoopEndQ(defaultLoopEnd);
      playerRef.current?.setLoop(loopEnabled, 0, defaultLoopEnd);

      // Strictly separate "打开盒谱" (box_draft -> direct editable draft) from "导入钢琴谱" (auto_piano -> read-only source)
      const openDirectAsDraft = openMode === "box_draft";
      if (openDirectAsDraft) {
        const revState = createRevisionState(imported, "stale");
        const session = createEditorSession(revState);
        boxSessionRef.current = session;
        ownershipRef.current = {
          contextEpoch: newEpoch,
          importSeq: myImportSeq,
          arrangeSeq: nextArrangeSeq,
          selectionSeq: nextSelectionSeq,
          revisionId: revState.revisionId,
        };
        editorSessionRef.current = session;
        targetRevisionRef.current = revState;
        setProjectMode("draft_import");
        setEditorSession(session);
        activeViewRef.current = "target";
        setActiveView("target");
        setSelectedIds(imported.events[0] ? [imported.events[0].id] : []);
        setArrangeStatusMsg(
          "已作为可编辑盒谱草稿打开（保留原音及越界音；导出前仍须通过机芯校验）。"
        );
        playerRef.current?.updateScoreMetadata(imported);
        await applyAuditionFilterForSlot("target");
        await validateRevisionOwned(revState, newEpoch);
      } else {
        boxSessionRef.current = null;
        const emptySess = createEditorSession(null);
        ownershipRef.current = {
          contextEpoch: newEpoch,
          importSeq: myImportSeq,
          arrangeSeq: nextArrangeSeq,
          selectionSeq: nextSelectionSeq,
          revisionId: null,
        };
        editorSessionRef.current = emptySess;
        targetRevisionRef.current = null;
        setProjectMode("arranged");
        setEditorSession(emptySess);
        activeViewRef.current = "source";
        setActiveView("source");
        setSelectedIds(imported.events[0] ? [imported.events[0].id] : []);
        setArrangeStatusMsg(
          "已作为只读钢琴源谱导入（可超 30 音和 100–220 BPM）。试听并选择主旋律来源后，点击「生成简洁 / 流动两版」。"
        );
        playerRef.current?.updateScoreMetadata(imported);
        await applyAuditionFilterForSlot("source", "all", "all", { part: "", staff: "", voice: "" }, imported);
      }
    },
    [applyAuditionFilterForSlot, loopEnabled, playheadSource, updateHasUnsavedChanges, updateSourceScore, validateRevisionOwned]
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

  const executeOwnedUpload = async (
    file: File,
    openMode: "auto_piano" | "box_draft",
    myImportSeq: number,
    initialBpm?: string
  ) => {
    try {
      const lower = file.name.toLowerCase();
      const kind: "midi" | "musicxml" =
        lower.endsWith(".mid") || lower.endsWith(".midi") ? "midi" : "musicxml";
      const res = await importScoreFile(file, initialBpm);
      if (!isOwnedImport(ownershipRef.current, myImportSeq)) {
        return;
      }

      setPendingInitialBpmPrompt(null);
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
        const missingTempoIssue = err.issues.find((iss) => iss.code === "missing_initial_tempo");
        if (missingTempoIssue) {
          const partTxt = missingTempoIssue.part ? `part=${String(missingTempoIssue.part)}` : "";
          const measTxt = missingTempoIssue.measure ? `measure=${String(missingTempoIssue.measure)}` : "";
          const locMsg = [partTxt, measTxt].filter(Boolean).join(", ") || "onset=0q";
          setPendingInitialBpmPrompt({
            file,
            openMode,
            locationMsg: locMsg,
            bpmDraft: "120",
            importSeq: myImportSeq,
          });
        } else {
          setPendingInitialBpmPrompt(null);
        }
        const detail = err.issues.length > 0 ? ` (${err.issues[0].message})` : "";
        setGlobalError(`导入失败 [${err.code}]: ${err.message}${detail}`);
      } else {
        setPendingInitialBpmPrompt(null);
        setGlobalError(`导入失败: ${String(err)}`);
      }
    } finally {
      setImportingSeq((curr) => (curr === myImportSeq ? null : curr));
    }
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
    setPendingInitialBpmPrompt(null);
    await executeOwnedUpload(file, openMode, myImportSeq);
  };

  const handleRetryWithInitialBpm = async (e: React.FormEvent) => {
    e.preventDefault();
    const promptState = pendingInitialBpmPrompt;
    if (!promptState) return;
    userInteractedRef.current = true;
    const myImportSeq = claimImportOwnership();
    setGlobalError(null);
    await executeOwnedUpload(promptState.file, promptState.openMode, myImportSeq, promptState.bpmDraft);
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

  const getExistingCustomDraftSession = useCallback((): EditorSession | null => {
    const live =
      activeViewRef.current === "custom_draft" && editorSessionRef.current.present
        ? editorSessionRef.current
        : customDraftSessionRef.current;
    return live?.present ? live : null;
  }, []);

  const invalidateStaleArrangeState = useCallback((reasonMsg: string) => {
    const nextSelectionSeq = ownershipRef.current.selectionSeq + 1;
    ownershipRef.current = {
      ...ownershipRef.current,
      selectionSeq: nextSelectionSeq,
    };
    setLatestSelectionSeq(nextSelectionSeq);
    setInfeasibleInfo(null);
    setArrangeBusy(null);
    setDraftConflictOpen(false);
    setDraftConflictBackupSaved(false);
    setArrangeStatusMsg(reasonMsg);
  }, []);

  const handleMelodySelectionChange = useCallback(
    (next: MelodySelectionSnapshot) => {
      const prev = melodySelectionRef.current;
      const hadFailureOrBusy = infeasibleInfo !== null || arrangeBusy !== null;
      const changed =
        prev.part !== next.part || prev.staff !== next.staff || prev.voice !== next.voice;

      setMelodyPart(next.part);
      setMelodyStaff(next.staff);
      setMelodyVoice(next.voice);
      melodySelectionRef.current = { ...next };

      if (changed) {
        const nextSelectionSeq = ownershipRef.current.selectionSeq + 1;
        ownershipRef.current = {
          ...ownershipRef.current,
          selectionSeq: nextSelectionSeq,
        };
        setLatestSelectionSeq(nextSelectionSeq);
        setArrangeBusy(null);
        setDraftConflictOpen(false);
        setDraftConflictBackupSaved(false);
        if (hadFailureOrBusy) {
          setInfeasibleInfo(null);
          const fallbackPart = sourceScoreRef.current?.parts[0] ?? "auto";
          const label = formatMelodySelectionLabel(next, fallbackPart);
          setArrangeStatusMsg(
            `主旋律来源已改为 ${label}，先前的失败诊断与复制入口已失效；请按当前选择重新点击「生成简洁 / 流动两版」。`
          );
        }
      }

      if (activeViewRef.current === "source") {
        void applyAuditionFilterForSlot(
          "source",
          targetAuditionRoleRef.current,
          sourceAuditionScopeRef.current,
          next
        );
      }
    },
    [applyAuditionFilterForSlot, arrangeBusy, infeasibleInfo]
  );

  const handleArrangeSparse = async () => {
    if (!sourceScore) return;
    userInteractedRef.current = true;
    const usingQuantized = quantizedSourceRef.current !== null;
    const requestedSource = quantizedSourceRef.current?.score ?? sourceScore;
    const requestedSelection: MelodySelectionSnapshot = {
      part: melodySelectionRef.current.part,
      staff: melodySelectionRef.current.staff,
      voice: melodySelectionRef.current.voice,
    };
    const myArrangeSeq = ownershipRef.current.arrangeSeq + 1;
    const mySelectionSeq = ownershipRef.current.selectionSeq;
    ownershipRef.current = {
      ...ownershipRef.current,
      arrangeSeq: myArrangeSeq,
    };
    const token: ArrangeOwnershipToken = {
      arrangeSeq: myArrangeSeq,
      selectionSeq: mySelectionSeq,
      contextEpoch: ownershipRef.current.contextEpoch,
      importSeq: ownershipRef.current.importSeq,
      targetRevisionId: ownershipRef.current.revisionId,
    };

    const reqOptions: {
      texture: "both";
      melody_part?: string;
      melody_staff?: string;
      melody_voice?: string;
      transpose?: number;
      time_scale?: string;
    } = { texture: "both" };
    if (requestedSelection.part) reqOptions.melody_part = requestedSelection.part;
    if (requestedSelection.staff) reqOptions.melody_staff = requestedSelection.staff;
    if (requestedSelection.voice) reqOptions.melody_voice = requestedSelection.voice;
    if (explicitTranspose !== "") reqOptions.transpose = Number(explicitTranspose);
    if (explicitTimeScale !== "") reqOptions.time_scale = explicitTimeScale;

    setGlobalError(null);
    setInfeasibleInfo(null);
    setDraftConflictOpen(false);
    setDraftConflictBackupSaved(false);
    setArrangeBusy(token);
    try {
      const res = await arrangeScoreRequest(requestedSource, reqOptions);
      if (!isOwnedArrange(ownershipRef.current, token)) {
        return;
      }

      const selectedCand = res.candidates?.selected;
      if (res.status !== "ok" || (!res.variants.sparse && !res.variants.flowing)) {
        const changesObj = (!Array.isArray(res.changes) ? res.changes : {}) as Record<string, unknown>;
        const reason = String(
          changesObj.reason ?? "未找到同时满足 30 音音域、100–220 BPM 与同音 ≥1q 的可行方案。"
        );
        const conflictLocations = Array.isArray(changesObj.conflict_locations)
          ? (changesObj.conflict_locations as Array<Record<string, unknown>>)
          : [];
        const conflicts = Array.isArray(changesObj.conflicts)
          ? (changesObj.conflicts as Array<Record<string, unknown>>)
          : [];
        setInfeasibleInfo({
          reason,
          selection: requestedSelection,
          usedQuantized: usingQuantized,
          conflictLocations,
          conflicts,
          sourceSnapshot: requestedSource,
        });
        setArrangeStatusMsg(
          `真实输入无可行改编解（未生成合格目标谱；原有改稿已保留）：${reason}`
        );
        return;
      }

      const flushedGroups = flushActiveSlotToRefs(
        activeViewRef.current,
        activeGroupIdRef.current,
        editorSessionRef.current
      );
      const newGroup = createRuntimeGroupFromArrangeResponse({
        index: flushedGroups.length + 1,
        res,
        requestOptions: {
          ...reqOptions,
          used_quantized: usingQuantized,
        },
      });
      const nextGroups = [...flushedGroups, newGroup];
      arrangementGroupsRef.current = nextGroups;
      setArrangementGroups(nextGroups);
      activeGroupIdRef.current = newGroup.groupId;
      setActiveGroupId(newGroup.groupId);

      const primarySlot: ActiveViewSlot = newGroup.sessions.sparse ? "sparse" : "flowing";
      const primaryScore = newGroup.snapshots.sparse ?? newGroup.snapshots.flowing!;
      const tr = Number(selectedCand?.transpose_semitones ?? 0);
      const scale = String(selectedCand?.time_scale ?? "1");
      const chosenPart = String(res.candidates?.melody_part ?? requestedSelection.part ?? "");

      setProjectMode("arranged");
      setInitialVariants(res.variants);
      setArrangeSelection({
        transpose: tr,
        timeScale: scale,
        melodyPart: chosenPart,
        ...(res.candidates?.melody_staff ? { melodyStaff: String(res.candidates.melody_staff) } : {}),
        ...(res.candidates?.melody_voice ? { melodyVoice: String(res.candidates.melody_voice) } : {}),
      });
      updateHasUnsavedChanges(true);
      setArrangeStatusMsg(
        `已生成简洁版 / 流动版（${newGroup.label}）：主旋律=${chosenPart || "auto"}, transpose=${tr}, time_scale=${scale}, 击音=${primaryScore.event_count}`
      );
      setArrangeBusy((curr) =>
        curr && curr.arrangeSeq === myArrangeSeq && curr.selectionSeq === mySelectionSeq ? null : curr
      );

      await switchViewSlot(primarySlot, {
        nextGroupId: newGroup.groupId,
        overrideGroups: nextGroups,
        skipFlush: true,
        resetAnchorToZero: true,
      });
    } catch (err) {
      if (!isOwnedArrange(ownershipRef.current, token)) {
        return;
      }
      if (err instanceof ApiError) {
        const detail = err.issues.length > 0 ? ` (${err.issues[0].message ?? JSON.stringify(err.issues[0])})` : "";
        setGlobalError(`改编失败 [${err.code}]: ${err.message}${detail}`);
      } else {
        setGlobalError(`改编失败: ${String(err)}`);
      }
    } finally {
      setArrangeBusy((curr) =>
        curr && curr.arrangeSeq === myArrangeSeq && curr.selectionSeq === mySelectionSeq ? null : curr
      );
    }
  };

  const handleOpenExistingCustomDraft = async () => {
    const existing = getExistingCustomDraftSession();
    if (!existing?.present) return;
    userInteractedRef.current = true;
    setDraftConflictOpen(false);
    setDraftConflictBackupSaved(false);
    if (activeViewRef.current === "custom_draft") {
      setEditorNotice(
        "已在已有未校验草稿中（原有改稿与撤销历史已保留；如需按当前选择重新生成，请点击「覆盖重建草稿…」）。"
      );
      return;
    }
    setEditorNotice("已打开已有未校验草稿（原有改稿与撤销历史已保留）。");
    await switchViewSlot("custom_draft");
  };

  const handleCopySourceAsDraft = async (options?: { allowOverwrite?: boolean }) => {
    if (!sourceScore) return;
    userInteractedRef.current = true;

    const existing = getExistingCustomDraftSession();
    if (existing?.present && !options?.allowOverwrite) {
      setDraftConflictBackupSaved(false);
      setDraftConflictOpen(true);
      setEditorNotice(
        "当前工程已存在未校验草稿，普通复制不会覆盖；请选择打开已有草稿，或先另存后确认重建。"
      );
      return;
    }

    const currentSel: MelodySelectionSnapshot = { ...melodySelectionRef.current };
    const failureIsCurrent =
      infeasibleInfo !== null &&
      melodySelectionsEqual(infeasibleInfo.selection, currentSel) &&
      Boolean(infeasibleInfo.usedQuantized) === Boolean(quantizedSourceRef.current);
    if (!failureIsCurrent) {
      setDraftConflictOpen(false);
      setArrangeStatusMsg(
        "当前来源尚未对应本轮无解结果，旧诊断与复制入口已失效；请先按当前选择重新点击「生成简洁 / 流动两版」。"
      );
      return;
    }

    const draftScore = buildUnverifiedDraftFromSource(sourceScore, currentSel);
    if (draftScore.events.length === 0) {
      setGlobalError("当前选中的主旋律来源没有可复制的音符，请调整来源选择后重试。");
      return;
    }
    const revState = createRevisionState(draftScore, "stale");
    const draftSession = createEditorSession(revState);

    // Flush existing active slot so any earlier group edits remain untouched!
    flushActiveSlotToRefs(activeViewRef.current, activeGroupIdRef.current, editorSessionRef.current);
    customDraftSessionRef.current = draftSession;
    setCustomDraftSession(draftSession);
    setDraftConflictOpen(false);
    setDraftConflictBackupSaved(false);
    setProjectMode("arranged");
    updateHasUnsavedChanges(true);
    setEditorNotice(
      options?.allowOverwrite
        ? "已按当前选定源声部覆盖重建未校验草稿（保留原有组与候选改稿；可试听修改，成品导出将按机芯规则拦截）。"
        : "已复制所选源声部为未校验草稿（保留原有改稿；可试听修改，成品导出将按机芯规则拦截）。"
    );

    await switchViewSlot("custom_draft", {
      overrideCustomSession: draftSession,
      skipFlush: true,
      resetAnchorToZero: true,
    });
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
      await applyAuditionFilterForSlot(activeViewRef.current);
      await playerRef.current.playScoreFrom(displayedScore, playheadQ);
    }
  };

  const handleStop = () => {
    sourceAnchorQRef.current = "0";
    playerRef.current?.stop();
  };

  const handleSeek = (q: number) => {
    if (!displayedScore) return;
    const clamped = Math.max(0, Math.min(totalQNum, q));
    try {
      sourceAnchorQRef.current = mapTargetToSourcePosition(
        formatFraction(numberToFraction(clamped, 480)),
        activeViewScaleRef.current
      );
    } catch {
      // Ignore transient fraction edge
    }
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
    try {
      sourceLoopRangeRef.current = mapLoopRangeToSource(
        formatFraction(numberToFraction(safeStart, 480)),
        formatFraction(numberToFraction(safeEnd, 480)),
        activeViewScaleRef.current
      );
    } catch {
      // Keep previous source loop range on invalid intermediate parse
    }
    setLoopEnabled(nextEnabled);
    setLoopStartQ(safeStart);
    setLoopEndQ(safeEnd);
    playerRef.current?.setLoop(nextEnabled, safeStart, safeEnd);
  };

  const handleAuditionRoleChange = (nextRole: AuditionRoleFilter) => {
    userInteractedRef.current = true;
    targetAuditionRoleRef.current = nextRole;
    setTargetAuditionRole(nextRole);
    if (activeViewRef.current !== "source") {
      void applyAuditionFilterForSlot(activeViewRef.current, nextRole, sourceAuditionScopeRef.current);
    }
  };

  const handleSourceAuditionScopeChange = (nextScope: "all" | "selected") => {
    userInteractedRef.current = true;
    sourceAuditionScopeRef.current = nextScope;
    setSourceAuditionScope(nextScope);
    if (activeViewRef.current === "source") {
      void applyAuditionFilterForSlot("source", targetAuditionRoleRef.current, nextScope);
    }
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

  const jumpToSourceLocationOnset = (onsetQStr: string, midiVal?: number) => {
    if (!displayedScore) return;
    try {
      const onsetNum = fractionToNumber(parseFraction(onsetQStr));
      handleSeek(onsetNum);
      setScrollTrigger((prev) => ({ q: onsetNum, midi: midiVal ?? null, seq: (prev?.seq ?? 0) + 1 }));
    } catch {
      // Ignore parse failures
    }
  };

  const currentIssues: IssueWire[] =
    targetRevision && activeView !== "source" ? targetRevision.validation.issues : [];

  const effectiveStreamPart = sourceScore
    ? melodyPart || (sourceScore.parts.length === 1 ? sourceScore.parts[0] : (sourceStreamInfo?.estimatedPart ?? ""))
    : "";
  const streamsForPart = useMemo(() => {
    if (!sourceStreamInfo || !effectiveStreamPart) return [];
    return sourceStreamInfo.streams.filter((s) => s.part === effectiveStreamPart);
  }, [sourceStreamInfo, effectiveStreamPart]);
  const availableStavesForPart = useMemo(
    () => Array.from(new Set(streamsForPart.map((s) => s.staff))).sort(),
    [streamsForPart]
  );
  const availableVoicesForStaff = useMemo(
    () =>
      Array.from(
        new Set(
          streamsForPart
            .filter((s) => !melodyStaff || s.staff === melodyStaff)
            .map((s) => s.voice)
        )
      ).sort(),
    [streamsForPart, melodyStaff]
  );
  const selectedSourceMatchCount = useMemo(() => {
    if (!sourceScore) return 0;
    return filterSourceEventsForSelection(sourceScore, {
      part: melodyPart || undefined,
      staff: melodyStaff || undefined,
      voice: melodyVoice || undefined,
    }).size;
  }, [sourceScore, melodyPart, melodyStaff, melodyVoice]);

  const activeCustomDraftSession =
    activeView === "custom_draft" && editorSession.present ? editorSession : customDraftSession;
  const hasExistingCustomDraft = Boolean(activeCustomDraftSession?.present);
  const existingDraftCount = activeCustomDraftSession?.present?.score.event_count ?? 0;
  const existingDraftOriginLabel = readDraftCopiedSelectionLabel(
    activeCustomDraftSession?.present?.score
  );
  const currentSelectionLabel = formatMelodySelectionLabel(
    { part: melodyPart, staff: melodyStaff, voice: melodyVoice },
    effectiveStreamPart
  );
  const infeasibleMatchesCurrentSelection =
    infeasibleInfo !== null &&
    melodySelectionsEqual(infeasibleInfo.selection, {
      part: melodyPart,
      staff: melodyStaff,
      voice: melodyVoice,
    }) &&
    Boolean(infeasibleInfo.usedQuantized) === Boolean(quantizedSource);

  const displayedAnchorInfo = useMemo(() => {
    if (!sourceScore || !displayedScore) return null;
    if (activeView === "sparse" || activeView === "flowing") {
      const scale = String(activeGroup?.selected?.time_scale ?? "1");
      return { sourceQ: sourceAnchorQRef.current, targetQ: playheadQ.toFixed(2), scale };
    }
    return null;
  }, [sourceScore, displayedScore, activeView, activeGroup, playheadQ]);

  return (
    <div className="workbench-shell">
      <header className="topbar">
        <div className="topbar-left">
          <div className="brand-title">
            <span className="brand-mark">30</span>
            <span>八音盒工作台 · W3</span>
          </div>

          <button
            type="button"
            className="btn btn-primary"
            data-testid="new-score-btn"
            onClick={handleRequestNewScore}
          >
            新建
          </button>

          <label className="btn upload-label" title="打开已有 MIDI / MusicXML / MXL 盒谱直接进入可编辑草稿">
            打开盒谱
            <input
              type="file"
              accept=".mid,.midi,.musicxml,.xml,.mxl"
              data-testid="open-box-draft-input"
              onChange={(e) => void handleUploadWithMode(e, "box_draft")}
              className="sr-only"
            />
          </label>

          <label
            className="btn upload-label"
            title="作为只读源谱导入钢琴 MIDI / MusicXML / MXL，选主旋律后生成简洁与流动两版"
          >
            导入钢琴谱
            <input
              type="file"
              accept=".mid,.midi,.musicxml,.xml,.mxl"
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

      {pendingInitialBpmPrompt && (
        <InitialBpmPromptCard
          filename={pendingInitialBpmPrompt.file.name}
          locationMsg={pendingInitialBpmPrompt.locationMsg}
          bpmInput={pendingInitialBpmPrompt.bpmDraft}
          busy={isImporting}
          onChangeBpm={(val) =>
            setPendingInitialBpmPrompt((curr) => (curr ? { ...curr, bpmDraft: val } : curr))
          }
          onRetry={(ev) => void handleRetryWithInitialBpm(ev)}
          onDismiss={() => setPendingInitialBpmPrompt(null)}
        />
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
                点击「新建」从空白开始创作，点击「打开盒谱」直接编辑现有盒谱草稿，或点击「导入钢琴谱」导入 MIDI / MusicXML / MXL 生成两版改编。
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

                {offGridSourceCount > 0 && !quantizedSource && (
                  <div className="warning-box">
                    检测到 <strong>{offGridSourceCount}</strong> 个偏离 1/4q 网格的演奏音符（原谱未暗改，可先预览量化）。
                  </div>
                )}

                {sourceKind === "midi" && (
                  <div className="quantize-controls">
                    <button
                      type="button"
                      className="btn btn-small full-width"
                      data-testid="quantize-preview-btn"
                      onClick={() => setQuantizePreview(previewMidiQuantization(sourceScore, 4))}
                    >
                      1/4q 网格量化预览 ({offGridSourceCount} 音偏离网格)
                    </button>
                    {quantizedSource && (
                      <div className="info-box" data-testid="quantized-input-badge">
                        <div>
                          已启用 <strong>1/4q 量化输入副本</strong>（修改 {quantizedSource.changed_count} 音，原谱保留原 tick）
                        </div>
                        <button
                          type="button"
                          className="btn btn-small"
                          data-testid="clear-quantized-input-btn"
                          onClick={() => {
                            quantizedSourceRef.current = null;
                            setQuantizedSource(null);
                            if (infeasibleInfo !== null || arrangeBusy !== null) {
                              invalidateStaleArrangeState(
                                "已改回未量化原谱，先前的失败诊断与复制入口已失效；请重新点击「生成简洁 / 流动两版」。"
                              );
                            }
                          }}
                        >
                          改回未量化原谱
                        </button>
                      </div>
                    )}
                  </div>
                )}

                <label className="field-row">
                  <span>主旋律 part / 轨</span>
                  <select
                    data-testid="melody-part-select"
                    value={melodyPart}
                    onChange={(e) => {
                      handleMelodySelectionChange({
                        part: e.target.value,
                        staff: "",
                        voice: "",
                      });
                    }}
                  >
                    <option value="">
                      自动估计 ({sourceStreamInfo?.estimatedPart || sourceScore.parts[0] || "auto"})
                    </option>
                    {sourceScore.parts.map((p) => (
                      <option key={p} value={p}>
                        {sourceScore.part_names[p] ? `${p} · ${sourceScore.part_names[p]}` : p} (
                        {sourceStreamInfo?.partEventCounts[p] ?? 0}音)
                      </option>
                    ))}
                  </select>
                </label>

                <div className="inline-form">
                  <label className="field-row">
                    <span>谱表 staff</span>
                    <select
                      data-testid="melody-staff-select"
                      value={melodyStaff}
                      onChange={(e) => {
                        const nextStaff = e.target.value;
                        const nextPart =
                          nextStaff && !melodyPart && sourceScore.parts.length > 1
                            ? effectiveStreamPart
                            : melodyPart;
                        handleMelodySelectionChange({
                          part: nextPart,
                          staff: nextStaff,
                          voice: "",
                        });
                      }}
                    >
                      <option value="">全部谱表</option>
                      {availableStavesForPart.map((stf) => {
                        const cnt = streamsForPart
                          .filter((s) => s.staff === stf)
                          .reduce((acc, s) => acc + s.eventCount, 0);
                        return (
                          <option key={stf} value={stf}>
                            Staff {stf} ({cnt}音)
                          </option>
                        );
                      })}
                    </select>
                  </label>

                  <label className="field-row">
                    <span>声部 voice</span>
                    <select
                      data-testid="melody-voice-select"
                      value={melodyVoice}
                      onChange={(e) => {
                        const nextVoice = e.target.value;
                        const nextPart =
                          nextVoice && !melodyPart && sourceScore.parts.length > 1
                            ? effectiveStreamPart
                            : melodyPart;
                        handleMelodySelectionChange({
                          part: nextPart,
                          staff: melodyStaff,
                          voice: nextVoice,
                        });
                      }}
                    >
                      <option value="">全部声部</option>
                      {availableVoicesForStaff.map((vc) => {
                        const cnt = streamsForPart
                          .filter((s) => (!melodyStaff || s.staff === melodyStaff) && s.voice === vc)
                          .reduce((acc, s) => acc + s.eventCount, 0);
                        return (
                          <option key={vc} value={vc}>
                            Voice {vc} ({cnt}音)
                          </option>
                        );
                      })}
                    </select>
                  </label>
                </div>

                <div className="muted-copy">
                  {melodyPart || melodyStaff || melodyVoice
                    ? `已指定来源 (${melodyPart || effectiveStreamPart}${melodyStaff ? ` / staff=${melodyStaff}` : ""}${melodyVoice ? ` / voice=${melodyVoice}` : ""}，${selectedSourceMatchCount} 音；同刻多音仍按最高音估计)`
                    : `当前为自动选择估计（${effectiveStreamPart} · 中位音高最高，${selectedSourceMatchCount} 音；未选音保留至伴奏池）`}
                </div>

                <div className="inline-form">
                  <label className="field-row">
                    <span>移调</span>
                    <select
                      data-testid="arrange-transpose-select"
                      value={explicitTranspose}
                      onChange={(e) => {
                        setExplicitTranspose(e.target.value);
                        if (infeasibleInfo !== null) {
                          invalidateStaleArrangeState(
                            "移调设置已调整，先前的失败诊断已失效；请重新点击「生成简洁 / 流动两版」。"
                          );
                        }
                      }}
                    >
                      <option value="">自动搜索 (-5..+6)</option>
                      {Array.from({ length: 25 }, (_, i) => i - 12).map((sem) => (
                        <option key={sem} value={String(sem)}>
                          {sem >= 0 ? `+${sem}` : sem} 半音
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="field-row">
                    <span>时值倍率</span>
                    <select
                      data-testid="arrange-timescale-select"
                      value={explicitTimeScale}
                      onChange={(e) => {
                        setExplicitTimeScale(e.target.value);
                        if (infeasibleInfo !== null) {
                          invalidateStaleArrangeState(
                            "时值倍率已调整，先前的失败诊断已失效；请重新点击「生成简洁 / 流动两版」。"
                          );
                        }
                      }}
                    >
                      <option value="">自动搜索 (1/2x, 1x, 2x)</option>
                      <option value="1/2">1/2x</option>
                      <option value="1">1x</option>
                      <option value="2">2x</option>
                    </select>
                  </label>
                </div>

                <button
                  type="button"
                  className="btn btn-primary full-width"
                  data-testid="arrange-sparse-btn"
                  disabled={isImporting}
                  onClick={() => void handleArrangeSparse()}
                >
                  {isCurrentArrangeBusy ? "正在生成简洁 / 流动两版…" : "生成简洁 / 流动两版"}
                </button>

                {arrangeStatusMsg && (
                  <div className="info-box" data-testid="arrange-status-msg">
                    {arrangeStatusMsg}
                  </div>
                )}

                {infeasibleMatchesCurrentSelection && infeasibleInfo && (
                  <div className="warning-box" data-testid="arrange-infeasible-box">
                    <div>
                      <strong>
                        无可行改编解（来源：{formatMelodySelectionLabel(infeasibleInfo.selection, effectiveStreamPart)}；未产生合格导出谱）：
                      </strong>
                      {infeasibleInfo.reason}
                    </div>
                    {infeasibleInfo.conflictLocations.length > 0 && (
                      <div className="evidence-chips">
                        {infeasibleInfo.conflictLocations.slice(0, 4).map((loc, idx) => (
                          <button
                            key={idx}
                            type="button"
                            className="btn btn-small issue-chip-btn"
                            onClick={() => {
                              void switchViewSlot("source").then(() => {
                                if (loc.onset_q) {
                                  jumpToSourceLocationOnset(String(loc.onset_q), loc.midi ? Number(loc.midi) : undefined);
                                }
                              });
                            }}
                          >
                            冲突@{String(loc.onset_q ?? loc.measure ?? idx)}q
                          </button>
                        ))}
                      </div>
                    )}
                    {hasExistingCustomDraft ? (
                      <>
                        <div className="info-box" data-testid="existing-draft-notice">
                          当前工程已有未校验草稿（{existingDraftCount} 音 · 来源：{existingDraftOriginLabel}）。普通操作不会覆盖已有改稿与撤销历史。
                        </div>
                        <button
                          type="button"
                          className="btn btn-primary btn-small full-width"
                          data-testid="open-existing-draft-btn"
                          onClick={() => void handleOpenExistingCustomDraft()}
                        >
                          打开已有草稿（保留改稿）
                        </button>
                        <button
                          type="button"
                          className="btn btn-small full-width"
                          data-testid="rebuild-draft-request-btn"
                          onClick={() => {
                            setDraftConflictBackupSaved(false);
                            setDraftConflictOpen(true);
                          }}
                        >
                          按当前选择（{formatMelodySelectionLabel(infeasibleInfo.selection, effectiveStreamPart)}）覆盖重建草稿…
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-small full-width"
                        data-testid="copy-source-as-draft-btn"
                        onClick={() => void handleCopySourceAsDraft()}
                      >
                        复制所选源声部（{formatMelodySelectionLabel(infeasibleInfo.selection, effectiveStreamPart)}）为未校验草稿
                      </button>
                    )}
                  </div>
                )}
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
              {arrangementGroups.length > 0 && (
                <select
                  className="group-select"
                  data-testid="arrangement-group-select"
                  aria-label="选择生成候选组"
                  value={activeGroupId ?? ""}
                  onChange={(e) => {
                    const gid = e.target.value;
                    const chosen = arrangementGroups.find((g) => g.groupId === gid);
                    const nextSlot: ActiveViewSlot = chosen
                      ? (chosen.sessions[chosen.lastActiveVariant] ? chosen.lastActiveVariant : chosen.sessions.sparse ? "sparse" : "flowing")
                      : "source";
                    void switchViewSlot(nextSlot, { nextGroupId: gid });
                  }}
                >
                  {arrangementGroups.map((g) => (
                    <option key={g.groupId} value={g.groupId}>
                      {g.label}
                    </option>
                  ))}
                </select>
              )}
              {activeGroup && (activeGroup.sessions.sparse || activeGroup.snapshots.sparse) && (
                <button
                  type="button"
                  data-testid="view-tab-sparse"
                  className={`tab-btn ${activeView === "sparse" ? "active" : ""}`}
                  onClick={() => void switchViewSlot("sparse")}
                >
                  简洁版 ({activeGroup.sessions.sparse?.present?.score.event_count ?? activeGroup.snapshots.sparse?.event_count ?? 0} 音)
                </button>
              )}
              {activeGroup && (activeGroup.sessions.flowing || activeGroup.snapshots.flowing) && (
                <button
                  type="button"
                  data-testid="view-tab-flowing"
                  className={`tab-btn ${activeView === "flowing" ? "active" : ""}`}
                  onClick={() => void switchViewSlot("flowing")}
                >
                  流动版 ({activeGroup.sessions.flowing?.present?.score.event_count ?? activeGroup.snapshots.flowing?.event_count ?? 0} 音)
                </button>
              )}
              {customDraftSession?.present && (
                <button
                  type="button"
                  data-testid="view-tab-custom-draft"
                  className={`tab-btn ${activeView === "custom_draft" ? "active" : ""}`}
                  onClick={() => void switchViewSlot("custom_draft")}
                >
                  未校验草稿 ({customDraftSession.present.score.event_count} 音)
                </button>
              )}
              {(projectMode !== "arranged" || activeView === "target") && (boxSessionRef.current?.present || (activeView === "target" && targetRevision)) && (
                <button
                  type="button"
                  data-testid="view-tab-target"
                  className={`tab-btn ${activeView === "target" ? "active" : ""}`}
                  onClick={() => void switchViewSlot("target")}
                >
                  目标八音盒谱 ({(activeView === "target" ? targetRevision?.score.event_count : boxSessionRef.current?.present?.score.event_count) ?? 0} 音 · 可编辑)
                </button>
              )}
              {sourceScore && (
                <button
                  type="button"
                  data-testid="view-tab-source"
                  className={`tab-btn ${activeView === "source" ? "active" : ""}`}
                  onClick={() => void switchViewSlot("source")}
                >
                  原始源谱 ({sourceScore.event_count} 音 · 只读参照)
                </button>
              )}
            </div>

            {displayedScore && activeView === "source" && (
              <label className="snap-label" title="只改变源谱预听范围，不改源谱内容">
                <span>原谱试听</span>
                <select
                  data-testid="source-audition-scope-select"
                  value={sourceAuditionScope}
                  onChange={(e) => handleSourceAuditionScopeChange(e.target.value as "all" | "selected")}
                >
                  <option value="all">全部原谱 ({sourceScore?.event_count ?? 0} 音)</option>
                  <option value="selected">仅所选主旋律 ({selectedSourceMatchCount} 音)</option>
                </select>
              </label>
            )}

            {displayedScore && (activeView === "sparse" || activeView === "flowing" || activeView === "custom_draft" || activeView === "target") && (
              <label className="snap-label" title="只过滤试听声部，校验与导出仍包含当前修订全部音符">
                <span>试听筛选</span>
                <select
                  data-testid="audition-role-select"
                  value={targetAuditionRole}
                  onChange={(e) => handleAuditionRoleChange(e.target.value as AuditionRoleFilter)}
                >
                  <option value="all">合奏（全部）</option>
                  <option value="melody">只听旋律</option>
                  <option value="accompaniment">只听伴奏</option>
                </select>
              </label>
            )}

            {displayedAnchorInfo && (
              <span className="anchor-pill" data-testid="compare-anchor-pill">
                源 {displayedAnchorInfo.sourceQ}q ↔ 目标 {displayedAnchorInfo.targetQ}q ({displayedAnchorInfo.scale}x)
              </span>
            )}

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
              <p>请点击左上角「新建」「打开盒谱」或「导入钢琴谱」开始。</p>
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
          {activeGroup && (activeView === "sparse" || activeView === "flowing") && (
            <section className="panel-card">
              <ArrangeSummaryCard
                group={activeGroup}
                activeVariant={activeView}
                onJumpToOnset={jumpToSourceLocationOnset}
              />
            </section>
          )}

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

      {quantizePreview && (
        <QuantizePreviewModal
          preview={quantizePreview}
          onApply={() => {
            const applied: ProjectQuantizedSourceV1 = {
              grid_den: quantizePreview.gridDen,
              changed_count: quantizePreview.changedCount,
              score: quantizePreview.quantizedScore,
            };
            quantizedSourceRef.current = applied;
            setQuantizedSource(applied);
            setQuantizePreview(null);
            if (infeasibleInfo !== null || arrangeBusy !== null) {
              invalidateStaleArrangeState(
                "已切换为 1/4q 量化输入副本，先前的失败诊断已失效；请点击「生成简洁 / 流动两版」。"
              );
            }
            updateHasUnsavedChanges(true);
            setEditorNotice(
              `已生成 1/${applied.grid_den}q 量化输入副本（调整 ${applied.changed_count} 音）；原始源谱仍保留原 tick。请点击「生成简洁 / 流动两版」。`
            );
          }}
          onCancel={() => setQuantizePreview(null)}
        />
      )}

      {draftConflictOpen && hasExistingCustomDraft && (
        <DraftConflictModal
          existingCount={existingDraftCount}
          existingOriginLabel={existingDraftOriginLabel}
          targetSelectionLabel={currentSelectionLabel}
          backupSaved={draftConflictBackupSaved}
          onOpenExisting={() => void handleOpenExistingCustomDraft()}
          onSaveProjectBackup={() => {
            handleSaveProjectDownload();
            setDraftConflictBackupSaved(true);
          }}
          onConfirmRebuild={() => void handleCopySourceAsDraft({ allowOverwrite: true })}
          onCancel={() => {
            setDraftConflictOpen(false);
            setDraftConflictBackupSaved(false);
          }}
        />
      )}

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
