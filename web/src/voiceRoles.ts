import type { ScoreWire } from "./score";

export const VOICE_LABELS = { melody: "旋律", bass: "低音", accompaniment: "伴奏" } as const;
export type VoiceRole = keyof typeof VOICE_LABELS;
export type SourceAuditionScope = "all" | "selected" | VoiceRole;
export type VoiceAssignment = { event_id: string; role: VoiceRole };
export type VoiceUncertainty = { event_ids: string[]; measure_index: number | null; onset_q: string; reason: string };
export type VoiceAnalysis = { assignments: VoiceAssignment[]; uncertain: VoiceUncertainty[] };
export type VoiceDraft = VoiceAnalysis & {
  source_sha256: string | null;
  overrides: Record<string, { role: VoiceRole; locked: boolean }>;
};

export function isVoiceRole(value: unknown): value is VoiceRole {
  return typeof value === "string" && Object.hasOwn(VOICE_LABELS, value);
}

export function sanitizeVoiceDraft(raw: unknown, source: ScoreWire | null): VoiceDraft | null {
  if (!raw || typeof raw !== "object" || !source) return null;
  const d = raw as Partial<VoiceDraft>;
  if (d.source_sha256 !== source.source_sha256 || !Array.isArray(d.assignments) || d.assignments.length !== source.events.length) return null;
  const ids = new Set(source.events.map((note) => note.id));
  const seen = new Set<string>();
  const assignments: VoiceAssignment[] = [];
  for (const row of d.assignments) {
    if (!row || !ids.has(row.event_id) || seen.has(row.event_id) || !isVoiceRole(row.role)) return null;
    seen.add(row.event_id);
    assignments.push({ event_id: row.event_id, role: row.role });
  }
  const overrides: VoiceDraft["overrides"] = Object.create(null);
  for (const [id, edit] of Object.entries(d.overrides ?? {})) {
    if (ids.has(id) && edit && isVoiceRole(edit.role)) overrides[id] = { role: edit.role, locked: edit.locked === true };
  }
  const uncertain = Array.isArray(d.uncertain) ? d.uncertain.flatMap((u) => (
    u && Array.isArray(u.event_ids) && typeof u.onset_q === "string" && typeof u.reason === "string"
      ? [{ event_ids: u.event_ids.filter((id) => ids.has(id)), measure_index: Number.isInteger(u.measure_index) ? u.measure_index : null,
        onset_q: u.onset_q, reason: u.reason }] : []
  )).filter((u) => u.event_ids.length > 0) : [];
  return { source_sha256: source.source_sha256, assignments, overrides, uncertain };
}

export function effectiveVoiceAssignments(draft: VoiceDraft): VoiceAssignment[] {
  return draft.assignments.map((a) => {
    const override = Object.hasOwn(draft.overrides, a.event_id) ? draft.overrides[a.event_id] : undefined;
    return override ? { event_id: a.event_id, role: override.role } : a;
  });
}
