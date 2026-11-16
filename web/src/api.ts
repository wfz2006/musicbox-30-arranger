import type { ArrangeResponseWire, IssueWire, ProfileWire, ScoreWire } from "./score";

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
  initialBpm?: string
): Promise<{ score: ScoreWire }> {
  const form = new FormData();
  form.append("file", file);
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
}

export async function arrangeScoreRequest(
  source: ScoreWire,
  options: ArrangeRequestOptions
): Promise<ArrangeResponseWire> {
  const res = await fetch("/api/v1/arrange", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ source, options }),
  });
  if (!res.ok) throw await parseErrorResponse(res);
  return (await res.json()) as ArrangeResponseWire;
}

export const arrangeSparse = arrangeScoreRequest;

export async function validateRevision(
  revisionId: string,
  score: ScoreWire
): Promise<{ revision_id: string; passed: boolean; issues: IssueWire[] }> {
  const res = await fetch("/api/v1/validate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ revision_id: revisionId, score }),
  });
  if (!res.ok) throw await parseErrorResponse(res);
  return (await res.json()) as { revision_id: string; passed: boolean; issues: IssueWire[] };
}

function filenameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const match = /filename="([^"]+)"/i.exec(header);
  return match?.[1] || fallback;
}

export async function exportRevision(
  revisionId: string,
  score: ScoreWire,
  fileFormat: "midi" | "musicxml"
): Promise<{ blob: Blob; filename: string; revisionId: string; readbackStatus: string }> {
  const res = await fetch(`/api/v1/export/${fileFormat}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ revision_id: revisionId, score }),
  });
  if (!res.ok) throw await parseErrorResponse(res);
  const blob = await res.blob();
  const ext = fileFormat === "midi" ? ".mid" : ".musicxml";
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
