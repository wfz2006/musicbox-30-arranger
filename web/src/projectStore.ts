import { blobToBase64 } from "./api";
import { normalizeEditorTracks, stripEditorTracks } from "./editorTracks";
import { clampVolume, normalizeAuditionTimbre, type AuditionTimbre } from "./playback";
import { cmpFraction, parseFraction, type ScoreWire } from "./score";
import { sanitizeVoiceDraft, type VoiceDraft } from "./voiceRoles";

export interface PreviewSettingsV1 {
  timbre: AuditionTimbre;
  volume: number;
  loopEnabled: boolean;
  loopStartQ: number;
  loopEndQ: number;
}

export interface ProjectSourceV1 {
  filename: string;
  kind: "midi" | "musicxml";
  score: ScoreWire;
}

export type ProjectVariantKey = "sparse" | "flowing" | "custom_draft";

export interface ProjectArrangementGroupV1 {
  group_id: string;
  label: string;
  created_at: string;
  options: Record<string, unknown>;
  selected: Record<string, unknown> | null;
  analysis: Record<string, unknown>;
  changes: Record<string, unknown>;
  snapshots: {
    sparse?: ScoreWire;
    flowing?: ScoreWire;
  };
  edited_variants: {
    sparse?: ScoreWire;
    flowing?: ScoreWire;
  };
  active_variant: "sparse" | "flowing";
}

export interface ProjectQuantizedSourceV1 {
  grid_den: number;
  changed_count: number;
  score: ScoreWire;
}

export interface ProjectPhraseComparison {
  id: string;
  name: string;
  slotKey: string;
  fromMeasure: number;
  toMeasure: number;
  before: ScoreWire;
  after: ScoreWire;
  summary?: string;
}

export interface ProjectEditorPosition {
  playheadQ: number;
  trackId: string;
  view?: "source" | "target" | "sparse" | "flowing" | "custom_draft";
}

export interface ProjectContent {
  schema_version: 1;
  project_id: string;
  title: string;
  updated_at: string;
  mode: "manual" | "arranged" | "draft_import";
  source: ProjectSourceV1 | null;
  variants: Record<string, ScoreWire>;
  active_revision: {
    score: ScoreWire;
    melody_part?: string;
    melody_staff?: string;
    melody_voice?: string;
    arrange_selection?: {
      transpose: number;
      timeScale: string;
      melodyPart: string;
      melodyStaff?: string;
      melodyVoice?: string;
    } | null;
  };
  preview_settings: PreviewSettingsV1;
  arrangement_groups?: ProjectArrangementGroupV1[];
  active_group_id?: string | null;
  active_variant_key?: ProjectVariantKey | null;
  custom_draft?: ScoreWire | null;
  quantized_source?: ProjectQuantizedSourceV1 | null;
  source_roles_v1?: VoiceDraft;
  phrase_comparisons?: ProjectPhraseComparison[];
  editor_position?: ProjectEditorPosition;
}

export interface ProjectNamedVersion {
  id: string;
  name: string;
  created_at: string;
  restored_from?: string;
  snapshot: ProjectContent;
}

export interface ProjectV1 extends ProjectContent {
  named_versions?: ProjectNamedVersion[];
}

export interface ProjectStorageAdapter {
  put: (key: string, value: ProjectV1) => Promise<void>;
  get: (key: string) => Promise<ProjectV1 | null>;
}

export class ProjectFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectFormatError";
  }
}

const DB_NAME = "musicbox_workbench_v1";
export const PROJECT_STORE_NAME = "projects";
const RECENT_KEY = "recent_project";
const COMPRESSION_THRESHOLD = 8 * 1024 * 1024;

const FORBIDDEN_PATH_KEYS = new Set([
  "source_path",
  "local_path",
  "file_path",
  "fs_path",
  "abs_path",
  "path",
]);

function looksLikePathOrUrl(val: string): boolean {
  const trimmed = val.trim();
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) return true;
  if (/^\\\\/.test(trimmed)) return true;
  if (/^\/(Users|home|var|tmp|mnt|Volumes|opt|etc)\//i.test(trimmed)) return true;
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (/^file:\/\//i.test(trimmed)) return true;
  return false;
}

export function cleanFilenameOnly(raw: string | null | undefined, fallback = "untitled"): string {
  if (!raw || typeof raw !== "string") return fallback;
  const parts = raw.split(/[\\/]/);
  const last = parts[parts.length - 1]?.trim();
  return last || fallback;
}

function stripPathsDeep<T>(input: T): T {
  if (input === null || input === undefined) return input;
  if (typeof input === "string") {
    return (looksLikePathOrUrl(input) ? cleanFilenameOnly(input, "[redacted]") : input) as unknown as T;
  }
  if (Array.isArray(input)) {
    return input.map((item) => stripPathsDeep(item)) as unknown as T;
  }
  if (typeof input === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      if (FORBIDDEN_PATH_KEYS.has(k)) continue;
      out[k] = stripPathsDeep(v);
    }
    return out as T;
  }
  return input;
}

export function sanitizeScoreForProject(score: ScoreWire, stripTracks = false): ScoreWire {
  const cleanEvents = score.events.map((ev) => ({
    ...ev,
    source_refs: ev.source_refs ? ev.source_refs.map((r) => ({ ...r })) : [],
  }));
  const normalizedTracks =
    !stripTracks && score.editor_tracks_v1 !== undefined
      ? normalizeEditorTracks(score.editor_tracks_v1, cleanEvents)
      : undefined;
  const cleanedBase = stripPathsDeep({
    ...stripEditorTracks(score),
    measures: score.measures.map((m) => ({ ...m })),
    tempos: score.tempos.map((t) => ({ ...t })),
    events: cleanEvents,
    warnings: [...(score.warnings ?? [])],
    unsupported_issues: [...(score.unsupported_issues ?? [])],
    metadata: { ...(score.metadata ?? {}) },
  });
  return normalizedTracks
    ? { ...cleanedBase, editor_tracks_v1: normalizedTracks }
    : cleanedBase;
}

function assertValidScoreWire(raw: unknown, label: string, stripTracks = false): ScoreWire {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ProjectFormatError(`${label} 缺少有效的曲谱对象。`);
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schema_version !== 1) {
    throw new ProjectFormatError(`${label} 不受支持的 schema_version: ${String(obj.schema_version)}`);
  }
  if (!Array.isArray(obj.measures) || !Array.isArray(obj.tempos) || !Array.isArray(obj.events)) {
    throw new ProjectFormatError(`${label} 缺少 measures / tempos / events 数组。`);
  }
  if (!Array.isArray(obj.parts) || typeof obj.part_names !== "object" || obj.part_names === null) {
    throw new ProjectFormatError(`${label} 缺少有效的声部信息。`);
  }
  try {
    const zero = { n: 0n, d: 1n };
    parseFraction(obj.total_q as string | number);
    for (let i = 0; i < obj.measures.length; i += 1) {
      const m = obj.measures[i] as Record<string, unknown>;
      const startQ = parseFraction(m.start_q as string | number);
      const endQ = parseFraction(m.end_q as string | number);
      const lengthQ = parseFraction(m.length_q as string | number);
      const nominalQ = parseFraction(m.nominal_q as string | number);
      if (
        cmpFraction(nominalQ, zero) <= 0 ||
        cmpFraction(lengthQ, zero) <= 0 ||
        cmpFraction(endQ, startQ) <= 0
      ) {
        throw new Error("Non-positive measure span");
      }
    }
    for (let i = 0; i < obj.tempos.length; i += 1) {
      const t = obj.tempos[i] as Record<string, unknown>;
      parseFraction(t.onset_q as string | number);
      const bpm = parseFraction(t.quarter_bpm as string | number);
      if (cmpFraction(bpm, zero) <= 0) {
        throw new Error("Non-positive BPM");
      }
    }
    const seenIds = new Set<string>();
    for (let i = 0; i < obj.events.length; i += 1) {
      const ev = obj.events[i] as Record<string, unknown>;
      const id = typeof ev.id === "string" ? ev.id.trim() : "";
      if (!id || seenIds.has(id)) {
        throw new Error(`Invalid or duplicate event id at index ${i}`);
      }
      seenIds.add(id);
      if (typeof ev.midi !== "number" || !Number.isInteger(ev.midi) || ev.midi < 0 || ev.midi > 127) {
        throw new Error(`Invalid midi on event '${id}'`);
      }
      const onset = parseFraction(ev.onset_q as string | number);
      const dur = parseFraction(ev.duration_q as string | number);
      if (cmpFraction(onset, zero) < 0 || cmpFraction(dur, zero) <= 0) {
        throw new Error(`Invalid timing on event '${id}'`);
      }
    }
  } catch (err) {
    throw new ProjectFormatError(`${label} 分数拍或音符字段无效: ${String(err)}`);
  }

  return sanitizeScoreForProject(raw as ScoreWire, stripTracks);
}

function normalizePreviewSettings(raw: unknown): PreviewSettingsV1 {
  const src = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const timbre = normalizeAuditionTimbre(src.timbre, "music_box");
  const volume = typeof src.volume === "number" ? clampVolume(src.volume) : 0.75;
  const loopEnabled = Boolean(src.loopEnabled);
  const loopStartQ =
    typeof src.loopStartQ === "number" && Number.isFinite(src.loopStartQ)
      ? Math.max(0, src.loopStartQ)
      : 0;
  const loopEndQ =
    typeof src.loopEndQ === "number" && Number.isFinite(src.loopEndQ)
      ? Math.max(loopStartQ, src.loopEndQ)
      : Math.max(loopStartQ, 4);
  return {
    timbre,
    volume,
    loopEnabled,
    loopStartQ,
    loopEndQ,
  };
}

function readPhraseComparisons(raw: unknown): ProjectPhraseComparison[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new ProjectFormatError("工程的乐句对照列表格式无效。");
  const ids = new Set<string>();
  return raw.map((item, index) => {
    const label = `乐句对照 ${index + 1}`;
    if (
      !item || typeof item.id !== "string" || !item.id.trim() || ids.has(item.id) ||
      typeof item.name !== "string" || typeof item.slotKey !== "string" || !item.slotKey ||
      !Number.isSafeInteger(item.fromMeasure) || !Number.isSafeInteger(item.toMeasure) ||
      item.fromMeasure < 1 || item.toMeasure < item.fromMeasure
    ) throw new ProjectFormatError(`${label} 的标识或小节范围无效。`);
    ids.add(item.id);
    return {
      id: item.id,
      name: stripPathsDeep(item.name.trim()) || label,
      slotKey: item.slotKey,
      fromMeasure: item.fromMeasure,
      toMeasure: item.toMeasure,
      before: assertValidScoreWire(item.before, `${label} 原稿`),
      after: assertValidScoreWire(item.after, `${label} 改稿`),
      ...(typeof item.summary === "string" ? { summary: stripPathsDeep(item.summary) } : {}),
    };
  });
}

function normalizeEditorPosition(raw: unknown): ProjectEditorPosition | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const { playheadQ, trackId, view } = raw as Record<string, unknown>;
  if (typeof playheadQ !== "number" || !Number.isFinite(playheadQ) ||
    playheadQ < 0 || typeof trackId !== "string") return undefined;
  const position: ProjectEditorPosition = { playheadQ, trackId };
  if (view === "source" || view === "target" || view === "sparse" ||
    view === "flowing" || view === "custom_draft") position.view = view;
  return position;
}

function readNamedVersions(raw: unknown, projectId: string): ProjectNamedVersion[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new ProjectFormatError("工程的命名版本列表格式无效。");
  const ids = new Set<string>();
  return raw.map((item: unknown, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new ProjectFormatError(`命名版本 ${index + 1} 格式无效。`);
    }
    const { id, name, created_at, restored_from, snapshot } = item as Record<string, unknown>;
    if (typeof id !== "string" || !id.trim() || ids.has(id) || typeof name !== "string" || !name.trim()
      || typeof created_at !== "string" || !Number.isFinite(Date.parse(created_at))) {
      throw new ProjectFormatError(`命名版本 ${index + 1} 的名称、日期或标识无效。`);
    }
    ids.add(id);
    return {
      id,
      name: stripPathsDeep(name).trim() || "命名版本",
      created_at,
      ...(typeof restored_from === "string" ? { restored_from } : {}),
      snapshot: { ...readProject(snapshot, false), project_id: projectId },
    };
  });
}

function readProject(raw: unknown, includeVersions: boolean): ProjectV1 {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ProjectFormatError("工程文件根节点必须是 JSON 对象。");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schema_version !== 1) {
    throw new ProjectFormatError(`不支持的工程版本 schema_version=${String(obj.schema_version)}。`);
  }
  const activeRev = obj.active_revision;
  if (!activeRev || typeof activeRev !== "object" || Array.isArray(activeRev)) {
    throw new ProjectFormatError("工程文件缺少 active_revision 字段。");
  }
  const activeObj = activeRev as Record<string, unknown>;
  const activeScore = assertValidScoreWire(activeObj.score, "active_revision.score");

  let source: ProjectSourceV1 | null = null;
  if (obj.source !== null && obj.source !== undefined) {
    if (typeof obj.source !== "object" || Array.isArray(obj.source)) {
      throw new ProjectFormatError("工程文件 source 字段格式无效。");
    }
    const srcObj = obj.source as Record<string, unknown>;
    const kind = srcObj.kind === "midi" || srcObj.kind === "musicxml" ? srcObj.kind : null;
    if (!kind) {
      throw new ProjectFormatError("工程文件 source.kind 必须是 midi 或 musicxml。");
    }
    source = {
      filename: cleanFilenameOnly(String(srcObj.filename ?? "source"), "source"),
      kind,
      score: assertValidScoreWire(srcObj.score, "source.score", true),
    };
  }

  const variants: Record<string, ScoreWire> = {};
  if (obj.variants && typeof obj.variants === "object" && !Array.isArray(obj.variants)) {
    for (const [k, v] of Object.entries(obj.variants as Record<string, unknown>)) {
      if (v !== null && v !== undefined) {
        variants[k] = assertValidScoreWire(v, `variants.${k}`);
      }
    }
  }

  const modeRaw = obj.mode;
  const mode: ProjectV1["mode"] =
    modeRaw === "manual" || modeRaw === "arranged" || modeRaw === "draft_import"
      ? modeRaw
      : source
        ? "draft_import"
        : "manual";

  const rawSel = activeObj.arrange_selection;
  const arrangeSelection =
    rawSel && typeof rawSel === "object" && !Array.isArray(rawSel)
      ? {
          transpose: Number((rawSel as Record<string, unknown>).transpose ?? 0),
          timeScale: String((rawSel as Record<string, unknown>).timeScale ?? "1"),
          melodyPart: String((rawSel as Record<string, unknown>).melodyPart ?? ""),
          ...(typeof (rawSel as Record<string, unknown>).melodyStaff === "string"
            ? { melodyStaff: String((rawSel as Record<string, unknown>).melodyStaff) }
            : {}),
          ...(typeof (rawSel as Record<string, unknown>).melodyVoice === "string"
            ? { melodyVoice: String((rawSel as Record<string, unknown>).melodyVoice) }
            : {}),
        }
      : null;

  let arrangementGroups: ProjectArrangementGroupV1[] | undefined;
  if (Array.isArray(obj.arrangement_groups)) {
    arrangementGroups = obj.arrangement_groups.map((rawGrp, idx) => {
      if (!rawGrp || typeof rawGrp !== "object" || Array.isArray(rawGrp)) {
        throw new ProjectFormatError(`工程文件 arrangement_groups[${idx}] 格式无效。`);
      }
      const g = rawGrp as Record<string, unknown>;
      const groupId =
        typeof g.group_id === "string" && g.group_id.trim() ? g.group_id.trim() : `grp_${idx + 1}`;
      const snapsObj = (g.snapshots && typeof g.snapshots === "object" ? g.snapshots : {}) as Record<
        string,
        unknown
      >;
      const editedObj = (
        g.edited_variants && typeof g.edited_variants === "object" ? g.edited_variants : {}
      ) as Record<string, unknown>;

      const snapshots: ProjectArrangementGroupV1["snapshots"] = {};
      if (snapsObj.sparse) snapshots.sparse = assertValidScoreWire(snapsObj.sparse, `${groupId}.snapshots.sparse`, true);
      if (snapsObj.flowing) snapshots.flowing = assertValidScoreWire(snapsObj.flowing, `${groupId}.snapshots.flowing`, true);

      const editedVariants: ProjectArrangementGroupV1["edited_variants"] = {};
      if (editedObj.sparse) {
        editedVariants.sparse = assertValidScoreWire(editedObj.sparse, `${groupId}.edited_variants.sparse`);
      }
      if (editedObj.flowing) {
        editedVariants.flowing = assertValidScoreWire(editedObj.flowing, `${groupId}.edited_variants.flowing`);
      }

      return {
        group_id: groupId,
        label: (typeof g.label === "string" ? stripPathsDeep(g.label).trim() : "") || groupId,
        created_at: typeof g.created_at === "string" ? g.created_at : new Date().toISOString(),
        options: stripPathsDeep(
          (g.options && typeof g.options === "object" && !Array.isArray(g.options) ? g.options : {}) as Record<
            string,
            unknown
          >
        ),
        selected: stripPathsDeep(
          (g.selected && typeof g.selected === "object" && !Array.isArray(g.selected)
            ? g.selected
            : null) as Record<string, unknown> | null
        ),
        analysis: stripPathsDeep(
          (g.analysis && typeof g.analysis === "object" && !Array.isArray(g.analysis)
            ? g.analysis
            : {}) as Record<string, unknown>
        ),
        changes: stripPathsDeep(
          (g.changes && typeof g.changes === "object" && !Array.isArray(g.changes) ? g.changes : {}) as Record<
            string,
            unknown
          >
        ),
        snapshots,
        edited_variants: editedVariants,
        active_variant: g.active_variant === "flowing" ? "flowing" : "sparse",
      };
    });
  }

  let customDraft: ScoreWire | null | undefined;
  if (obj.custom_draft !== undefined) {
    customDraft = obj.custom_draft === null ? null : assertValidScoreWire(obj.custom_draft, "custom_draft");
  }

  let quantizedSource: ProjectQuantizedSourceV1 | null | undefined;
  if (obj.quantized_source !== undefined) {
    if (obj.quantized_source === null) {
      quantizedSource = null;
    } else if (typeof obj.quantized_source === "object" && !Array.isArray(obj.quantized_source)) {
      const qs = obj.quantized_source as Record<string, unknown>;
      quantizedSource = {
        grid_den: Math.max(1, Number(qs.grid_den ?? 4)),
        changed_count: Math.max(0, Number(qs.changed_count ?? 0)),
        score: assertValidScoreWire(qs.score, "quantized_source.score", true),
      };
    } else {
      throw new ProjectFormatError("工程文件 quantized_source 格式无效。");
    }
  }

  const activeVariantKey: ProjectVariantKey | null | undefined =
    obj.active_variant_key === "sparse" ||
    obj.active_variant_key === "flowing" ||
    obj.active_variant_key === "custom_draft"
      ? obj.active_variant_key
      : obj.active_variant_key === null
        ? null
        : undefined;

  const sourceRoles = sanitizeVoiceDraft(obj.source_roles_v1, source?.score ?? null);
  const comparisons = readPhraseComparisons(obj.phrase_comparisons);
  const editorPosition = normalizeEditorPosition(obj.editor_position);
  const projectId = typeof obj.project_id === "string" && obj.project_id.trim()
    ? obj.project_id.trim()
    : `proj_${Date.now()}`;
  const namedVersions = includeVersions ? readNamedVersions(obj.named_versions, projectId) : undefined;
  return {
    schema_version: 1,
    project_id: projectId,
    title:
      (typeof obj.title === "string"
        ? stripPathsDeep(obj.title).trim()
        : source?.filename
          ? stripPathsDeep(source.filename).trim()
          : "") || "未命名八音盒作品",
    updated_at:
      typeof obj.updated_at === "string" && obj.updated_at.trim()
        ? obj.updated_at
        : new Date().toISOString(),
    mode,
    source,
    variants,
    active_revision: {
      score: activeScore,
      melody_part:
        typeof activeObj.melody_part === "string" ? activeObj.melody_part : undefined,
      ...(typeof activeObj.melody_staff === "string" ? { melody_staff: activeObj.melody_staff } : {}),
      ...(typeof activeObj.melody_voice === "string" ? { melody_voice: activeObj.melody_voice } : {}),
      arrange_selection: arrangeSelection,
    },
    preview_settings: normalizePreviewSettings(obj.preview_settings),
    ...(arrangementGroups !== undefined ? { arrangement_groups: arrangementGroups } : {}),
    ...(obj.active_group_id !== undefined
      ? { active_group_id: typeof obj.active_group_id === "string" ? obj.active_group_id : null }
      : {}),
    ...(activeVariantKey !== undefined ? { active_variant_key: activeVariantKey } : {}),
    ...(customDraft !== undefined ? { custom_draft: customDraft } : {}),
    ...(quantizedSource !== undefined ? { quantized_source: quantizedSource } : {}),
    ...(sourceRoles ? { source_roles_v1: sourceRoles } : {}),
    ...(comparisons ? { phrase_comparisons: comparisons } : {}),
    ...(editorPosition ? { editor_position: editorPosition } : {}),
    ...(namedVersions ? { named_versions: namedVersions } : {}),
  };
}

export function validateAndSanitizeProject(raw: unknown): ProjectV1 {
  return readProject(raw, true);
}

export function buildProjectSnapshot(params: {
  projectId: string;
  title: string;
  mode: ProjectV1["mode"];
  source: ProjectSourceV1 | null;
  variants: Record<string, ScoreWire>;
  activeScore: ScoreWire;
  melodyPart?: string;
  melodyStaff?: string;
  melodyVoice?: string;
  arrangeSelection?: ProjectV1["active_revision"]["arrange_selection"];
  previewSettings: PreviewSettingsV1;
  arrangementGroups?: ProjectArrangementGroupV1[];
  activeGroupId?: string | null;
  activeVariantKey?: ProjectVariantKey | null;
  customDraft?: ScoreWire | null;
  quantizedSource?: ProjectQuantizedSourceV1 | null;
  sourceRoles?: VoiceDraft | null;
  phraseComparisons?: ProjectPhraseComparison[];
  editorPosition?: ProjectEditorPosition;
  namedVersions?: ProjectNamedVersion[];
}): ProjectV1 {
  const isManual = params.mode === "manual";
  return validateAndSanitizeProject({
    schema_version: 1,
    project_id: params.projectId,
    title: stripPathsDeep(params.title || "").trim() || "未命名八音盒作品",
    updated_at: new Date().toISOString(),
    mode: params.mode,
    source: isManual ? null : params.source,
    variants: isManual ? {} : params.variants,
    active_revision: {
      score: params.activeScore,
      melody_part: params.melodyPart,
      ...(params.melodyStaff !== undefined ? { melody_staff: params.melodyStaff } : {}),
      ...(params.melodyVoice !== undefined ? { melody_voice: params.melodyVoice } : {}),
      arrange_selection: params.arrangeSelection ?? null,
    },
    preview_settings: params.previewSettings,
    ...(params.arrangementGroups && params.arrangementGroups.length > 0 && !isManual
      ? { arrangement_groups: params.arrangementGroups }
      : {}),
    ...(params.activeGroupId !== undefined && !isManual ? { active_group_id: params.activeGroupId } : {}),
    ...(params.activeVariantKey !== undefined && !isManual
      ? { active_variant_key: params.activeVariantKey }
      : {}),
    ...(params.customDraft && !isManual ? { custom_draft: params.customDraft } : {}),
    ...(params.quantizedSource && !isManual ? { quantized_source: params.quantizedSource } : {}),
    ...(params.sourceRoles && !isManual ? { source_roles_v1: params.sourceRoles } : {}),
    ...(params.phraseComparisons?.length ? { phrase_comparisons: params.phraseComparisons } : {}),
    ...(params.editorPosition ? { editor_position: params.editorPosition } : {}),
    ...(params.namedVersions?.length ? { named_versions: params.namedVersions } : {}),
  });
}

export function serializeProjectFile(project: ProjectV1): string {
  const clean = validateAndSanitizeProject(project);
  return `${JSON.stringify(clean)}\n`;
}

function parseJson(rawJson: string): unknown {
  try {
    return JSON.parse(rawJson);
  } catch (err) {
    throw new ProjectFormatError(`工程文件 JSON 解析失败: ${String(err)}`);
  }
}

export function parseProjectFile(rawJson: string): ProjectV1 {
  return validateAndSanitizeProject(parseJson(rawJson));
}

// Small projects retain the plain JSON format understood by older workbenches.
async function compressLargeProject(plain: Blob): Promise<Blob | null> {
  if (plain.size < COMPRESSION_THRESHOLD || typeof CompressionStream === "undefined") return null;
  const zipped = await new Response(plain.stream().pipeThrough(new CompressionStream("gzip"))).blob();
  const envelope = {
    schema_version: 2,
    encoding: "gzip+base64",
    byte_length: plain.size,
    payload: await blobToBase64(zipped),
  };
  const packed = new Blob([JSON.stringify(envelope)], { type: "application/json;charset=utf-8" });
  return packed.size < plain.size ? packed : null;
}

export async function encodeProjectFile(project: ProjectV1): Promise<Blob> {
  const plain = new Blob([serializeProjectFile(project)], { type: "application/json;charset=utf-8" });
  return (await compressLargeProject(plain)) ?? plain;
}

export async function decodeProjectFile(file: Blob): Promise<ProjectV1> {
  const parsed = parseJson(await file.text());
  if (!parsed || typeof parsed !== "object" || !("schema_version" in parsed) || parsed.schema_version !== 2) {
    return validateAndSanitizeProject(parsed);
  }
  const entry = parsed as Record<string, unknown>;
  const size = entry.byte_length;
  if (entry.encoding !== "gzip+base64" || typeof entry.payload !== "string" ||
      typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) {
    throw new ProjectFormatError("工程压缩格式或长度无效。");
  }
  if (typeof DecompressionStream === "undefined") throw new ProjectFormatError("请用新版 Chrome 或 Edge 打开压缩工程。");
  let json: string;
  try {
    const binary = atob(entry.payload);
    const bytes = Uint8Array.from(binary, ch => ch.charCodeAt(0));
    let count = 0;
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))
      .pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          count += chunk.byteLength;
          if (count > size) throw new Error("length mismatch");
          controller.enqueue(chunk);
        },
      }));
    json = await new Response(stream).text();
    if (count !== size) throw new Error("length mismatch");
  } catch {
    throw new ProjectFormatError("工程压缩数据损坏或不完整。");
  }
  return parseProjectFile(json);
}

export function openProjectDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("当前环境不支持 IndexedDB 本地存储。"));
      return;
    }
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(DB_NAME, 1);
    } catch (err) {
      reject(err);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(PROJECT_STORE_NAME)) {
        db.createObjectStore(PROJECT_STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("打开 IndexedDB 失败。"));
    req.onblocked = () => reject(new Error("IndexedDB 打开被阻塞。"));
  });
}

function createIndexedDbStorageAdapter(): ProjectStorageAdapter {
  async function write(key: string, project: ProjectV1): Promise<void> {
    const packed = await compressLargeProject(new Blob([JSON.stringify(project)]));
    const db = await openProjectDatabase();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(PROJECT_STORE_NAME, "readwrite");
        const putReq = tx.objectStore(PROJECT_STORE_NAME).put(packed ?? project, key);
        putReq.onerror = () => reject(putReq.error ?? new Error("写入 IndexedDB 失败。"));
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("IndexedDB 事务失败。"));
        tx.onabort = () => reject(tx.error ?? new Error("IndexedDB 事务中止。"));
      });
    } finally {
      db.close();
    }
  }

  // A large compression job must not overtake a later edit or a switch of the active project.
  let pendingWrite = Promise.resolve();
  return {
    put(key: string, value: ProjectV1): Promise<void> {
      const next = pendingWrite.then(() => write(key, value));
      pendingWrite = next.catch(() => {});
      return next;
    },
    async get(key: string): Promise<ProjectV1 | null> {
      const db = await openProjectDatabase();
      try {
        const stored = await new Promise<ProjectV1 | Blob | null>((resolve, reject) => {
          const tx = db.transaction(PROJECT_STORE_NAME, "readonly");
          const store = tx.objectStore(PROJECT_STORE_NAME);
          const getReq = store.get(key);
          getReq.onsuccess = () => resolve(getReq.result ?? null);
          getReq.onerror = () => reject(getReq.error ?? new Error("读取 IndexedDB 失败。"));
          tx.onerror = () => reject(tx.error ?? new Error("IndexedDB 读取事务失败。"));
          tx.onabort = () => reject(tx.error ?? new Error("IndexedDB 读取事务中止。"));
        });
        return stored instanceof Blob ? await decodeProjectFile(stored) : stored;
      } finally {
        db.close();
      }
    },
  };
}

const defaultStorage = createIndexedDbStorageAdapter();

export async function saveProject(
  project: ProjectV1,
  storage: ProjectStorageAdapter = defaultStorage
): Promise<void> {
  const sanitized = validateAndSanitizeProject(project);
  await storage.put(RECENT_KEY, sanitized);
}

export async function loadRecentProject(
  storage: ProjectStorageAdapter = defaultStorage
): Promise<ProjectV1 | null> {
  let raw: ProjectV1 | null;
  try {
    raw = await storage.get(RECENT_KEY);
  } catch (error) {
    if (error instanceof ProjectFormatError) return null;
    throw error;
  }
  if (!raw) return null;
  try {
    return validateAndSanitizeProject(raw);
  } catch {
    return null;
  }
}
