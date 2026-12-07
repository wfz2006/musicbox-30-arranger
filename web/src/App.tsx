import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  advanceCollabRevisionBinding,
  commitAgentOperationsOnSession,
  formatCollabSlotKey,
  mintCollabRevisionBinding,
  previewAgentOperationsDryRun,
  type AgentEditOp,
  type CollabRevisionBinding,
  type SessionAgentCommitResult,
} from "./agentEdits";
import {
  buildAgentApplyReceiptLiveHints,
  buildAgentContextData,
  classifyAgentDisconnect,
  closeAgentWindowSession,
  fetchAgentDiagnostics,
  formatAgentBatchSummary,
  inspectScoreSlice,
  isWindowAuthOutcomeSuperseded,
  openAgentWindowSession,
  pollAgentWindowCommand,
  postAgentWindowAuth,
  postAgentWindowAuthorize,
  postAgentWindowHeartbeat,
  postAgentWindowResult,
  postAgentWindowResume,
  regenerateAgentPairCode,
  sendBeaconCloseAgentWindow,
  type AgentActivityEntry,
  type AgentDiagnosticLogEntry,
  type AgentDisconnectInfo,
  type AgentWindowSessionInfo,
  type PolledAgentCommand,
} from "./agentLink";
import { AgentCollaborationPanel } from "./AgentCollaborationPanel";
import { ImportDiagnostics, RepeatSourceMap } from "./ImportDiagnostics";
import {
  ApiError,
  analyzeScore,
  analyzeVoiceRoles,
  arrangeScoreRequest,
  exportRevision,
  fetchProfile,
  importScoreFile,
  reportDesktopDraftState,
  saveClientFile,
  validateRevision,
  type ArrangeRequestOptions,
} from "./api";
import { effectiveVoiceAssignments, isVoiceRole, sanitizeVoiceDraft, VOICE_LABELS, type SourceAuditionScope, type VoiceDraft, type VoiceRole } from "./voiceRoles";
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
  applyTrackMutationCommand,
  commitRevisionEdit,
  copySelectionToClipboard,
  createEditorSession,
  deleteNotesOnScore,
  insertNoteOnScore,
  moveNotesOnScore,
  pasteClipboardOnScore,
  redoEditor,
  resizeNotesOnScore,
  setNotesVelocityOnScore,
  setSingleTempoBpmCommand,
  undoEditor,
  type EditorSession,
  type NoteClipboardItem,
} from "./editorCommands";
import {
  addTrackOnScore,
  buildAuditionMix,
  buildImportedEditorTracks,
  deleteTrackOnScore,
  getImportedTrackGroups,
  getNormalizedTracksForScore,
  getTrackNoteCounts,
  MELODY_TRACK_ID,
  MAX_EDITOR_TRACKS,
  moveNotesToTrackOnScore,
  renameTrackOnScore,
  resolveNoteTrackIdFromNormalized,
  resolveValidActiveTrackId,
  trackExportSignature,
  updateTrackSettingsOnScore,
  type EditorTrack,
} from "./editorTracks";
import { collectLiveMechanismHints } from "./liveMechanismHints";
import {
  createPlayheadSource,
  WorkbenchPianoRoll,
  type AgentDeletedMarker,
  type AgentFollowFocusRequest,
  type CommitRollMeta,
  type HistoricalMarker,
} from "./pianoRoll";
import { NoteInspectorPanel } from "./NoteInspectorPanel";
import { ArrangementTimeline } from "./ArrangementTimeline";
import { RuleAndExportPanel } from "./RuleAndExportPanel";
import { TrackMixerPanel } from "./TrackMixerPanel";
import { MixConsole } from "./MixConsole";
import { renderAuditionWav } from "./wavExport";
import type { TrackSettingsPatch } from "./editorTracks";
import {
  getFocusableElements,
  resolveModalCycleFocusTarget,
  type DragPreviewSummary,
  type ResolvedChangeTarget,
} from "./workbenchHelpers";
import {
  AUDITION_TIMBRES,
  clampVolume,
  computeLoopWindowSec,
  WorkbenchPlayer,
  type AudioSignalStats,
  type AuditionTimbre,
  type NoteHitEvent,
} from "./playback";
import {
  buildProjectSnapshot,
  cleanFilenameOnly,
  decodeProjectFile,
  encodeProjectFile,
  type ProjectContent,
  type ProjectNamedVersion,
  type ProjectPhraseComparison,
  type PreviewSettingsV1,
  type ProjectQuantizedSourceV1,
  type ProjectSourceV1,
  type ProjectV1,
} from "./projectStore";
import { loadLastLibraryProject, noteLibraryOpened, saveLibraryProject } from "./projectLibraryStore";
import { ProjectLibrary, ProjectVersions } from "./ProjectLibrary";
import { countOffGridEvents, previewMidiQuantization, type QuantizationPreview } from "./quantize";
import {
  applyExportCancelled,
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
  summarizeSourceStreams,
  type ArrangeOwnershipToken,
  type FormatReadbackState,
  type FractionVal,
  type IssueWire,
  type ProfileWire,
  type RevisionActionToken,
  type ScoreWire,
  type WorkbenchRevisionState,
  type WorkspaceOwnership,
} from "./score";
import { ArrangeSummaryCard, DraftConflictModal, InitialBpmPromptCard, QuantizePreviewModal } from "./W3Panels";
import { buildPhraseCandidate, type PhraseRequest } from "./phrase";
import { PhraseWorkspace, matchesPhraseScore } from "./PhraseWorkspace";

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

function formatSlotDisplayLabel(slot: ActiveViewSlot, group: RuntimeArrangementGroup | null): string {
  if (slot === "source") return "原谱（只读）";
  if (slot === "custom_draft") return "自定义草稿";
  if (slot === "target") return "盒谱编辑";
  const prefix = slot === "sparse" ? "简洁版" : "流动版";
  return group ? `${prefix} · ${group.label}` : prefix;
}

function makeCollabWindowId(): string {
  if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.randomUUID === "function") {
    return `win_${globalThis.crypto.randomUUID()}`;
  }
  return `win_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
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

type PendingUnsavedAction = (
  | { type: "new" }
  | {
      type: "import_result";
      fileName: string;
      kind: "midi" | "musicxml";
      imported: ScoreWire;
      openMode: "auto_piano" | "box_draft";
    }
  | { type: "open_project"; project: ProjectV1 }
) & { actionId: number };

type PendingUnsavedActionDraft =
  | { type: "new" }
  | {
      type: "import_result";
      fileName: string;
      kind: "midi" | "musicxml";
      imported: ScoreWire;
      openMode: "auto_piano" | "box_draft";
    }
  | { type: "open_project"; project: ProjectV1 };

interface SaveProjectDownloadOutcome {
  fileWritten: boolean;
  savedCurrentRevision: boolean;
  contextEpoch: number;
  mutationSeq: number;
}

export const App: React.FC = () => {
  const [profile, setProfile] = useState<ProfileWire>({
    id: "musicbox-30-v1",
    pitches: FALLBACK_ALLOWED_PITCHES,
    min_bpm: 100,
    max_bpm: 220,
    min_repeat_q: "1",
  });

  const [projectId, setProjectId] = useState<string>(() => makeProjectId());
  const [namedVersions, setNamedVersions] = useState<ProjectNamedVersion[]>([]);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [positionWrite, setPositionWrite] = useState(0);
  const positionSaveTimerRef = useRef<number | null>(null);
  const seekingWithPointerRef = useRef(false);
  const [autosavePending, setAutosavePending] = useState(false);
  const libraryButtonRef = useRef<HTMLButtonElement>(null);
  const versionsButtonRef = useRef<HTMLButtonElement>(null);
  const versionsDialogRef = useRef<HTMLDialogElement>(null);
  const versionAudioRef = useRef<HTMLAudioElement>(null);
  const versionAudioUrlRef = useRef<string | null>(null);
  const versionAuditionSeqRef = useRef(0);
  const [versionAudioLabel, setVersionAudioLabel] = useState("");
  const [versionWriting, setVersionWriting] = useState(false);
  const versionWritingRef = useRef(false);
  const [phraseComparisons, setPhraseComparisons] = useState<ProjectPhraseComparison[]>([]);
  const [phraseError, setPhraseError] = useState<string | null>(null);
  const [selectedPhraseId, setSelectedPhraseId] = useState("");
  const [phraseOpen, setPhraseOpen] = useState(false);
  const phrasePanelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (phraseOpen) phrasePanelRef.current?.scrollIntoView({ block: "nearest" });
  }, [phraseOpen, selectedPhraseId]);
  const phraseComparisonsRef = useRef(phraseComparisons);
  function loadPhrases(items: ProjectPhraseComparison[]) {
    phraseComparisonsRef.current = items;
    setPhraseComparisons(items);
    setSelectedPhraseId("");
    setPhraseError(null);
    setPhraseOpen(items.length > 0);
  }
  const projectIdRef = useRef<string>(projectId);
  projectIdRef.current = projectId;
  const profileRef = useRef<ProfileWire>(profile);
  profileRef.current = profile;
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
    choices: readonly string[];
    importSeq: number;
  } | null>(null);
  const [importFailure, setImportFailure] = useState<{
    file: File; openMode: "auto_piano" | "box_draft"; initialBpm?: string;
    importSeq: number; choices: readonly string[]; issues: IssueWire[]; message: string;
  } | null>(null);
  const [infeasibleInfo, setInfeasibleInfo] = useState<InfeasibleArrangeInfo | null>(null);
  const [draftConflictOpen, setDraftConflictOpen] = useState<boolean>(false);
  const [draftConflictBackupSaved, setDraftConflictBackupSaved] = useState<boolean>(false);

  const [activeTrackId, setActiveTrackId] = useState<string>(MELODY_TRACK_ID);
  const [sourceAuditionScope, setSourceAuditionScope] = useState<SourceAuditionScope>("all");
  const [importTrackSelection, setImportTrackSelection] = useState<string[] | null>(null);
  const [voiceDraft, setVoiceDraft] = useState<VoiceDraft | null>(null);
  const voiceDraftRef = useRef<VoiceDraft | null>(null);
  const [voiceAnalyzing, setVoiceAnalyzing] = useState(false);
  const voiceRequestSeq = useRef(0);
  const voiceEditSeq = useRef(0);
  const voiceHistory = useRef<{ past: VoiceDraft[]; future: VoiceDraft[] }>({ past: [], future: [] });
  const currentVoiceRoles = useMemo(() => voiceDraft ? new Map(effectiveVoiceAssignments(voiceDraft).map((a) => [a.event_id, a.role])) : undefined, [voiceDraft]);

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
  const [workspaceView, setWorkspaceView] = useState<"roll" | "mixer">("roll");
  const [dismissedNoteId, setDismissedNoteId] = useState<string | null>(null);
  const workspaceRulesRef = useRef<HTMLDetailsElement | null>(null);
  const rollTabRef = useRef<HTMLButtonElement | null>(null);
  const mixTabRef = useRef<HTMLButtonElement | null>(null);
  const [activePaletteMidi, setActivePaletteMidi] = useState<number>(72);
  const [scrollTrigger, setScrollTrigger] = useState<{
    q: number;
    midi?: number | null;
    seq: number;
  } | null>(null);
  const [followPlayhead, setFollowPlayhead] = useState<boolean>(true);
  const [jumpToPlayheadSeq, setJumpToPlayheadSeq] = useState<number>(0);
  const [dragPreview, setDragPreview] = useState<DragPreviewSummary | null>(null);
  const [historicalMarker, setHistoricalMarker] = useState<HistoricalMarker | null>(null);

  const [importMenuOpen, setImportMenuOpen] = useState<boolean>(false);
  const [exportMenuOpen, setExportMenuOpen] = useState<boolean>(false);
  const [renderingAudio, setRenderingAudio] = useState(false);
  const [audioExportProgress, setAudioExportProgress] = useState(0);
  const renderingAudioRef = useRef(false);
  const [paletteOpen, setPaletteOpen] = useState<boolean>(false);
  const [advancedOpen, setAdvancedOpen] = useState<boolean>(false);
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [isNarrowDesktop, setIsNarrowDesktop] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth < 1220 : false
  );
  const [rightDrawerOpen, setRightDrawerOpen] = useState<boolean>(false);
  const anyModalOpen = Boolean(pendingAction || quantizePreview || draftConflictOpen || libraryOpen || versionsOpen);
  const isDrawerModalOpen = isNarrowDesktop && rightDrawerOpen && !anyModalOpen;

  const importMenuWrapRef = useRef<HTMLDivElement | null>(null);
  const importButtonRef = useRef<HTMLButtonElement | null>(null);
  const exportMenuWrapRef = useRef<HTMLDivElement | null>(null);
  const exportButtonRef = useRef<HTMLButtonElement | null>(null);
  const paletteMenuWrapRef = useRef<HTMLDivElement | null>(null);
  const paletteButtonRef = useRef<HTMLButtonElement | null>(null);
  const scoreFileInputRef = useRef<HTMLInputElement | null>(null);
  const boxDraftInputRef = useRef<HTMLInputElement | null>(null);
  const projectFileInputRef = useRef<HTMLInputElement | null>(null);
  const rightAsideRef = useRef<HTMLElement | null>(null);
  const rightDrawerTriggerRef = useRef<HTMLButtonElement | null>(null);
  const rightDrawerCloseRef = useRef<HTMLButtonElement | null>(null);
  const prevDrawerModalStateRef = useRef<{
    narrow: boolean;
    drawerOpen: boolean;
    modalOpen: boolean;
  }>({
    narrow: isNarrowDesktop,
    drawerOpen: false,
    modalOpen: false,
  });

  const [timbre, setTimbre] = useState<AuditionTimbre>("music_box");
  const timbreRef = useRef<AuditionTimbre>(timbre);
  timbreRef.current = timbre;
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
  const viewSwitchSeqRef = useRef<number>(0);
  const collabOpeningRef = useRef<boolean>(false);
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
  const activeTrackIdRef = useRef<string>(activeTrackId);
  activeTrackIdRef.current = activeTrackId;
  const sourceAuditionScopeRef = useRef<SourceAuditionScope>(sourceAuditionScope);
  sourceAuditionScopeRef.current = sourceAuditionScope;
  const ownershipRef = useRef<WorkspaceOwnership>(createInitialOwnership());
  const selectedIdsRef = useRef<string[]>(selectedIds);
  selectedIdsRef.current = selectedIds;
  const projectTitleRef = useRef<string>(projectTitle);
  projectTitleRef.current = projectTitle;
  const playingRef = useRef<boolean>(playing);
  playingRef.current = playing;
  const anyModalOpenRef = useRef<boolean>(false);
  anyModalOpenRef.current = anyModalOpen || isDrawerModalOpen || Boolean(pendingInitialBpmPrompt);
  const controlsBusyRef = useRef<boolean>(false);
  const liveHintsRef = useRef<IssueWire[]>([]);
  const activeBusyGesturesRef = useRef<Set<string>>(new Set());
  const setGestureBusyFlag = useCallback((sourceKey: string, busy: boolean) => {
    if (busy) {
      activeBusyGesturesRef.current.add(sourceKey);
    } else {
      activeBusyGesturesRef.current.delete(sourceKey);
    }
  }, []);

  const [collabSession, setCollabSession] = useState<AgentWindowSessionInfo | null>(null);
  const collabSessionRef = useRef<AgentWindowSessionInfo | null>(null);
  collabSessionRef.current = collabSession;
  const [lastCollabDisconnect, setLastCollabDisconnect] = useState<AgentDisconnectInfo | null>(null);
  const [collabDiagLogs, setCollabDiagLogs] = useState<AgentDiagnosticLogEntry[]>([]);
  const [followAgentEdits, setFollowAgentEdits] = useState<boolean>(true);
  const followAgentEditsRef = useRef<boolean>(true);
  followAgentEditsRef.current = followAgentEdits;
  const [agentFocusRequest, setAgentFocusRequest] = useState<AgentFollowFocusRequest | null>(null);
  const agentFocusSeqRef = useRef<number>(0);
  const lastDeletedMarkersRef = useRef<AgentDeletedMarker[]>([]);
  const lastAgentRevisionRef = useRef<{ id: string; notes: string[] } | null>(null);
  const [collabPollEpoch, setCollabPollEpoch] = useState<number>(0);
  const [allowSourceReadDraft, setAllowSourceReadDraft] = useState<boolean>(false);
  const allowSourceReadRef = useRef<boolean>(false);
  allowSourceReadRef.current = collabSession ? collabSession.allowSourceRead : allowSourceReadDraft;
  const [agentActivityFeed, setAgentActivityFeed] = useState<AgentActivityEntry[]>([]);

  const collabWindowIdRef = useRef<string>(makeCollabWindowId());
  const collabAuthEpochRef = useRef<number>(1);
  const collabPausedRef = useRef<boolean>(false);
  const collabUserPausedRef = useRef<boolean>(false);
  const collabRecoverPromiseRef = useRef<Promise<boolean> | null>(null);
  const lastBridgeContactWallMsRef = useRef<number>(0);
  const noteHitListenerRef = useRef<((hit: NoteHitEvent) => void) | null>(null);
  const registerNoteHitListener = useCallback((listener: ((hit: NoteHitEvent) => void) | null) => {
    noteHitListenerRef.current = listener;
  }, []);
  const activePollAbortRef = useRef<AbortController | null>(null);
  const appliedAgentRequestsRef = useRef<Map<string, Record<string, unknown>>>(new Map());

  const appendCollabDiag = useCallback((reasonCode: string, transition: string, message: string) => {
    const timestamp = new Date().toLocaleTimeString("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    setCollabDiagLogs((prev) => [{ timestamp, reasonCode, transition, message }, ...prev].slice(0, 40));
  }, []);
  const collabBindingRef = useRef<CollabRevisionBinding>(
    mintCollabRevisionBinding({
      windowId: collabWindowIdRef.current,
      projectId: projectIdRef.current,
      contextEpoch: 0,
      slotKey: "target",
      editable: false,
      generation: 1,
      authEpoch: 1,
      physicalRevisionId: null,
    })
  );
  const [collabRevisionToken, setCollabRevisionToken] = useState<string>(() => collabBindingRef.current.token);

  const attemptRecoverCollabRef = useRef<((triggerCode: string) => Promise<boolean>) | null>(null);

  const syncCollabBinding = useCallback(
    (overrides?: { authEpoch?: number; precomputed?: CollabRevisionBinding; skipHeartbeat?: boolean }) => {
      if (overrides?.precomputed) {
        collabAuthEpochRef.current = overrides.precomputed.authEpoch;
        collabBindingRef.current = overrides.precomputed;
        setCollabRevisionToken(overrides.precomputed.token);
        if (collabSessionRef.current && !overrides.skipHeartbeat && !collabSessionRef.current.recovering) {
          const grp = arrangementGroupsRef.current.find((g) => g.groupId === activeGroupIdRef.current) ?? null;
          void postAgentWindowHeartbeat(collabSessionRef.current.windowToken, {
            slot_label: formatSlotDisplayLabel(activeViewRef.current, grp),
            editable: overrides.precomputed.editable,
            collab_revision: overrides.precomputed.token,
          }).catch(() => {});
        }
        return overrides.precomputed;
      }
      if (overrides?.authEpoch !== undefined) {
        collabAuthEpochRef.current = overrides.authEpoch;
      }
      const slot = activeViewRef.current;
      const rev = targetRevisionRef.current;
      const next = advanceCollabRevisionBinding(collabBindingRef.current, {
        projectId: projectIdRef.current,
        contextEpoch: ownershipRef.current.contextEpoch,
        slotKey: formatCollabSlotKey(slot, activeGroupIdRef.current),
        editable: slot !== "source" && Boolean(rev),
        authEpoch: collabAuthEpochRef.current,
        physicalRevisionId: rev?.revisionId ?? null,
      });
      collabBindingRef.current = next;
      setCollabRevisionToken(next.token);
      if (collabSessionRef.current && !overrides?.skipHeartbeat && !collabSessionRef.current.recovering) {
        const grp = arrangementGroupsRef.current.find((g) => g.groupId === activeGroupIdRef.current) ?? null;
        void postAgentWindowHeartbeat(collabSessionRef.current.windowToken, {
          slot_label: formatSlotDisplayLabel(slot, grp),
          editable: next.editable,
          collab_revision: next.token,
        }).catch(() => {});
      }
      return next;
    },
    []
  );

  const closeCollabSession = useCallback(
    (reason: string, clearFeed = false, reasonCode = "USER_DISCONNECTED") => {
      const curr = collabSessionRef.current;
      collabAuthEpochRef.current += 1;
      collabPausedRef.current = false;
      collabUserPausedRef.current = false;
      collabRecoverPromiseRef.current = null;
      appliedAgentRequestsRef.current.clear();
      setAgentFocusRequest(null);
      if (activePollAbortRef.current) {
        activePollAbortRef.current.abort();
        activePollAbortRef.current = null;
      }
      if (clearFeed) {
        setAgentActivityFeed([]);
      }
      if (!curr) return;
      collabSessionRef.current = null;
      setCollabSession(null);
      setLastCollabDisconnect(
        classifyAgentDisconnect(reasonCode, reason, {
          slotKey: curr.authorizedSlotKey,
          slotLabel: curr.authorizedSlotLabel ?? curr.slotLabel,
          recoverable: false,
        })
      );
      appendCollabDiag(reasonCode, `${curr.status} -> off`, reason);
      syncCollabBinding({ authEpoch: collabAuthEpochRef.current });
      void closeAgentWindowSession(curr.windowToken, reason, reasonCode);
    },
    [appendCollabDiag, syncCollabBinding]
  );

  const dispatchWindowAuthUpdate = useCallback(
    (params: {
      windowToken: string;
      authEpoch: number;
      patch: {
        paused?: boolean;
        allow_source_read?: boolean;
        slot_label?: string;
        editable?: boolean;
        collab_revision?: string;
        reason_code?: string;
        reason_note?: string;
      };
      onConfirmed?: (data: Record<string, unknown>, latest: AgentWindowSessionInfo) => void;
      onTransientFailure?: (latest: AgentWindowSessionInfo) => void;
    }) => {
      const { windowToken: startedToken, authEpoch: sentEpoch, patch, onConfirmed, onTransientFailure } =
        params;
      const isSuperseded = () =>
        isWindowAuthOutcomeSuperseded({
          startedWindowToken: startedToken,
          sentAuthEpoch: sentEpoch,
          sentPaused: patch.paused,
          currentSession: collabSessionRef.current,
          currentAuthEpoch: collabAuthEpochRef.current,
          currentUserPaused: collabUserPausedRef.current,
        });

      void postAgentWindowAuth(startedToken, { auth_epoch: sentEpoch, ...patch })
        .then(({ httpStatus, body }) => {
          if (isSuperseded()) return;
          const latest = collabSessionRef.current;
          if (!latest) return;

          if (httpStatus === 200 && body.ok === true && typeof body.data === "object" && body.data) {
            const data = body.data as Record<string, unknown>;
            const confirmedEpoch = Number(data.auth_epoch ?? sentEpoch);
            collabAuthEpochRef.current = Math.max(collabAuthEpochRef.current, confirmedEpoch);
            onConfirmed?.(data, latest);
            return;
          }

          const errObj = (body.error ?? {}) as Record<string, unknown>;
          const errCode = String(errObj.code ?? "");
          if (httpStatus === 409 && errCode === "SESSION_RECOVERY_REQUIRED") {
            appendCollabDiag(
              "PAUSE_AWAITING_RECOVERY",
              `${latest.status} -> recovering`,
              "权限同步遇到后台挂起态，将在恢复连接后重新确认。"
            );
            if (!collabRecoverPromiseRef.current) {
              void attemptRecoverCollabRef.current?.("AUTH_RECOVERY_REQUIRED");
            }
            return;
          }

          if (httpStatus === 409 && errCode === "AUTH_EPOCH_MISMATCH") {
            const remoteEpoch = Number(errObj.auth_epoch ?? sentEpoch);
            collabAuthEpochRef.current = Math.max(collabAuthEpochRef.current, remoteEpoch);
            collabPausedRef.current = true;
            appendCollabDiag(
              "AUTH_EPOCH_DESYNC",
              `${latest.status} -> recovering`,
              "检测到服务端存在更新授权代次，正在按当前窗口与最新用户意图重新对齐。"
            );
            if (!collabRecoverPromiseRef.current) {
              void attemptRecoverCollabRef.current?.("AUTH_EPOCH_DESYNC");
            }
            return;
          }

          if (httpStatus === 401) {
            const errMsg = String(errObj.message ?? "协作连接已失效，请重新配对。");
            appliedAgentRequestsRef.current.clear();
            collabSessionRef.current = null;
            setCollabSession(null);
            collabPausedRef.current = false;
            collabUserPausedRef.current = false;
            setLastCollabDisconnect(
              classifyAgentDisconnect(String(errObj.reason_code ?? errCode) || "SESSION_CLOSED", errMsg, {
                slotKey: latest.authorizedSlotKey,
                slotLabel: latest.authorizedSlotLabel ?? latest.slotLabel,
                recoverable: false,
              })
            );
            appendCollabDiag(errCode || "SESSION_CLOSED", `${latest.status} -> closed`, errMsg);
            return;
          }

          appendCollabDiag(
            "TRANSIENT_COMM_DROP",
            `${latest.status} -> paused`,
            String(errObj.message ?? "授权状态同步请求暂时未获确认。")
          );
          onTransientFailure?.(latest);
        })
        .catch(() => {
          if (isSuperseded()) return;
          const latest = collabSessionRef.current;
          if (!latest) return;
          appendCollabDiag("TRANSIENT_COMM_DROP", `${latest.status} -> paused`, "授权状态同步请求暂时未达服务端。");
          onTransientFailure?.(latest);
        });
    },
    [appendCollabDiag]
  );

  const pauseCollabSession = useCallback(
    (statusNote: string, options?: { reasonCode?: string; markUserPaused?: boolean }) => {
      const curr = collabSessionRef.current;
      if (!curr) return;
      const nextAuthEpoch = collabAuthEpochRef.current + 1;
      collabAuthEpochRef.current = nextAuthEpoch;
      collabPausedRef.current = true;
      if (options?.markUserPaused !== false) {
        collabUserPausedRef.current = true;
      }
      const nextBinding = syncCollabBinding({ authEpoch: nextAuthEpoch, skipHeartbeat: true });
      const updated: AgentWindowSessionInfo = {
        ...curr,
        status: "paused",
        authEpoch: nextAuthEpoch,
        userPaused: collabUserPausedRef.current,
        statusNote,
      };
      collabSessionRef.current = updated;
      setCollabSession(updated);
      appendCollabDiag(options?.reasonCode ?? "USER_PAUSED", `${curr.status} -> paused`, statusNote);
      const grp = arrangementGroupsRef.current.find((g) => g.groupId === activeGroupIdRef.current) ?? null;
      const effLabel = updated.sourceViewHold
        ? `${updated.authorizedSlotLabel ?? updated.slotLabel}（查看原谱中）`
        : formatSlotDisplayLabel(activeViewRef.current, grp);
      dispatchWindowAuthUpdate({
        windowToken: curr.windowToken,
        authEpoch: nextAuthEpoch,
        patch: {
          paused: true,
          slot_label: effLabel,
          editable: activeViewRef.current !== "source" && Boolean(targetRevisionRef.current),
          collab_revision: nextBinding.token,
          reason_code: options?.reasonCode ?? "USER_PAUSED",
          reason_note: statusNote,
        },
      });
    },
    [appendCollabDiag, dispatchWindowAuthUpdate, syncCollabBinding]
  );

  const attemptRecoverCollabSession = useCallback(
    async (triggerCode: string): Promise<boolean> => {
      if (collabRecoverPromiseRef.current) {
        return collabRecoverPromiseRef.current;
      }
      const curr = collabSessionRef.current;
      if (!curr) return false;

      const startedWindowToken = curr.windowToken;
      const startedWindowId = curr.windowId;
      const startedProjectId = projectIdRef.current;
      const currentSlotKey = formatCollabSlotKey(activeViewRef.current, activeGroupIdRef.current);
      const authSlotKey = curr.authorizedSlotKey ?? currentSlotKey;
      const sameProject = !curr.authorizedProjectId || curr.authorizedProjectId === startedProjectId;
      const validSlot =
        activeViewRef.current === "source"
          ? Boolean(curr.sourceViewHold) && sameProject
          : currentSlotKey === authSlotKey;

      if (!sameProject || !validSlot) {
        closeCollabSession("工程或授权目标已改变，无法恢复原 AI 协作连接。", false, "VIEW_SWITCHED");
        return false;
      }

      const isSameAuthorizedContext = (): AgentWindowSessionInfo | null => {
        const latest = collabSessionRef.current;
        if (!latest || latest.windowToken !== startedWindowToken || latest.windowId !== startedWindowId) {
          return null;
        }
        const stillSameProject =
          projectIdRef.current === startedProjectId &&
          (!latest.authorizedProjectId || latest.authorizedProjectId === projectIdRef.current);
        const latestSlotKey = formatCollabSlotKey(activeViewRef.current, activeGroupIdRef.current);
        const stillValidSlot =
          activeViewRef.current === "source"
            ? Boolean(latest.sourceViewHold) && stillSameProject
            : latestSlotKey === authSlotKey && stillSameProject;
        if (!stillSameProject || !stillValidSlot) {
          closeCollabSession(
            "恢复期间工程或授权目标已改变，原 AI 协作连接已关闭。",
            false,
            stillSameProject ? "VIEW_SWITCHED" : "PROJECT_SWITCHED"
          );
          return null;
        }
        return latest;
      };

      const failClosedDisconnect = async (body: Record<string, unknown>) => {
        const errObj = (body.error ?? {}) as Record<string, unknown>;
        let errCode = String(errObj.reason_code ?? errObj.code ?? "SESSION_CLOSED");
        let errMsg = String(errObj.message ?? "协作会话恢复失败，请重新配对。");
        const remoteBoot = typeof errObj.server_boot_id === "string" ? errObj.server_boot_id : null;
        if (remoteBoot && curr.serverBootId && remoteBoot !== curr.serverBootId) {
          errCode = "PROCESS_RESTARTED";
          errMsg = "工作台后台服务已重启，原会话凭据已失效；请重新开启配对。";
        } else if (errCode === "SESSION_CLOSED" || errCode === "UNAUTHORIZED") {
          const diagRes = await fetchAgentDiagnostics().catch(() => null);
          const diagBoot =
            diagRes?.body?.data &&
            typeof (diagRes.body.data as Record<string, unknown>).server_boot_id === "string"
              ? String((diagRes.body.data as Record<string, unknown>).server_boot_id)
              : null;
          if (diagBoot && curr.serverBootId && diagBoot !== curr.serverBootId) {
            errCode = "PROCESS_RESTARTED";
            errMsg = "工作台后台进程已重启，原会话已失效；请重新开启配对。";
          }
        }
        if (collabSessionRef.current?.windowToken !== startedWindowToken) {
          return;
        }
        appliedAgentRequestsRef.current.clear();
        collabSessionRef.current = null;
        setCollabSession(null);
        collabPausedRef.current = false;
        collabUserPausedRef.current = false;
        setLastCollabDisconnect(
          classifyAgentDisconnect(errCode, errMsg, {
            slotKey: authSlotKey,
            slotLabel: curr.authorizedSlotLabel ?? curr.slotLabel,
            recoverable: false,
          })
        );
        appendCollabDiag(errCode, "recovering -> closed", errMsg);
      };

      const promise = (async () => {
        // Hold writes paused throughout recovery until server and local intent fully converge
        const nextAuthEpoch = collabAuthEpochRef.current + 1;
        collabAuthEpochRef.current = nextAuthEpoch;
        collabPausedRef.current = true;
        const holding: AgentWindowSessionInfo = {
          ...curr,
          status: "paused",
          authEpoch: nextAuthEpoch,
          recovering: true,
          statusNote: "检测到通信中断，正在同一工程与授权目标内恢复连接（恢复期间暂停写入）…",
        };
        collabSessionRef.current = holding;
        setCollabSession(holding);
        appendCollabDiag(triggerCode, "active -> recovering", "窗口恢复可见或检测到通信中断，尝试自动恢复连接。");

        const refreshedBinding = syncCollabBinding({ authEpoch: nextAuthEpoch, skipHeartbeat: true });
        const grp = arrangementGroupsRef.current.find((g) => g.groupId === activeGroupIdRef.current) ?? null;
        const effLabel = curr.sourceViewHold
          ? `${curr.authorizedSlotLabel ?? curr.slotLabel}（查看原谱中）`
          : formatSlotDisplayLabel(activeViewRef.current, grp);

        try {
          const { httpStatus, body } = await postAgentWindowResume(startedWindowToken, {
            windowId: startedWindowId,
            projectId: startedProjectId,
            authorizedSlotKey: authSlotKey,
            slotLabel: effLabel,
            editable: activeViewRef.current !== "source" && Boolean(targetRevisionRef.current),
            allowSourceRead: curr.allowSourceRead && allowSourceReadRef.current,
            paused: true,
            authEpoch: nextAuthEpoch,
            collabRevision: refreshedBinding.token,
            serverBootId: curr.serverBootId ?? null,
          });

          let latestSess = isSameAuthorizedContext();
          if (!latestSess) {
            return false;
          }

          if (!(httpStatus === 200 && body.ok === true && typeof body.data === "object" && body.data)) {
            await failClosedDisconnect(body);
            return false;
          }

          const resumeData = body.data as Record<string, unknown>;
          let serverConnected = Boolean(resumeData.connected);
          let serverPaused = Boolean(resumeData.paused);
          let serverEpoch = Number(resumeData.auth_epoch ?? nextAuthEpoch);
          let serverAllowSource = Boolean(resumeData.allow_source_read ?? latestSess.allowSourceRead);
          let serverRev =
            typeof resumeData.collab_revision === "string" ? resumeData.collab_revision : refreshedBinding.token;
          const recoveryCount = Number(resumeData.recovery_count ?? (curr.recoveryCount ?? 0) + 1);
          const serverBootId =
            typeof resumeData.server_boot_id === "string" ? resumeData.server_boot_id : curr.serverBootId;

          // Reconcile server state with latest local pause intent, auth_epoch, and collab_revision
          let converged = false;
          for (let round = 0; round < 6; round += 1) {
            latestSess = isSameAuthorizedContext();
            if (!latestSess) {
              return false;
            }
            const desiredPaused = Boolean(latestSess.sourceViewHold || collabUserPausedRef.current);
            const desiredEditable = activeViewRef.current !== "source" && Boolean(targetRevisionRef.current);
            const desiredAllowSource = Boolean(latestSess.allowSourceRead && allowSourceReadRef.current);
            const latestGrp =
              arrangementGroupsRef.current.find((g) => g.groupId === activeGroupIdRef.current) ?? null;
            const desiredLabel = latestSess.sourceViewHold
              ? `${latestSess.authorizedSlotLabel ?? latestSess.slotLabel}（查看原谱中）`
              : formatSlotDisplayLabel(activeViewRef.current, latestGrp);

            if (collabAuthEpochRef.current < serverEpoch) {
              collabAuthEpochRef.current = serverEpoch;
            }
            const currentPhysRev = targetRevisionRef.current?.revisionId ?? null;
            let localBinding = collabBindingRef.current;
            if (
              localBinding.authEpoch !== collabAuthEpochRef.current ||
              localBinding.physicalRevisionId !== currentPhysRev ||
              localBinding.editable !== desiredEditable
            ) {
              localBinding = syncCollabBinding({
                authEpoch: collabAuthEpochRef.current,
                skipHeartbeat: true,
              });
            }

            if (
              serverEpoch === collabAuthEpochRef.current &&
              serverPaused === desiredPaused &&
              serverAllowSource === desiredAllowSource &&
              serverRev === localBinding.token
            ) {
              converged = true;
              break;
            }

            const stateChanged = desiredPaused !== serverPaused || desiredAllowSource !== serverAllowSource;
            const targetEpoch =
              stateChanged && collabAuthEpochRef.current <= serverEpoch
                ? serverEpoch + 1
                : Math.max(collabAuthEpochRef.current, serverEpoch);
            collabAuthEpochRef.current = targetEpoch;
            const syncBinding =
              localBinding.authEpoch === targetEpoch &&
              localBinding.physicalRevisionId === currentPhysRev &&
              localBinding.editable === desiredEditable
                ? localBinding
                : syncCollabBinding({ authEpoch: targetEpoch, skipHeartbeat: true });

            const authRes = await postAgentWindowAuth(startedWindowToken, {
              paused: desiredPaused,
              auth_epoch: targetEpoch,
              allow_source_read: desiredAllowSource,
              slot_label: desiredLabel,
              editable: desiredEditable,
              collab_revision: syncBinding.token,
              reason_code: desiredPaused
                ? latestSess.sourceViewHold
                  ? "SOURCE_VIEW_HOLD"
                  : "RECOVERY_PAUSE_CONFIRMED"
                : "WINDOW_RECOVERED_ACTIVE",
              reason_note: desiredPaused
                ? "恢复后已按最新撤销/暂停意图保持 AI 写入暂停。"
                : "恢复后已确认版本与可写授权。",
            });

            latestSess = isSameAuthorizedContext();
            if (!latestSess) {
              return false;
            }

            if (
              authRes.httpStatus === 200 &&
              authRes.body.ok === true &&
              typeof authRes.body.data === "object" &&
              authRes.body.data
            ) {
              const authData = authRes.body.data as Record<string, unknown>;
              serverConnected = Boolean(authData.connected);
              serverPaused = Boolean(authData.paused);
              serverEpoch = Number(authData.auth_epoch ?? targetEpoch);
              serverAllowSource = Boolean(authData.allow_source_read ?? desiredAllowSource);
              serverRev =
                typeof authData.collab_revision === "string" ? authData.collab_revision : syncBinding.token;
              continue;
            }

            if (authRes.httpStatus === 409) {
              const errObj = (authRes.body.error ?? {}) as Record<string, unknown>;
              const errCode = String(errObj.code ?? "");
              if (errCode === "AUTH_EPOCH_MISMATCH") {
                const remoteEpoch = Number(errObj.auth_epoch ?? serverEpoch);
                if (Number.isFinite(remoteEpoch)) {
                  serverEpoch = Math.max(serverEpoch, remoteEpoch);
                  collabAuthEpochRef.current = Math.max(collabAuthEpochRef.current, serverEpoch);
                }
                if (typeof errObj.paused === "boolean") serverPaused = errObj.paused;
                if (typeof errObj.allow_source_read === "boolean") serverAllowSource = errObj.allow_source_read;
                if (typeof errObj.collab_revision === "string") serverRev = errObj.collab_revision;
                if (typeof errObj.connected === "boolean") serverConnected = errObj.connected;
                continue;
              }
              const retryMsg = "恢复后同步暂停/授权状态时连接再次挂起，请点击「立即恢复连接」重试。";
              collabPausedRef.current = true;
              const pausedRetry: AgentWindowSessionInfo = {
                ...latestSess,
                status: "paused",
                recovering: false,
                statusNote: retryMsg,
              };
              collabSessionRef.current = pausedRetry;
              setCollabSession(pausedRetry);
              appendCollabDiag("TRANSIENT_COMM_DROP", "recovering -> paused", retryMsg);
              return false;
            }

            await failClosedDisconnect(authRes.body);
            return false;
          }

          latestSess = isSameAuthorizedContext();
          if (!latestSess) {
            return false;
          }
          if (!converged) {
            const retryMsg = "恢复期间连续发生状态变更，未能完成同步，已保持写入暂停。";
            collabPausedRef.current = true;
            const pausedRetry: AgentWindowSessionInfo = {
              ...latestSess,
              status: "paused",
              recovering: false,
              statusNote: retryMsg,
            };
            collabSessionRef.current = pausedRetry;
            setCollabSession(pausedRetry);
            appendCollabDiag("TRANSIENT_COMM_DROP", "recovering -> paused", retryMsg);
            return false;
          }

          collabAuthEpochRef.current = serverEpoch;
          collabPausedRef.current = serverPaused;
          lastBridgeContactWallMsRef.current = Date.now();
          const recoveredStatus: AgentWindowSessionInfo["status"] = serverPaused
            ? "paused"
            : serverConnected
              ? "connected"
              : "pairing";
          const postBinding = collabBindingRef.current;
          const recoveredNote = serverPaused
            ? latestSess.sourceViewHold
              ? "连接已恢复，当前正查看只读原谱，AI 写入保持暂停。"
              : "连接已恢复，已保留人工撤销/暂停状态；如需继续请点击「恢复写入」。"
            : `窗口通信恢复，已重新确认版本 (${postBinding.token.slice(0, 12)}) 与授权。`;
          const recoveredInfo: AgentWindowSessionInfo = {
            ...latestSess,
            status: recoveredStatus,
            authEpoch: serverEpoch,
            userPaused: collabUserPausedRef.current,
            recovering: false,
            recoveryCount,
            serverBootId,
            statusNote: recoveredNote,
          };
          collabSessionRef.current = recoveredInfo;
          setCollabSession(recoveredInfo);
          setLastCollabDisconnect(null);
          appendCollabDiag("WINDOW_RECOVERED", "recovering -> " + recoveredStatus, recoveredNote);
          setCollabPollEpoch((n) => n + 1);
          return true;
        } catch (err) {
          if (collabSessionRef.current?.windowToken !== startedWindowToken) {
            return false;
          }
          const errMsg = `暂时无法连接工作台服务（${String(err)}），可稍后点击「立即恢复连接」或重新配对。`;
          setCollabSession((prev) =>
            prev && prev.windowToken === startedWindowToken
              ? { ...prev, recovering: false, statusNote: errMsg }
              : prev
          );
          appendCollabDiag("TRANSIENT_COMM_DROP", "recovering -> paused", errMsg);
          return false;
        }
      })();

      collabRecoverPromiseRef.current = promise;
      try {
        return await promise;
      } finally {
        if (collabRecoverPromiseRef.current === promise) {
          collabRecoverPromiseRef.current = null;
        }
      }
    },
    [appendCollabDiag, closeCollabSession, syncCollabBinding]
  );
  attemptRecoverCollabRef.current = attemptRecoverCollabSession;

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

  const editMutationSeqRef = useRef<number>(0);
  const saveBusyRef = useRef<boolean>(false);
  const pendingActionIdRef = useRef<number>(0);
  const pendingActionRef = useRef<PendingUnsavedAction | null>(null);
  const draftConflictSeqRef = useRef<number>(0);
  const draftConflictOpenRef = useRef<boolean>(false);

  const openPendingAction = useCallback((draft: PendingUnsavedActionDraft) => {
    const withId: PendingUnsavedAction = {
      ...draft,
      actionId: ++pendingActionIdRef.current,
    };
    pendingActionRef.current = withId;
    setPendingAction(withId);
  }, []);

  const clearPendingAction = useCallback(() => {
    pendingActionIdRef.current += 1;
    pendingActionRef.current = null;
    setPendingAction(null);
  }, []);

  const openDraftConflictModal = useCallback(() => {
    draftConflictSeqRef.current += 1;
    draftConflictOpenRef.current = true;
    setDraftConflictBackupSaved(false);
    setDraftConflictOpen(true);
  }, []);

  const closeDraftConflictModal = useCallback(() => {
    draftConflictSeqRef.current += 1;
    draftConflictOpenRef.current = false;
    setDraftConflictOpen(false);
    setDraftConflictBackupSaved(false);
  }, []);

  const updateHasUnsavedChanges = useCallback((next: boolean) => {
    if (next) {
      editMutationSeqRef.current += 1;
    }
    hasUnsavedChangesRef.current = next;
    setHasUnsavedChanges(next);
  }, []);

  const updateSourceScore = useCallback((next: ScoreWire | null) => {
    if (sourceScoreRef.current !== next) {
      voiceRequestSeq.current += 1;
      voiceEditSeq.current += 1;
      voiceDraftRef.current = null;
      voiceHistory.current = { past: [], future: [] };
      setVoiceDraft(null);
      setVoiceAnalyzing(false);
      sourceAuditionScopeRef.current = "all";
      setSourceAuditionScope("all");
    }
    sourceScoreRef.current = next;
    setSourceScore(next);
  }, []);

  const claimImportOwnership = useCallback(() => {
    setImportFailure(null);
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

  const saveEditorPosition = useCallback((defer = false) => {
    if (positionSaveTimerRef.current !== null) {
      window.clearTimeout(positionSaveTimerRef.current);
      positionSaveTimerRef.current = null;
    }
    if (!defer) {
      setPositionWrite(value => value + 1);
      return;
    }
    const id = projectIdRef.current;
    positionSaveTimerRef.current = window.setTimeout(() => {
      positionSaveTimerRef.current = null;
      if (projectIdRef.current === id) setPositionWrite(value => value + 1);
    }, 240);
  }, []);

  useEffect(() => () => {
    if (positionSaveTimerRef.current !== null) window.clearTimeout(positionSaveTimerRef.current);
  }, []);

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
  controlsBusyRef.current = controlsBusy;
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
    const boxDraft = projectMode === "draft_import" ? boxSessionRef.current?.present?.score : undefined;
    const scoreToSave = activeRev?.score ?? boxDraft ?? fallbackGroupScore ?? sourceScoreRef.current;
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
      sourceRoles: voiceDraftRef.current,
      phraseComparisons: phraseComparisonsRef.current,
      namedVersions,
      editorPosition: {
        playheadQ: playheadSource.getSnapshot(),
        trackId: activeTrackIdRef.current,
        view: activeViewRef.current,
      },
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
    namedVersions,
    playheadSource,
  ]);

  const persistSnapshotToIdb = useCallback(async (snapshot: ProjectV1) => {
    const seq = ++autosaveSeqRef.current;
    const expectedEpoch = ownershipRef.current.contextEpoch;
    setAutosavePending(true);
    reportDesktopDraftState(true, false, "");
    try {
      await saveLibraryProject(snapshot);
      if (seq === autosaveSeqRef.current && ownershipRef.current.contextEpoch === expectedEpoch) {
        setAutosaveError(null);
        reportDesktopDraftState(false, false, "");
      }
    } catch (err) {
      if (seq === autosaveSeqRef.current && ownershipRef.current.contextEpoch === expectedEpoch) {
        const msg = err instanceof Error ? err.message : String(err);
        setAutosaveError(
          `本地自动保存失败 (${msg})。请立即下载 .musicbox.json 备份以免丢失修改。`
        );
        reportDesktopDraftState(false, true, msg);
      }
    } finally {
      if (seq === autosaveSeqRef.current) setAutosavePending(false);
    }
  }, []);

  useEffect(() => {
    if (pendingRestoreHydrationRef.current) {
      pendingRestoreHydrationRef.current = false;
      return;
    }
    if (!userInteractedRef.current || versionWritingRef.current) return;
    const snap = buildCurrentProjectSnapshot();
    if (!snap) return;
    void persistSnapshotToIdb(snap);
  }, [
    targetRevision,
    sourceScore,
    voiceDraft,
    currentPreviewSettings,
    phraseComparisons,
    projectTitle,
    positionWrite,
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
          const nextSession: EditorSession = { ...curr, present: updated };
          editorSessionRef.current = nextSession;
          targetRevisionRef.current = updated;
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
          return nextSession;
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
      sourceScope: SourceAuditionScope = sourceAuditionScopeRef.current,
      sel = melodySelectionRef.current,
      srcScore = sourceScoreRef.current,
      targetScoreOverride = targetRevisionRef.current?.score
    ) => {
      const player = playerRef.current;
      if (!player) return;
      if (slot === "source") {
        await player.setTrackMix(null);
        if (isVoiceRole(sourceScope) && voiceDraftRef.current) {
          const ids = new Set(effectiveVoiceAssignments(voiceDraftRef.current).filter((a) => a.role === sourceScope).map((a) => a.event_id));
          await player.setAuditionFilter("all", ids);
        } else if (sourceScope === "selected" && srcScore) {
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
      if (targetScoreOverride) {
        await player.setAuditionFilter("all", null);
        await player.setTrackMix(
          buildAuditionMix(targetScoreOverride, timbreRef.current),
          activeTrackIdRef.current
        );
      } else {
        await player.setTrackMix(null);
        await player.setAuditionFilter("all", null);
      }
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
      const mySwitchSeq = ++viewSwitchSeqRef.current;
      const switchStartEpoch = ownershipRef.current.contextEpoch;
      const wasPlaying = playerRef.current?.isPlayingOrPending() ?? false;
      if (wasPlaying) {
        playerRef.current?.pause();
      }

      const groupsAfterFlush = options?.skipFlush
        ? (options.overrideGroups ?? arrangementGroupsRef.current)
        : flushActiveSlotToRefs(activeViewRef.current, activeGroupIdRef.current, editorSessionRef.current);

      const resolvedGroupId =
        options?.nextGroupId !== undefined ? options.nextGroupId : activeGroupIdRef.current;
      const prevSlotKey = formatCollabSlotKey(activeViewRef.current, activeGroupIdRef.current);
      const nextSlotKey = formatCollabSlotKey(nextSlot, resolvedGroupId);
      const currCollab = collabSessionRef.current;
      let enteringSourceHold = false;
      let returningFromSourceHold = false;
      let restoredPreSourcePaused = false;
      if (nextSlotKey !== prevSlotKey && currCollab) {
        const authSlotKey = currCollab.authorizedSlotKey ?? prevSlotKey;
        if (nextSlot === "source") {
          enteringSourceHold = true;
        } else if (currCollab.sourceViewHold && nextSlotKey === authSlotKey) {
          returningFromSourceHold = true;
          restoredPreSourcePaused = Boolean(currCollab.preSourceUserPaused || collabUserPausedRef.current);
        } else {
          closeCollabSession(
            "已切换到另一可编辑版本，原 AI 协作会话已断开；须由您重新开启配对。",
            false,
            "VIEW_SWITCHED"
          );
        }
      }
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
      activeTrackIdRef.current = resolveValidActiveTrackId(nextSession.present?.score, MELODY_TRACK_ID);
      setActiveTrackId(activeTrackIdRef.current);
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
      setAgentFocusRequest(null);

      if (enteringSourceHold && collabSessionRef.current) {
        const currC = collabSessionRef.current;
        const nextAuthEpoch = collabAuthEpochRef.current + 1;
        collabAuthEpochRef.current = nextAuthEpoch;
        collabPausedRef.current = true;
        const authLabel = currC.authorizedSlotLabel ?? currC.slotLabel;
        const authKey = currC.authorizedSlotKey ?? prevSlotKey;
        const heldBinding = syncCollabBinding({
          precomputed: advanceCollabRevisionBinding(collabBindingRef.current, {
            slotKey: nextSlotKey,
            editable: false,
            authEpoch: nextAuthEpoch,
            physicalRevisionId: null,
          }),
        });
        const heldInfo: AgentWindowSessionInfo = {
          ...currC,
          status: "paused",
          authEpoch: nextAuthEpoch,
          sourceViewHold: true,
          preSourceUserPaused: collabUserPausedRef.current,
          authorizedSlotKey: authKey,
          authorizedSlotLabel: authLabel,
          slotLabel: `${authLabel}（查看原谱中）`,
          statusNote: `正在同工程查看原谱，已保留连接并暂停 AI 写入；切回「${authLabel}」后将恢复。`,
        };
        collabSessionRef.current = heldInfo;
        setCollabSession(heldInfo);
        appendCollabDiag(
          "VIEW_SWITCHED_TO_SOURCE_HOLD",
          `${currC.status} -> paused(source)`,
          "同工程临时查看原谱，保留连接并暂停写入。"
        );
        dispatchWindowAuthUpdate({
          windowToken: currC.windowToken,
          authEpoch: nextAuthEpoch,
          patch: {
            paused: true,
            editable: false,
            slot_label: heldInfo.slotLabel,
            collab_revision: heldBinding.token,
            reason_code: "VIEW_SWITCHED_TO_SOURCE_HOLD",
            reason_note: "同工程查看只读原谱，暂停 AI 写入。",
          },
        });
      } else if (returningFromSourceHold && collabSessionRef.current) {
        const currC = collabSessionRef.current;
        const nextAuthEpoch = collabAuthEpochRef.current + 1;
        collabAuthEpochRef.current = nextAuthEpoch;
        collabPausedRef.current = restoredPreSourcePaused;
        const authLabel = currC.authorizedSlotLabel ?? formatSlotDisplayLabel(nextSlot, targetGroup);
        const restoredStatus: AgentWindowSessionInfo["status"] = restoredPreSourcePaused
          ? "paused"
          : currC.pairCode && !currC.pairExpiresAtMs
            ? "connected"
            : currC.pairCode
              ? "pairing"
              : "connected";
        const restoredBinding = syncCollabBinding({
          precomputed: advanceCollabRevisionBinding(collabBindingRef.current, {
            slotKey: nextSlotKey,
            editable: nextSlot !== "source" && Boolean(nextRev),
            authEpoch: nextAuthEpoch,
            physicalRevisionId: nextRev?.revisionId ?? null,
          }),
        });
        const restoredInfo: AgentWindowSessionInfo = {
          ...currC,
          status: restoredStatus,
          authEpoch: nextAuthEpoch,
          sourceViewHold: false,
          preSourceUserPaused: restoredPreSourcePaused,
          slotLabel: authLabel,
          statusNote: restoredPreSourcePaused
            ? `已切回「${authLabel}」，因此前处于手动暂停状态，继续保持 AI 暂停。`
            : `已切回原授权版本「${authLabel}」，自动恢复此前的 AI 可写连接。`,
        };
        collabSessionRef.current = restoredInfo;
        setCollabSession(restoredInfo);
        appendCollabDiag(
          "VIEW_RETURNED_FROM_SOURCE",
          `paused(source) -> ${restoredStatus}`,
          restoredInfo.statusNote ?? "返回原授权目标。"
        );
        dispatchWindowAuthUpdate({
          windowToken: currC.windowToken,
          authEpoch: nextAuthEpoch,
          patch: {
            paused: restoredPreSourcePaused,
            editable: nextSlot !== "source" && Boolean(nextRev),
            slot_label: authLabel,
            collab_revision: restoredBinding.token,
            reason_code: "VIEW_RETURNED_FROM_SOURCE",
            reason_note: restoredInfo.statusNote ?? "切回原授权目标。",
          },
        });
      } else {
        syncCollabBinding();
      }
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
        sourceAuditionScopeRef.current,
        melodySelectionRef.current,
        sourceScoreRef.current,
        nextRev?.score
      );
      if (
        mySwitchSeq !== viewSwitchSeqRef.current ||
        switchStartEpoch !== ownershipRef.current.contextEpoch
      ) {
        return;
      }

      playheadSource.set(mappedQNum);
      setPlayheadQ(mappedQNum);
      setPlayheadSec(mappedSec);
      setHistoricalMarker(null);
      setDragPreview(null);
      if (nextScore && playerRef.current) {
        playerRef.current.updateScoreMetadata(nextScore);
        if (wasPlaying) {
          void playerRef.current.playScoreFrom(nextScore, mappedQNum);
        } else {
          playerRef.current.seekQuarter(nextScore, mappedQNum);
        }
      }

      if (nextRev && (nextRev.validation.status === "idle" || nextRev.validation.status === "stale")) {
        void validateRevisionOwned(nextRev, switchStartEpoch);
      }
    },
    [appendCollabDiag, applyAuditionFilterForSlot, closeCollabSession, flushActiveSlotToRefs, loopEnabled, playheadSource, syncCollabBinding, validateRevisionOwned]
  );

  const activateProject = useCallback(
    (project: ProjectV1, markClean = true, trackOpening = true) => {
      viewSwitchSeqRef.current += 1;
      closeCollabSession("已加载或切换工程，原 AI 协作会话已断开。", true, "PROJECT_SWITCHED");
      const newEpoch = ownershipRef.current.contextEpoch + 1;
      const nextImportSeq = ownershipRef.current.importSeq + 1;
      const nextArrangeSeq = ownershipRef.current.arrangeSeq + 1;
      const nextSelectionSeq = ownershipRef.current.selectionSeq + 1;

      playerRef.current?.stop();
      setGlobalError(null);
      setEditorNotice(null);
      setHistoricalMarker(null);
      setDragPreview(null);
      setImportMenuOpen(false);
      setExportMenuOpen(false);
      setPaletteOpen(false);
      clearPendingAction();
      setPendingInitialBpmPrompt(null);
      setQuantizePreview(null);
      setInfeasibleInfo(null);
      closeDraftConflictModal();
      setImportingSeq(null);
      setArrangeBusy(null);
      setRevActionBusy(null);
      setArrangeStatusMsg(null);
      setActiveContextEpoch(newEpoch);
      setLatestImportSeq(nextImportSeq);
      setLatestSelectionSeq(nextSelectionSeq);

      setProjectId(project.project_id);
      setNamedVersions(project.named_versions ?? []);
      if (trackOpening) void noteLibraryOpened(project.project_id).catch(error => {
        if (projectIdRef.current === project.project_id) setAutosaveError(String(error));
      });
      loadPhrases(project.phrase_comparisons ?? []);
      projectIdRef.current = project.project_id;
      setProjectTitle(project.title);
      setProjectMode(project.mode);
      setInitialVariants(project.variants ?? {});
      setExplicitTranspose("");
      setExplicitTimeScale("");

      if (project.source) {
        setSourceFilename(project.source.filename);
        setSourceKind(project.source.kind);
        updateSourceScore(project.source.score);
        voiceDraftRef.current = project.source_roles_v1 ?? null;
        setVoiceDraft(voiceDraftRef.current);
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
      if (project.mode === "arranged" && project.source && groups.length === 0 && !customSess) {
        initialSess = createEditorSession(null);
        initialSlot = "source";
        boxSessionRef.current = null;
      } else if (project.mode === "manual" || project.mode === "draft_import" || (groups.length === 0 && !customSess)) {
        const freshRev = createRevisionState(project.active_revision.score, "stale");
        initialSess = createEditorSession(freshRev);
        boxSessionRef.current = initialSess;
        initialSlot = "target";
      } else if (project.active_variant_key === "custom_draft" && customSess) {
        initialSess = customSess;
        chosenGroupId = project.active_group_id ?? groups[groups.length - 1]?.groupId ?? null;
        initialSlot = "custom_draft";
        boxSessionRef.current = null;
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

      if (project.editor_position?.view === "source" && project.source && project.mode === "arranged") {
        initialSlot = "source";
        initialSess = createEditorSession(null);
      }
      activeGroupIdRef.current = chosenGroupId;
      setActiveGroupId(chosenGroupId);
      activeViewRef.current = initialSlot;
      setActiveView(initialSlot);
      activeTrackIdRef.current = resolveValidActiveTrackId(initialSess.present?.score, project.editor_position?.trackId ?? MELODY_TRACK_ID);
      setActiveTrackId(activeTrackIdRef.current);
      setImportTrackSelection(null);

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
      timbreRef.current = ps.timbre;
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

      const freshRev = initialSess.present;
      const shown = freshRev?.score ?? project.source?.score ?? project.active_revision.score;
      const restoredQ = Math.max(0, Math.min(
        project.editor_position?.playheadQ ?? 0, fractionToNumber(parseFraction(shown.total_q))
      ));
      sourceAnchorQRef.current = mapTargetToSourcePosition(formatFraction(numberToFraction(restoredQ, 480)), initialScale);
      ownershipRef.current = {
        contextEpoch: newEpoch,
        importSeq: nextImportSeq,
        arrangeSeq: nextArrangeSeq,
        selectionSeq: nextSelectionSeq,
        revisionId: freshRev?.revisionId ?? null,
      };
      editorSessionRef.current = initialSess;
      targetRevisionRef.current = freshRev;
      setEditorSession(initialSess);
      syncCollabBinding();
      setSelectedIds(shown.events[0] ? [shown.events[0].id] : []);
      setPlayheadQ(restoredQ);
      setPlayheadSec(quarterToSeconds(restoredQ, shown.tempos));
      playheadSource.set(restoredQ);
      setScrollTrigger(prev => ({ q: restoredQ, seq: (prev?.seq ?? 0) + 1 }));
      updateHasUnsavedChanges(!markClean);
      setBpmDraft(shown.tempos[0]?.quarter_bpm ?? "120");
      playerRef.current?.updateScoreMetadata(shown);
      void applyAuditionFilterForSlot(initialSlot);
      if (freshRev) void validateRevisionOwned(freshRev, newEpoch);
    },
    [applyAuditionFilterForSlot, closeCollabSession, playheadSource, syncCollabBinding, updateHasUnsavedChanges, updateSourceScore, validateRevisionOwned]
  );

  useEffect(() => {
    void fetchProfile()
      .then((p) => setProfile(p))
      .catch(() => {
        // Fallback already initialized
      });
  }, []);

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.dataset.theme = theme;
    }
  }, [theme]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncViewportMode = () => {
      const narrow = window.innerWidth < 1220;
      setIsNarrowDesktop(narrow);
      if (!narrow) {
        setRightDrawerOpen(false);
      }
    };
    syncViewportMode();
    window.addEventListener("resize", syncViewportMode);
    return () => window.removeEventListener("resize", syncViewportMode);
  }, []);

  useEffect(() => {
    const handlePointerDownOutside = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (!t) return;
      if (importMenuOpen && importMenuWrapRef.current && !importMenuWrapRef.current.contains(t)) {
        setImportMenuOpen(false);
      }
      if (exportMenuOpen && exportMenuWrapRef.current && !exportMenuWrapRef.current.contains(t)) {
        setExportMenuOpen(false);
      }
      if (paletteOpen && paletteMenuWrapRef.current && !paletteMenuWrapRef.current.contains(t)) {
        setPaletteOpen(false);
      }
    };
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (importMenuOpen) {
        setImportMenuOpen(false);
        importButtonRef.current?.focus();
      } else if (exportMenuOpen) {
        setExportMenuOpen(false);
        exportButtonRef.current?.focus();
      } else if (paletteOpen) {
        setPaletteOpen(false);
        paletteButtonRef.current?.focus();
      } else if (isNarrowDesktop && rightDrawerOpen) {
        e.preventDefault();
        setRightDrawerOpen(false);
      }
    };
    document.addEventListener("pointerdown", handlePointerDownOutside);
    document.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDownOutside);
      document.removeEventListener("keydown", handleEscape);
    };
  }, [importMenuOpen, exportMenuOpen, paletteOpen, isNarrowDesktop, rightDrawerOpen]);

  // Synchronize drawer modal focus entry, close restoration, and narrow->wide resize recovery post-commit
  useEffect(() => {
    const prev = prevDrawerModalStateRef.current;
    const wasModal = prev.narrow && prev.drawerOpen && !prev.modalOpen;
    prevDrawerModalStateRef.current = {
      narrow: isNarrowDesktop,
      drawerOpen: rightDrawerOpen,
      modalOpen: anyModalOpen,
    };

    if (isDrawerModalOpen && !wasModal) {
      const container = rightAsideRef.current;
      const target =
        rightDrawerCloseRef.current ??
        (container ? getFocusableElements(container)[0] : null) ??
        container;
      target?.focus();
      return;
    }

    if (wasModal && !isDrawerModalOpen) {
      if (isNarrowDesktop && !rightDrawerOpen && !anyModalOpen) {
        rightDrawerTriggerRef.current?.focus();
      } else if (!isNarrowDesktop && rightAsideRef.current && !anyModalOpen) {
        const active = document.activeElement as HTMLElement | null;
        const stillVisible =
          Boolean(active) &&
          active !== document.body &&
          rightAsideRef.current.contains(active) &&
          active!.getClientRects().length > 0;
        if (!stillVisible) {
          const fallback = getFocusableElements(rightAsideRef.current)[0];
          fallback?.focus();
        }
      }
    }
  }, [isDrawerModalOpen, isNarrowDesktop, rightDrawerOpen, anyModalOpen]);

  // Trap Tab/Shift+Tab inside narrow drawer and prevent stray focus from escaping while modal is open
  useEffect(() => {
    if (!isDrawerModalOpen) return;

    const handleDrawerTabKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Tab" || e.altKey || e.ctrlKey || e.metaKey) return;
      const container = rightAsideRef.current;
      if (!container) return;
      const focusables = getFocusableElements(container);
      if (focusables.length === 0) {
        e.preventDefault();
        container.focus();
        return;
      }
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const nextTarget = resolveModalCycleFocusTarget(focusables, active, e.shiftKey);
      if (nextTarget) {
        e.preventDefault();
        nextTarget.focus();
      }
    };

    const handleDrawerFocusIn = (e: FocusEvent) => {
      const container = rightAsideRef.current;
      if (!container) return;
      const target = e.target as Node | null;
      if (target && container.contains(target)) return;
      const focusables = getFocusableElements(container);
      const fallback = rightDrawerCloseRef.current ?? focusables[0] ?? container;
      fallback?.focus();
    };

    document.addEventListener("keydown", handleDrawerTabKeyDown, true);
    document.addEventListener("focusin", handleDrawerFocusIn, true);
    return () => {
      document.removeEventListener("keydown", handleDrawerTabKeyDown, true);
      document.removeEventListener("focusin", handleDrawerFocusIn, true);
    };
  }, [isDrawerModalOpen]);

  // Recover focus inside open modal drawer if switching/deselecting notes unmounts the active control
  useEffect(() => {
    if (!isDrawerModalOpen) return;
    const container = rightAsideRef.current;
    if (!container) return;
    const active = document.activeElement;
    if (!active || active === document.body || !container.contains(active)) {
      const fallback = rightDrawerCloseRef.current ?? getFocusableElements(container)[0] ?? container;
      fallback?.focus();
    }
  }, [isDrawerModalOpen, selectedId, targetRevision?.revisionId, activeView]);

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
      onNoteHit: (hit) => noteHitListenerRef.current?.(hit),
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
    void loadLastLibraryProject().then((recent) => {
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
      setEditorNotice(`已从项目库恢复最近工程「${recent.title}」`);
    }).catch(error => {
      if (!cancelled) setAutosaveError(`本地项目库读取失败：${String(error)}`);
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

  const normalizedTracksMeta = useMemo(() => {
    if (!targetRevision || activeView === "source") return null;
    return getNormalizedTracksForScore(targetRevision.score);
  }, [targetRevision, activeView]);

  const activeTracks: EditorTrack[] = useMemo(
    () => normalizedTracksMeta?.tracks ?? [],
    [normalizedTracksMeta]
  );

  const trackCounts = useMemo(() => {
    if (!targetRevision || activeView === "source") return {};
    return getTrackNoteCounts(targetRevision.score);
  }, [targetRevision, activeView]);

  const selectedTrackId = useMemo(() => {
    if (!normalizedTracksMeta || !selectedEvent) return MELODY_TRACK_ID;
    return resolveNoteTrackIdFromNormalized(normalizedTracksMeta, selectedEvent);
  }, [normalizedTracksMeta, selectedEvent]);

  const scoreScopeIdentityRef = useRef<WeakMap<object, number>>(new WeakMap());
  const nextScoreScopeIdRef = useRef<number>(1);
  const editorScopeKey = useMemo(() => {
    const score = targetRevision?.score;
    const modalTag = anyModalOpen ? "modal" : "open";
    if (!score) return `${activeView}:none:${modalTag}`;
    let id = scoreScopeIdentityRef.current.get(score);
    if (!id) {
      id = nextScoreScopeIdRef.current++;
      scoreScopeIdentityRef.current.set(score, id);
    }
    return `${activeView}:${id}:${modalTag}`;
  }, [targetRevision?.score, activeView, anyModalOpen]);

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
    (
      nextSession: EditorSession,
      nextSelectedIds?: string[],
      options?: {
        precomputedCollabBinding?: CollabRevisionBinding;
        keepAgentFocus?: boolean;
        skipCollabHeartbeat?: boolean;
      }
    ) => {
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
      syncCollabBinding(
        options?.precomputedCollabBinding
          ? { precomputed: options.precomputedCollabBinding, skipHeartbeat: options?.skipCollabHeartbeat }
          : options?.skipCollabHeartbeat
            ? { skipHeartbeat: true }
            : undefined
      );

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

      const resolvedActiveTrackId = resolveValidActiveTrackId(
        present.score,
        activeTrackIdRef.current
      );
      if (resolvedActiveTrackId !== activeTrackIdRef.current) {
        activeTrackIdRef.current = resolvedActiveTrackId;
        setActiveTrackId(resolvedActiveTrackId);
      }

      playerRef.current?.updateScoreMetadata(present.score);
      if (activeViewRef.current !== "source" && playerRef.current) {
        void playerRef.current.setTrackMix(
          buildAuditionMix(present.score, timbreRef.current),
          resolvedActiveTrackId
        );
      } else {
        playerRef.current?.setActiveTrackId(resolvedActiveTrackId);
      }
      updateHasUnsavedChanges(true);
      setEditorNotice(null);
      setHistoricalMarker(null);
      if (!options?.keepAgentFocus) {
        setAgentFocusRequest(null);
      }
      setDragPreview(null);
      if (nextSelectedIds !== undefined) {
        setSelectedIds(nextSelectedIds);
      }
    },
    [syncCollabBinding, updateHasUnsavedChanges]
  );

  const applyAgentBatchInWindow = useCallback(
    (expectedRevision: string, operations: readonly AgentEditOp[]): SessionAgentCommitResult => {
      if (activeViewRef.current === "source" || !targetRevisionRef.current) {
        lastDeletedMarkersRef.current = [];
        return {
          ok: false,
          status: "error",
          code: "NO_EDITABLE_SCORE",
          message: "当前处于只读视图或尚无目标谱，无法写入 AI 编辑。",
          op_index: null,
        };
      }
      const beforeEventsMap = new Map(
        (editorSessionRef.current.present?.score.events ?? []).map((ev) => [ev.id, ev])
      );
      const res = commitAgentOperationsOnSession(
        editorSessionRef.current,
        collabBindingRef.current,
        expectedRevision,
        operations,
        profileRef.current,
        undefined,
        activeTrackIdRef.current
      );
      if (res.ok && res.status === "applied") {
        const deletedMarkers: AgentDeletedMarker[] = [];
        const updated = res.stats.updatedNoteIds;
        const afterEvents = new Map(res.nextSession.present?.score.events.map(ev => [ev.id, ev]));
        for (const id of updated) {
          const from = beforeEventsMap.get(id);
          const to = afterEvents.get(id);
          if (!from || !to || (from.onset_q === to.onset_q && from.midi === to.midi)) continue;
          deletedMarkers.push({
            id, q: fractionToNumber(parseFraction(from.onset_q)), durationQ: fractionToNumber(parseFraction(from.duration_q)),
            midi: from.midi, label: `原落点 ${midiToName(from.midi)}`, kind: "previous",
          });
        }
        for (const delId of res.stats.deletedNoteIds) {
          const prevEv = beforeEventsMap.get(delId);
          if (!prevEv) continue;
          try {
            deletedMarkers.push({
              id: delId,
              q: fractionToNumber(parseFraction(prevEv.onset_q)),
              durationQ: Math.max(0.25, fractionToNumber(parseFraction(prevEv.duration_q))),
              midi: prevEv.midi,
              label: `已删 ${midiToName(prevEv.midi)}`,
            });
          } catch {
            // Skip defensive parse edge
          }
        }
        lastDeletedMarkersRef.current = deletedMarkers;
        const newRevision = res.nextSession.present?.revisionId;
        if (newRevision) {
          lastAgentRevisionRef.current = {
            id: newRevision,
            notes: [...new Set([...res.createdNoteIds, ...updated, ...res.stats.reassignedNoteIds, ...res.stats.deletedNoteIds])],
          };
        }

        const nextIdsSet = new Set(res.nextSession.present?.score.events.map((ev) => ev.id) ?? []);
        const filteredSelection = selectedIdsRef.current.filter((id) => nextIdsSet.has(id));
        const selectionArg =
          filteredSelection.length !== selectedIdsRef.current.length ? filteredSelection : undefined;
        syncSessionCommit(res.nextSession, selectionArg, {
          precomputedCollabBinding: res.nextBinding,
          keepAgentFocus: true,
        });
      } else {
        lastDeletedMarkersRef.current = [];
      }
      return res;
    },
    [syncSessionCommit]
  );
  const agentBatchHandlerRef = useRef(applyAgentBatchInWindow);
  agentBatchHandlerRef.current = applyAgentBatchInWindow;

  function proposePhrase(request: PhraseRequest) {
    const base = targetRevisionRef.current;
    if (!base || activeViewRef.current === "source") throw new Error("请先选择可编辑的盒谱版本。");
    const candidate = buildPhraseCandidate(base.score, profileRef.current, base.revisionId, request);
    const entry: ProjectPhraseComparison = {
      id: crypto.randomUUID(), name: candidate.name, summary: candidate.summary,
      slotKey: formatCollabSlotKey(activeViewRef.current, activeGroupIdRef.current),
      fromMeasure: request.from_measure, toMeasure: request.to_measure,
      before: candidate.before, after: candidate.after,
    };
    userInteractedRef.current = true;
    const next = [...phraseComparisonsRef.current, entry];
    phraseComparisonsRef.current = next;
    setPhraseComparisons(next);
    setSelectedPhraseId(entry.id);
    setPhraseOpen(true);
    if (isNarrowDesktop) setRightDrawerOpen(true);
    setPhraseError(null);
    updateHasUnsavedChanges(true);
    return { entry, candidate };
  }
  const proposePhraseRef = useRef(proposePhrase);
  proposePhraseRef.current = proposePhrase;

  const executeBlankNewScore = useCallback(() => {
    closeCollabSession("已新建工程，原 AI 协作会话已断开。", true, "PROJECT_SWITCHED");
    const blank = createInitialBlankScore();
    const newEpoch = ownershipRef.current.contextEpoch + 1;
    viewSwitchSeqRef.current += 1;
    const nextImportSeq = ownershipRef.current.importSeq + 1;
    const nextArrangeSeq = ownershipRef.current.arrangeSeq + 1;
    const nextSelectionSeq = ownershipRef.current.selectionSeq + 1;
    const revState = createRevisionState(blank, "stale");
    const session = createEditorSession(revState);

    userInteractedRef.current = true;
    playerRef.current?.stop();
    setGlobalError(null);
    setEditorNotice("已创建空白 4/4（120 BPM）八音盒工程。");
    setHistoricalMarker(null);
    setDragPreview(null);
    setImportMenuOpen(false);
    setExportMenuOpen(false);
    setPaletteOpen(false);
    clearPendingAction();
    setPendingInitialBpmPrompt(null);
    setQuantizePreview(null);
    setInfeasibleInfo(null);
    closeDraftConflictModal();
    setImportingSeq(null);
    setArrangeBusy(null);
    setRevActionBusy(null);
    setArrangeStatusMsg(null);
    setArrangeSelection(null);
    setActiveContextEpoch(newEpoch);
    setLatestImportSeq(nextImportSeq);
    setLatestSelectionSeq(nextSelectionSeq);

    const blankProjId = makeProjectId();
    projectIdRef.current = blankProjId;
    setProjectId(blankProjId);
    setNamedVersions([]);
    void noteLibraryOpened(blankProjId).catch(error => setAutosaveError(String(error)));
    loadPhrases([]);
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
    syncCollabBinding();
    activeTrackIdRef.current = MELODY_TRACK_ID;
    setActiveTrackId(MELODY_TRACK_ID);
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
  }, [applyAuditionFilterForSlot, closeCollabSession, loopEnabled, playheadSource, syncCollabBinding, updateHasUnsavedChanges, updateSourceScore]);

  const commitImportedScore = useCallback(
    async (params: {
      fileName: string;
      kind: "midi" | "musicxml";
      imported: ScoreWire;
      openMode: "auto_piano" | "box_draft";
    }) => {
      closeCollabSession("已导入新曲谱，原 AI 协作会话已断开。", true, "PROJECT_SWITCHED");
      viewSwitchSeqRef.current += 1;
      const { fileName, kind, imported, openMode } = params;
      const newEpoch = ownershipRef.current.contextEpoch + 1;
      const nextArrangeSeq = ownershipRef.current.arrangeSeq + 1;
      const nextSelectionSeq = ownershipRef.current.selectionSeq + 1;
      const myImportSeq = ownershipRef.current.importSeq;

      userInteractedRef.current = true;
      playerRef.current?.stop();
      setGlobalError(null);
      setEditorNotice(null);
      setHistoricalMarker(null);
      setDragPreview(null);
      setImportMenuOpen(false);
      setExportMenuOpen(false);
      setPaletteOpen(false);
      clearPendingAction();
      setPendingInitialBpmPrompt(null);
      setQuantizePreview(null);
      setInfeasibleInfo(null);
      closeDraftConflictModal();
      setArrangeBusy(null);
      setRevActionBusy(null);
      setArrangeSelection(null);
      setLatestSelectionSeq(nextSelectionSeq);
      const nextImportedProjectId = makeProjectId();
      projectIdRef.current = nextImportedProjectId;
      setProjectId(nextImportedProjectId);
      setNamedVersions([]);
      void noteLibraryOpened(nextImportedProjectId).catch(error => setAutosaveError(String(error)));
      loadPhrases([]);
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
      setImportTrackSelection(null);
      setMelodyPart("");
      setMelodyStaff("");
      setMelodyVoice("");
      setExplicitTranspose("");
      setExplicitTimeScale("");
      melodySelectionRef.current = { part: "", staff: "", voice: "" };
      activeTrackIdRef.current = MELODY_TRACK_ID;
      setActiveTrackId(MELODY_TRACK_ID);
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
      const importGroups = getImportedTrackGroups(imported);
      const overflow = openMode === "box_draft" && importGroups.length > MAX_EDITOR_TRACKS;
      const openDirectAsDraft = openMode === "box_draft" && !overflow;
      if (openDirectAsDraft) {
        // A one-part MusicXML still opens in the familiar melody/accompaniment workspace.
        const draft = kind === "midi" || importGroups.length > 1
          ? { ...imported, editor_tracks_v1: buildImportedEditorTracks(imported) } : imported;
        const revState = createRevisionState(draft, "stale");
        activeTrackIdRef.current = resolveValidActiveTrackId(draft, MELODY_TRACK_ID);
        setActiveTrackId(activeTrackIdRef.current);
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
        syncCollabBinding();
        setSelectedIds(imported.events[0] ? [imported.events[0].id] : []);
        setArrangeStatusMsg(
          "已作为可编辑盒谱草稿打开（保留原音及越界音；导出前仍须通过机芯校验）。"
        );
        playerRef.current?.updateScoreMetadata(imported);
        await applyAuditionFilterForSlot("target", "all", { part: "", staff: "", voice: "" }, imported, draft);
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
        syncCollabBinding();
        setSelectedIds(imported.events[0] ? [imported.events[0].id] : []);
        setArrangeStatusMsg(
          overflow ? `已保留 ${importGroups.length} 个来源。请选择最多 ${MAX_EDITOR_TRACKS} 组再打开为可编辑草稿。`
            : "已作为只读钢琴源谱导入（可超 30 音和 100–220 BPM）。试听并选择主旋律来源后，点击「生成简洁 / 流动两版」。"
        );
        playerRef.current?.updateScoreMetadata(imported);
        await applyAuditionFilterForSlot("source", "all", { part: "", staff: "", voice: "" }, imported);
      }
    },
    [applyAuditionFilterForSlot, closeCollabSession, loopEnabled, playheadSource, syncCollabBinding, updateHasUnsavedChanges, updateSourceScore, validateRevisionOwned]
  );

  const importGroupsToChoose = useMemo(() => activeView === "source" && !targetRevision && sourceScore && !arrangementGroups.length
    ? getImportedTrackGroups(sourceScore) : [], [activeView, targetRevision, sourceScore, arrangementGroups.length]);
  const handleOpenSelectedImportTracks = async () => {
    if (!sourceScore || !importTrackSelection?.length || importTrackSelection.length > MAX_EDITOR_TRACKS) return;
    const selected = new Set(importTrackSelection);
    const events = sourceScore.events.filter((ev) => selected.has(ev.part));
    if (!events.length) return;
    const draft = { ...sourceScore, events, event_count: events.length, parts: sourceScore.parts.filter((part) => selected.has(part)) };
    draft.editor_tracks_v1 = buildImportedEditorTracks(draft);
    const rev = createRevisionState(draft, "stale");
    boxSessionRef.current = createEditorSession(rev);
    setImportTrackSelection(null);
    setProjectMode("draft_import");
    updateHasUnsavedChanges(true);
    await switchViewSlot("target");
  };

  const handleSaveProjectDownload = useCallback(async (): Promise<SaveProjectDownloadOutcome> => {
    const startEpoch = ownershipRef.current.contextEpoch;
    const startMutationSeq = editMutationSeqRef.current;
    if (saveBusyRef.current) {
      return {
        fileWritten: false,
        savedCurrentRevision: false,
        contextEpoch: startEpoch,
        mutationSeq: startMutationSeq,
      };
    }
    const snap = buildCurrentProjectSnapshot();
    if (!snap) {
      return {
        fileWritten: false,
        savedCurrentRevision: false,
        contextEpoch: startEpoch,
        mutationSeq: startMutationSeq,
      };
    }
    const savedContextEpoch = startEpoch;
    const savedMutationSeq = startMutationSeq;
    const savedAutosaveSeq = autosaveSeqRef.current;
    const safeName = (snap.title || "musicbox_project").replace(/[<>:"/\\|?*]+/g, "_");
    saveBusyRef.current = true;
    try {
      const blob = await encodeProjectFile(snap);
      const outcome = await saveClientFile(blob, `${safeName}.musicbox.json`, "project");
      const sameProject = ownershipRef.current.contextEpoch === savedContextEpoch;
      const sameRevision = editMutationSeqRef.current === savedMutationSeq;
      const sameAutosave = autosaveSeqRef.current === savedAutosaveSeq;
      const savedCurrentRevision = sameProject && sameRevision;

      if (outcome.status === "saved") {
        if (savedCurrentRevision) {
          updateHasUnsavedChanges(false);
          setEditorNotice(`已保存工程文件 ${outcome.filename}`);
          // Persist to IndexedDB only when the snapshot still matches the latest project, revision, and autosave sequence.
          if (sameAutosave) {
            void persistSnapshotToIdb(snap);
          }
        } else if (sameProject) {
          setEditorNotice(
            `较早快照已写入 ${outcome.filename}；当前仍有未保存的新修改，已保留当前改动与自动草稿。`
          );
        } else {
          setEditorNotice(
            `切换前工程的快照已写入 ${outcome.filename}；当前工程、未保存状态与自动草稿不受影响。`
          );
        }
        return {
          fileWritten: true,
          savedCurrentRevision,
          contextEpoch: savedContextEpoch,
          mutationSeq: savedMutationSeq,
        };
      }
      if (outcome.status === "cancelled") {
        if (sameProject) {
          setEditorNotice("已取消保存工程文件，当前改动仍保留。");
        }
        return {
          fileWritten: false,
          savedCurrentRevision: false,
          contextEpoch: savedContextEpoch,
          mutationSeq: savedMutationSeq,
        };
      }
      if (sameProject) {
        setGlobalError(`保存工程失败: ${outcome.error}`);
      }
      return {
        fileWritten: false,
        savedCurrentRevision: false,
        contextEpoch: savedContextEpoch,
        mutationSeq: savedMutationSeq,
      };
    } catch (err) {
      if (ownershipRef.current.contextEpoch === startEpoch) {
        setGlobalError(`保存工程失败：${err instanceof Error ? err.message : String(err)}`);
      }
      return { fileWritten: false, savedCurrentRevision: false, contextEpoch: startEpoch, mutationSeq: startMutationSeq };
    } finally {
      saveBusyRef.current = false;
    }
  }, [buildCurrentProjectSnapshot, persistSnapshotToIdb, updateHasUnsavedChanges]);

  const handleRequestNewScore = () => {
    if (hasUnsavedChangesRef.current && (targetRevisionRef.current || sourceScoreRef.current)) {
      openPendingAction({ type: "new" });
      return;
    }
    executeBlankNewScore();
  };

  async function flushActiveToLibrary() {
    const snapshot = buildCurrentProjectSnapshot();
    if (snapshot) await saveLibraryProject(snapshot);
  }

  async function openLibraryProject(project: ProjectV1) {
    if (project.project_id !== projectIdRef.current) {
      await flushActiveToLibrary();
      await noteLibraryOpened(project.project_id);
      userInteractedRef.current = true;
      activateProject(project, true, false);
      setEditorNotice(`已打开「${project.title}」`);
    }
    setLibraryOpen(false);
  }

  async function newLibraryProject() {
    await flushActiveToLibrary();
    executeBlankNewScore();
    setLibraryOpen(false);
  }

  function clearVersionAudio() {
    versionAuditionSeqRef.current++;
    versionAudioRef.current?.pause();
    versionAudioRef.current?.removeAttribute("src");
    if (versionAudioUrlRef.current) URL.revokeObjectURL(versionAudioUrlRef.current);
    versionAudioUrlRef.current = null;
    setVersionAudioLabel("");
  }

  function closeVersions() {
    if (versionWritingRef.current) return;
    clearVersionAudio();
    versionsDialogRef.current?.close();
    setVersionsOpen(false);
    versionsButtonRef.current?.focus();
  }

  async function auditionVersion(snapshot: ProjectContent, from: number, to: number) {
    clearVersionAudio();
    playerRef.current?.pause();
    const requestId = versionAuditionSeqRef.current;
    const score = snapshot.active_revision.score;
    const first = score.measures[from - 1];
    const last = score.measures[to - 1];
    if (!first || !last) throw new Error("请选择两份乐谱共有的小节。");
    const blob = await renderAuditionWav(score, {
      ...snapshot.preview_settings,
      fromQ: fractionToNumber(parseFraction(first.start_q)),
      toQ: fractionToNumber(parseFraction(last.end_q)),
    });
    const audio = versionAudioRef.current;
    if (requestId !== versionAuditionSeqRef.current || !audio) return;
    const url = URL.createObjectURL(blob);
    versionAudioUrlRef.current = url;
    audio.src = url;
    setVersionAudioLabel(`第 ${from}–${to} 小节`);
    try { await audio.play(); } catch { /* Manual playback stays available. */ }
  }

  async function commitProjectVersion(project: ProjectV1, restore: boolean) {
    if (versionWritingRef.current) return;
    versionWritingRef.current = true;
    setVersionWriting(true);
    const epoch = ownershipRef.current.contextEpoch;
    try {
      await saveLibraryProject(project);
      if (ownershipRef.current.contextEpoch !== epoch || projectIdRef.current !== project.project_id) return;
      if (restore) {
        clearVersionAudio();
        activateProject(project, false);
        setEditorNotice("已恢复一个新版本。恢复前的工作稿仍可比较。");
      } else {
        setNamedVersions(project.named_versions ?? []);
        updateHasUnsavedChanges(true);
      }
    } finally {
      versionWritingRef.current = false;
      setVersionWriting(false);
    }
  }

  const executeOwnedUpload = async (
    file: File,
    openMode: "auto_piano" | "box_draft",
    myImportSeq: number,
    initialBpm?: string,
    choices: readonly string[] = []
  ) => {
    try {
      const lower = file.name.toLowerCase();
      const kind: "midi" | "musicxml" =
        lower.endsWith(".mid") || lower.endsWith(".midi") ? "midi" : "musicxml";
      const res = await importScoreFile(file, initialBpm, choices);
      if (!isOwnedImport(ownershipRef.current, myImportSeq)) {
        return;
      }

      setPendingInitialBpmPrompt(null);
      if (hasUnsavedChangesRef.current && (targetRevisionRef.current || sourceScoreRef.current)) {
        setImportingSeq((curr) => (curr === myImportSeq ? null : curr));
        openPendingAction({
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
            choices,
            importSeq: myImportSeq,
          });
        } else {
          setPendingInitialBpmPrompt(null);
        }
        const message = err.issues.length
          ? `《${file.name}》导入失败 [${err.code}] · ${err.issues.length} 处问题`
          : `导入失败 [${err.code}]: ${err.message}`;
        setImportFailure({ file, openMode, importSeq: myImportSeq, initialBpm, choices, issues: err.issues, message });
        setGlobalError(message);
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
    await executeOwnedUpload(promptState.file, promptState.openMode, myImportSeq, promptState.bpmDraft, promptState.choices);
  };

  const handleOpenProjectFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;

    userInteractedRef.current = true;
    const myImportSeq = claimImportOwnership();
    setGlobalError(null);
    try {
      const parsed = await decodeProjectFile(file);
      if (!isOwnedImport(ownershipRef.current, myImportSeq)) {
        return;
      }
      if (hasUnsavedChangesRef.current && (targetRevisionRef.current || sourceScoreRef.current)) {
        setImportingSeq((curr) => (curr === myImportSeq ? null : curr));
        openPendingAction({ type: "open_project", project: parsed });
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
    const action = pendingActionRef.current;
    if (!action) return;
    const expectedActionId = action.actionId;
    const expectedContextEpoch = ownershipRef.current.contextEpoch;
    const expectedMutationSeq = editMutationSeqRef.current;
    if (choice === "cancel") {
      clearPendingAction();
      return;
    }
    if (choice === "save") {
      const saveResult = await handleSaveProjectDownload();
      const stillValidForContinue =
        pendingActionRef.current?.actionId === expectedActionId &&
        ownershipRef.current.contextEpoch === expectedContextEpoch &&
        editMutationSeqRef.current === expectedMutationSeq &&
        saveResult.savedCurrentRevision &&
        saveResult.contextEpoch === expectedContextEpoch &&
        saveResult.mutationSeq === expectedMutationSeq;
      if (!stillValidForContinue) {
        return;
      }
    } else if (
      pendingActionRef.current?.actionId !== expectedActionId ||
      ownershipRef.current.contextEpoch !== expectedContextEpoch
    ) {
      return;
    }
    clearPendingAction();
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
        void applyAuditionFilterForSlot("source", sourceAuditionScopeRef.current, next);
      }
    },
    [applyAuditionFilterForSlot, arrangeBusy, infeasibleInfo]
  );

  const publishVoiceDraft = (next: VoiceDraft, remember = true) => {
    userInteractedRef.current = true;
    if (remember && voiceDraftRef.current) {
      voiceHistory.current.past = [...voiceHistory.current.past.slice(-39), voiceDraftRef.current];
      voiceHistory.current.future = [];
    }
    voiceEditSeq.current += 1;
    voiceDraftRef.current = next;
    setVoiceDraft(next);
    updateHasUnsavedChanges(true);
    if (activeViewRef.current === "source" && isVoiceRole(sourceAuditionScopeRef.current)) void applyAuditionFilterForSlot("source");
  };

  const handleAnalyzeVoices = async () => {
    const source = sourceScoreRef.current;
    if (!source) return;
    const before = { ...ownershipRef.current };
    const edits = voiceEditSeq.current;
    const seq = ++voiceRequestSeq.current;
    const selection = melodySelectionRef.current;
    const owns = () => seq === voiceRequestSeq.current && source === sourceScoreRef.current && edits === voiceEditSeq.current
      && before.contextEpoch === ownershipRef.current.contextEpoch && before.importSeq === ownershipRef.current.importSeq
      && before.revisionId === ownershipRef.current.revisionId && before.selectionSeq === ownershipRef.current.selectionSeq;
    setVoiceAnalyzing(true);
    setGlobalError(null);
    try {
      const result = await analyzeVoiceRoles(source, {
        melody_part: selection.part || undefined, melody_staff: selection.staff || undefined, melody_voice: selection.voice || undefined,
      });
      if (!owns()) return;
      const next = sanitizeVoiceDraft({ ...result, source_sha256: source.source_sha256, overrides: voiceDraftRef.current?.overrides ?? {} }, source);
      if (!next) throw new Error("声部建议与当前源谱不一致。");
      publishVoiceDraft(next);
    } catch (err) {
      if (owns()) setGlobalError(`声部分析失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (seq === voiceRequestSeq.current) setVoiceAnalyzing(false);
    }
  };

  const editSelectedVoices = (action: VoiceRole | "lock" | "unlock" | "reset") => {
    const current = voiceDraftRef.current;
    if (!current || activeViewRef.current !== "source") return;
    const selected = new Set(selectedIds);
    const overrides = { ...current.overrides };
    let changed = false;
    for (const { event_id, role } of effectiveVoiceAssignments(current)) {
      if (!selected.has(event_id)) continue;
      const existing = Object.hasOwn(overrides, event_id) ? overrides[event_id] : undefined;
      if (action === "reset") {
        if (existing && !existing.locked) { delete overrides[event_id]; changed = true; }
      } else if (action === "unlock" && existing?.locked) {
        overrides[event_id] = { role, locked: false }; changed = true;
      } else if (action === "lock" && !existing?.locked) {
        overrides[event_id] = { role, locked: true }; changed = true;
      } else if (isVoiceRole(action) && !existing?.locked && (!existing || existing.role !== action)) {
        overrides[event_id] = { role: action, locked: false }; changed = true;
      }
    }
    if (changed) publishVoiceDraft({ ...current, overrides });
  };

  const undoSourceRoles = (redo = false) => {
    const { past, future } = voiceHistory.current;
    const current = voiceDraftRef.current;
    const next = (redo ? future : past).pop();
    if (!next || !current) return;
    (redo ? past : future).push(current);
    publishVoiceDraft(next, false);
  };

  const handleArrangeSparse = async (useVoices = false) => {
    if (!sourceScore) return;
    const roleSnapshot = useVoices ? voiceDraftRef.current : null;
    if (useVoices && !roleSnapshot) return;
    const roleRevision = voiceEditSeq.current;
    userInteractedRef.current = true;
    const usingQuantized = !useVoices && quantizedSourceRef.current !== null;
    const requestedSource = usingQuantized ? quantizedSourceRef.current!.score : sourceScore;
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

    const reqOptions: ArrangeRequestOptions = { texture: "both" };
    if (roleSnapshot) reqOptions.source_roles = effectiveVoiceAssignments(roleSnapshot);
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
      if (!isOwnedArrange(ownershipRef.current, token) || (useVoices && roleRevision !== voiceEditSeq.current)) {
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
          melody_part: reqOptions.melody_part, melody_staff: reqOptions.melody_staff, melody_voice: reqOptions.melody_voice,
          transpose: reqOptions.transpose, time_scale: reqOptions.time_scale,
          used_source_roles: useVoices,
          used_quantized: usingQuantized,
        },
      });
      const nextGroups = [...flushedGroups, newGroup];
      arrangementGroupsRef.current = nextGroups;
      setArrangementGroups(nextGroups);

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
        resetAnchorToZero: !useVoices,
      });
    } catch (err) {
      if (!isOwnedArrange(ownershipRef.current, token) || (useVoices && roleRevision !== voiceEditSeq.current)) {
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
    closeDraftConflictModal();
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
      openDraftConflictModal();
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
      closeDraftConflictModal();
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
    closeDraftConflictModal();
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
    (eventId: string, patch: { midi?: number; onset_q?: string; duration_q?: string; velocity?: number }) => {
      const session = editorSessionRef.current;
      const current = session.present;
      if (!current) return;
      const next = applyScoreEdit(current, eventId, patch);
      if (next === current) return;
      syncSessionCommit(commitRevisionEdit(session, next));
    },
    [syncSessionCommit]
  );

  const handleCommitNoteVelocities = useCallback(
    (patches: ReadonlyArray<{ id: string; velocity: number }>) => {
      const session = editorSessionRef.current;
      if (!session.present || activeViewRef.current === "source" || patches.length === 0) return;
      const res = applyScoreMutationCommand(session, (sc) => setNotesVelocityOnScore(sc, patches));
      if (res.changed) {
        syncSessionCommit(res.session);
      }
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
          activeTrackId: activeTrackIdRef.current,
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
      const pasted = pasteClipboardOnScore(sc, clipboard, anchorQ, activeTrackIdRef.current);
      if (!pasted) return null;
      pastedIds = pasted.createdIds;
      return pasted.score;
    });
    if (res.changed) {
      syncSessionCommit(res.session, pastedIds);
    }
  }, [clipboard, isReadOnlyView, playheadQ, snapDen, syncSessionCommit]);

  const handleUndo = useCallback(() => {
    const before = editorSessionRef.current;
    if (!before.present || before.past.length === 0) return;
    const res = undoEditor(before);
    if (!res.changed || !res.session.present) return;
    if (collabSessionRef.current) {
      // Lock out AI writes synchronously before committing the undone revision
      collabPausedRef.current = true;
      collabUserPausedRef.current = true;
    }
    const remainingIds = new Set(res.session.present.score.events.map((e) => e.id));
    syncSessionCommit(
      res.session,
      selectedIds.filter((id) => remainingIds.has(id)),
      { skipCollabHeartbeat: Boolean(collabSessionRef.current) }
    );
    const agentRevision = lastAgentRevisionRef.current;
    if (agentRevision?.id === before.present.revisionId && agentRevision.notes.length > 0) {
      const affected = new Set(agentRevision.notes);
      const ghosts = before.present.score.events.filter(ev => affected.has(ev.id) && !remainingIds.has(ev.id));
      setAgentFocusRequest({
        q: 0, onlyIfOffscreen: true, scroll: false, kind: "undo", seq: ++agentFocusSeqRef.current,
        noteIds: agentRevision.notes.filter(id => remainingIds.has(id)),
        deletedMarkers: ghosts.map(ev => ({
          id: ev.id, q: fractionToNumber(parseFraction(ev.onset_q)), durationQ: fractionToNumber(parseFraction(ev.duration_q)),
          midi: ev.midi, label: `撤销新增 ${midiToName(ev.midi)}`, kind: "undo",
        })),
      });
    }
    if (collabSessionRef.current) {
      pauseCollabSession("已因人工撤销自动暂停 AI 写入；如需继续请点击「恢复写入」。", {
        reasonCode: "UNDO_PAUSED",
      });
    }
  }, [pauseCollabSession, selectedIds, syncSessionCommit]);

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

  const handleResizeSelection = useCallback(
    (deltaUnits: number, den: number) => {
      const session = editorSessionRef.current;
      if (!session.present || isReadOnlyView || selectedIds.length === 0) return;
      const safeDen = Math.max(1, Math.round(den));
      const deltaQ: FractionVal = normalizeFraction(BigInt(deltaUnits), BigInt(safeDen));
      const minDurQ: FractionVal = normalizeFraction(1n, BigInt(safeDen));
      const res = applyScoreMutationCommand(session, (sc) =>
        resizeNotesOnScore(sc, selectedIds, deltaQ, minDurQ)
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

  const handleExportAudio = async () => {
    const score = targetRevisionRef.current?.score;
    if (!score?.events.length || renderingAudioRef.current) return;
    const epoch = ownershipRef.current.contextEpoch;
    const slot = activeViewRef.current;
    const groupId = activeGroupIdRef.current;
    const isCurrent = () => ownershipRef.current.contextEpoch === epoch &&
      activeViewRef.current === slot && activeGroupIdRef.current === groupId;
    renderingAudioRef.current = true;
    setRenderingAudio(true);
    setAudioExportProgress(0);
    setEditorNotice("正在渲染试听 WAV… 0%（长曲需数分钟）");
    setGlobalError(null);
    try {
      const blob = await renderAuditionWav(score, { timbre, volume }, (ratio) => {
        if (!isCurrent()) return;
        setAudioExportProgress(ratio);
        setEditorNotice(`正在渲染试听 WAV… ${Math.round(ratio * 100)}%（长曲需数分钟）`);
      });
      if (!isCurrent()) return;
      const name = cleanFilenameOnly(projectTitle, "八音盒");
      const outcome = await saveClientFile(blob, `${name}-试听.wav`, "wav");
      if (!isCurrent()) return;
      if (outcome.status === "saved") setEditorNotice(`已导出 ${outcome.filename}`);
      if (outcome.status === "cancelled") setEditorNotice("已取消导出试听 WAV。");
      if (outcome.status === "error") setGlobalError(`WAV 保存失败：${outcome.error}`);
    } catch (error) {
      if (isCurrent()) {
        setEditorNotice(null);
        setGlobalError(`WAV 渲染失败：${error instanceof Error ? error.message : String(error)}`);
      }
    } finally {
      renderingAudioRef.current = false;
      setRenderingAudio(false);
      setAudioExportProgress(0);
    }
  };

  const handleExportFormat = async (fmt: import("./score").ScoreExportFormat) => {
    const rev = targetRevisionRef.current;
    if (!rev) return;
    const prevFormatReadback: FormatReadbackState = rev.readback[fmt];
    const layoutAtRequest = fmt === "arrangement_midi" ? trackExportSignature(rev.score) : null;
    const stillSameLayout = (latest: WorkbenchRevisionState | null) => layoutAtRequest === null ||
      (latest !== null && trackExportSignature(latest.score) === layoutAtRequest);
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
      const result = await exportRevision(token.revisionId, rev.score, fmt, projectTitleRef.current);
      if (!isOwnedRevisionAction(ownershipRef.current, token)) {
        return;
      }
      const latest = targetRevisionRef.current;
      if (!stillSameLayout(latest)) {
        setEditorNotice("音轨归属或名称已更新，请重新导出当前分轨。");
        return;
      }
      if (!isCurrentRevision(latest, token.revisionId) || !isCurrentRevision(latest, result.revisionId)) {
        return;
      }
      const saveOutcome = await saveClientFile(result.blob, result.filename, fmt);
      if (!isOwnedRevisionAction(ownershipRef.current, token)) {
        return;
      }
      const postSaveLatest = targetRevisionRef.current;
      if (!stillSameLayout(postSaveLatest)) return;
      if (!isCurrentRevision(postSaveLatest, token.revisionId) || !isCurrentRevision(postSaveLatest, result.revisionId)) {
        return;
      }
      if (saveOutcome.status === "saved") {
        setEditorSession((curr) => {
          if (!curr.present || !isCurrentRevision(curr.present, result.revisionId)) return curr;
          const next = applyExportSuccess(curr.present, fmt, result.revisionId, saveOutcome.filename);
          targetRevisionRef.current = next;
          return { ...curr, present: next };
        });
        setEditorNotice(`已导出 ${saveOutcome.filename}`);
      } else if (saveOutcome.status === "cancelled") {
        setEditorSession((curr) => {
          if (!curr.present || !isCurrentRevision(curr.present, result.revisionId)) return curr;
          const next = applyExportCancelled(curr.present, fmt, result.revisionId, prevFormatReadback);
          targetRevisionRef.current = next;
          return { ...curr, present: next };
        });
        setEditorNotice(`已取消导出 ${fmt === "musicxml" ? "MusicXML" : "MIDI"}`);
      } else {
        setGlobalError(`导出写入失败: ${saveOutcome.error}`);
        setEditorSession((curr) => {
          if (!curr.present || !isCurrentRevision(curr.present, result.revisionId)) return curr;
          const next = applyExportFailure(curr.present, fmt, result.revisionId, {
            code: "save_failed",
            message: saveOutcome.error,
            issues: [],
          });
          targetRevisionRef.current = next;
          return { ...curr, present: next };
        });
      }
    } catch (err) {
      if (!isOwnedRevisionAction(ownershipRef.current, token)) {
        return;
      }
      const latest = targetRevisionRef.current;
      if (!isCurrentRevision(latest, token.revisionId) || !stillSameLayout(latest)) return;
      if (err instanceof ApiError) {
        if (err.revisionId && !isCurrentRevision(latest, err.revisionId)) return;
        setGlobalError(`导出${fmt === "musicxml" ? " MusicXML" : fmt === "midi" ? " MIDI" : "编曲 MIDI"}失败：${err.message}`);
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
        setGlobalError(`导出失败：${err instanceof Error ? err.message : String(err)}`);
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
      saveEditorPosition();
    } else {
      let startQ = playheadQ;
      if (!loopEnabled && totalQNum > 0 && startQ >= totalQNum - 1e-4) {
        startQ = 0;
        sourceAnchorQRef.current = "0";
        playheadSource.set(0);
        setPlayheadQ(0);
        setPlayheadSec(quarterToSeconds(0, displayedScore.tempos));
      }
      await applyAuditionFilterForSlot(activeViewRef.current);
      await playerRef.current.playScoreFrom(displayedScore, startQ);
    }
  };

  const handleStop = () => {
    sourceAnchorQRef.current = "0";
    playerRef.current?.stop();
    saveEditorPosition();
  };

  const handleSeek = (q: number, deferPositionSave = false) => {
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
    userInteractedRef.current = true;
    saveEditorPosition(deferPositionSave);
  };

  const handleTimbreChange = async (nextTimbre: AuditionTimbre) => {
    userInteractedRef.current = true;
    timbreRef.current = nextTimbre;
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

  function auditionPhrase(score: ScoreWire, start: number, end: number) {
    const player = playerRef.current;
    if (!player) return;
    player.pause();
    handleLoopChange(true, start, end);
    setScrollTrigger(prev => ({ q: start, seq: (prev?.seq ?? 0) + 1 }));
    // Both takes use the current slot's audition mix; only their notes differ.
    void player.playScoreFrom(score, start).catch(err => setGlobalError(String(err)));
  }

  function focusPhrase(item: ProjectPhraseComparison) {
    const measure = item.before.measures[item.fromMeasure - 1];
    if (measure) {
      const q = fractionToNumber(parseFraction(measure.start_q));
      setScrollTrigger(prev => ({ q, seq: (prev?.seq ?? 0) + 1 }));
    }
  }

  function adoptPhrase(item: ProjectPhraseComparison) {
    const present = editorSessionRef.current.present;
    if (!present || item.slotKey !== formatCollabSlotKey(activeViewRef.current, activeGroupIdRef.current)
      || !matchesPhraseScore(present.score, item.before)) {
      setPhraseError("当前谱面与候选基准已不同，请重新生成。");
      return;
    }
    playerRef.current?.pause();
    const next = applyScoreMutationCommand(editorSessionRef.current, () => item.after);
    if (!next.changed) return;
    syncSessionCommit(next.session, []);
    focusPhrase(item);
    setPhraseError(null);
    setEditorNotice(`已采用「${item.name}」，可一次撤销。`);
  }

  function discardPhrase(id: string) {
    playerRef.current?.pause();
    const next = phraseComparisonsRef.current.filter(item => item.id !== id);
    phraseComparisonsRef.current = next;
    setPhraseComparisons(next);
    setSelectedPhraseId("");
    setPhraseError(null);
    updateHasUnsavedChanges(true);
  }

  const handleSelectActiveTrack = useCallback((trackId: string) => {
    const resolved = resolveValidActiveTrackId(targetRevisionRef.current?.score, trackId);
    activeTrackIdRef.current = resolved;
    setActiveTrackId(resolved);
    playerRef.current?.setActiveTrackId(resolved);
    userInteractedRef.current = true;
    saveEditorPosition();
  }, [saveEditorPosition]);

  const handleAddTrack = useCallback(() => {
    const session = editorSessionRef.current;
    if (!session.present || isReadOnlyView) return;
    let addedId: string | null = null;
    const res = applyTrackMutationCommand(session, (sc) => {
      const next = addTrackOnScore(sc);
      if (!next) return null;
      addedId = next.editor_tracks_v1?.tracks[next.editor_tracks_v1.tracks.length - 1]?.id ?? null;
      return next;
    });
    if (res.changed) {
      if (addedId) {
        activeTrackIdRef.current = addedId;
        setActiveTrackId(addedId);
      }
      syncSessionCommit(res.session);
    } else {
      setEditorNotice("每版最多支持 8 条音轨。");
    }
  }, [isReadOnlyView, syncSessionCommit]);

  const handleRenameTrack = useCallback(
    (trackId: string, nextName: string) => {
      const session = editorSessionRef.current;
      if (!session.present || isReadOnlyView) return;
      const res = applyTrackMutationCommand(session, (sc) => renameTrackOnScore(sc, trackId, nextName));
      if (res.changed) {
        syncSessionCommit(res.session);
      }
    },
    [isReadOnlyView, syncSessionCommit]
  );

  const handleDeleteTrack = useCallback(
    (trackId: string) => {
      const session = editorSessionRef.current;
      if (!session.present || isReadOnlyView) return;
      const counts = getTrackNoteCounts(session.present.score);
      if ((counts[trackId] ?? 0) > 0) {
        setEditorNotice("该轨仍有音符，请先将音符移到其他轨再删除。");
        return;
      }
      const res = applyTrackMutationCommand(session, (sc) => deleteTrackOnScore(sc, trackId));
      if (res.changed) {
        if (activeTrackIdRef.current === trackId) {
          activeTrackIdRef.current = MELODY_TRACK_ID;
          setActiveTrackId(MELODY_TRACK_ID);
        }
        syncSessionCommit(res.session);
      }
    },
    [isReadOnlyView, syncSessionCommit]
  );

  const handleUpdateTrackSettings = useCallback(
    (
      trackId: string,
      patch: TrackSettingsPatch
    ) => {
      const session = editorSessionRef.current;
      if (!session.present || isReadOnlyView) return;
      const res = applyTrackMutationCommand(session, (sc) =>
        updateTrackSettingsOnScore(sc, trackId, patch)
      );
      if (res.changed) {
        syncSessionCommit(res.session);
      }
    },
    [isReadOnlyView, syncSessionCommit]
  );

  const handlePreviewTrackVolume = useCallback((trackId: string, nextVolume: number) => {
    playerRef.current?.previewTrackVolume(trackId, nextVolume);
  }, []);

  const handleMixGesture = useCallback((active: boolean) => setGestureBusyFlag("trackSlider", active), [setGestureBusyFlag]);

  const handleCancelTrackVolumePreview = useCallback((trackId: string) => {
    playerRef.current?.clearTrackVolumePreview(trackId);
  }, []);

  const handleMoveSelectionToTrack = useCallback(
    (targetTrackId: string) => {
      const session = editorSessionRef.current;
      if (!session.present || isReadOnlyView || selectedIds.length === 0) return;
      const res = applyTrackMutationCommand(session, (sc) =>
        moveNotesToTrackOnScore(sc, selectedIds, targetTrackId)
      );
      if (res.changed) {
        syncSessionCommit(res.session);
      }
    },
    [isReadOnlyView, selectedIds, syncSessionCommit]
  );

  const handleSourceAuditionScopeChange = (nextScope: SourceAuditionScope) => {
    userInteractedRef.current = true;
    sourceAuditionScopeRef.current = nextScope;
    setSourceAuditionScope(nextScope);
    if (activeViewRef.current === "source") {
      void applyAuditionFilterForSlot("source", nextScope);
    }
  };

  const jumpToIssue = (issue: IssueWire) => {
    setWorkspaceView("roll");
    const firstId = issue.event_ids?.[0] ?? null;
    if (firstId) setSelectedIds([firstId]);
    const onset = issue.onset_q ? fractionToNumber(parseFraction(issue.onset_q)) : 0;
    const ev = displayedScore?.events.find((e) => e.id === firstId);
    const midi = issue.midi ?? ev?.midi ?? null;
    setHistoricalMarker(null);
    handleSeek(onset);
    setScrollTrigger((prev) => ({ q: onset, midi, seq: (prev?.seq ?? 0) + 1 }));
  };

  const jumpToEvent = (evId: string) => {
    const ev = displayedScore?.events.find((e) => e.id === evId);
    if (!ev) return;
    setWorkspaceView("roll");
    const onset = fractionToNumber(parseFraction(ev.onset_q));
    setHistoricalMarker(null);
    setSelectedIds([ev.id]);
    handleSeek(onset);
    setScrollTrigger((prev) => ({ q: onset, midi: ev.midi, seq: (prev?.seq ?? 0) + 1 }));
  };

  const jumpToSourceLocationOnset = (onsetQStr: string, midiVal?: number) => {
    if (!displayedScore) return;
    try {
      const onsetNum = fractionToNumber(parseFraction(onsetQStr));
      setHistoricalMarker(null);
      handleSeek(onsetNum);
      setScrollTrigger((prev) => ({ q: onsetNum, midi: midiVal ?? null, seq: (prev?.seq ?? 0) + 1 }));
    } catch {
      // Ignore parse failures
    }
  };

  const handleJumpToResolvedChangeTarget = (
    resolved: Extract<ResolvedChangeTarget, { status: "matched" | "historical" }>
  ) => {
    if (!displayedScore) return;
    const onsetNum = resolved.targetOnsetNum;
    const midiVal = resolved.assignedMidi ?? null;
    handleSeek(onsetNum);
    setScrollTrigger((prev) => ({ q: onsetNum, midi: midiVal, seq: (prev?.seq ?? 0) + 1 }));

    if (resolved.status === "matched") {
      setHistoricalMarker(null);
      setSelectedIds([resolved.matchedEventId]);
      setEditorNotice(null);
      return;
    }

    setSelectedIds([]);
    setHistoricalMarker((prev) => ({
      q: onsetNum,
      midi: midiVal,
      label: `原落点 ${resolved.targetOnsetQ}q · ${resolved.assignedPitchLabel}`,
      seq: (prev?.seq ?? 0) + 1,
    }));
    setEditorNotice(
      `已定位历史改编落点 ${resolved.targetOnsetQ}q · ${resolved.assignedPitchLabel}（对应音符已移动或删除）。`
    );
  };

  const closeRightDrawer = useCallback(() => {
    setRightDrawerOpen(false);
  }, []);

  const currentIssues: IssueWire[] =
    targetRevision && activeView !== "source" ? targetRevision.validation.issues : [];

  const liveHints: IssueWire[] = useMemo(() => {
    if (!targetRevision || activeView === "source") return [];
    return collectLiveMechanismHints(targetRevision.score, profile);
  }, [targetRevision, activeView, profile]);

  const timelineIssues = useMemo(
    () => [...(targetRevision?.validation.issues ?? []), ...liveHints],
    [targetRevision?.validation.issues, liveHints],
  );
  useEffect(() => {
    if (workspaceRulesRef.current && timelineIssues.length > 0) workspaceRulesRef.current.open = true;
  }, [timelineIssues.length, rightDrawerOpen]);
  useEffect(() => setDismissedNoteId(null), [selectedId]);
  const noteInspectorVisible = selectedIds.length > 0 && (dismissedNoteId !== selectedId || Boolean(dragPreview));
  const showMixer = workspaceView === "mixer" && !isReadOnlyView;

  function openTimelineClip(trackId: string, q: number) {
    handleSelectActiveTrack(trackId);
    setWorkspaceView("roll");
    setSelectedIds([]);
    setHistoricalMarker(null);
    handleSeek(q);
    setScrollTrigger(previous => ({ q, seq: (previous?.seq ?? 0) + 1 }));
    requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-testid="piano-roll-stage"]')?.focus({ preventScroll: true }));
  }
  liveHintsRef.current = liveHints;

  const authorizedSlotLabel = useMemo(
    () => formatSlotDisplayLabel(activeView, activeGroup),
    [activeView, activeGroup]
  );

  const canEnableAgentPairing = activeView !== "source" && Boolean(targetRevision);

  const handleEnableAgentCollab = useCallback(async () => {
    if (collabOpeningRef.current) return;
    const slot = activeViewRef.current;
    const rev = targetRevisionRef.current;
    if (slot === "source" || !rev) {
      setGlobalError("请先切换到可编辑版本（简洁版、流动版、盒谱编辑或自定义草稿）后再开启 AI 协作。");
      return;
    }
    const startEpoch = ownershipRef.current.contextEpoch;
    const startProjectId = projectIdRef.current;
    const activeGrp =
      arrangementGroupsRef.current.find((g) => g.groupId === activeGroupIdRef.current) ?? null;
    const slotLabel = formatSlotDisplayLabel(slot, activeGrp);
    const slotKey = formatCollabSlotKey(slot, activeGroupIdRef.current);
    const nextAuthEpoch = collabAuthEpochRef.current + 1;
    collabAuthEpochRef.current = nextAuthEpoch;
    collabPausedRef.current = false;
    collabUserPausedRef.current = false;
    const binding = syncCollabBinding({ authEpoch: nextAuthEpoch });

    collabOpeningRef.current = true;
    let res: Awaited<ReturnType<typeof openAgentWindowSession>>;
    try {
      res = await openAgentWindowSession({
        windowId: collabWindowIdRef.current,
        slotLabel,
        editable: binding.editable,
        allowSourceRead: allowSourceReadRef.current,
        collabRevision: binding.token,
        authEpoch: nextAuthEpoch,
        projectId: startProjectId,
        slotKey,
      });
    } finally {
      collabOpeningRef.current = false;
    }
    if (!res.ok || typeof res.data !== "object" || !res.data) {
      if (
        ownershipRef.current.contextEpoch !== startEpoch ||
        projectIdRef.current !== startProjectId ||
        collabAuthEpochRef.current !== nextAuthEpoch
      ) {
        return;
      }
      const errObj = (res.error ?? {}) as Record<string, unknown>;
      setGlobalError(
        `开启 AI 配对失败 [${String(errObj.code ?? "OPEN_FAILED")}]: ${String(errObj.message ?? "请确认未有其他活动协作窗口。")}`
      );
      return;
    }
    const data = res.data as Record<string, unknown>;
    const currentSlotKey = formatCollabSlotKey(activeViewRef.current, activeGroupIdRef.current);
    if (
      ownershipRef.current.contextEpoch !== startEpoch ||
      projectIdRef.current !== startProjectId ||
      collabAuthEpochRef.current !== nextAuthEpoch ||
      currentSlotKey !== slotKey ||
      activeViewRef.current === "source"
    ) {
      const staleToken = String(data.window_token ?? "");
      if (staleToken) {
        void closeAgentWindowSession(staleToken, "上下文在开启 AI 配对期间已切换，自动回收未启用会话。", "VIEW_SWITCHED");
      }
      return;
    }
    const expiresIn = Number(data.pair_expires_in_s ?? 180);
    lastBridgeContactWallMsRef.current = Date.now();
    const nextInfo: AgentWindowSessionInfo = {
      windowId: String(data.window_id ?? collabWindowIdRef.current),
      windowToken: String(data.window_token ?? ""),
      pairCode: String(data.pair_code ?? ""),
      pairExpiresAtMs: Date.now() + Math.max(10, expiresIn) * 1000,
      status: "pairing",
      allowSourceRead: Boolean(data.allow_source_read ?? allowSourceReadRef.current),
      authEpoch: nextAuthEpoch,
      slotLabel,
      authorizedProjectId: startProjectId,
      authorizedSlotKey: slotKey,
      authorizedSlotLabel: slotLabel,
      serverBootId: typeof data.server_boot_id === "string" ? data.server_boot_id : null,
      sourceViewHold: false,
      preSourceUserPaused: false,
      userPaused: false,
      recovering: false,
      recoveryCount: 0,
      statusNote: "请在本机外部 agent / MCP 客户端输入此单次配对码完成连接。",
    };
    setLastCollabDisconnect(null);
    collabSessionRef.current = nextInfo;
    setCollabSession(nextInfo);
    appendCollabDiag("SESSION_OPENED", "off -> pairing", `已在「${slotLabel}」开启单次 AI 配对。`);
    setGlobalError(null);
  }, [appendCollabDiag, syncCollabBinding]);

  const handleRegeneratePairCode = useCallback(async () => {
    const curr = collabSessionRef.current;
    if (!curr || curr.status !== "pairing") return;
    const expectedToken = curr.windowToken;
    const res = await regenerateAgentPairCode(expectedToken);
    const latest = collabSessionRef.current;
    if (!latest || latest.windowToken !== expectedToken || latest.status !== "pairing") {
      return;
    }
    if (!res.ok || typeof res.data !== "object" || !res.data) {
      const errObj = (res.error ?? {}) as Record<string, unknown>;
      setGlobalError(`刷新配对码失败: ${String(errObj.message ?? "请重新开启协作。")}`);
      return;
    }
    const data = res.data as Record<string, unknown>;
    const expiresIn = Number(data.pair_expires_in_s ?? 180);
    const updated: AgentWindowSessionInfo = {
      ...latest,
      pairCode: String(data.pair_code ?? ""),
      pairExpiresAtMs: Date.now() + Math.max(10, expiresIn) * 1000,
      statusNote: "已生成新的单次配对码（原配对码已失效）。",
    };
    collabSessionRef.current = updated;
    setCollabSession(updated);
  }, []);

  const handleResumeAgentCollab = useCallback(() => {
    const curr = collabSessionRef.current;
    if (!curr || curr.recovering) return;
    if (curr.sourceViewHold) {
      setEditorNotice("请先切回原授权可编辑版本，AI 协作将恢复可写状态。");
      return;
    }
    const startedToken = curr.windowToken;
    const nextAuthEpoch = collabAuthEpochRef.current + 1;
    collabAuthEpochRef.current = nextAuthEpoch;
    collabUserPausedRef.current = false;
    const nextBinding = syncCollabBinding({ authEpoch: nextAuthEpoch, skipHeartbeat: true });
    const grp = arrangementGroupsRef.current.find((g) => g.groupId === activeGroupIdRef.current) ?? null;
    const effLabel = formatSlotDisplayLabel(activeViewRef.current, grp);
    const syncing: AgentWindowSessionInfo = {
      ...curr,
      authEpoch: nextAuthEpoch,
      userPaused: false,
      preSourceUserPaused: false,
      statusNote: "正在向工作台后端确认恢复 AI 写入…",
    };
    collabSessionRef.current = syncing;
    setCollabSession(syncing);
    dispatchWindowAuthUpdate({
      windowToken: startedToken,
      authEpoch: nextAuthEpoch,
      patch: {
        paused: false,
        slot_label: effLabel,
        editable: activeViewRef.current !== "source" && Boolean(targetRevisionRef.current),
        collab_revision: nextBinding.token,
        reason_code: "USER_RESUMED",
        reason_note: "用户手动恢复 AI 写入。",
      },
      onConfirmed: (data, latest) => {
        const confirmedPaused = Boolean(data.paused);
        const confirmedConnected = Boolean(data.connected);
        collabPausedRef.current = confirmedPaused;
        const nextStatus: AgentWindowSessionInfo["status"] = confirmedPaused
          ? "paused"
          : confirmedConnected
            ? "connected"
            : "pairing";
        const confirmed: AgentWindowSessionInfo = {
          ...latest,
          status: nextStatus,
          authEpoch: collabAuthEpochRef.current,
          userPaused: collabUserPausedRef.current,
          preSourceUserPaused: false,
          statusNote: confirmedPaused
            ? "AI 写入保持暂停。"
            : "已恢复 AI 写入（请让 AI 先读取最新协作版本）。",
        };
        collabSessionRef.current = confirmed;
        setCollabSession(confirmed);
        appendCollabDiag("USER_RESUMED", `paused -> ${nextStatus}`, "用户手动恢复 AI 写入权限。");
      },
      onTransientFailure: (latest) => {
        collabPausedRef.current = true;
        const pausedBack: AgentWindowSessionInfo = {
          ...latest,
          status: "paused",
          statusNote: "恢复 AI 写入时通信失败，已保持暂停状态。",
        };
        collabSessionRef.current = pausedBack;
        setCollabSession(pausedBack);
      },
    });
  }, [appendCollabDiag, dispatchWindowAuthUpdate, syncCollabBinding]);

  const handleChangeAllowSourceRead = useCallback(
    (allow: boolean) => {
      setAllowSourceReadDraft(allow);
      allowSourceReadRef.current = allow;
      const curr = collabSessionRef.current;
      if (!curr) return;
      const nextAuthEpoch = collabAuthEpochRef.current + 1;
      collabAuthEpochRef.current = nextAuthEpoch;
      const nextBinding = syncCollabBinding({ authEpoch: nextAuthEpoch, skipHeartbeat: true });
      const updated: AgentWindowSessionInfo = {
        ...curr,
        allowSourceRead: allow,
        authEpoch: nextAuthEpoch,
        statusNote: allow ? "已允许本次连接只读查看关联原谱。" : "已关闭关联原谱读取权限。",
      };
      collabSessionRef.current = updated;
      setCollabSession(updated);
      dispatchWindowAuthUpdate({
        windowToken: curr.windowToken,
        authEpoch: nextAuthEpoch,
        patch: {
          allow_source_read: allow,
          collab_revision: nextBinding.token,
        },
      });
    },
    [dispatchWindowAuthUpdate, syncCollabBinding]
  );

  const handleLocateAgentActivity = useCallback(
    (entry: AgentActivityEntry) => {
      if (!displayedScore) return;
      if (entry.focusNoteId && displayedScore.events.some((ev) => ev.id === entry.focusNoteId)) {
        jumpToEvent(entry.focusNoteId);
        return;
      }
      if (entry.focusOnsetQ !== null) {
        try {
          const onset = fractionToNumber(parseFraction(entry.focusOnsetQ));
          handleSeek(onset);
          setScrollTrigger((prev) => ({
            q: onset,
            midi: entry.focusMidi ?? null,
            seq: (prev?.seq ?? 0) + 1,
          }));
          setSelectedIds([]);
          setHistoricalMarker((prev) => ({
            q: onset,
            midi: entry.focusMidi ?? null,
            label: entry.summaryText,
            seq: (prev?.seq ?? 0) + 1,
          }));
        } catch {
          // Ignore malformed focus onset
        }
      }
    },
    [displayedScore, handleSeek]
  );

  const executePolledAgentCommand = useCallback(
    async (
      sessionToken: string,
      cmd: PolledAgentCommand,
      pollStartedAtMs: number,
      signal: AbortSignal
    ): Promise<{
      resultPayload: { ok: boolean; data?: Record<string, unknown>; error?: Record<string, unknown> };
      commitLeaseToken?: string;
      sessionTerminated: boolean;
    }> => {
      const failResult = (
        code: string,
        message: string,
        extra?: Record<string, unknown>,
        sessionTerminated = false
      ) => ({
        resultPayload: {
          ok: false,
          error: { code, message, ...extra },
        },
        sessionTerminated,
      });

      const okResult = (data: Record<string, unknown>, commitLeaseToken?: string) => ({
        resultPayload: { ok: true, data },
        commitLeaseToken,
        sessionTerminated: false,
      });

      const activeSess = collabSessionRef.current;
      if (!activeSess || activeSess.windowToken !== sessionToken) {
        return failResult("SESSION_CLOSED", "协作会话已结束或已切换工程。", undefined, true);
      }
      if (cmd.auth_epoch !== collabAuthEpochRef.current) {
        return failResult("AUTH_EPOCH_MISMATCH", "授权代次已改变，请重新读取工作台上下文。", {
          revision: collabBindingRef.current.token,
        });
      }
      if (typeof cmd.expires_in_ms === "number") {
        const elapsedSincePollStart = performance.now() - pollStartedAtMs;
        if (cmd.expires_in_ms <= 200 || elapsedSincePollStart > cmd.expires_in_ms - 250) {
          return failResult("COMMAND_EXPIRED", "命令到达工作台时已超过有效期限，拒绝继续执行。", {
            revision: collabBindingRef.current.token,
          });
        }
      }

      if (cmd.kind === "get_context") {
        const grp =
          arrangementGroupsRef.current.find((g) => g.groupId === activeGroupIdRef.current) ?? null;
        const arrangementSummary = grp
          ? {
              group_id: grp.groupId,
              label: grp.label,
              selected: grp.selected,
            }
          : null;
        return okResult(
          buildAgentContextData({
            collabBinding: collabBindingRef.current,
            activeView: activeViewRef.current,
            slotLabel: formatSlotDisplayLabel(activeViewRef.current, grp),
            authorizedSlotLabel: activeSess.authorizedSlotLabel ?? activeSess.slotLabel,
            viewingSource: activeViewRef.current === "source",
            projectTitle: projectTitleRef.current,
            paused: collabPausedRef.current,
            allowSourceRead: activeSess.allowSourceRead && allowSourceReadRef.current,
            hasSourceScore: Boolean(sourceScoreRef.current),
            sourceScore: sourceScoreRef.current,
            targetRevision: targetRevisionRef.current,
            activeTrackId: activeTrackIdRef.current,
            profile: profileRef.current,
            liveHints: liveHintsRef.current,
            arrangementSummary,
          })
        );
      }

      if (cmd.kind === "get_overview") {
        const target = cmd.payload.target === "source" ? "source" : "working";
        const allowSrc =
          Boolean(cmd.allow_source_read) &&
          activeSess.allowSourceRead &&
          allowSourceReadRef.current &&
          cmd.auth_epoch === collabAuthEpochRef.current;
        if (target === "source" && !allowSrc) {
          return failResult("SOURCE_READ_NOT_ALLOWED", "当前连接未授权查看关联原谱。");
        }
        const scoreObj =
          target === "source"
            ? sourceScoreRef.current
            : activeViewRef.current === "source"
              ? null
              : targetRevisionRef.current?.score ?? null;
        if (!scoreObj) {
          return failResult(
            target === "source" ? "NO_SOURCE_SCORE" : "NO_EDITABLE_SCORE",
            target === "source" ? "当前工程没有关联的原谱。" : "当前没有可读取的可编辑目标谱。"
          );
        }
        const boundRev =
          target === "source"
            ? `src_${ownershipRef.current.contextEpoch}_${ownershipRef.current.importSeq}`
            : collabBindingRef.current.token;
        try {
          const analysisRes = await analyzeScore(scoreObj, {
            include_overview: true,
            include_musicality: false,
            ...(typeof cmd.payload.from_measure === "number" ? { from_measure: cmd.payload.from_measure } : {}),
            ...(typeof cmd.payload.to_measure === "number" ? { to_measure: cmd.payload.to_measure } : {}),
            include_harmony: cmd.payload.include_harmony !== false,
          });
          const grp =
            arrangementGroupsRef.current.find((g) => g.groupId === activeGroupIdRef.current) ?? null;
          return okResult({
            target,
            revision: boundRev,
            ...(grp && target === "working"
              ? {
                  arrangement_meta: {
                    group_id: grp.groupId,
                    label: grp.label,
                    selected: grp.selected,
                  },
                }
              : {}),
            ...(analysisRes.overview ?? {}),
          });
        } catch (err) {
          const msg = err instanceof ApiError ? err.message : String(err);
          const code = err instanceof ApiError ? err.code : "OVERVIEW_FAILED";
          return failResult(code, msg, { revision: collabBindingRef.current.token });
        }
      }

      if (cmd.kind === "arrange_preview") {
        const mode = String(cmd.payload.mode ?? "status");
        const commitAsGroup = Boolean(cmd.payload.commit_as_group);
        const allowSrc =
          Boolean(cmd.allow_source_read) &&
          activeSess.allowSourceRead &&
          allowSourceReadRef.current &&
          cmd.auth_epoch === collabAuthEpochRef.current;
        const grp =
          arrangementGroupsRef.current.find((g) => g.groupId === activeGroupIdRef.current) ?? null;

        if (mode === "status") {
          return okResult({
            mode: "status",
            has_source_score: Boolean(sourceScoreRef.current),
            active_group: grp
              ? {
                  group_id: grp.groupId,
                  label: grp.label,
                  selected: grp.selected,
                  options: grp.options,
                  analysis: grp.analysis,
                  changes: grp.changes,
                }
              : null,
            group_count: arrangementGroupsRef.current.length,
          });
        }

        if (!allowSrc) {
          return failResult("SOURCE_READ_NOT_ALLOWED", "读取原谱声部角色或预览自动编曲需要先勾选「允许读取关联原谱」。");
        }
        const srcScore = sourceScoreRef.current;
        if (!srcScore) {
          return failResult("NO_SOURCE_SCORE", "当前工程没有关联的原谱，无法运行自动编曲分析。");
        }
        const rawOpts = (cmd.payload.options && typeof cmd.payload.options === "object"
          ? cmd.payload.options
          : {}) as ArrangeRequestOptions;

        if (mode === "suggest_roles") {
          try {
            const rolesRes = await analyzeVoiceRoles(srcScore, {
              ...(rawOpts.melody_part ? { melody_part: rawOpts.melody_part } : {}),
              ...(rawOpts.melody_staff ? { melody_staff: rawOpts.melody_staff } : {}),
              ...(rawOpts.melody_voice ? { melody_voice: rawOpts.melody_voice } : {}),
            });
            return okResult({
              mode: "suggest_roles",
              voice_analysis: rolesRes,
            });
          } catch (err) {
            const msg = err instanceof ApiError ? err.message : String(err);
            return failResult(err instanceof ApiError ? err.code : "ANALYZE_FAILED", msg);
          }
        }

        try {
          const arrangeRes = await arrangeScoreRequest(srcScore, {
            texture: rawOpts.texture ?? "both",
            ...rawOpts,
          });
          const summaryVariants: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(arrangeRes.variants ?? {})) {
            summaryVariants[k] = {
              measure_count: v.measure_count,
              event_count: v.event_count,
              total_q: v.total_q,
              tempos: v.tempos,
            };
          }
          let committedGroupId: string | null = null;
          if (commitAsGroup && arrangeRes.status === "ok" && Object.keys(arrangeRes.variants ?? {}).length > 0) {
            if (collabPausedRef.current || collabSessionRef.current?.status === "paused") {
              return failResult("COLLAB_PAUSED", "AI 协作已暂停，拒绝新增方案组。", {
                revision: collabBindingRef.current.token,
              });
            }
            const nextIndex = arrangementGroupsRef.current.length + 1;
            const newGroup = createRuntimeGroupFromArrangeResponse({
              index: nextIndex,
              res: arrangeRes,
              requestOptions: {
                melody_part: String(arrangeRes.candidates?.melody_part ?? rawOpts.melody_part ?? ""),
                melody_staff: String(arrangeRes.candidates?.melody_staff ?? rawOpts.melody_staff ?? ""),
                melody_voice: String(arrangeRes.candidates?.melody_voice ?? rawOpts.melody_voice ?? ""),
                ...(rawOpts.transpose !== undefined ? { transpose: rawOpts.transpose } : {}),
                ...(rawOpts.time_scale !== undefined ? { time_scale: rawOpts.time_scale } : {}),
              },
            });
            const nextGroups = [...arrangementGroupsRef.current, newGroup];
            arrangementGroupsRef.current = nextGroups;
            setArrangementGroups(nextGroups);
            committedGroupId = newGroup.groupId;
            setEditorNotice(`AI 已在后台新增候选方案组「${newGroup.label}」（当前协作槽位未切换）。`);
          }
          return okResult({
            mode: "preview",
            status: arrangeRes.status,
            selected: arrangeRes.candidates?.selected ?? null,
            feasible_count: arrangeRes.candidates?.feasible_count ?? 0,
            variants_summary: summaryVariants,
            changes: arrangeRes.changes,
            committed_group_id: committedGroupId,
          });
        } catch (err) {
          const msg = err instanceof ApiError ? err.message : String(err);
          return failResult(err instanceof ApiError ? err.code : "ARRANGE_FAILED", msg);
        }
      }

      if (cmd.kind === "inspect_score") {
        const target = cmd.payload.target === "source" ? "source" : "working";
        const fromMeasure = Number(cmd.payload.from_measure ?? 1);
        const toMeasure = Number(cmd.payload.to_measure ?? 1);
        const trackId = typeof cmd.payload.track_id === "string" ? cmd.payload.track_id : undefined;
        const cursor = typeof cmd.payload.cursor === "string" ? cmd.payload.cursor : undefined;
        const pageLimit = Number(cmd.payload.page_limit ?? 256);
        const includeSourceRefs = Boolean(cmd.payload.include_source_refs);
        const includeOccupancy = Boolean(cmd.payload.include_occupancy);
        const slicePayload = inspectScoreSlice({
          target,
          fromMeasure,
          toMeasure,
          trackId,
          cursor,
          pageLimit,
          includeSourceRefs,
          includeOccupancy,
          allowSourceRead:
            Boolean(cmd.allow_source_read) &&
            activeSess.allowSourceRead &&
            allowSourceReadRef.current &&
            cmd.auth_epoch === collabAuthEpochRef.current,
          workingScore: activeViewRef.current === "source" ? null : targetRevisionRef.current?.score ?? null,
          workingRevision:
            activeViewRef.current === "source" || !targetRevisionRef.current
              ? null
              : collabBindingRef.current.token,
          sourceScore: sourceScoreRef.current,
          sourceRevision: `src_${ownershipRef.current.contextEpoch}_${ownershipRef.current.importSeq}`,
        });
        return {
          resultPayload: slicePayload as { ok: boolean; data?: Record<string, unknown>; error?: Record<string, unknown> },
          sessionTerminated: false,
        };
      }

      if (cmd.kind === "validate") {
        if (activeViewRef.current === "source" || !targetRevisionRef.current) {
          return failResult("NO_EDITABLE_SCORE", "当前视图不可编辑，无目标谱可校验。");
        }
        const expectedRevision = String(cmd.payload.expected_revision ?? "");
        const includeMusicality = cmd.payload.include_musicality !== false;
        const capturedToken = collabBindingRef.current.token;
        if (expectedRevision !== capturedToken) {
          return failResult("REVISION_CONFLICT", "协作版本已过期，请重新读取后再校验。", {
            revision: capturedToken,
          });
        }
        const rev = targetRevisionRef.current;
        const capturedEpoch = ownershipRef.current.contextEpoch;
        const capturedAuthEpoch = collabAuthEpochRef.current;
        try {
          const val = await validateRevision(rev.revisionId, rev.score, includeMusicality);
          if (
            collabSessionRef.current?.windowToken !== sessionToken ||
            collabAuthEpochRef.current !== capturedAuthEpoch ||
            ownershipRef.current.contextEpoch !== capturedEpoch ||
            collabBindingRef.current.token !== capturedToken ||
            targetRevisionRef.current?.revisionId !== rev.revisionId
          ) {
            return failResult(
              "REVISION_CONFLICT",
              "校验期间谱面或授权状态已变更，旧校验结果未覆盖当前工程。",
              { revision: collabBindingRef.current.token }
            );
          }
          setEditorSession((curr) => {
            if (!curr.present || !isCurrentRevision(curr.present, val.revision_id)) {
              return curr;
            }
            const updated = applyValidationResponse(curr.present, val);
            const nextSession: EditorSession = { ...curr, present: updated };
            editorSessionRef.current = nextSession;
            targetRevisionRef.current = updated;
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
            return nextSession;
          });
          return okResult({
            revision: capturedToken,
            physical_revision_id: val.revision_id,
            passed: val.passed,
            issue_count: val.issues.length,
            issues: val.issues,
            ...(val.musicality ? { musicality: val.musicality } : {}),
          });
        } catch (err) {
          const msg = err instanceof ApiError ? err.message : String(err);
          const code = err instanceof ApiError ? err.code : "VALIDATE_FAILED";
          return failResult(code, msg, { revision: collabBindingRef.current.token });
        }
      }

      if (cmd.kind === "apply_batch") {
        const isDryRun = Boolean(cmd.payload.dry_run);
        const operations = (Array.isArray(cmd.payload.operations) ? cmd.payload.operations : []) as
          Array<AgentEditOp | (PhraseRequest & {op: "propose_phrase"})>;
        const isPhraseProposalOnly =
          operations.length === 1 && operations[0]?.op === "propose_phrase";

        const isEditorBusyNow = () => {
          const isAuditionActive = playingRef.current || (playerRef.current?.isPlayingOrPending() ?? false);
          return (
            (!isDryRun && !isPhraseProposalOnly && isAuditionActive) ||
            anyModalOpenRef.current ||
            controlsBusyRef.current ||
            activeBusyGesturesRef.current.size > 0
          );
        };

        if (!isDryRun && (collabPausedRef.current || collabSessionRef.current?.status === "paused")) {
          return failResult("COLLAB_PAUSED", "用户已暂停 AI 协作，需点击「恢复写入」后再读取新版本。", {
            revision: collabBindingRef.current.token,
          });
        }
        if (cmd.auth_epoch !== collabAuthEpochRef.current) {
          return failResult("AUTH_EPOCH_MISMATCH", "授权代次已轮换（如暂停/撤销），命令已作废。", {
            revision: collabBindingRef.current.token,
          });
        }
        if (isEditorBusyNow()) {
          return failResult(
            "EDITOR_BUSY",
            "用户正在试听、拖动交互或处理弹窗，本次 AI 编辑未提交（用户操作优先）。",
            { revision: collabBindingRef.current.token }
          );
        }
        if ((activeViewRef.current as string) === "source" || !targetRevisionRef.current) {
          return failResult("NO_EDITABLE_SCORE", "当前视图不可编辑，未执行写谱。");
        }

        const expectedRevision = String(cmd.payload.expected_revision ?? "");
        const reason = String(cmd.payload.reason ?? "").trim();
        const requestId = String(cmd.payload.request_id ?? "");

        if (collabBindingRef.current.token !== expectedRevision) {
          return failResult(
            "REVISION_CONFLICT",
            "协作版本已变化，请先重新读取上下文后再提交。",
            { revision: collabBindingRef.current.token }
          );
        }

        if (isDryRun) {
          if (operations.some((op) => op?.op === "propose_phrase")) {
            return failResult("INVALID_OPERATION", "propose_phrase 本身即为无副作用候选提案，无需使用 dry_run。");
          }
          const preview = previewAgentOperationsDryRun(
            targetRevisionRef.current.score,
            operations as AgentEditOp[],
            profileRef.current,
            activeTrackIdRef.current
          );
          if (!preview.ok) {
            return failResult(preview.code, preview.message, {
              op_index: preview.op_index,
              revision: collabBindingRef.current.token,
            });
          }
          return okResult({
            dry_run: true,
            status: preview.status,
            revision: expectedRevision,
            added_count: preview.stats.addedCount,
            updated_count: preview.stats.updatedCount,
            deleted_count: preview.stats.deletedCount,
            assigned_track_count: preview.stats.assignedTrackCount,
            appended_measures_count: preview.stats.appendedMeasuresCount,
            affected_measures: preview.stats.affectedMeasures,
            before_hint_count: preview.before_hint_count,
            after_hint_count: preview.after_hint_count,
            added_hints: preview.added_hints,
            resolved_hints: preview.resolved_hints,
            remaining_hints: preview.remaining_hints,
            remaining_hints_truncated: preview.remaining_hints_truncated,
          });
        }

        // Belt-and-suspenders idempotency check: never re-execute an already committed requestId in this session.
        if (requestId) {
          const priorReceipt = appliedAgentRequestsRef.current.get(requestId);
          if (priorReceipt) {
            return {
              resultPayload: priorReceipt as { ok: boolean; data?: Record<string, unknown>; error?: Record<string, unknown> },
              sessionTerminated: false,
            };
          }
        }

        // Ask backend broker to confirm command validity & mint a short-lived non-extending write lease.
        const authStartMs = performance.now();
        let authHttp = 0;
        let authBody: Record<string, unknown>;
        try {
          const authResp = await postAgentWindowAuthorize(
            sessionToken,
            {
              command_id: cmd.command_id,
              auth_epoch: cmd.auth_epoch,
              expected_revision: expectedRevision,
            },
            signal
          );
          authHttp = authResp.httpStatus;
          authBody = authResp.body;
        } catch (err) {
          if (err instanceof DOMException && err.name === "AbortError") {
            return failResult("SESSION_CLOSED", "等待写入授权期间协作窗口已断开或切换。", undefined, true);
          }
          return failResult("SESSION_CLOSED", `向工作台服务申请写入授权失败: ${String(err)}`);
        }

        if (authHttp === 401) {
          const errObj = (authBody.error ?? {}) as Record<string, unknown>;
          return failResult(
            String(errObj.code ?? "SESSION_CLOSED"),
            String(errObj.message ?? "协作会话已关闭或失效，拒绝改谱。"),
            undefined,
            true
          );
        }
        const authData =
          authBody.ok === true && typeof authBody.data === "object" && authBody.data
            ? (authBody.data as Record<string, unknown>)
            : null;
        if (!authData || authData.authorized !== true) {
          const errObj = (authBody.error ?? {}) as Record<string, unknown>;
          return failResult(
            String(errObj.code ?? "COMMAND_EXPIRED"),
            String(errObj.message ?? "后端拒绝授予写入授权，未修改当前谱面。"),
            { revision: collabBindingRef.current.token }
          );
        }

        const leaseToken = typeof authData.lease_token === "string" ? authData.lease_token : "";
        const grantTtlMs = Number(authData.grant_ttl_ms ?? 0);
        const serverAuthEpoch = Number(authData.auth_epoch ?? -1);
        const elapsedSinceAuthStartMs = performance.now() - authStartMs;
        if (
          !leaseToken ||
          !Number.isFinite(grantTtlMs) ||
          grantTtlMs < 250 ||
          elapsedSinceAuthStartMs > grantTtlMs - 150
        ) {
          return failResult(
            "COMMAND_EXPIRED",
            "短时写入授权已超出有效时限，未修改当前谱面。",
            { revision: collabBindingRef.current.token }
          );
        }

        // Synchronous pre-commit guard immediately before agentBatchHandlerRef.current (ZERO awaits between check and commit).
        const latestSess = collabSessionRef.current;
        if (!latestSess || latestSess.windowToken !== sessionToken) {
          return failResult("SESSION_CLOSED", "等待写入授权期间协作会话已断开或切版。", undefined, true);
        }
        if (collabPausedRef.current || latestSess.status === "paused") {
          return failResult("COLLAB_PAUSED", "用户已暂停 AI 协作，拒绝改谱。", {
            revision: collabBindingRef.current.token,
          });
        }
        if (cmd.auth_epoch !== collabAuthEpochRef.current || serverAuthEpoch !== collabAuthEpochRef.current) {
          return failResult("AUTH_EPOCH_MISMATCH", "授权代次在最终提交前已变化，命令已作废。", {
            revision: collabBindingRef.current.token,
          });
        }
        if (isEditorBusyNow()) {
          return failResult(
            "EDITOR_BUSY",
            "用户正在试听、拖动交互或处理弹窗，本次 AI 编辑未提交（用户操作优先）。",
            { revision: collabBindingRef.current.token }
          );
        }
        if ((activeViewRef.current as string) === "source" || !targetRevisionRef.current) {
          return failResult("NO_EDITABLE_SCORE", "当前视图不可编辑，未执行写谱。");
        }
        if (collabBindingRef.current.token !== expectedRevision) {
          return failResult(
            "REVISION_CONFLICT",
            "等待写入授权期间谱面修订已发生变化，已拒绝提交。",
            { revision: collabBindingRef.current.token }
          );
        }

        const proposal = operations.find(op => op?.op === "propose_phrase");
        if (proposal?.op === "propose_phrase") {
          if (operations.length !== 1) return failResult("INVALID_OPERATION", "乐句候选须单独提交。");
          try {
            const { entry, candidate } = proposePhraseRef.current(proposal);
            const first = candidate.changes[0];
            const firstMidi = first ? (first.toMidi ?? first.fromMidi) : null;
            const activity: AgentActivityEntry = {
              id: cmd.command_id, requestId, reason, status: "proposed",
              timestamp: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
              summaryText: `待试听「${entry.name}」：${entry.summary}`,
              affectedMeasures: [...new Set(candidate.changes.map(change => change.measure))],
              focusOnsetQ: first?.onsetQ ?? null, focusMidi: firstMidi, focusNoteId: first?.noteId ?? null,
            };
            setAgentActivityFeed(prev => [activity, ...prev].slice(0, 20));
            if (first && followAgentEditsRef.current && !playingRef.current && !controlsBusyRef.current &&
                !anyModalOpenRef.current && activeBusyGesturesRef.current.size === 0) {
              setAgentFocusRequest({
                q: fractionToNumber(parseFraction(first.onsetQ)), midi: firstMidi,
                noteIds: candidate.changedIds, deletedMarkers: [], onlyIfOffscreen: true, seq: ++agentFocusSeqRef.current,
              });
            }
            const out = okResult({
              status: "proposed", request_id: requestId, revision: expectedRevision,
              candidate_id: entry.id, name: entry.name, summary: candidate.summary,
              changed_note_count: candidate.changedIds.length,
              changed_note_ids: candidate.changedIds.slice(0, 32),
              awaiting_user_adoption: true,
            }, leaseToken);
            appliedAgentRequestsRef.current.set(requestId, out.resultPayload);
            if (appliedAgentRequestsRef.current.size > 128) {
              const oldest = appliedAgentRequestsRef.current.keys().next().value;
              if (oldest !== undefined) appliedAgentRequestsRef.current.delete(oldest);
            }
            return out;
          } catch (err) {
            return failResult("INVALID_OPERATION", err instanceof Error ? err.message : String(err));
          }
        }
        const commitRes = agentBatchHandlerRef.current(expectedRevision, operations as AgentEditOp[]);

        const nowLabel = new Date().toLocaleTimeString("zh-CN", {
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          hour12: false,
        });

        if (commitRes.ok && commitRes.status === "applied") {
          const summaryText = formatAgentBatchSummary(reason, commitRes.stats);
          const entry: AgentActivityEntry = {
            id: `${cmd.command_id}_${Date.now()}`,
            requestId,
            timestamp: nowLabel,
            reason,
            status: "applied",
            summaryText,
            affectedMeasures: commitRes.stats.affectedMeasures,
            focusOnsetQ: commitRes.stats.focusOnsetQ,
            focusMidi: commitRes.stats.focusMidi,
            focusNoteId: commitRes.stats.focusNoteId,
          };
          setAgentActivityFeed((prev) => [entry, ...prev].slice(0, 20));
          const updatedScore = commitRes.nextSession.present?.score;
          const receiptHints = buildAgentApplyReceiptLiveHints(
            updatedScore,
            profileRef.current,
            commitRes.nextBinding.token
          );

          // W9 §4: Auto-follow newly applied batch offscreen without altering playhead or selection.
            if (entry.focusOnsetQ !== null) {
            try {
              const focusNum = fractionToNumber(parseFraction(entry.focusOnsetQ));
              const editedIds = [
                ...commitRes.createdNoteIds,
                ...commitRes.stats.updatedNoteIds,
                ...commitRes.stats.reassignedNoteIds,
              ];
              setAgentFocusRequest({
                q: focusNum,
                midi: entry.focusMidi ?? null,
                noteIds: editedIds,
                deletedMarkers: [...lastDeletedMarkersRef.current],
                onlyIfOffscreen: true,
                  scroll: followAgentEditsRef.current && !playingRef.current && !anyModalOpenRef.current &&
                    !controlsBusyRef.current && activeBusyGesturesRef.current.size === 0,
                seq: ++agentFocusSeqRef.current,
              });
            } catch {
              // Skip focus trigger on malformed onset
            }
          }
          lastDeletedMarkersRef.current = [];

          const out = okResult(
            {
              status: "applied",
              request_id: requestId,
              reason,
              revision: commitRes.nextBinding.token,
              physical_revision_id: commitRes.nextSession.present?.revisionId ?? null,
              created_note_ids: commitRes.createdNoteIds,
              stats: commitRes.stats,
              ...receiptHints,
              summary_text: summaryText,
            },
            leaseToken
          );
          if (requestId) {
            appliedAgentRequestsRef.current.set(requestId, out.resultPayload);
            while (appliedAgentRequestsRef.current.size > 128) {
              const oldest = appliedAgentRequestsRef.current.keys().next().value;
              if (oldest === undefined) break;
              appliedAgentRequestsRef.current.delete(oldest);
            }
          }
          return out;
        }

        if (commitRes.ok && commitRes.status === "no_change") {
          const summaryText = reason ? `AI · 无实际谱面变动（${reason}）` : "AI · 无实际谱面变动";
          setAgentActivityFeed((prev) =>
            [
              {
                id: `${cmd.command_id}_${Date.now()}`,
                requestId,
                timestamp: nowLabel,
                reason,
                status: "no_change" as const,
                summaryText,
                affectedMeasures: [],
                focusOnsetQ: null,
                focusMidi: null,
                focusNoteId: null,
              },
              ...prev,
            ].slice(0, 20)
          );
          const out = okResult(
            {
              status: "no_change",
              code: "NO_CHANGE",
              request_id: requestId,
              reason,
              revision: collabBindingRef.current.token,
              physical_revision_id: targetRevisionRef.current?.revisionId ?? null,
              created_note_ids: [],
              stats: commitRes.stats,
            },
            leaseToken
          );
          if (requestId) {
            appliedAgentRequestsRef.current.set(requestId, out.resultPayload);
          }
          return out;
        }

        return failResult(commitRes.code, commitRes.message, {
          op_index: commitRes.op_index,
          revision: collabBindingRef.current.token,
        });
      }

      return failResult("UNKNOWN_TOOL", `不支持的命令类型 '${String(cmd.kind)}'。`);
    },
    []
  );

  // Close loopback AI session synchronously on tab close or reload so old tokens never persist
  useEffect(() => {
    const handleTeardown = () => {
      const curr = collabSessionRef.current;
      if (!curr) return;
      collabSessionRef.current = null;
      sendBeaconCloseAgentWindow(curr.windowToken, "窗口关闭或刷新，原 AI 协作会话已失效。", "WINDOW_CLOSED");
    };
    window.addEventListener("beforeunload", handleTeardown);
    window.addEventListener("pagehide", handleTeardown);
    return () => {
      window.removeEventListener("beforeunload", handleTeardown);
      window.removeEventListener("pagehide", handleTeardown);
    };
  }, []);

  // Immediately probe/recover session when browser tab returns to visibility/focus after possible sleep
  useEffect(() => {
    const triggerVisibilityRecovery = () => {
      if (document.visibilityState === "hidden") return;
      const curr = collabSessionRef.current;
      if (!curr) return;
      const elapsed = Date.now() - lastBridgeContactWallMsRef.current;
      if (elapsed >= 5000 || curr.recovering) {
        void attemptRecoverCollabSession("VISIBILITY_RESUMED");
      }
    };
    const handleOnline = () => {
      if (collabSessionRef.current) {
        void attemptRecoverCollabSession("NETWORK_RECONNECTED");
      }
    };
    document.addEventListener("visibilitychange", triggerVisibilityRecovery);
    window.addEventListener("focus", triggerVisibilityRecovery);
    window.addEventListener("online", handleOnline);
    return () => {
      document.removeEventListener("visibilitychange", triggerVisibilityRecovery);
      window.removeEventListener("focus", triggerVisibilityRecovery);
      window.removeEventListener("online", handleOnline);
    };
  }, [attemptRecoverCollabSession]);

  // Long-poll loop active ONLY while user has opened pairing or an active collaboration session
  const activeCollabWindowToken = collabSession?.windowToken ?? null;
  useEffect(() => {
    if (!activeCollabWindowToken) return;
    let disposed = false;
    const ac = new AbortController();
    activePollAbortRef.current = ac;

    const handleTerminalBridgeFailure = async (rawErr: Record<string, unknown>) => {
      const curr = collabSessionRef.current;
      if (!curr || curr.windowToken !== activeCollabWindowToken) return;
      let errCode = String(rawErr.reason_code ?? rawErr.code ?? "SESSION_CLOSED");
      let errMsg = String(rawErr.message ?? "协作会话已关闭或失效，请重新开启配对。");
      const remoteBoot = typeof rawErr.server_boot_id === "string" ? rawErr.server_boot_id : null;
      if (remoteBoot && curr.serverBootId && remoteBoot !== curr.serverBootId) {
        errCode = "PROCESS_RESTARTED";
        errMsg = "工作台后台进程已重启，原 AI 会话凭据已失效；请重新开启配对。";
      } else if (errCode === "SESSION_CLOSED" || errCode === "UNAUTHORIZED") {
        const diagRes = await fetchAgentDiagnostics().catch(() => null);
        const diagData =
          diagRes?.body?.data && typeof diagRes.body.data === "object"
            ? (diagRes.body.data as Record<string, unknown>)
            : null;
        const diagBoot = diagData && typeof diagData.server_boot_id === "string" ? diagData.server_boot_id : null;
        if (diagBoot && curr.serverBootId && diagBoot !== curr.serverBootId) {
          errCode = "PROCESS_RESTARTED";
          errMsg = "工作台后台进程已重启，原 AI 会话已失效；请重新开启配对。";
        }
      }
      if (disposed || collabSessionRef.current?.windowToken !== activeCollabWindowToken) return;
      appliedAgentRequestsRef.current.clear();
      collabSessionRef.current = null;
      collabPausedRef.current = false;
      collabUserPausedRef.current = false;
      setCollabSession(null);
      setAgentFocusRequest(null);
      setLastCollabDisconnect(
        classifyAgentDisconnect(errCode, errMsg, {
          slotKey: curr.authorizedSlotKey,
          slotLabel: curr.authorizedSlotLabel ?? curr.slotLabel,
          recoverable: false,
        })
      );
      appendCollabDiag(errCode, `${curr.status} -> closed`, errMsg);
      disposed = true;
      ac.abort();
    };

    const syncSessionPresence = (data: Record<string, unknown>) => {
      const backendConnected = typeof data.connected === "boolean" ? data.connected : undefined;
      const backendPaused = typeof data.paused === "boolean" ? data.paused : undefined;
      const bootId = typeof data.server_boot_id === "string" ? data.server_boot_id : null;
      const incomingEpoch =
        typeof data.auth_epoch === "number" && Number.isFinite(data.auth_epoch)
          ? Math.trunc(data.auth_epoch)
          : null;
      setCollabSession((prev) => {
        if (!prev || prev.windowToken !== activeCollabWindowToken) return prev;
        if (prev.recovering) return prev;
        if (incomingEpoch !== null && incomingEpoch < collabAuthEpochRef.current) {
          return prev;
        }
        const effectiveConnected = backendConnected ?? prev.status !== "pairing";
        const effectivePaused = backendPaused ?? (prev.status === "paused" || collabUserPausedRef.current);
        if (collabUserPausedRef.current && !effectivePaused) {
          return prev;
        }
        const targetStatus: AgentWindowSessionInfo["status"] = effectivePaused
          ? "paused"
          : effectiveConnected
            ? "connected"
            : "pairing";
        if (
          prev.status === targetStatus &&
          (!effectiveConnected || prev.pairCode === null) &&
          (!bootId || prev.serverBootId === bootId)
        ) {
          return prev;
        }
        const nextInfo: AgentWindowSessionInfo = {
          ...prev,
          status: targetStatus,
          pairCode: effectiveConnected ? null : prev.pairCode,
          pairExpiresAtMs: effectiveConnected ? null : prev.pairExpiresAtMs,
          ...(bootId ? { serverBootId: bootId } : {}),
          statusNote:
            prev.status === "pairing" && effectiveConnected
              ? "外部本机 agent 已配对并连接当前授权版本。"
              : prev.statusNote,
        };
        collabSessionRef.current = nextInfo;
        if (prev.status === "pairing" && effectiveConnected) {
          appendCollabDiag("AGENT_PAIRED", "pairing -> connected", "外部 AI 客户端已完成配对连接。");
        }
        return nextInfo;
      });
    };

    // Periodic heartbeat keeps session alive even while a poll or result POST is slow, without delaying poll expiry.
    const heartbeatTimer = window.setInterval(() => {
      if (disposed) return;
      const currentSession = collabSessionRef.current;
      if (!currentSession || currentSession.windowToken !== activeCollabWindowToken) return;
      if (currentSession.recovering) return;
      const grp = arrangementGroupsRef.current.find((g) => g.groupId === activeGroupIdRef.current) ?? null;
      const slotLabel = currentSession.sourceViewHold
        ? `${currentSession.authorizedSlotLabel ?? currentSession.slotLabel}`
        : formatSlotDisplayLabel(activeViewRef.current, grp);
      void postAgentWindowHeartbeat(activeCollabWindowToken, {
        slot_label: slotLabel,
        editable: collabBindingRef.current.editable,
        collab_revision: collabBindingRef.current.token,
      })
        .then(({ httpStatus, body }) => {
          if (disposed) return;
          if (httpStatus === 409) {
            const errObj = (body.error ?? {}) as Record<string, unknown>;
            if (errObj.code === "SESSION_RECOVERY_REQUIRED" || errObj.recoverable === true) {
              void attemptRecoverCollabSession("HEARTBEAT_GAP_DETECTED");
              return;
            }
          }
          if (httpStatus === 401 || body.ok === false) {
            const errObj = (body.error ?? {}) as Record<string, unknown>;
            const code = String(errObj.code ?? "");
            if (code === "UNAUTHORIZED" || code === "SESSION_CLOSED" || httpStatus === 401) {
              void handleTerminalBridgeFailure(errObj);
            }
            return;
          }
          lastBridgeContactWallMsRef.current = Date.now();
          const data = (body.data ?? {}) as Record<string, unknown>;
          syncSessionPresence(data);
        })
        .catch(() => {
          if (disposed) return;
          appendCollabDiag("TRANSIENT_COMM_DROP", "active -> transient_error", "心跳请求暂时失败，等待重连或恢复。");
        });
    }, 4000);

    const loop = async () => {
      while (!disposed) {
        const currentSession = collabSessionRef.current;
        if (!currentSession || currentSession.windowToken !== activeCollabWindowToken) {
          break;
        }
        try {
          const pollStartedAtMs = performance.now();
          const { httpStatus, body } = await pollAgentWindowCommand(
            activeCollabWindowToken,
            ac.signal,
            8000
          );
          if (disposed) break;
          if (httpStatus === 409) {
            const errObj = (body.error ?? {}) as Record<string, unknown>;
            if (errObj.code === "SESSION_RECOVERY_REQUIRED" || errObj.recoverable === true) {
              const recovered = await attemptRecoverCollabSession("POLL_RECOVERY_REQUIRED");
              if (!recovered || disposed) break;
              continue;
            }
          }
          if (httpStatus === 401 || body.ok === false) {
            const errObj = (body.error ?? {}) as Record<string, unknown>;
            const code = String(errObj.code ?? "SESSION_CLOSED");
            if (httpStatus === 401 || code === "UNAUTHORIZED" || code === "SESSION_CLOSED") {
              await handleTerminalBridgeFailure(errObj);
              break;
            }
            await new Promise((r) => window.setTimeout(r, 400));
            continue;
          }

          lastBridgeContactWallMsRef.current = Date.now();
          const data = (body.data ?? {}) as Record<string, unknown>;
          syncSessionPresence(data);

          const cmds = Array.isArray(data.commands) ? (data.commands as PolledAgentCommand[]) : [];
          for (const cmd of cmds) {
            if (disposed) break;
            const outcome = await executePolledAgentCommand(
              activeCollabWindowToken,
              cmd,
              pollStartedAtMs,
              ac.signal
            );
            if (disposed) break;
            const resSubmit = await postAgentWindowResult(
              activeCollabWindowToken,
              cmd.command_id,
              outcome.resultPayload,
              outcome.commitLeaseToken
            ).catch(() => null);
            if (resSubmit && resSubmit.httpStatus === 409) {
              const errCode = String(((resSubmit.body.error ?? {}) as Record<string, unknown>).code ?? "");
              if (errCode === "SESSION_RECOVERY_REQUIRED") {
                const recovered = await attemptRecoverCollabSession("RESULT_POST_RECOVERY");
                if (recovered && !disposed) {
                  await postAgentWindowResult(
                    activeCollabWindowToken,
                    cmd.command_id,
                    outcome.resultPayload,
                    outcome.commitLeaseToken
                  ).catch(() => {});
                }
              }
            }
            if (outcome.sessionTerminated) {
              appliedAgentRequestsRef.current.clear();
              collabSessionRef.current = null;
              setCollabSession(null);
              disposed = true;
              break;
            }
          }
        } catch (err) {
          if (disposed || (err instanceof DOMException && err.name === "AbortError")) {
            break;
          }
          await new Promise((r) => window.setTimeout(r, 600));
        }
      }
    };

    void loop();
    return () => {
      disposed = true;
      window.clearInterval(heartbeatTimer);
      if (activePollAbortRef.current === ac) {
        activePollAbortRef.current = null;
      }
      ac.abort();
    };
  }, [activeCollabWindowToken, appendCollabDiag, attemptRecoverCollabSession, collabPollEpoch, executePolledAgentCommand]);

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

  const currentMeasureLabel = useMemo(() => {
    if (!displayedScore || displayedScore.measures.length === 0) return "1";
    for (let i = displayedScore.measures.length - 1; i >= 0; i -= 1) {
      const m = displayedScore.measures[i];
      const start = fractionToNumber(parseFraction(m.start_q));
      if (playheadQ + 1e-6 >= start) {
        return m.measure;
      }
    }
    return displayedScore.measures[0].measure;
  }, [displayedScore, playheadQ]);

  return (
    <div className="workbench-shell">
      <ProjectLibrary open={libraryOpen} activeId={projectId} onClose={() => {
        setLibraryOpen(false);
        requestAnimationFrame(() => libraryButtonRef.current?.focus());
      }} onOpen={openLibraryProject} onNew={newLibraryProject} beforeMutateActive={flushActiveToLibrary}
        onRenameActive={title => { setProjectTitle(title); updateHasUnsavedChanges(true); }} />
      <dialog ref={versionsDialogRef} className="project-library-dialog" aria-label="工程命名版本"
        data-testid="project-versions-dialog" onCancel={event => { event.preventDefault(); closeVersions(); }}>
        {versionsOpen && (() => {
          const project = buildCurrentProjectSnapshot();
          return project && <>
            <header><h2>{project.title}</h2>
              <button type="button" className="btn btn-small" onClick={closeVersions} disabled={versionWriting}
                data-testid="project-versions-close">{versionWriting ? "正在保存…" : "关闭"}</button></header>
            <ProjectVersions project={project} onChange={next => commitProjectVersion(next, false)}
              onRestore={next => commitProjectVersion(next, true)} onAudition={auditionVersion} />
            <p aria-live="polite">{versionAudioLabel}</p>
            <audio ref={versionAudioRef} controls hidden={!versionAudioLabel} data-testid="project-version-audio" />
          </>;
        })()}
      </dialog>
      <header className="topbar" data-testid="workbench-topbar" inert={isDrawerModalOpen}>
        <div className="topbar-row file-bar" data-testid="file-bar">
          <div className="file-bar-left">
            <div className="brand-title">
              <span className="brand-mark" aria-hidden="true">
                <svg viewBox="0 0 18 18" width="14" height="14" fill="currentColor">
                  <rect x="2" y="7" width="2" height="7" rx="1" />
                  <rect x="6" y="4" width="2" height="10" rx="1" />
                  <rect x="10" y="6" width="2" height="8" rx="1" />
                  <rect x="14" y="3" width="2" height="11" rx="1" />
                </svg>
              </span>
              <span>八音盒工作台</span>
            </div>

            {(targetRevision || sourceFilename) && (
              <div className="project-badge-group">
                <span className="file-pill" data-testid="project-title-pill" title={projectTitle}>
                  {projectTitle}
                  {hasUnsavedChanges ? " *" : ""}
                </span>
                <span className="file-pill" data-testid="library-save-state" title="本地项目库（浏览器/桌面内置存储）自动保存，与导出工程文件是两件事">
                  {autosaveError ? "自动保存待重试" : autosavePending ? "自动保存中…" : "已自动保存"}
                </span>
                {hasUnsavedChanges && (
                  <span className="dirty-tag" aria-label="有改动尚未导出为工程文件">
                    未导出文件
                  </span>
                )}
              </div>
            )}
          </div>

          <div className="file-bar-status">
            {editorNotice && (
              <div
                className="inline-notice-pill"
                data-testid="editor-notice"
                role="status"
                title={editorNotice}
              >
                {editorNotice}
              </div>
            )}
          </div>

          <div className="file-bar-actions">
            <button
              type="button"
              className="btn btn-compact"
              data-testid="theme-toggle-btn"
              aria-pressed={theme === "dark"}
              title={theme === "dark" ? "切换为象牙浅色" : "切换为暗夜深色"}
              onClick={() => setTheme((t) => (t === "light" ? "dark" : "light"))}
            >
              {theme === "dark" ? "浅色" : "深色"}
            </button>
            <button
              type="button"
              className="btn btn-compact"
              data-testid="new-score-btn"
              onClick={handleRequestNewScore}
            >
              新建
            </button>
            <button type="button" className="btn btn-compact" ref={libraryButtonRef} data-testid="project-library-open"
              aria-haspopup="dialog" onClick={() => { playerRef.current?.pause(); setLibraryOpen(true); }}>项目库</button>
            <button type="button" className="btn btn-compact" ref={versionsButtonRef} data-testid="project-versions-open"
              disabled={!displayedScore} aria-haspopup="dialog" onClick={() => {
                playerRef.current?.pause();
                setVersionsOpen(true);
                versionsDialogRef.current?.showModal();
              }}>版本</button>

            {/* Hidden native file inputs stay mounted for programmatic & E2E triggering */}
            <input
              ref={scoreFileInputRef}
              type="file"
              accept=".mid,.midi,.musicxml,.xml,.mxl"
              data-testid="score-file-input"
              onChange={(e) => void handleUploadWithMode(e, "auto_piano")}
              className="sr-only"
              tabIndex={-1}
            />
            <input
              ref={boxDraftInputRef}
              type="file"
              accept=".mid,.midi,.musicxml,.xml,.mxl"
              data-testid="open-box-draft-input"
              onChange={(e) => void handleUploadWithMode(e, "box_draft")}
              className="sr-only"
              tabIndex={-1}
            />
            <input
              ref={projectFileInputRef}
              type="file"
              accept=".json,.musicbox.json"
              data-testid="open-project-input"
              onChange={(e) => void handleOpenProjectFile(e)}
              className="sr-only"
              tabIndex={-1}
            />

            <div className="menu-anchor" ref={importMenuWrapRef}>
              <button
                ref={importButtonRef}
                type="button"
                className="btn btn-compact"
                data-testid="import-menu-btn"
                aria-haspopup="menu"
                aria-expanded={importMenuOpen}
                onClick={() => {
                  setExportMenuOpen(false);
                  setImportMenuOpen((v) => !v);
                }}
              >
                导入 ▾
              </button>
              {importMenuOpen && (
                <div className="popover-menu" role="menu" data-testid="import-menu-popover">
                  <button
                    type="button"
                    role="menuitem"
                    className="menu-item-btn"
                    data-testid="menu-import-piano-btn"
                    onClick={() => {
                      setImportMenuOpen(false);
                      scoreFileInputRef.current?.click();
                    }}
                  >
                    <strong>导入钢琴谱</strong>
                    <span className="menu-item-desc">作为只读源谱导入，选主旋律自动改编 (MIDI / MusicXML / MXL)</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="menu-item-btn"
                    data-testid="menu-open-box-draft-btn"
                    onClick={() => {
                      setImportMenuOpen(false);
                      boxDraftInputRef.current?.click();
                    }}
                  >
                    <strong>打开盒谱</strong>
                    <span className="menu-item-desc">打开已有八音盒 MIDI / MusicXML / MXL 直接编辑</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="menu-item-btn"
                    data-testid="menu-open-project-btn"
                    onClick={() => {
                      setImportMenuOpen(false);
                      projectFileInputRef.current?.click();
                    }}
                  >
                    <strong>打开工程</strong>
                    <span className="menu-item-desc">载入 .musicbox.json 工程存档与历史改稿</span>
                  </button>
                </div>
              )}
            </div>

            <button
              type="button"
              className="btn btn-compact"
              data-testid="save-project-btn"
              disabled={!displayedScore}
              title="保存工程 (.musicbox.json)"
              onClick={() => void handleSaveProjectDownload()}
            >
              保存工程
            </button>

            <div className="menu-anchor" ref={exportMenuWrapRef}>
              <button
                ref={exportButtonRef}
                type="button"
                className="btn btn-compact btn-primary"
                data-testid="export-menu-btn"
                aria-haspopup="menu"
                aria-expanded={exportMenuOpen}
                disabled={!targetRevision || controlsBusy}
                onClick={() => {
                  setImportMenuOpen(false);
                  setExportMenuOpen((v) => !v);
                }}
              >
                导出 ▾
              </button>
              {exportMenuOpen && targetRevision && (
                <div className="popover-menu popover-menu--right" role="menu" data-testid="export-menu-popover">
                  <button type="button" role="menuitem" className="menu-item-btn" data-testid="export-wav-btn"
                    disabled={renderingAudio || targetRevision.score.events.length === 0}
                    onClick={() => { setExportMenuOpen(false); void handleExportAudio(); }}>
                    <strong>{renderingAudio ? `正在渲染 WAV… ${Math.round(audioExportProgress * 100)}%` : "试听 WAV"}</strong>
                    <span className="menu-item-desc">整首立体声，使用当前音色、增益、声像和静音／独听；长曲渲染需数分钟</span>
                  </button>
                  <button type="button" role="menuitem" className="menu-item-btn" data-testid="export-arrangement-midi-btn"
                    disabled={controlsBusy} onClick={() => { setExportMenuOpen(false); void handleExportFormat("arrangement_midi"); }}>
                    <strong>编曲 MIDI（保留分轨）</strong>
                    <span className="menu-item-desc">保留轨名和音符归属，可在其他音乐软件继续编辑</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="menu-item-btn"
                    data-testid="export-midi-btn"
                    disabled={controlsBusy}
                    onClick={() => {
                      setExportMenuOpen(false);
                      void handleExportFormat("midi");
                    }}
                  >
                    <strong>机芯 MIDI (.mid)</strong>
                    <span className="menu-item-desc">导出 Program 10 八音盒标准 MIDI 并独立回读校验</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="menu-item-btn"
                    data-testid="export-musicxml-btn"
                    disabled={controlsBusy}
                    onClick={() => {
                      setExportMenuOpen(false);
                      void handleExportFormat("musicxml");
                    }}
                  >
                    <strong>机芯 MusicXML (.musicxml)</strong>
                    <span className="menu-item-desc">导出压缩/记谱规范 MusicXML 并独立回读校验</span>
                  </button>
                  <div className="menu-popover-note">
                    乐谱格式包含全部音轨并校验机芯规则。试听 WAV 使用当前混音。
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        <div className="topbar-row transport-bar" data-testid="transport-bar">
          <div className="transport-left">
            <div className="transport-buttons">
              <button
                type="button"
                className={`btn btn-compact btn-transport ${playing ? "btn-primary" : ""}`}
                data-testid="play-pause-btn"
                disabled={!displayedScore}
                onClick={() => void handlePlayPause()}
              >
                <svg viewBox="0 0 12 12" width="10" height="10" fill="currentColor" aria-hidden="true">
                  {playing ? (
                    <>
                      <rect x="2" y="2" width="3" height="8" rx="0.5" />
                      <rect x="7" y="2" width="3" height="8" rx="0.5" />
                    </>
                  ) : (
                    <polygon points="2,1 11,6 2,11" />
                  )}
                </svg>
                <span>{playing ? "暂停" : "播放"}</span>
              </button>
              <button
                type="button"
                className="btn btn-compact btn-transport"
                data-testid="stop-btn"
                disabled={!displayedScore}
                onClick={handleStop}
              >
                <svg viewBox="0 0 12 12" width="10" height="10" fill="currentColor" aria-hidden="true">
                  <rect x="2" y="2" width="8" height="8" rx="1" />
                </svg>
                <span>停止</span>
              </button>
            </div>

            <div className="transport-clock-cluster">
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
                onPointerDown={() => { seekingWithPointerRef.current = true; }}
                onPointerUp={() => { seekingWithPointerRef.current = false; saveEditorPosition(); }}
                onPointerCancel={() => { seekingWithPointerRef.current = false; saveEditorPosition(); }}
                onBlur={() => { if (seekingWithPointerRef.current) {
                  seekingWithPointerRef.current = false;
                  saveEditorPosition();
                } }}
                onChange={(e) => handleSeek(Number(e.target.value), seekingWithPointerRef.current)}
              />
              <span className="clock-readout" data-testid="playhead-readout">
                {playheadQ.toFixed(2)}q · {formatTimeSec(playheadSec)}
              </span>
              <span className="bar-readout tabular-num" data-testid="playhead-bar-readout">
                第 {currentMeasureLabel} 小节
              </span>
            </div>

            <div className="loop-controls" data-testid="loop-controls">
              <button
                type="button"
                className={`btn btn-small ${loopEnabled ? "btn-soft-active" : ""}`}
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
              <span className="loop-sep">–</span>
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

            <div className="timbre-volume-cluster">
              <label className="timbre-wrap">
                <span className="sr-only">试听音色</span>
                <select
                  value={timbre}
                  data-testid="timbre-select"
                  aria-label="试听音色"
                  onChange={(e) => void handleTimbreChange(e.target.value as AuditionTimbre)}
                >
                  {AUDITION_TIMBRES.map((spec) => (
                    <option key={spec.id} value={spec.id} title={spec.description}>
                      {spec.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="timbre-wrap" title="试听总音量 (0–100%)">
                <span className="sr-only">试听音量</span>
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
            </div>

            <div className="follow-cluster">
              <button
                type="button"
                className={`btn btn-small ${followPlayhead ? "btn-soft-active" : ""}`}
                data-testid="follow-playhead-btn"
                aria-pressed={followPlayhead}
                data-following={followPlayhead ? "true" : "false"}
                disabled={!displayedScore}
                onClick={() => setFollowPlayhead((v) => !v)}
              >
                跟随播放
              </button>
              <button
                type="button"
                className="btn btn-small"
                data-testid="jump-to-playhead-btn"
                disabled={!displayedScore}
                onClick={() => setJumpToPlayheadSeq((n) => n + 1)}
              >
                回到播放头
              </button>
            </div>
          </div>

          <div className="transport-right">
            {/* Hidden diagnostic meters preserved for Web Audio automation & concurrency guards */}
            <div
              className="audio-meter sr-only"
              data-testid="audio-meter"
              data-rms={signalStats.lastRms.toFixed(6)}
              data-peak-rms={signalStats.peakRms.toFixed(6)}
            >
              <span>
                RMS {signalStats.lastRms.toFixed(3)} (峰值 {signalStats.peakRms.toFixed(3)})
              </span>
            </div>
            <span
              className={`busy-badge busy-${busyKind} ${busyKind === "idle" ? "sr-only" : ""}`}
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
                <span className="rev-badge sr-only" data-testid="revision-badge">
                  {targetRevision.revisionId}
                </span>
                <span
                  className={`status-badge ${liveHints.length > 0 ? "status-warn" : "status-hint-ok"}`}
                  data-testid="live-hints-badge"
                  data-hint-count={liveHints.length}
                  title="编辑期客户端快速提示（非导出正式校验）"
                >
                  {liveHints.length > 0 ? `编辑提示 (${liveHints.length})` : "编辑无提醒"}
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
                        : "待校验"}
                </span>
                <button
                  type="button"
                  className="btn btn-compact"
                  data-testid="validate-btn"
                  disabled={controlsBusy}
                  onClick={() => void handleValidateCurrent()}
                >
                  校验规则
                </button>
              </>
            )}

            {isNarrowDesktop && (
              <button
                ref={rightDrawerTriggerRef}
                type="button"
                className={`btn btn-compact ${rightDrawerOpen ? "btn-primary" : ""}`}
                data-testid="toggle-right-drawer-btn"
                aria-expanded={rightDrawerOpen}
                aria-controls="workbench-right-inspector"
                onClick={() => {
                  setImportMenuOpen(false);
                  setExportMenuOpen(false);
                  setPaletteOpen(false);
                  setRightDrawerOpen((v) => !v);
                }}
              >
                属性与校验
              </button>
            )}
          </div>
        </div>
      </header>

      {(globalError || pendingInitialBpmPrompt || autosaveError) && (
        <div className="workbench-banners" inert={isDrawerModalOpen}>
          {globalError && (
            <div className="global-banner global-banner--error" role="alert" data-testid="global-error">
              {globalError}
              {importFailure?.message === globalError && isOwnedImport(ownershipRef.current, importFailure.importSeq) &&
                importFailure.issues.length > 0 &&
                <ImportDiagnostics key={importFailure.importSeq} issues={importFailure.issues} busy={isImporting} retry={(selected) => {
                  const { file, openMode, initialBpm, choices } = importFailure;
                  const seq = claimImportOwnership();
                  setGlobalError(null);
                  setPendingInitialBpmPrompt(null);
                  void executeOwnedUpload(file, openMode, seq, initialBpm, [...choices, ...selected]);
                }} />}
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
              <button type="button" className="btn btn-small" data-testid="autosave-retry-btn"
                onClick={() => { const snapshot = buildCurrentProjectSnapshot(); if (snapshot) void persistSnapshotToIdb(snapshot); }}>重试本地保存</button>
              <button
                type="button"
                className="btn btn-small btn-primary"
                data-testid="autosave-backup-btn"
                onClick={() => void handleSaveProjectDownload()}
              >
                立即备份 .musicbox.json
              </button>
            </div>
          )}
        </div>
      )}

      <div className={`workspace-grid ${isNarrowDesktop ? "workspace-grid--narrow" : ""}`}>
        <aside className="sidebar-left" aria-label="曲谱与方案" inert={isDrawerModalOpen}>
          <section className="panel-card sidebar-section" data-testid="source-status">
            <h2>曲谱与方案</h2>
            {!sourceScore && !targetRevision && (
              <p className="muted-copy">
                点击「新建」从空白开始，或点「导入 → 导入钢琴谱 / 打开盒谱 / 打开工程」开始。
              </p>
            )}

            {targetRevision && !sourceScore && (
              <div className="meta-list">
                <div className="muted-copy">手工编谱模式 · 无外部源谱</div>
                <div>
                  <strong>音符:</strong> {targetRevision.score.event_count} ·{" "}
                  <strong>总拍:</strong> {targetRevision.score.total_q}q ·{" "}
                  <strong>小节:</strong> {targetRevision.score.measure_count}
                </div>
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
                <div className="entry-hint-box">
                  提示：如需改编钢琴 MIDI / MusicXML / MXL，可点顶部「导入 → 导入钢琴谱」。
                </div>
              </div>
            )}

            {sourceScore && (
              <div className="meta-list">
                <div className="source-summary-compact">
                  <div>
                    <strong>钢琴源谱</strong> · {sourceScore.parts.length} 轨（
                    {sourceScore.parts.map((p) => sourceScore.part_names[p] || p).join(", ")}）
                  </div>
                  <div className="tabular-num muted-copy">
                    源谱音符: {sourceScore.event_count} · 总拍: {sourceScore.total_q}q · 小节:{" "}
                    {sourceScore.measure_count}
                  </div>
                  <RepeatSourceMap mapping={sourceScore.metadata.playback_measure_map} />
                  <div className="tabular-num muted-copy">
                    速度:{" "}
                    {sourceScore.tempos.map((t) => `@${t.onset_q}q=${t.quarter_bpm}BPM`).join(" → ")}
                  </div>
                </div>

                {sourceScore.warnings.length > 0 && (
                  <div className="warning-box">
                    <strong>源谱提醒 ({sourceScore.warnings.length}):</strong>
                    <ul>
                      {sourceScore.warnings.slice(0, 3).map((w, idx) => (
                        <li key={idx}>{String(w.message ?? w.code ?? JSON.stringify(w))}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {sourceKind === "midi" && (
                  <div className="quantize-controls">
                    {offGridSourceCount > 0 && !quantizedSource && (
                      <div className="warning-box">
                        检测到 <strong>{offGridSourceCount}</strong> 个偏离 1/4q 网格的演奏音符。
                      </div>
                    )}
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
                          已启用 <strong>1/4q 量化输入副本</strong>（调整 {quantizedSource.changed_count} 音，原谱保留原 tick）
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
                  <span>主旋律来源 · part / 轨</span>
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
                    ? `已选 ${melodyPart || effectiveStreamPart}${melodyStaff ? ` / staff=${melodyStaff}` : ""}${melodyVoice ? ` / voice=${melodyVoice}` : ""} (${selectedSourceMatchCount} 音)`
                    : `自动估计 ${effectiveStreamPart} (${selectedSourceMatchCount} 音)`}
                </div>

                {importGroupsToChoose.length > MAX_EDITOR_TRACKS && (
                  <section className="tempo-panel" data-testid="import-track-selection">
                    <p>源谱包含 {importGroupsToChoose.length} 组音符。编辑草稿最多容纳 {MAX_EDITOR_TRACKS} 轨。</p>
                    {importTrackSelection === null ? (
                      <button type="button" className="btn" onClick={() => setImportTrackSelection([])}>选择要编辑的来源</button>
                    ) : (
                      <>
                        <div className="w10-track-source-list">
                          {importGroupsToChoose.map(({ part, name, noteCount }) => (
                            <label key={part} className="field-row">
                              <span>{name} · {part}（{noteCount} 音）</span>
                              <input type="checkbox" checked={importTrackSelection.includes(part)}
                                disabled={!importTrackSelection.includes(part) && importTrackSelection.length >= MAX_EDITOR_TRACKS}
                                onChange={(e) => setImportTrackSelection(e.target.checked
                                  ? [...importTrackSelection, part] : importTrackSelection.filter((id) => id !== part))} />
                            </label>
                          ))}
                        </div>
                        <button type="button" className="btn" disabled={!importTrackSelection.length}
                          onClick={() => void handleOpenSelectedImportTracks()}>打开所选轨为草稿</button>
                        <button type="button" className="btn" onClick={() => setImportTrackSelection(null)}>取消选择</button>
                      </>
                    )}
                  </section>
                )}
                <button
                  type="button"
                  className="btn btn-primary full-width"
                  data-testid="arrange-sparse-btn"
                  disabled={isImporting}
                  onClick={() => void handleArrangeSparse()}
                >
                  {isCurrentArrangeBusy ? "正在生成简洁 / 流动两版…" : "生成简洁版和流动版"}
                </button>

                {activeView === "source" && (
                  <section className="w10-voice-panel" aria-label="声部编配" data-testid="source-voice-panel">
                    <div className="w10-voice-header"><strong>声部编配</strong>
                      <button type="button" className="btn btn-small" data-testid="voice-analyze-btn"
                        disabled={voiceAnalyzing || isImporting} onClick={() => void handleAnalyzeVoices()}>
                        {voiceAnalyzing ? "正在分析…" : voiceDraft ? "重新分析" : "分析声部"}
                      </button>
                    </div>
                    {voiceDraft ? (
                      <>
                        <p className="muted-copy">框选卷帘音符后改派角色。锁定后，先解锁才能再次改派。</p>
                        <div className="w10-voice-actions" role="group" aria-label="所选音符的角色">
                          {Object.entries(VOICE_LABELS).map(([key, label]) => <button key={key}
                            type="button" className="btn btn-small" data-testid={`voice-assign-${key}`}
                            disabled={!selectedIds.length} onClick={() => editSelectedVoices(key as VoiceRole)}>{label}</button>)}
                          <button type="button" className="btn btn-small" data-testid="voice-lock-btn" disabled={!selectedIds.length}
                            onClick={() => editSelectedVoices("lock")}>锁定</button>
                          <button type="button" className="btn btn-small" disabled={!selectedIds.length}
                            onClick={() => editSelectedVoices("unlock")}>解锁</button>
                          <button type="button" className="btn btn-small" disabled={!selectedIds.length}
                            onClick={() => editSelectedVoices("reset")}>采用建议</button>
                        </div>
                        <div className="w10-voice-actions">
                          <button type="button" className="btn btn-small" data-testid="voice-undo-btn" disabled={!voiceHistory.current.past.length}
                            onClick={() => undoSourceRoles()}>撤销声部改动</button>
                          <button type="button" className="btn btn-small" data-testid="voice-redo-btn" disabled={!voiceHistory.current.future.length}
                            onClick={() => undoSourceRoles(true)}>重做</button>
                        </div>
                        {voiceDraft.uncertain.length > 0 && (
                          <details className="w10-voice-uncertain" data-testid="voice-uncertain-list">
                            <summary>待确认位置（{voiceDraft.uncertain.length}）</summary>
                            <ul>{voiceDraft.uncertain.map((mark, i) => (
                              <li key={i}><button type="button" className="btn btn-small" onClick={() => {
                                jumpToIssue({ code: "voice_review", message: mark.reason, event_ids: mark.event_ids, onset_q: mark.onset_q });
                                setSelectedIds(mark.event_ids);
                              }}>{sourceScore.measures.find((m) => m.measure_index === mark.measure_index)?.measure ?? "?"} 小节 · {mark.onset_q}q</button> {mark.reason}</li>
                            ))}</ul>
                          </details>
                        )}
                        <button type="button" className="btn btn-primary full-width" data-testid="voice-generate-btn"
                          disabled={isCurrentArrangeBusy || isImporting} onClick={() => void handleArrangeSparse(true)}>按当前声部生成两版</button>
                      </>
                    ) : <p className="muted-copy">为原谱标出旋律、低音和伴奏，再独听并纠正。</p>}
                  </section>
                )}

                {arrangementGroups.length > 0 && (
                  <label className="field-row">
                    <span>改编方案</span>
                    <select
                      className="group-select full-width"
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
                  </label>
                )}

                {arrangeStatusMsg && (
                  <div className="info-box compact-status-msg" data-testid="arrange-status-msg">
                    {arrangeStatusMsg}
                  </div>
                )}

                {infeasibleMatchesCurrentSelection && infeasibleInfo && (
                  <div className="warning-box" data-testid="arrange-infeasible-box">
                    <div>
                      <strong>
                        无可行改编解（来源：{formatMelodySelectionLabel(infeasibleInfo.selection, effectiveStreamPart)}）：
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
                          onClick={() => openDraftConflictModal()}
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

                <div className="disclosure-block">
                  <button
                    type="button"
                    className="disclosure-toggle"
                    data-testid="advanced-arrange-toggle"
                    aria-expanded={advancedOpen}
                    aria-controls="advanced-arrange-panel"
                    onClick={() => setAdvancedOpen((v) => !v)}
                  >
                    <span>移调、速度与声部设置</span>
                    <span aria-hidden="true">{advancedOpen ? "▴" : "▾"}</span>
                  </button>
                  {advancedOpen && (
                    <div id="advanced-arrange-panel" className="disclosure-body" data-testid="advanced-arrange-panel">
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

                      {targetRevision && !isReadOnlyView && activeView !== "target" && (
                        <div className="tempo-panel">
                          <div className="tempo-panel-row">
                            <span>目标小节: {targetRevision.score.measure_count} ({targetRevision.score.total_q}q)</span>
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
                    </div>
                  )}
                </div>

                {targetRevision && !isReadOnlyView && activeView === "target" && (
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
              </div>
            )}
          </section>

          {targetRevision && !isReadOnlyView && (
            <TrackMixerPanel
              tracks={activeTracks}
              trackCounts={trackCounts}
              activeTrackId={activeTrackId}
              selectedCount={selectedIds.length}
              isReadOnlyView={isReadOnlyView}
              scoreScopeKey={editorScopeKey}
              onSelectActiveTrack={handleSelectActiveTrack}
              onAddTrack={handleAddTrack}
              onRenameTrack={handleRenameTrack}
              onDeleteTrack={handleDeleteTrack}
              onUpdateTrackSettings={handleUpdateTrackSettings}
              onPreviewTrackVolume={handlePreviewTrackVolume}
              onCancelTrackVolumePreview={handleCancelTrackVolumePreview}
              onVolumeDragActiveChange={(busy) => setGestureBusyFlag("trackSlider", busy)}
              onMoveSelectedToTrack={handleMoveSelectionToTrack}
            />
          )}

          <AgentCollaborationPanel
            sessionInfo={collabSession}
            lastDisconnect={lastCollabDisconnect}
            diagnosticLogs={collabDiagLogs}
            authorizedSlotLabel={authorizedSlotLabel}
            collabRevisionToken={collabRevisionToken}
            canEnablePairing={canEnableAgentPairing}
            allowSourceReadDraft={allowSourceReadDraft}
            followAgentEdits={followAgentEdits}
            hasSourceScore={Boolean(sourceScore)}
            activityFeed={agentActivityFeed}
            onChangeAllowSourceRead={handleChangeAllowSourceRead}
            onChangeFollowAgentEdits={setFollowAgentEdits}
            onEnablePairing={() => void handleEnableAgentCollab()}
            onRegeneratePairCode={() => void handleRegeneratePairCode()}
            onPauseCollab={() =>
              pauseCollabSession("已由用户手动暂停 AI 写入；如需继续请点击「恢复写入」。", {
                reasonCode: "USER_PAUSED",
                markUserPaused: true,
              })
            }
            onResumeCollab={handleResumeAgentCollab}
            onRecoverCollab={() => void attemptRecoverCollabSession("MANUAL_RECOVER_CLICK")}
            onDisconnectCollab={() =>
              closeCollabSession("用户已在工作台主动断开 AI 协作会话。", false, "USER_DISCONNECTED")
            }
            onLocateActivity={handleLocateAgentActivity}
          />
        </aside>

        <main className="roll-stage" inert={isDrawerModalOpen}>
          <div className="stage-toolbar" data-testid="stage-toolbar">
            <div className="stage-views-bar">
              <div className="view-tabs" role="tablist" aria-label="视图切换">
                {sourceScore && (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeView === "source"}
                    data-testid="view-tab-source"
                    className={`tab-btn ${activeView === "source" ? "active" : ""}`}
                    onClick={() => void switchViewSlot("source")}
                  >
                    原谱 ({sourceScore.event_count})
                  </button>
                )}
                {activeGroup && (activeGroup.sessions.sparse || activeGroup.snapshots.sparse) && (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeView === "sparse"}
                    data-testid="view-tab-sparse"
                    className={`tab-btn ${activeView === "sparse" ? "active" : ""}`}
                    onClick={() => void switchViewSlot("sparse")}
                  >
                    简洁版 ({activeGroup.sessions.sparse?.present?.score.event_count ?? activeGroup.snapshots.sparse?.event_count ?? 0})
                  </button>
                )}
                {activeGroup && (activeGroup.sessions.flowing || activeGroup.snapshots.flowing) && (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeView === "flowing"}
                    data-testid="view-tab-flowing"
                    className={`tab-btn ${activeView === "flowing" ? "active" : ""}`}
                    onClick={() => void switchViewSlot("flowing")}
                  >
                    流动版 ({activeGroup.sessions.flowing?.present?.score.event_count ?? activeGroup.snapshots.flowing?.event_count ?? 0})
                  </button>
                )}
                {customDraftSession?.present && (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeView === "custom_draft"}
                    data-testid="view-tab-custom-draft"
                    className={`tab-btn ${activeView === "custom_draft" ? "active" : ""}`}
                    onClick={() => void switchViewSlot("custom_draft")}
                  >
                    未校验草稿 ({customDraftSession.present.score.event_count})
                  </button>
                )}
                {(projectMode !== "arranged" || activeView === "target") && (boxSessionRef.current?.present || (activeView === "target" && targetRevision)) && (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeView === "target"}
                    data-testid="view-tab-target"
                    className={`tab-btn ${activeView === "target" ? "active" : ""}`}
                    onClick={() => void switchViewSlot("target")}
                  >
                    目标盒谱 ({(activeView === "target" ? targetRevision?.score.event_count : boxSessionRef.current?.present?.score.event_count) ?? 0})
                  </button>
                )}
              </div>

              <div className="stage-views-right">
                {displayedAnchorInfo && (
                  <span className="anchor-pill tabular-num" data-testid="compare-anchor-pill">
                    原谱 {displayedAnchorInfo.sourceQ}q → 目标 {displayedAnchorInfo.targetQ}q ({displayedAnchorInfo.scale}x)
                  </span>
                )}

                {!isReadOnlyView && displayedScore && (
                  <div className="workspace-view-tabs" role="tablist" aria-label="编辑区" onKeyDown={event => {
                    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home" && event.key !== "End") return;
                    event.preventDefault();
                    const toRoll = event.key === "Home" || (event.key !== "End" && showMixer);
                    setWorkspaceView(toRoll ? "roll" : "mixer");
                    (toRoll ? rollTabRef : mixTabRef).current?.focus();
                  }}>
                    <button ref={rollTabRef} type="button" role="tab" id="workspace-roll-tab" data-testid="workspace-roll-tab"
                      aria-selected={!showMixer} tabIndex={showMixer ? -1 : 0} aria-controls="workspace-roll"
                      onClick={() => setWorkspaceView("roll")}>钢琴卷帘</button>
                    <button ref={mixTabRef} type="button" role="tab" id="workspace-mixer-tab" data-testid="workspace-mixer-tab"
                      aria-selected={showMixer} tabIndex={showMixer ? 0 : -1} aria-controls="workspace-mixer-host"
                      onClick={() => setWorkspaceView("mixer")}>混音台</button>
                  </div>
                )}

                {displayedScore && activeView === "source" && (
                  <label className="snap-label" title="只改变源谱预听范围，不改源谱内容">
                    <span>试听</span>
                    <select
                      data-testid="source-audition-scope-select"
                      value={sourceAuditionScope}
                      onChange={(e) => handleSourceAuditionScopeChange(e.target.value as SourceAuditionScope)}
                    >
                      <option value="all">全部原谱 ({sourceScore?.event_count ?? 0} 音)</option>
                      <option value="selected">仅所选主旋律 ({selectedSourceMatchCount} 音)</option>
                      {voiceDraft && Object.entries(VOICE_LABELS).map(([role, label]) =>
                        <option key={role} value={role}>独听{label}</option>)}
                    </select>
                  </label>
                )}
              </div>
            </div>

            {displayedScore && (
              <div className="stage-tools-bar" hidden={showMixer}>
                {!isReadOnlyView ? (
                  <div className="editor-actions-bar">
                    <button type="button" className="btn btn-small" data-testid="phrase-open"
                      aria-expanded={phraseOpen && (!isNarrowDesktop || rightDrawerOpen)}
                      onClick={() => {
                        if (phraseOpen && (!isNarrowDesktop || rightDrawerOpen)) {
                          setPhraseOpen(false);
                          return;
                        }
                        setPhraseOpen(true);
                        if (isNarrowDesktop) setRightDrawerOpen(true);
                        requestAnimationFrame(() => phrasePanelRef.current?.scrollIntoView({ block: "nearest" }));
                      }}>乐句编配</button>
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
                    <span className="tool-divider" aria-hidden="true" />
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
                  </div>
                ) : (
                  <div className="readonly-hint-pill">
                    对照中的源谱保持只读（支持试听、框选与定位）
                  </div>
                )}

                <div className="stage-tools-right">
                  <div className="menu-anchor" ref={paletteMenuWrapRef}>
                    <button
                      ref={paletteButtonRef}
                      type="button"
                      className={`btn btn-small ${paletteOpen ? "btn-soft-active" : ""}`}
                      data-testid="palette-toggle-btn"
                      aria-haspopup="dialog"
                      aria-expanded={paletteOpen}
                      onClick={() => setPaletteOpen((v) => !v)}
                    >
                      可用音 ▾
                    </button>
                    {paletteOpen && (
                      <div
                        className="popover-palette"
                        role="dialog"
                        aria-label="30 音机芯可用音色板"
                        data-testid="allowed-pitches-palette"
                      >
                        <div className="palette-popover-head">
                          <span className="palette-label">30 可用音（点击试听并定位行）</span>
                          {!isReadOnlyView && (
                            <button
                              type="button"
                              className="btn btn-small btn-primary"
                              data-testid="insert-palette-pitch-btn"
                              onClick={() => {
                                const cellIdx = Math.max(0, Math.round(playheadQ * snapDen));
                                const onsetStr = formatFraction(normalizeFraction(BigInt(cellIdx), BigInt(snapDen)));
                                void playerRef.current?.previewNote(activePaletteMidi, 0.85, activeTrackIdRef.current);
                                handleInsertNoteAtCell(activePaletteMidi, onsetStr);
                              }}
                            >
                              +写入 {midiToName(activePaletteMidi)} @ 播放头
                            </button>
                          )}
                        </div>
                        <div className="palette-chips">
                          {profile.pitches.map((p) => (
                            <button
                              key={p}
                              type="button"
                              data-testid={`palette-pitch-${p}`}
                              className={`pitch-chip ${activePaletteMidi === p ? "active" : ""}`}
                              onClick={() => {
                                setActivePaletteMidi(p);
                                void playerRef.current?.previewNote(p, 0.85, activeTrackIdRef.current);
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
                      </div>
                    )}
                  </div>

                  <div className="zoom-wrap">
                    <span>缩放</span>
                    <input
                      type="range"
                      min={14}
                      max={64}
                      step={2}
                      value={zoomPxPerQ}
                      data-testid="zoom-slider"
                      aria-label="卷帘横向缩放"
                      onChange={(e) => setZoomPxPerQ(Number(e.target.value))}
                    />
                    <span className="zoom-pct tabular-num">{zoomPxPerQ}px/q</span>
                  </div>
                </div>
              </div>
            )}
          </div>

          {!isReadOnlyView && displayedScore && (
            <ArrangementTimeline
              score={displayedScore} tracks={activeTracks} selectedTrackId={activeTrackId}
              playheadSource={playheadSource} playing={playing} followPlayhead={followPlayhead}
              issues={timelineIssues} onSelectTrack={handleSelectActiveTrack}
              onOpenClip={openTimelineClip} onLocateIssue={jumpToEvent} onSeek={handleSeek}
            />
          )}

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

          <div id="workspace-roll" className="workspace-roll-view" hidden={showMixer}
            role={isReadOnlyView ? undefined : "tabpanel"} aria-labelledby={isReadOnlyView ? undefined : "workspace-roll-tab"}>
          {!displayedScore ? (
            <div className="empty-stage">
              <p>请点击左上角「新建」或「导入 → 导入钢琴谱 / 打开盒谱 / 打开工程」开始。</p>
            </div>
          ) : (
            <WorkbenchPianoRoll
              score={displayedScore}
              allowedPitches={profile.pitches}
              readOnly={isReadOnlyView}
              sourceVoiceRoles={activeView === "source" ? currentVoiceRoles : undefined}
              sourceVoiceLocks={activeView === "source" ? voiceDraft?.overrides : undefined}
              selectedId={selectedId}
              selectedIds={selectedIds}
              issues={currentIssues}
              liveHints={liveHints}
              playheadSource={playheadSource}
              zoomPxPerQ={zoomPxPerQ}
              snapDen={snapDen}
              rollTool={rollTool}
              loopRange={{ enabled: loopEnabled, startQ: loopStartQ, endQ: loopEndQ }}
              scrollTrigger={scrollTrigger}
              autoCenterKey={`${activeContextEpoch}:${activeView}`}
              visible={!showMixer}
              playing={playing}
              followPlayhead={followPlayhead}
              jumpToPlayheadSeq={jumpToPlayheadSeq}
              anyModalOpen={anyModalOpen || (isNarrowDesktop && rightDrawerOpen)}
              anyPopoverOpen={importMenuOpen || exportMenuOpen || paletteOpen}
              historicalMarker={historicalMarker}
              agentFocusRequest={agentFocusRequest}
              registerNoteHitListener={registerNoteHitListener}
              onFollowPlayheadChange={setFollowPlayhead}
              onTogglePlayPause={() => void handlePlayPause()}
              onDragPreviewChange={setDragPreview}
              onGestureBusyChange={(busy) => setGestureBusyFlag("roll", busy)}
              onSelectNote={(id) => setSelectedIds(id ? [id] : [])}
              onSelectNotes={(ids) => setSelectedIds(ids)}
              onSeekQuarter={handleSeek}
              onPreviewPitch={(midi, trackId) =>
                void playerRef.current?.previewNote(midi, 0.85, trackId ?? activeTrackIdRef.current)
              }
              onCommitRollNotes={handleCommitRollNotes}
              onCommitNoteVelocities={handleCommitNoteVelocities}
              onInsertNoteAtCell={handleInsertNoteAtCell}
              onRejectedUnavailablePitch={(midi) =>
                setEditorNotice(`${midiToName(midi)} (MIDI ${midi}) 不在 30 音机芯可用音范围内，不能直接写入。`)
              }
              onDeleteSelection={handleDeleteSelection}
              onCopySelection={handleCopySelection}
              onPasteAtPlayhead={handlePasteAtPlayhead}
              onUndo={activeView === "source" && voiceDraft ? () => undoSourceRoles() : handleUndo}
              onRedo={activeView === "source" && voiceDraft ? () => undoSourceRoles(true) : handleRedo}
              onNudgeSelection={handleNudgeSelection}
              onResizeSelection={handleResizeSelection}
              onChangeLoopRange={(s, e) => handleLoopChange(true, s, e)}
              onZoomPxPerQChange={setZoomPxPerQ}
            />
          )}
          </div>
          {displayedScore && !isReadOnlyView && <div id="workspace-mixer-host" className="workspace-mixer-host" hidden={!showMixer}
            role="tabpanel" aria-labelledby="workspace-mixer-tab">
            {showMixer && <MixConsole tracks={activeTracks} activeId={activeTrackId} scope={editorScopeKey}
              player={playerRef.current} exporting={renderingAudio} exportProgress={audioExportProgress} canExport={!!targetRevision?.score.events.length}
              canUndo={editorSession.past.length > 0} onUndo={handleUndo}
              onSelect={handleSelectActiveTrack} onUpdate={handleUpdateTrackSettings} onGesture={handleMixGesture}
              onExport={() => void handleExportAudio()} />}
          </div>}
        </main>

        {isNarrowDesktop && rightDrawerOpen && (
          <div
            className="drawer-backdrop"
            data-testid="right-drawer-backdrop"
            onClick={closeRightDrawer}
          />
        )}

        {(!isNarrowDesktop || rightDrawerOpen) && (
          <aside
            id="workbench-right-inspector"
            ref={rightAsideRef}
            tabIndex={isDrawerModalOpen ? -1 : undefined}
            className={`sidebar-right ${isNarrowDesktop ? "sidebar-right--drawer" : ""}`}
            aria-label="音符属性与校验"
            role={isNarrowDesktop ? "dialog" : undefined}
            aria-modal={isNarrowDesktop ? "true" : undefined}
            data-testid="right-inspector-panel"
          >
            <div className="right-panel-nav">
              <div className="right-nav-links">
                <button
                  type="button"
                  className="btn btn-small"
                  data-testid="jump-to-note-panel-btn"
                  disabled={selectedIds.length === 0}
                  onClick={() => {
                    setDismissedNoteId(null);
                    requestAnimationFrame(() => {
                      const inspector = document.getElementById("inspector-note-section");
                      inspector?.scrollIntoView({ block: "nearest" });
                      inspector?.focus({ preventScroll: true });
                    });
                  }}
                >
                  音符属性
                </button>
                <button
                  type="button"
                  className="btn btn-small"
                  data-testid="jump-to-rules-panel-btn"
                  onClick={() => {
                    if (workspaceRulesRef.current) workspaceRulesRef.current.open = true;
                    workspaceRulesRef.current?.scrollIntoView({ block: "nearest" });
                  }}
                >
                  校验与改编
                </button>
              </div>
              {isNarrowDesktop && (
                <button
                  ref={rightDrawerCloseRef}
                  type="button"
                  className="btn btn-small"
                  data-testid="close-right-drawer-btn"
                  onClick={closeRightDrawer}
                >
                  收起 ✕
                </button>
              )}
            </div>

            {phraseOpen && displayedScore && targetRevision && !isReadOnlyView && (
              <div ref={phrasePanelRef}>
                <PhraseWorkspace key={projectId + formatCollabSlotKey(activeView, activeGroupId)}
                  items={phraseComparisons.filter(item => item.slotKey === formatCollabSlotKey(activeView, activeGroupId))}
                  score={displayedScore} revision={targetRevision.revisionId}
                  selectedId={selectedPhraseId} selectedNotes={selectedIds} error={phraseError}
                  lastUndoScore={editorSession.past.at(-1)?.score} onSelect={item => {
                    setSelectedPhraseId(item.id);
                    setPhraseError(null);
                    focusPhrase(item);
                  }}
                  onGenerate={req => { try { focusPhrase(proposePhrase(req).entry); } catch (err) { setPhraseError(String(err instanceof Error ? err.message : err)); } }}
                  onAudition={auditionPhrase} onAdopt={adoptPhrase} onDiscard={discardPhrase}
                  onUndo={item => { playerRef.current?.pause(); handleUndo(); focusPhrase(item); }}
                  onLocate={change => jumpToSourceLocationOnset(change.onsetQ, change.toMidi ?? change.fromMidi ?? undefined)} />
              </div>
            )}
            {noteInspectorVisible && <NoteInspectorPanel
              selectedEvent={selectedEvent}
              selectedCount={selectedIds.length}
              isReadOnlyView={isReadOnlyView}
              allowedPitches={profile.pitches}
              tracks={activeTracks}
              selectedTrackId={selectedTrackId}
              scoreScopeKey={editorScopeKey}
              onMoveSelectedToTrack={handleMoveSelectionToTrack}
              dragPreview={dragPreview}
              onsetDraft={onsetDraft}
              onChangeOnsetDraft={setOnsetDraft}
              onEditNote={handleEditNote}
              onInvalidOnsetExpr={(raw) => setGlobalError(`无效分数拍位: '${raw}'`)}
              onVelocityDragActiveChange={(busy) => setGestureBusyFlag("inspectorSlider", busy)}
              onClose={() => {
                setDismissedNoteId(selectedId);
                if (isNarrowDesktop) closeRightDrawer();
                else requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-testid="jump-to-note-panel-btn"]')?.focus());
              }}
            />}

            {activeGroup && (activeView === "sparse" || activeView === "flowing") && (
              <section className="panel-card">
                <ArrangeSummaryCard
                  key={activeGroup.groupId + activeView}
                  group={activeGroup}
                  activeVariant={activeView}
                  activeTargetScore={displayedScore}
                  onJumpToResolvedTarget={handleJumpToResolvedChangeTarget}
                  onAuditionMeasure={(start, end) => displayedScore && auditionPhrase(displayedScore, start, end)}
                />
              </section>
            )}

            <details ref={workspaceRulesRef} className="workspace-rules-details">
            <summary>规则检查详情</summary>
            <RuleAndExportPanel
              targetRevision={targetRevision}
              liveHints={liveHints}
              arrangeSelection={arrangeSelection}
              onJumpToIssue={jumpToIssue}
            />
            </details>
          </aside>
        )}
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
            const capturedSeq = draftConflictSeqRef.current;
            const capturedEpoch = ownershipRef.current.contextEpoch;
            const capturedMutation = editMutationSeqRef.current;
            void handleSaveProjectDownload().then((saveResult) => {
              if (
                saveResult.savedCurrentRevision &&
                saveResult.contextEpoch === capturedEpoch &&
                saveResult.mutationSeq === capturedMutation &&
                ownershipRef.current.contextEpoch === capturedEpoch &&
                editMutationSeqRef.current === capturedMutation &&
                draftConflictOpenRef.current &&
                draftConflictSeqRef.current === capturedSeq
              ) {
                setDraftConflictBackupSaved(true);
              }
            });
          }}
          onConfirmRebuild={() => void handleCopySourceAsDraft({ allowOverwrite: true })}
          onCancel={() => closeDraftConflictModal()}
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
