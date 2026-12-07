import { buildTrackExportLayout, stripEditorTracks } from "./editorTracks";
import type { ArrangeResponseWire, IssueWire, ProfileWire, ScoreWire } from "./score";
import type { VoiceAnalysis, VoiceAssignment } from "./voiceRoles";

export class ApiError extends Error {
  status: number;
  code: string;
  issues: IssueWire[];
  revisionId?: string;
  report?: Record<string, unknown>;

  constructor(params: {
    status: number;
    code: string;
    message: string;
    issues?: IssueWire[];
    revisionId?: string;
    report?: Record<string, unknown>;
  }) {
    super(params.message);
    this.status = params.status;
    this.code = params.code;
    this.issues = params.issues ?? [];
    this.revisionId = params.revisionId;
    this.report = params.report;
  }
}

async function parseErrorResponse(res: Response): Promise<ApiError> {
  try {
    const body = (await res.json()) as {
      code?: string;
      message?: string;
      issues?: IssueWire[];
      revision_id?: string;
      report?: Record<string, unknown>;
    };
    return new ApiError({
      status: res.status,
      code: body.code || `http_${res.status}`,
      message: body.message || res.statusText || `HTTP ${res.status}`,
      issues: Array.isArray(body.issues) ? body.issues : [],
      revisionId: body.revision_id,
      report: body.report,
    });
  } catch {
    return new ApiError({
      status: res.status,
      code: `http_${res.status}`,
      message: res.statusText || `HTTP ${res.status}`,
    });
  }
}

export async function fetchProfile(): Promise<ProfileWire> {
  const res = await fetch("/api/v1/profile");
  if (!res.ok) throw await parseErrorResponse(res);
  return (await res.json()) as ProfileWire;
}

export async function importScoreFile(
  file: File,
  initialBpm?: string,
  choices: readonly string[] = []
): Promise<{ score: ScoreWire }> {
  const form = new FormData();
  form.append("file", file);
  for (const choice of choices) form.append("import_choice", choice);
  if (initialBpm !== undefined && initialBpm.trim() !== "") {
    form.append("initial_bpm", initialBpm.trim());
  }
  const res = await fetch("/api/v1/import", {
    method: "POST",
    body: form,
  });
  if (!res.ok) throw await parseErrorResponse(res);
  return (await res.json()) as { score: ScoreWire };
}

export interface ArrangeRequestOptions {
  texture?: "sparse" | "flowing" | "both";
  melody_part?: string;
  melody_staff?: string;
  melody_voice?: string;
  transpose?: number;
  time_scale?: string;
  source_roles?: VoiceAssignment[];
}

export async function analyzeVoiceRoles(source: ScoreWire, options?: Pick<ArrangeRequestOptions, "melody_part" | "melody_staff" | "melody_voice">): Promise<VoiceAnalysis> {
  const res = await fetch("/api/v1/analyze-voices", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ source: stripEditorTracks(source), options }),
  });
  if (!res.ok) throw await parseErrorResponse(res);
  return (await res.json()) as VoiceAnalysis;
}

export async function arrangeScoreRequest(
  source: ScoreWire,
  options: ArrangeRequestOptions
): Promise<ArrangeResponseWire> {
  const res = await fetch("/api/v1/arrange", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ source: stripEditorTracks(source), options }),
  });
  if (!res.ok) throw await parseErrorResponse(res);
  return (await res.json()) as ArrangeResponseWire;
}

export const arrangeSparse = arrangeScoreRequest;

export async function analyzeScore(
  score: ScoreWire,
  options?: {
    include_overview?: boolean;
    include_musicality?: boolean;
    from_measure?: number;
    to_measure?: number;
    include_harmony?: boolean;
  }
): Promise<{
  overview?: Record<string, unknown>;
  musicality?: Record<string, unknown>;
}> {
  const res = await fetch("/api/v1/analyze-score", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      score,
      include_overview: options?.include_overview ?? true,
      include_musicality: options?.include_musicality ?? true,
      ...(options?.from_measure !== undefined ? { from_measure: options.from_measure } : {}),
      ...(options?.to_measure !== undefined ? { to_measure: options.to_measure } : {}),
      include_harmony: options?.include_harmony ?? true,
    }),
  });
  if (!res.ok) throw await parseErrorResponse(res);
  return (await res.json()) as {
    overview?: Record<string, unknown>;
    musicality?: Record<string, unknown>;
  };
}

export async function validateRevision(
  revisionId: string,
  score: ScoreWire,
  includeMusicality = false
): Promise<{ revision_id: string; passed: boolean; issues: IssueWire[]; musicality?: Record<string, unknown> }> {
  const res = await fetch("/api/v1/validate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(
      includeMusicality
        ? { revision_id: revisionId, score, include_musicality: true }
        : { revision_id: revisionId, score: stripEditorTracks(score) }
    ),
  });
  if (!res.ok) throw await parseErrorResponse(res);
  return (await res.json()) as {
    revision_id: string;
    passed: boolean;
    issues: IssueWire[];
    musicality?: Record<string, unknown>;
  };
}

function filenameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const match = /filename="([^"]+)"/i.exec(header);
  return match?.[1] || fallback;
}

export async function exportRevision(
  revisionId: string,
  score: ScoreWire,
  fileFormat: "midi" | "musicxml" | "arrangement_midi",
  filenameHint?: string
): Promise<{ blob: Blob; filename: string; revisionId: string; readbackStatus: string }> {
  const wireFormat = fileFormat === "arrangement_midi" ? "midi" : fileFormat;
  const layout = fileFormat === "arrangement_midi" ? buildTrackExportLayout(score) : null;
  const res = await fetch(`/api/v1/export/${wireFormat}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ revision_id: revisionId, score: stripEditorTracks(score), ...(layout ? {
      layout: "arrangement", track_layout: layout,
    } : {}), ...(filenameHint ? { filename: filenameHint } : {}) }),
  });
  if (!res.ok) throw await parseErrorResponse(res);
  const blob = await res.blob();
  const ext = wireFormat === "midi" ? ".mid" : ".musicxml";
  const filename = filenameFromDisposition(
    res.headers.get("Content-Disposition"),
    `musicbox_${revisionId}${ext}`
  );
  return {
    blob,
    filename,
    revisionId: res.headers.get("X-Revision-Id") || revisionId,
    readbackStatus: res.headers.get("X-Readback-Status") || "pass",
  };
}

export type SaveFileKind = "project" | "midi" | "arrangement_midi" | "musicxml" | "wav";

export type SaveFileOutcome =
  | { status: "saved"; filename: string }
  | { status: "cancelled"; filename: string }
  | { status: "error"; filename: string; error: string };

export interface PyWebViewDesktopApi {
  save_workbench_file?: (
    kind: SaveFileKind,
    suggestedFilename: string,
    contentBase64: string
  ) => Promise<{ status?: string; filename?: string; error?: string }>;
  report_draft_state?: (
    pending: boolean,
    failed: boolean,
    error?: string
  ) => Promise<{ accepted?: boolean }>;
  get_desktop_info?: () => Promise<Record<string, unknown>>;
}

declare global {
  interface Window {
    pywebview?: {
      api?: PyWebViewDesktopApi;
    };
  }
}

export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + chunkSize));
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(""));
}

async function getPyWebViewDesktopApi(): Promise<PyWebViewDesktopApi | null> {
  if (typeof window === "undefined") return null;
  if (window.pywebview?.api?.save_workbench_file) {
    return window.pywebview.api;
  }
  if (!("pywebview" in window)) {
    return null;
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.removeEventListener("pywebviewready", finish);
      resolve();
    };
    window.addEventListener("pywebviewready", finish, { once: true });
    window.setTimeout(finish, 800);
  });
  return window.pywebview?.api?.save_workbench_file ? window.pywebview.api : null;
}

export function reportDesktopDraftState(pending: boolean, failed: boolean, error = ""): void {
  if (typeof window === "undefined") return;
  const reporter = window.pywebview?.api?.report_draft_state;
  if (!reporter) return;
  void reporter(pending, failed, error).catch(() => {
    // Ignore transient bridge errors during teardown
  });
}

export function triggerBrowserDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function saveClientFile(
  blob: Blob,
  filename: string,
  kind: SaveFileKind
): Promise<SaveFileOutcome> {
  const desktopApi = await getPyWebViewDesktopApi();
  if (!desktopApi?.save_workbench_file) {
    triggerBrowserDownload(blob, filename);
    return { status: "saved", filename };
  }
  try {
    const contentB64 = await blobToBase64(blob);
    const res = await desktopApi.save_workbench_file(kind, filename, contentB64);
    if (res?.status === "saved") {
      return { status: "saved", filename: res.filename || filename };
    }
    if (res?.status === "cancelled") {
      return { status: "cancelled", filename };
    }
    return {
      status: "error",
      filename,
      error: res?.error || "桌面端文件保存失败。",
    };
  } catch (err) {
    return {
      status: "error",
      filename,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
