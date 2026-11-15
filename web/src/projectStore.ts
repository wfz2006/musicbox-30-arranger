import { clampVolume, type AuditionTimbre } from "./playback";
import { cmpFraction, parseFraction, type ScoreWire } from "./score";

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

export interface ProjectV1 {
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
    arrange_selection?: {
      transpose: number;
      timeScale: string;
      melodyPart: string;
    } | null;
  };
  preview_settings: PreviewSettingsV1;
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
const STORE_NAME = "projects";
const RECENT_KEY = "recent_project";

const ALLOWED_TIMBRES = new Set<AuditionTimbre>(["music_box", "piano", "glockenspiel"]);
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

export function sanitizeScoreForProject(score: ScoreWire): ScoreWire {
  return stripPathsDeep({
    ...score,
    measures: score.measures.map((m) => ({ ...m })),
    tempos: score.tempos.map((t) => ({ ...t })),
    events: score.events.map((ev) => ({
      ...ev,
      source_refs: ev.source_refs ? ev.source_refs.map((r) => ({ ...r })) : [],
    })),
    warnings: [...(score.warnings ?? [])],
    unsupported_issues: [...(score.unsupported_issues ?? [])],
    metadata: { ...(score.metadata ?? {}) },
  });
}

function assertValidScoreWire(raw: unknown, label: string): ScoreWire {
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
    parseFraction(obj.total_q as string | number);
    for (let i = 0; i < obj.measures.length; i += 1) {
      const m = obj.measures[i] as Record<string, unknown>;
      parseFraction(m.start_q as string | number);
      parseFraction(m.end_q as string | number);
      parseFraction(m.length_q as string | number);
      parseFraction(m.nominal_q as string | number);
    }
    for (let i = 0; i < obj.tempos.length; i += 1) {
      const t = obj.tempos[i] as Record<string, unknown>;
      parseFraction(t.onset_q as string | number);
      const bpm = parseFraction(t.quarter_bpm as string | number);
      if (cmpFraction(bpm, { n: 0n, d: 1n }) <= 0) {
        throw new Error("Non-positive BPM");
      }
    }
    const seenIds = new Set<string>();
    const zero = { n: 0n, d: 1n };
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

  return sanitizeScoreForProject(raw as ScoreWire);
}

function normalizePreviewSettings(raw: unknown): PreviewSettingsV1 {
  const src = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const timbreRaw = src.timbre as AuditionTimbre;
  const timbre: AuditionTimbre = ALLOWED_TIMBRES.has(timbreRaw) ? timbreRaw : "music_box";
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

export function validateAndSanitizeProject(raw: unknown): ProjectV1 {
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
      score: assertValidScoreWire(srcObj.score, "source.score"),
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
        }
      : null;

  return {
    schema_version: 1,
    project_id:
      typeof obj.project_id === "string" && obj.project_id.trim()
        ? obj.project_id.trim()
        : `proj_${Date.now()}`,
    title: cleanFilenameOnly(
      typeof obj.title === "string" ? obj.title : source?.filename ?? "未命名八音盒作品",
      "未命名八音盒作品"
    ),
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
      arrange_selection: arrangeSelection,
    },
    preview_settings: normalizePreviewSettings(obj.preview_settings),
  };
}

export function buildProjectSnapshot(params: {
  projectId: string;
  title: string;
  mode: ProjectV1["mode"];
  source: ProjectSourceV1 | null;
  variants: Record<string, ScoreWire>;
  activeScore: ScoreWire;
  melodyPart?: string;
  arrangeSelection?: ProjectV1["active_revision"]["arrange_selection"];
  previewSettings: PreviewSettingsV1;
}): ProjectV1 {
  const isManual = params.mode === "manual";
  return validateAndSanitizeProject({
    schema_version: 1,
    project_id: params.projectId,
    title: cleanFilenameOnly(params.title, "未命名八音盒作品"),
    updated_at: new Date().toISOString(),
    mode: params.mode,
    source: isManual ? null : params.source,
    variants: isManual ? {} : params.variants,
    active_revision: {
      score: params.activeScore,
      melody_part: params.melodyPart,
      arrange_selection: params.arrangeSelection ?? null,
    },
    preview_settings: params.previewSettings,
  });
}

export function serializeProjectFile(project: ProjectV1): string {
  const clean = validateAndSanitizeProject(project);
  return `${JSON.stringify(clean, null, 2)}\n`;
}

export function parseProjectFile(rawJson: string): ProjectV1 {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new ProjectFormatError(`工程文件 JSON 解析失败: ${String(err)}`);
  }
  return validateAndSanitizeProject(parsed);
}

function createIndexedDbStorageAdapter(): ProjectStorageAdapter {
  const openDatabase = (): Promise<IDBDatabase> => {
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
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error("打开 IndexedDB 失败。"));
      req.onblocked = () => reject(new Error("IndexedDB 打开被阻塞。"));
    });
  };

  return {
    async put(key: string, value: ProjectV1): Promise<void> {
      const db = await openDatabase();
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, "readwrite");
          const store = tx.objectStore(STORE_NAME);
          const putReq = store.put(value, key);
          putReq.onerror = () => reject(putReq.error ?? new Error("写入 IndexedDB 失败。"));
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error ?? new Error("IndexedDB 事务失败。"));
          tx.onabort = () => reject(tx.error ?? new Error("IndexedDB 事务中止。"));
        });
      } finally {
        db.close();
      }
    },
    async get(key: string): Promise<ProjectV1 | null> {
      const db = await openDatabase();
      try {
        return await new Promise<ProjectV1 | null>((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, "readonly");
          const store = tx.objectStore(STORE_NAME);
          const getReq = store.get(key);
          getReq.onsuccess = () => resolve((getReq.result as ProjectV1 | undefined) ?? null);
          getReq.onerror = () => reject(getReq.error ?? new Error("读取 IndexedDB 失败。"));
          tx.onerror = () => reject(tx.error ?? new Error("IndexedDB 读取事务失败。"));
          tx.onabort = () => reject(tx.error ?? new Error("IndexedDB 读取事务中止。"));
        });
      } finally {
        db.close();
      }
    },
  };
}

export async function saveProject(
  project: ProjectV1,
  storage: ProjectStorageAdapter = createIndexedDbStorageAdapter()
): Promise<void> {
  const sanitized = validateAndSanitizeProject(project);
  await storage.put(RECENT_KEY, sanitized);
}

export async function loadRecentProject(
  storage: ProjectStorageAdapter = createIndexedDbStorageAdapter()
): Promise<ProjectV1 | null> {
  const raw = await storage.get(RECENT_KEY);
  if (!raw) return null;
  try {
    return validateAndSanitizeProject(raw);
  } catch {
    return null;
  }
}
