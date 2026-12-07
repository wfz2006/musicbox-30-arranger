import {
  formatCollabSlotKey,
  type AgentEditOp,
  type AgentEditStats,
  type CollabRevisionBinding,
} from "./agentEdits";
import {
  getNormalizedTracksForScore,
  getTrackNoteCounts,
  resolveNoteTrackId,
} from "./editorTracks";
import { collectLiveMechanismHints } from "./liveMechanismHints";
import {
  addFraction,
  cmpFraction,
  formatFraction,
  midiToName,
  normalizeFraction,
  parseFraction,
  subFraction,
  type FractionVal,
  type IssueWire,
  type ProfileWire,
  type ScoreWire,
  type WorkbenchRevisionState,
} from "./score";

export const MAX_INSPECT_MEASURES = 16;
export const MAX_INSPECT_PAGE_NOTES = 256;
export const MAX_RECEIPT_LIVE_HINTS = 24;

export type AgentCollabStatus = "off" | "pairing" | "connected" | "paused";

export type AgentDisconnectCategory =
  | "transient_comm_drop"
  | "timeout_evicted"
  | "score_or_view_switched"
  | "user_disconnected"
  | "process_restarted"
  | "session_closed";

export interface AgentDisconnectInfo {
  category: AgentDisconnectCategory;
  categoryLabel: string;
  reasonCode: string;
  timestamp: string;
  message: string;
  recoverable: boolean;
  slotKey?: string;
  slotLabel?: string;
}

export interface AgentDiagnosticLogEntry {
  timestamp: string;
  reasonCode: string;
  transition: string;
  message: string;
}

export interface AgentActivityEntry {
  id: string;
  requestId: string;
  timestamp: string;
  reason: string;
  status: "applied" | "no_change" | "rejected" | "proposed";
  summaryText: string;
  errorCode?: string;
  errorMessage?: string;
  affectedMeasures: number[];
  focusOnsetQ: string | null;
  focusMidi: number | null;
  focusNoteId: string | null;
}

export interface AgentWindowSessionInfo {
  windowId: string;
  windowToken: string;
  pairCode: string | null;
  pairExpiresAtMs: number | null;
  status: Exclude<AgentCollabStatus, "off">;
  allowSourceRead: boolean;
  authEpoch: number;
  slotLabel: string;
  statusNote: string | null;
  authorizedProjectId?: string;
  authorizedSlotKey?: string;
  authorizedSlotLabel?: string;
  serverBootId?: string | null;
  sourceViewHold?: boolean;
  preSourceUserPaused?: boolean;
  userPaused?: boolean;
  recovering?: boolean;
  recoveryCount?: number;
}

export interface PolledAgentCommand {
  command_id: string;
  kind: "get_context" | "get_overview" | "inspect_score" | "apply_batch" | "validate" | "arrange_preview";
  auth_epoch: number;
  allow_source_read: boolean;
  expires_at: number;
  expires_in_ms?: number;
  command_ttl_ms?: number;
  payload: Record<string, unknown>;
}

export interface InspectCursorPayload {
  target: "working" | "source";
  revision: string;
  from_measure: number;
  to_measure: number;
  track_id: string | null;
  offset: number;
}

function encodeCursor(cursor: InspectCursorPayload): string {
  const bytes = new TextEncoder().encode(JSON.stringify(cursor));
  let bin = "";
  for (const b of bytes) {
    bin += String.fromCharCode(b);
  }
  return `w8c_${btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "")}`;
}

function decodeCursor(raw: string): InspectCursorPayload | null {
  if (!raw.startsWith("w8c_")) return null;
  try {
    const b64 = raw.slice(4).replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "===".slice((b64.length + 3) % 4);
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
    if (
      (parsed.target !== "working" && parsed.target !== "source") ||
      typeof parsed.revision !== "string" ||
      typeof parsed.from_measure !== "number" ||
      typeof parsed.to_measure !== "number" ||
      (parsed.track_id !== null && typeof parsed.track_id !== "string") ||
      typeof parsed.offset !== "number" ||
      !Number.isInteger(parsed.offset) ||
      parsed.offset < 0
    ) {
      return null;
    }
    return {
      target: parsed.target,
      revision: parsed.revision,
      from_measure: parsed.from_measure,
      to_measure: parsed.to_measure,
      track_id: parsed.track_id,
      offset: parsed.offset,
    };
  } catch {
    return null;
  }
}

export function resolveEventMeasureNumber(score: ScoreWire, onsetQStr: string): number {
  if (score.measures.length === 0) return 1;
  let onsetFrac: FractionVal;
  try {
    onsetFrac = parseFraction(onsetQStr);
  } catch {
    return 1;
  }
  for (const m of score.measures) {
    try {
      const start = parseFraction(m.start_q);
      const end = parseFraction(m.end_q);
      if (cmpFraction(onsetFrac, start) >= 0 && cmpFraction(onsetFrac, end) < 0) {
        return m.measure_index + 1;
      }
    } catch {
      continue;
    }
  }
  const last = score.measures[score.measures.length - 1];
  return last ? last.measure_index + 1 : 1;
}

export function serializeIssueHintForAgent(issue: IssueWire): Record<string, unknown> {
  const out: Record<string, unknown> = {
    code: issue.code,
    message: issue.message,
    event_ids: [...issue.event_ids],
  };
  if (issue.midi !== undefined) out.midi = issue.midi;
  if (issue.pitch !== undefined) out.pitch = issue.pitch;
  if (issue.onset_q !== undefined) out.onset_q = issue.onset_q;
  if (issue.previous_onset_q !== undefined) out.previous_onset_q = issue.previous_onset_q;
  if (issue.gap_q !== undefined) out.gap_q = issue.gap_q;
  if (issue.quarter_bpm !== undefined) out.quarter_bpm = issue.quarter_bpm;
  return out;
}

export function buildAgentApplyReceiptLiveHints(
  score: ScoreWire | null | undefined,
  profile: ProfileWire,
  revision: string,
  maxHints = MAX_RECEIPT_LIVE_HINTS
): {
  live_hint_count: number;
  live_hint_total: number;
  live_hints_truncated: boolean;
  live_hints_revision: string;
  live_hints: Record<string, unknown>[];
} {
  const allHints = score ? collectLiveMechanismHints(score, profile) : [];
  const cap = Math.max(1, Math.trunc(maxHints));
  const sliced = allHints.slice(0, cap).map(serializeIssueHintForAgent);
  return {
    live_hint_count: allHints.length,
    live_hint_total: allHints.length,
    live_hints_truncated: allHints.length > cap,
    live_hints_revision: revision,
    live_hints: sliced,
  };
}

export function isWindowAuthOutcomeSuperseded(params: {
  startedWindowToken: string;
  sentAuthEpoch: number;
  sentPaused?: boolean;
  currentSession: AgentWindowSessionInfo | null;
  currentAuthEpoch: number;
  currentUserPaused: boolean;
}): boolean {
  const {
    startedWindowToken,
    sentAuthEpoch,
    sentPaused,
    currentSession,
    currentAuthEpoch,
    currentUserPaused,
  } = params;
  if (!currentSession || currentSession.windowToken !== startedWindowToken) {
    return true;
  }
  if (currentAuthEpoch !== sentAuthEpoch) {
    return true;
  }
  if (sentPaused === false && (currentUserPaused || Boolean(currentSession.sourceViewHold))) {
    return true;
  }
  return false;
}

export function classifyAgentDisconnect(
  reasonCode: string,
  customMessage?: string,
  extra?: { slotKey?: string; slotLabel?: string; recoverable?: boolean }
): AgentDisconnectInfo {
  const code = (reasonCode || "SESSION_CLOSED").trim().toUpperCase();
  const timestamp = new Date().toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });

  if (code === "HEARTBEAT_TIMEOUT_SUSPECTED_SUSPEND" || code === "TRANSIENT_COMM_DROP" || code === "SESSION_SUSPENDED") {
    return {
      category: "transient_comm_drop",
      categoryLabel: "短暂通信中断",
      reasonCode: code,
      timestamp,
      message: customMessage || "窗口通信短暂中断或曾休眠，正在有限恢复期内等待重连。",
      recoverable: extra?.recoverable ?? true,
      slotKey: extra?.slotKey,
      slotLabel: extra?.slotLabel,
    };
  }
  if (
    code === "RECOVERY_GRACE_EXPIRED" ||
    code === "HEARTBEAT_TIMEOUT_EVICTED" ||
    code === "WINDOW_REPLACED_BY_NEW_OPEN" ||
    code === "WINDOW_OFFLINE"
  ) {
    return {
      category: "timeout_evicted",
      categoryLabel: "超时回收",
      reasonCode: code,
      timestamp,
      message: customMessage || "通信长期中断已超过恢复期限，原连接已回收，请重新配对。",
      recoverable: false,
      slotKey: extra?.slotKey,
      slotLabel: extra?.slotLabel,
    };
  }
  if (code === "VIEW_SWITCHED" || code === "PROJECT_SWITCHED" || code === "SCORE_SWITCHED") {
    return {
      category: "score_or_view_switched",
      categoryLabel: "切谱 / 切换目标",
      reasonCode: code,
      timestamp,
      message: customMessage || "已切换工程或另一可编辑版本，原 AI 协作会话已安全关闭。",
      recoverable: false,
      slotKey: extra?.slotKey,
      slotLabel: extra?.slotLabel,
    };
  }
  if (code === "PROCESS_RESTARTED" || code === "SERVER_RESTARTED") {
    return {
      category: "process_restarted",
      categoryLabel: "进程重启",
      reasonCode: code,
      timestamp,
      message: customMessage || "工作台后台进程已重启，原会话凭据失效；请重新开启配对。",
      recoverable: false,
      slotKey: extra?.slotKey,
      slotLabel: extra?.slotLabel,
    };
  }
  if (code === "USER_DISCONNECTED") {
    return {
      category: "user_disconnected",
      categoryLabel: "用户断开",
      reasonCode: code,
      timestamp,
      message: customMessage || "用户已在工作台主动断开 AI 协作会话。",
      recoverable: false,
      slotKey: extra?.slotKey,
      slotLabel: extra?.slotLabel,
    };
  }
  return {
    category: "session_closed",
    categoryLabel: "会话已失效",
    reasonCode: code,
    timestamp,
    message: customMessage || "原 AI 协作会话已失效，可重新生成配对码连接。",
    recoverable: false,
    slotKey: extra?.slotKey,
    slotLabel: extra?.slotLabel,
  };
}

export function buildAgentContextData(params: {
  collabBinding: CollabRevisionBinding;
  activeView: string;
  slotLabel: string;
  authorizedSlotLabel?: string;
  viewingSource?: boolean;
  projectTitle: string;
  paused: boolean;
  allowSourceRead: boolean;
  hasSourceScore: boolean;
  sourceScore: ScoreWire | null;
  targetRevision: WorkbenchRevisionState | null;
  activeTrackId: string;
  profile: ProfileWire;
  liveHints: readonly IssueWire[];
  arrangementSummary?: Record<string, unknown> | null;
  phraseCandidates?: ReadonlyArray<{ id: string; name: string; summary: string }>;
}): Record<string, unknown> {
  const {
    collabBinding,
    activeView,
    slotLabel,
    authorizedSlotLabel,
    viewingSource = false,
    projectTitle,
    paused,
    allowSourceRead,
    hasSourceScore,
    sourceScore,
    targetRevision,
    activeTrackId,
    profile,
    liveHints,
    arrangementSummary = null,
    phraseCandidates = [],
  } = params;
  const score = targetRevision?.score ?? null;
  const editable = activeView !== "source" && Boolean(targetRevision) && collabBinding.editable;
  const tracksMeta = score ? getNormalizedTracksForScore(score) : null;
  const trackCounts = score ? getTrackNoteCounts(score) : {};
  const maxMeasureHeaders = 64;

  return {
    window_id: collabBinding.windowId,
    slot: formatCollabSlotKey(activeView, null) === "source" ? "source" : activeView,
    slot_label: slotLabel,
    ...(authorizedSlotLabel ? { authorized_slot_label: authorizedSlotLabel } : {}),
    viewing_source: viewingSource,
    project_title: projectTitle,
    editable,
    paused,
    auth_epoch: collabBinding.authEpoch,
    revision: editable ? collabBinding.token : null,
    physical_revision_id: editable ? targetRevision?.revisionId ?? null : null,
    allow_source_read: allowSourceRead,
    has_source_score: hasSourceScore,
    ...(allowSourceRead && sourceScore
      ? {
          source_summary: {
            measure_count: sourceScore.measure_count,
            total_q: sourceScore.total_q,
            note_count: sourceScore.event_count,
          },
        }
      : {}),
    measure_count: score?.measure_count ?? 0,
    total_q: score?.total_q ?? "0",
    note_count: score?.event_count ?? 0,
    tempos: (score?.tempos ?? []).map((t) => ({
      onset_q: t.onset_q,
      quarter_bpm: t.quarter_bpm,
    })),
    measures: (score?.measures ?? []).slice(0, maxMeasureHeaders).map((m) => ({
      measure: m.measure_index + 1,
      label: m.measure,
      start_q: m.start_q,
      end_q: m.end_q,
      length_q: m.length_q,
      beats: m.beats,
      beat_type: m.beat_type,
    })),
    measures_truncated: (score?.measures.length ?? 0) > maxMeasureHeaders,
    active_track_id: activeTrackId,
    tracks: tracksMeta
      ? tracksMeta.tracks.map((t) => ({
          id: t.id,
          name: t.name,
          note_count: trackCounts[t.id] ?? 0,
          timbre: t.timbre,
          volume: t.volume,
          mute: t.mute,
          solo: t.solo,
        }))
      : [],
    validation: targetRevision
      ? {
          status: targetRevision.validation.status,
          passed: targetRevision.validation.passed,
          issue_count: targetRevision.validation.issues.length,
        }
      : null,
    live_hint_count: liveHints.length,
    live_hint_total: liveHints.length,
    live_hints_truncated: liveHints.length > MAX_RECEIPT_LIVE_HINTS,
    live_hints: liveHints.slice(0, MAX_RECEIPT_LIVE_HINTS).map(serializeIssueHintForAgent),
    ...(arrangementSummary ? { arrangement_summary: arrangementSummary } : {}),
    ...(phraseCandidates.length > 0 ? { phrase_candidates: phraseCandidates.slice(0, 12) } : {}),
    profile,
    capabilities: {
      tools: [
        "musicbox_get_context",
        "musicbox_get_overview",
        "musicbox_inspect_score",
        "musicbox_apply_batch",
        "musicbox_validate",
        "musicbox_arrange_preview",
        "musicbox_request_status",
      ],
      operations: [
        "add_note",
        "update_note",
        "delete_note",
        "assign_track",
        "append_measures",
        "clear_range",
        "copy_range",
        "transpose_range",
        "set_velocity_curve",
        "set_tempo",
        "create_track",
        "propose_phrase",
      ],
      supports_dry_run: true,
      max_ops_per_batch: 128,
      max_append_measures_per_op: 32,
      max_inspect_measures: MAX_INSPECT_MEASURES,
      max_inspect_notes_per_page: MAX_INSPECT_PAGE_NOTES,
    },
  };
}

export function inspectScoreSlice(params: {
  target: "working" | "source";
  fromMeasure: number;
  toMeasure: number;
  trackId?: string;
  cursor?: string;
  pageLimit?: number;
  includeSourceRefs?: boolean;
  includeOccupancy?: boolean;
  allowSourceRead: boolean;
  workingScore: ScoreWire | null;
  workingRevision: string | null;
  sourceScore: ScoreWire | null;
  sourceRevision: string;
}): { ok: true; data: Record<string, unknown> } | { ok: false; error: { code: string; message: string; revision?: string } } {
  const {
    target,
    fromMeasure,
    toMeasure,
    trackId,
    cursor,
    pageLimit = MAX_INSPECT_PAGE_NOTES,
    includeSourceRefs = false,
    includeOccupancy = false,
    allowSourceRead,
    workingScore,
    workingRevision,
    sourceScore,
    sourceRevision,
  } = params;

  if (!Number.isInteger(fromMeasure) || !Number.isInteger(toMeasure) || fromMeasure < 1 || toMeasure < fromMeasure) {
    return {
      ok: false,
      error: { code: "INVALID_OPERATION", message: "from_measure 与 to_measure 必须是有效正整数且满足 from <= to。" },
    };
  }
  if (toMeasure - fromMeasure + 1 > MAX_INSPECT_MEASURES) {
    return {
      ok: false,
      error: { code: "INVALID_OPERATION", message: `单次最多读取 ${MAX_INSPECT_MEASURES} 个小节。` },
    };
  }

  let score: ScoreWire | null = null;
  let boundRevision = "";
  if (target === "source") {
    if (!allowSourceRead) {
      return {
        ok: false,
        error: { code: "SOURCE_READ_NOT_ALLOWED", message: "当前连接未授权查看关联原谱。" },
      };
    }
    if (!sourceScore) {
      return {
        ok: false,
        error: { code: "NO_SOURCE_SCORE", message: "当前工程没有关联的原谱。" },
      };
    }
    if (trackId) {
      return {
        ok: false,
        error: { code: "INVALID_OPERATION", message: "原谱只读查询不支持按工作台试听轨过滤。" },
      };
    }
    score = sourceScore;
    boundRevision = sourceRevision;
  } else {
    if (!workingScore || !workingRevision) {
      return {
        ok: false,
        error: { code: "NO_EDITABLE_SCORE", message: "当前没有可读取的可编辑目标谱。" },
      };
    }
    score = workingScore;
    boundRevision = workingRevision;
  }

  const normalizedTrackFilter = trackId?.trim() || null;
  if (normalizedTrackFilter && target === "working") {
    const meta = getNormalizedTracksForScore(score);
    if (!meta.tracks.some((t) => t.id === normalizedTrackFilter)) {
      return {
        ok: false,
        error: { code: "UNKNOWN_TRACK", message: `未知音轨 '${normalizedTrackFilter}'。`, revision: boundRevision },
      };
    }
  }

  let offset = 0;
  if (cursor) {
    const decoded = decodeCursor(cursor);
    if (!decoded) {
      return {
        ok: false,
        error: { code: "INVALID_CURSOR", message: "分页游标格式无效。", revision: boundRevision },
      };
    }
    if (
      decoded.target !== target ||
      decoded.revision !== boundRevision ||
      decoded.from_measure !== fromMeasure ||
      decoded.to_measure !== toMeasure ||
      decoded.track_id !== normalizedTrackFilter
    ) {
      return {
        ok: false,
        error: {
          code: "REVISION_CONFLICT",
          message: "分页游标对应的谱面版本或查询条件已变化，请不带 cursor 从首页重查。",
          revision: boundRevision,
        },
      };
    }
    offset = decoded.offset;
  }

  const effectiveLimit = Math.max(1, Math.min(MAX_INSPECT_PAGE_NOTES, Math.trunc(pageLimit)));
  const matchedNotes: Array<Record<string, unknown>> = [];
  for (const ev of score.events) {
    const measureNum = resolveEventMeasureNumber(score, ev.onset_q);
    if (measureNum < fromMeasure || measureNum > toMeasure) continue;
    const noteTrackId = target === "working" ? resolveNoteTrackId(score, ev) : ev.role === "accompaniment" ? "accompaniment" : "melody";
    if (normalizedTrackFilter && noteTrackId !== normalizedTrackFilter) continue;
    const bar = score.measures[measureNum - 1];
    let measureOffsetStr = "0";
    let beatInMeasureStr = "1";
    let onStrongBeat = false;
    if (bar) {
      try {
        const onsetFrac = parseFraction(ev.onset_q);
        const relFrac = subFraction(onsetFrac, parseFraction(bar.start_q));
        measureOffsetStr = formatFraction(relFrac);
        const beatScale = normalizeFraction(BigInt(bar.beat_type || 4), 4n);
        const beatZeroBased = normalizeFraction(relFrac.n * beatScale.n, relFrac.d * beatScale.d);
        const beatOneBased = addFraction(beatZeroBased, { n: 1n, d: 1n });
        beatInMeasureStr = formatFraction(beatOneBased);
        const isDownbeat = relFrac.n === 0n;
        const isHalfBarStrong =
          bar.beats === 4 && bar.beat_type === 4 && cmpFraction(relFrac, { n: 2n, d: 1n }) === 0;
        onStrongBeat = isDownbeat || isHalfBarStrong;
      } catch {
        // Keep defaults on malformed measure boundary
      }
    }
    matchedNotes.push({
      id: ev.id,
      midi: ev.midi,
      pitch: midiToName(ev.midi),
      onset_q: ev.onset_q,
      duration_q: ev.duration_q,
      velocity: ev.velocity ?? 90,
      measure: measureNum,
      measure_offset_q: measureOffsetStr,
      beat_in_measure: beatInMeasureStr,
      on_strong_beat: onStrongBeat,
      track_id: noteTrackId,
      role: ev.role,
      voice: ev.voice,
      ...(includeSourceRefs && ev.source_refs?.[0] ? { source_ref: ev.source_refs[0] } : {}),
    });
  }

  let occupancy: Record<string, unknown> | undefined;
  if (includeOccupancy && score.measures.length > 0) {
    const firstBar = score.measures[Math.max(0, fromMeasure - 1)];
    const lastBar = score.measures[Math.min(score.measures.length - 1, toMeasure - 1)];
    if (firstBar && lastBar) {
      const edge: FractionVal = { n: 1n, d: 1n };
      const loQ = subFraction(parseFraction(firstBar.start_q), edge);
      const hiQ = addFraction(parseFraction(lastBar.end_q), edge);
      const byMidi = new Map<number, Map<string, FractionVal>>();
      for (const ev of score.events) {
        try {
          const onset = parseFraction(ev.onset_q);
          if (cmpFraction(onset, loQ) < 0 || cmpFraction(onset, hiQ) > 0) continue;
          const key = formatFraction(onset);
          let set = byMidi.get(ev.midi);
          if (!set) {
            set = new Map();
            byMidi.set(ev.midi, set);
          }
          set.set(key, onset);
        } catch {
          continue;
        }
      }
      const strikesByMidi: Record<string, string[]> = {};
      for (const midiKey of [...byMidi.keys()].sort((a, b) => a - b)) {
        const entries = [...byMidi.get(midiKey)!.entries()].sort((a, b) => cmpFraction(a[1], b[1]));
        strikesByMidi[String(midiKey)] = entries.map(([s]) => s);
      }
      occupancy = {
        min_repeat_q: "1",
        edge_buffer_q: "1",
        window_q: [formatFraction(cmpFraction(loQ, { n: 0n, d: 1n }) < 0 ? { n: 0n, d: 1n } : loQ), formatFraction(hiQ)],
        strikes_by_midi: strikesByMidi,
      };
    }
  }

  const pageNotes = matchedNotes.slice(offset, offset + effectiveLimit);
  const nextOffset = offset + pageNotes.length;
  const hasMore = nextOffset < matchedNotes.length;
  const nextCursor = hasMore
    ? encodeCursor({
        target,
        revision: boundRevision,
        from_measure: fromMeasure,
        to_measure: toMeasure,
        track_id: normalizedTrackFilter,
        offset: nextOffset,
      })
    : null;

  const measureSpans = score.measures
    .filter((m) => m.measure_index + 1 >= fromMeasure && m.measure_index + 1 <= toMeasure)
    .map((m) => ({
      measure: m.measure_index + 1,
      label: m.measure,
      start_q: m.start_q,
      end_q: m.end_q,
      length_q: m.length_q,
      beats: m.beats,
      beat_type: m.beat_type,
    }));

  return {
    ok: true,
    data: {
      target,
      revision: boundRevision,
      from_measure: fromMeasure,
      to_measure: toMeasure,
      measure_count: score.measure_count,
      total_q: score.total_q,
      ...(normalizedTrackFilter ? { track_id: normalizedTrackFilter } : {}),
      measures: measureSpans,
      total_matching_notes: matchedNotes.length,
      returned_count: pageNotes.length,
      has_more: hasMore,
      next_cursor: nextCursor,
      notes: pageNotes,
      ...(occupancy ? { occupancy } : {}),
    },
  };
}

export function formatAgentMeasuresLabel(measures: readonly number[]): string {
  if (measures.length === 0) return "全谱";
  const sorted = [...measures].sort((a, b) => a - b);
  if (sorted.length === 1) return `第 ${sorted[0]} 小节`;
  if (sorted[sorted.length - 1] - sorted[0] === sorted.length - 1) {
    return `第 ${sorted[0]}–${sorted[sorted.length - 1]} 小节`;
  }
  return `第 ${sorted.slice(0, 4).join("、")}${sorted.length > 4 ? "…" : ""} 小节`;
}

export function formatAgentBatchSummary(reason: string, stats: AgentEditStats): string {
  const parts: string[] = [];
  if (stats.addedCount > 0) parts.push(`增 ${stats.addedCount} 音`);
  if (stats.updatedCount > 0) parts.push(`改 ${stats.updatedCount} 音`);
  if (stats.deletedCount > 0) parts.push(`删 ${stats.deletedCount} 音`);
  if (stats.assignedTrackCount > 0) parts.push(`移轨 ${stats.assignedTrackCount} 音`);
  if (stats.appendedMeasuresCount > 0) parts.push(`扩 ${stats.appendedMeasuresCount} 小节`);
  const detail = parts.length > 0 ? parts.join("、") : "无改动";
  const loc = formatAgentMeasuresLabel(stats.affectedMeasures);
  const cleanReason = reason.trim();
  return cleanReason ? `AI · ${loc}：${detail}（${cleanReason}）` : `AI · ${loc}：${detail}`;
}

async function parseAgentApiJson(res: Response): Promise<Record<string, unknown>> {
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return { ok: false, error: { code: `HTTP_${res.status}`, message: res.statusText || `HTTP ${res.status}` } };
  }
}

export async function openAgentWindowSession(params: {
  windowId: string;
  slotLabel: string;
  editable: boolean;
  allowSourceRead: boolean;
  collabRevision: string;
  authEpoch: number;
  projectId?: string;
  slotKey?: string;
}): Promise<Record<string, unknown>> {
  const res = await fetch("/api/v1/agent/window/open", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      window_id: params.windowId,
      slot_label: params.slotLabel,
      editable: params.editable,
      allow_source_read: params.allowSourceRead,
      collab_revision: params.collabRevision,
      auth_epoch: params.authEpoch,
      project_id: params.projectId ?? "",
      slot_key: params.slotKey ?? "",
    }),
  });
  return parseAgentApiJson(res);
}

export async function regenerateAgentPairCode(windowToken: string): Promise<Record<string, unknown>> {
  const res = await fetch("/api/v1/agent/window/regenerate-code", {
    method: "POST",
    headers: { "X-Musicbox-Window-Token": windowToken },
  });
  return parseAgentApiJson(res);
}

export async function pollAgentWindowCommand(
  windowToken: string,
  signal: AbortSignal,
  timeoutMs = 8000
): Promise<{ httpStatus: number; body: Record<string, unknown> }> {
  const res = await fetch(`/api/v1/agent/window/poll?timeout_ms=${encodeURIComponent(String(timeoutMs))}`, {
    method: "GET",
    headers: { "X-Musicbox-Window-Token": windowToken },
    signal,
  });
  return { httpStatus: res.status, body: await parseAgentApiJson(res) };
}

export async function postAgentWindowAuth(
  windowToken: string,
  patch: {
    paused?: boolean;
    auth_epoch?: number;
    allow_source_read?: boolean;
    slot_label?: string;
    editable?: boolean;
    collab_revision?: string;
    reason_code?: string;
    reason_note?: string;
  }
): Promise<{ httpStatus: number; body: Record<string, unknown> }> {
  const res = await fetch("/api/v1/agent/window/auth", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Musicbox-Window-Token": windowToken,
    },
    body: JSON.stringify(patch),
  });
  return { httpStatus: res.status, body: await parseAgentApiJson(res) };
}

export async function postAgentWindowHeartbeat(
  windowToken: string,
  state: {
    slot_label?: string;
    editable?: boolean;
    collab_revision?: string;
  }
): Promise<{ httpStatus: number; body: Record<string, unknown> }> {
  const res = await fetch("/api/v1/agent/window/heartbeat", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Musicbox-Window-Token": windowToken,
    },
    body: JSON.stringify(state),
  });
  return { httpStatus: res.status, body: await parseAgentApiJson(res) };
}

export async function postAgentWindowResume(
  windowToken: string,
  params: {
    windowId: string;
    projectId: string;
    authorizedSlotKey: string;
    slotLabel: string;
    editable: boolean;
    allowSourceRead: boolean;
    paused: boolean;
    authEpoch: number;
    collabRevision: string;
    serverBootId?: string | null;
  }
): Promise<{ httpStatus: number; body: Record<string, unknown> }> {
  const res = await fetch("/api/v1/agent/window/resume", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Musicbox-Window-Token": windowToken,
    },
    body: JSON.stringify({
      window_id: params.windowId,
      project_id: params.projectId,
      authorized_slot_key: params.authorizedSlotKey,
      slot_label: params.slotLabel,
      editable: params.editable,
      allow_source_read: params.allowSourceRead,
      paused: params.paused,
      auth_epoch: params.authEpoch,
      collab_revision: params.collabRevision,
      ...(params.serverBootId ? { server_boot_id: params.serverBootId } : {}),
    }),
  });
  return { httpStatus: res.status, body: await parseAgentApiJson(res) };
}

export async function fetchAgentDiagnostics(): Promise<{ httpStatus: number; body: Record<string, unknown> }> {
  const res = await fetch("/api/v1/agent/diagnostics", { method: "GET" });
  return { httpStatus: res.status, body: await parseAgentApiJson(res) };
}

export async function postAgentWindowAuthorize(
  windowToken: string,
  params: {
    command_id: string;
    auth_epoch: number;
    expected_revision?: string;
  },
  signal?: AbortSignal
): Promise<{ httpStatus: number; body: Record<string, unknown> }> {
  const res = await fetch("/api/v1/agent/window/authorize", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Musicbox-Window-Token": windowToken,
    },
    body: JSON.stringify(params),
    signal,
  });
  return { httpStatus: res.status, body: await parseAgentApiJson(res) };
}

export async function postAgentWindowResult(
  windowToken: string,
  commandId: string,
  result: { ok: boolean; data?: Record<string, unknown>; error?: Record<string, unknown> },
  commitLeaseToken?: string
): Promise<{ httpStatus: number; body: Record<string, unknown> }> {
  const payload: Record<string, unknown> = { command_id: commandId, result };
  if (commitLeaseToken) {
    payload.commit_lease_token = commitLeaseToken;
  }
  const res = await fetch("/api/v1/agent/window/result", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Musicbox-Window-Token": windowToken,
    },
    body: JSON.stringify(payload),
  });
  return { httpStatus: res.status, body: await parseAgentApiJson(res) };
}

export async function closeAgentWindowSession(
  windowToken: string,
  reason: string,
  reasonCode = "USER_DISCONNECTED"
): Promise<void> {
  await fetch("/api/v1/agent/window/close", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Musicbox-Window-Token": windowToken,
    },
    body: JSON.stringify({ window_token: windowToken, reason, reason_code: reasonCode }),
    keepalive: true,
  }).catch(() => {
    // Ignore close errors during teardown
  });
}

export function sendBeaconCloseAgentWindow(
  windowToken: string,
  reason: string,
  reasonCode = "WINDOW_CLOSED"
): void {
  if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
    const payload = new Blob(
      [JSON.stringify({ window_token: windowToken, reason, reason_code: reasonCode })],
      {
        type: "application/json",
      }
    );
    navigator.sendBeacon("/api/v1/agent/window/close", payload);
    return;
  }
  void closeAgentWindowSession(windowToken, reason, reasonCode);
}

export type AgentOpListWire = AgentEditOp[];
