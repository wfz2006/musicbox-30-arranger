import { createEditorSession, type EditorSession } from "./editorCommands";
import type { ProjectArrangementGroupV1 } from "./projectStore";
import {
  createRevisionState,
  filterSourceEventsForSelection,
  type ArrangeResponseWire,
  type NoteEventWire,
  type ScoreWire,
} from "./score";

export type ActiveViewSlot = "target" | "source" | "sparse" | "flowing" | "custom_draft";

export interface MelodySelectionSnapshot {
  part: string;
  staff: string;
  voice: string;
}

export interface RuntimeArrangementGroup {
  groupId: string;
  label: string;
  createdAt: string;
  options: Record<string, unknown>;
  selected: Record<string, unknown> | null;
  analysis: Record<string, unknown>;
  changes: Record<string, unknown>;
  snapshots: {
    sparse?: ScoreWire;
    flowing?: ScoreWire;
  };
  sessions: {
    sparse?: EditorSession;
    flowing?: EditorSession;
  };
  lastActiveVariant: "sparse" | "flowing";
}

export interface InfeasibleArrangeInfo {
  reason: string;
  selection: MelodySelectionSnapshot;
  usedQuantized?: boolean;
  conflictLocations: Array<Record<string, unknown>>;
  conflicts: Array<Record<string, unknown>>;
  sourceSnapshot: ScoreWire;
}

export function melodySelectionsEqual(
  a: Partial<MelodySelectionSnapshot> | null | undefined,
  b: Partial<MelodySelectionSnapshot> | null | undefined
): boolean {
  return (
    (a?.part ?? "").trim() === (b?.part ?? "").trim() &&
    (a?.staff ?? "").trim() === (b?.staff ?? "").trim() &&
    (a?.voice ?? "").trim() === (b?.voice ?? "").trim()
  );
}

export function formatMelodySelectionLabel(
  sel: Partial<MelodySelectionSnapshot> | null | undefined,
  fallbackPart?: string
): string {
  const part = (sel?.part ?? "").trim() || (fallbackPart ?? "").trim() || "auto";
  const parts = [part];
  const staff = (sel?.staff ?? "").trim();
  const voice = (sel?.voice ?? "").trim();
  if (staff) parts.push(`staff=${staff}`);
  if (voice) parts.push(`voice=${voice}`);
  return parts.join(" / ");
}

export function readDraftCopiedSelectionLabel(draftScore: ScoreWire | null | undefined): string {
  const copied = draftScore?.metadata?.copied_selection;
  if (copied && typeof copied === "object" && !Array.isArray(copied)) {
    const obj = copied as Record<string, unknown>;
    return formatMelodySelectionLabel({
      part: typeof obj.part === "string" ? obj.part : "",
      staff: typeof obj.staff === "string" ? obj.staff : "",
      voice: typeof obj.voice === "string" ? obj.voice : "",
    });
  }
  return "已保存来源";
}

export function buildGroupLabel(params: {
  index: number;
  melodyPart: string;
  melodyStaff?: string;
  melodyVoice?: string;
  transpose: number;
  timeScale: string;
  usedQuantized?: boolean;
}): string {
  const srcParts = [params.melodyPart || "auto"];
  if (params.melodyStaff) srcParts.push(`staff=${params.melodyStaff}`);
  if (params.melodyVoice) srcParts.push(`voice=${params.melodyVoice}`);
  const trSign = params.transpose >= 0 ? `+${params.transpose}` : String(params.transpose);
  const quantTag = params.usedQuantized ? " · 1/4q量化副本" : "";
  return `#${params.index} · ${srcParts.join("/")} · tr ${trSign} · ${params.timeScale}x${quantTag}`;
}

export function createRuntimeGroupFromArrangeResponse(params: {
  index: number;
  res: ArrangeResponseWire;
  requestOptions: {
    melody_part?: string;
    melody_staff?: string;
    melody_voice?: string;
    transpose?: number;
    time_scale?: string;
    used_quantized?: boolean;
    used_source_roles?: boolean;
  };
}): RuntimeArrangementGroup {
  const { res, requestOptions, index } = params;
  const sparseSnap = res.variants.sparse;
  const flowingSnap = res.variants.flowing;
  const selected = (res.candidates?.selected ?? null) as Record<string, unknown> | null;
  const chosenPart = String(res.candidates?.melody_part ?? requestOptions.melody_part ?? "auto");
  const chosenStaff = (res.candidates?.melody_staff ?? requestOptions.melody_staff) || undefined;
  const chosenVoice = (res.candidates?.melody_voice ?? requestOptions.melody_voice) || undefined;
  const tr = Number(selected?.transpose_semitones ?? requestOptions.transpose ?? 0);
  const scale = String(selected?.time_scale ?? requestOptions.time_scale ?? "1");

  const label = buildGroupLabel({
    index,
    melodyPart: chosenPart,
    melodyStaff: chosenStaff,
    melodyVoice: chosenVoice,
    transpose: tr,
    timeScale: scale,
    usedQuantized: requestOptions.used_quantized,
  });

  const sparseRev = sparseSnap ? createRevisionState(sparseSnap, "stale") : null;
  const flowingRev = flowingSnap ? createRevisionState(flowingSnap, "stale") : null;

  return {
    groupId: `grp_${index}_${Date.now().toString(36)}`,
    label,
    createdAt: new Date().toISOString(),
    options: {
      ...requestOptions,
      resolved_part: chosenPart,
      resolved_staff: chosenStaff ?? null,
      resolved_voice: chosenVoice ?? null,
    },
    selected,
    analysis: res.analysis ?? {},
    changes: (!Array.isArray(res.changes) ? res.changes : {}) ?? {},
    snapshots: {
      ...(sparseSnap ? { sparse: sparseSnap } : {}),
      ...(flowingSnap ? { flowing: flowingSnap } : {}),
    },
    sessions: {
      ...(sparseRev ? { sparse: createEditorSession(sparseRev) } : {}),
      ...(flowingRev ? { flowing: createEditorSession(flowingRev) } : {}),
    },
    lastActiveVariant: sparseSnap ? "sparse" : "flowing",
  };
}

export function serializeGroupsForProject(
  groups: readonly RuntimeArrangementGroup[]
): ProjectArrangementGroupV1[] {
  return groups.map((g) => ({
    group_id: g.groupId,
    label: g.label,
    created_at: g.createdAt,
    options: { ...g.options },
    selected: g.selected ? { ...g.selected } : null,
    analysis: { ...g.analysis },
    changes: { ...g.changes },
    snapshots: {
      ...(g.snapshots.sparse ? { sparse: g.snapshots.sparse } : {}),
      ...(g.snapshots.flowing ? { flowing: g.snapshots.flowing } : {}),
    },
    edited_variants: {
      ...(g.sessions.sparse?.present?.score
        ? { sparse: g.sessions.sparse.present.score }
        : g.snapshots.sparse
          ? { sparse: g.snapshots.sparse }
          : {}),
      ...(g.sessions.flowing?.present?.score
        ? { flowing: g.sessions.flowing.present.score }
        : g.snapshots.flowing
          ? { flowing: g.snapshots.flowing }
          : {}),
    },
    active_variant: g.lastActiveVariant,
  }));
}

export function hydrateGroupsFromProject(
  projectGroups?: readonly ProjectArrangementGroupV1[] | null,
  legacyVariants?: Record<string, ScoreWire> | null,
  legacySelection?: { transpose: number; timeScale: string; melodyPart: string; melodyStaff?: string; melodyVoice?: string } | null
): RuntimeArrangementGroup[] {
  if (projectGroups && projectGroups.length > 0) {
    return projectGroups.map((pg) => {
      const sparseScore = pg.edited_variants.sparse ?? pg.snapshots.sparse;
      const flowingScore = pg.edited_variants.flowing ?? pg.snapshots.flowing;
      return {
        groupId: pg.group_id,
        label: pg.label,
        createdAt: pg.created_at,
        options: { ...pg.options },
        selected: pg.selected ? { ...pg.selected } : null,
        analysis: { ...pg.analysis },
        changes: { ...pg.changes },
        snapshots: { ...pg.snapshots },
        sessions: {
          ...(sparseScore ? { sparse: createEditorSession(createRevisionState(sparseScore, "stale")) } : {}),
          ...(flowingScore ? { flowing: createEditorSession(createRevisionState(flowingScore, "stale")) } : {}),
        },
        lastActiveVariant: pg.active_variant === "flowing" ? "flowing" : "sparse",
      };
    });
  }

  // Backward compatibility for W2 .musicbox.json without arrangement_groups
  if (legacyVariants && (legacyVariants.sparse || legacyVariants.flowing)) {
    const sparseScore = legacyVariants.sparse;
    const flowingScore = legacyVariants.flowing;
    const label = buildGroupLabel({
      index: 1,
      melodyPart: legacySelection?.melodyPart ?? "auto",
      melodyStaff: legacySelection?.melodyStaff,
      melodyVoice: legacySelection?.melodyVoice,
      transpose: legacySelection?.transpose ?? 0,
      timeScale: legacySelection?.timeScale ?? "1",
    });
    return [
      {
        groupId: "grp_legacy_1",
        label,
        createdAt: new Date().toISOString(),
        options: {
          melody_part: legacySelection?.melodyPart ?? "",
          melody_staff: legacySelection?.melodyStaff ?? "",
          melody_voice: legacySelection?.melodyVoice ?? "",
        },
        selected: legacySelection
          ? {
              transpose_semitones: legacySelection.transpose,
              time_scale: legacySelection.timeScale,
            }
          : null,
        analysis: {},
        changes: {},
        snapshots: {
          ...(sparseScore ? { sparse: sparseScore } : {}),
          ...(flowingScore ? { flowing: flowingScore } : {}),
        },
        sessions: {
          ...(sparseScore ? { sparse: createEditorSession(createRevisionState(sparseScore, "stale")) } : {}),
          ...(flowingScore ? { flowing: createEditorSession(createRevisionState(flowingScore, "stale")) } : {}),
        },
        lastActiveVariant: sparseScore ? "sparse" : "flowing",
      },
    ];
  }
  return [];
}

/**
 * Copy the user-selected source melody stream into an unverified editable draft
 * preserving original MIDI pitches, exact rational timing, and tempo map.
 */
export function buildUnverifiedDraftFromSource(
  source: ScoreWire,
  selection: { part?: string; staff?: string; voice?: string }
): ScoreWire {
  const part = selection.part?.trim() || undefined;
  const staff = selection.staff?.trim() || undefined;
  const voice = selection.voice?.trim() || undefined;

  const matchedIds = filterSourceEventsForSelection(source, { part, staff, voice });
  let picked = source.events.filter((ev) => matchedIds.has(ev.id));

  if (!part && !staff && !voice && picked.length === 0) {
    picked = [...source.events];
  }

  const copiedEvents: NoteEventWire[] = picked.map((ev, idx) => ({
    ...ev,
    id: `draft_${String(idx + 1).padStart(5, "0")}`,
    role: "melody",
    part: "P1",
    original_midi: ev.original_midi ?? ev.midi,
    source_refs: ev.source_refs ? ev.source_refs.map((r) => ({ ...r })) : [],
  }));

  return {
    schema_version: 1,
    source_sha256: source.source_sha256,
    parts: ["P1"],
    part_names: { P1: "未校验源声部草稿" },
    total_q: source.total_q,
    measure_count: source.measure_count,
    event_count: copiedEvents.length,
    measures: source.measures.map((m) => ({ ...m })),
    tempos: source.tempos.map((t) => ({ ...t })),
    events: copiedEvents,
    warnings: [...(source.warnings ?? [])],
    unsupported_issues: [],
    metadata: {
      ...(source.metadata ?? {}),
      unverified_source_draft: true,
      copied_selection: { part: part ?? "auto", staff: staff ?? null, voice: voice ?? null },
    },
  };
}
