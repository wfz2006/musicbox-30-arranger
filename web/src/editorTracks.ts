import { normalizeAuditionTimbre, type AuditionTimbre } from "./timbres";

export const MELODY_TRACK_ID = "melody";
export const ACCOMP_TRACK_ID = "accompaniment";
export const MAX_EDITOR_TRACKS = 8;
export const MIN_TRACK_GAIN_DB = -60;
export const MAX_TRACK_GAIN_DB = 12;

export type TrackTimbreSetting = AuditionTimbre | "inherit";

export interface EditorTrack {
  id: string;
  name: string;
  timbre: TrackTimbreSetting;
  volume: number;
  mute: boolean;
  solo: boolean;
  gainDb?: number;
  pan?: number;
}

export type MixerChannelSettings = Partial<Pick<EditorTrack, "gainDb" | "pan">>;
export type TrackSettingsPatch = Partial<Pick<EditorTrack, "timbre" | "volume" | "mute" | "solo" | "gainDb" | "pan">>;

export interface EditorTracksV1 {
  tracks: EditorTrack[];
  note_tracks: Record<string, string>;
  ordered?: true;
}

export interface AuditionMixTrack extends EditorTrack {
  resolvedTimbre: AuditionTimbre;
  audible: boolean;
}

export interface AuditionMix {
  defaultTimbre: AuditionTimbre;
  tracks: AuditionMixTrack[];
  eventToTrack: Record<string, string>;
}

export interface TrackAssignableEvent {
  id: string;
  role: string;
  part?: string;
}

export interface TrackHostScore {
  events: readonly TrackAssignableEvent[];
  editor_tracks_v1?: EditorTracksV1;
  parts?: readonly string[];
  part_names?: Readonly<Record<string, string>>;
  metadata?: Readonly<Record<string, unknown>>;
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty"]);

function isSafeKey(raw: unknown): raw is string {
  return typeof raw === "string" && raw.length > 0 && raw.length <= 64 && !FORBIDDEN_KEYS.has(raw);
}

function clampTrackVolume(raw: unknown, fallback = 1): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.max(0, Math.min(1, Math.round(raw * 1000) / 1000));
}

export function normalizeTrackGainDb(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw)
    ? Math.max(MIN_TRACK_GAIN_DB, Math.min(MAX_TRACK_GAIN_DB, Math.round(raw * 10) / 10))
    : 0;
}

export function normalizeTrackPan(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw)
    ? Math.max(-1, Math.min(1, Math.round(raw * 100) / 100))
    : 0;
}

export function dbToGain(db: number): number {
  return 10 ** (db / 20);
}

function normalizedMixerSettings(raw: { gainDb?: unknown; pan?: unknown }): MixerChannelSettings {
  const gainDb = normalizeTrackGainDb(raw.gainDb);
  const pan = normalizeTrackPan(raw.pan);
  // Keep legacy records canonical when both settings are at their defaults.
  return { ...(gainDb ? { gainDb } : {}), ...(pan ? { pan } : {}) };
}

function normalizeTrackTimbre(raw: unknown): TrackTimbreSetting {
  if (raw === "inherit" || raw === undefined || raw === null) return "inherit";
  return normalizeAuditionTimbre(raw, "inherit" as unknown as AuditionTimbre) === raw
    ? (raw as AuditionTimbre)
    : "inherit";
}

function normalizeTrackName(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim().replaceAll("\0", "");
  return trimmed || fallback;
}

function defaultTracks(): EditorTrack[] {
  return [
    { id: MELODY_TRACK_ID, name: "旋律", timbre: "inherit", volume: 1, mute: false, solo: false },
    { id: ACCOMP_TRACK_ID, name: "伴奏", timbre: "inherit", volume: 1, mute: false, solo: false },
  ];
}

export function createDefaultEditorTracks(): EditorTracksV1 {
  return {
    tracks: defaultTracks(),
    note_tracks: {},
  };
}

export function getImportedTrackGroups(score: TrackHostScore): { part: string; name: string; noteCount: number }[] {
  const counts = new Map<string, number>();
  for (const ev of score.events) if (ev.part) counts.set(ev.part, (counts.get(ev.part) ?? 0) + 1);
  return [...new Set([...(score.parts ?? []), ...counts.keys()])].filter((p) => counts.has(p)).map((part) => ({
    part, name: normalizeTrackName(score.part_names?.[part], part), noteCount: counts.get(part)!,
  }));
}

export function buildImportedEditorTracks(score: TrackHostScore): EditorTracksV1 {
  const groups = getImportedTrackGroups(score);
  if (!groups.length || groups.length > MAX_EDITOR_TRACKS) return createDefaultEditorTracks();
  const byPart = new Map(groups.map((g, i) => [g.part, `import_${i + 1}`]));
  return {
    ordered: true,
    tracks: groups.map(({ part, name }) => ({ id: byPart.get(part)!, name, timbre: "inherit", volume: 1, mute: false, solo: false })),
    note_tracks: Object.fromEntries(score.events.filter((e) => e.part && byPart.has(e.part)).map((e) => [e.id, byPart.get(e.part!)!])),
  };
}

/**
 * Normalizes optional local track & routing metadata for editable scores.
 * Guarantees fixed melody/accompaniment IDs, caps at 8 tracks, strips prototype keys
 * and unknown event/track assignments, and never drops note events.
 */
export function normalizeEditorTracks(
  raw: unknown,
  events: readonly TrackAssignableEvent[]
): EditorTracksV1 {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const ordered = src.ordered === true;
  const defaults = defaultTracks();
  const tracksById = new Map<string, EditorTrack>();
  if (!ordered) {
    tracksById.set(MELODY_TRACK_ID, { ...defaults[0] });
    tracksById.set(ACCOMP_TRACK_ID, { ...defaults[1] });
  }
  const customTracks: EditorTrack[] = [];

  if (Array.isArray(src.tracks)) {
    for (const item of src.tracks) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const tObj = item as Record<string, unknown>;
      const id = typeof tObj.id === "string" ? tObj.id.trim() : "";
      if (!isSafeKey(id)) continue;

      if (!ordered && (id === MELODY_TRACK_ID || id === ACCOMP_TRACK_ID)) {
        const base = tracksById.get(id)!;
        tracksById.set(id, {
          id,
          name: normalizeTrackName(tObj.name, base.name),
          timbre: normalizeTrackTimbre(tObj.timbre),
          volume: clampTrackVolume(tObj.volume, 1),
          mute: Boolean(tObj.mute),
          solo: Boolean(tObj.solo),
          ...normalizedMixerSettings(tObj),
        });
        continue;
      }

      if (tracksById.has(id)) continue;
      if (tracksById.size >= MAX_EDITOR_TRACKS) continue;
      const normalizedCustom: EditorTrack = {
        id,
        name: normalizeTrackName(tObj.name, `音轨 ${tracksById.size + 1}`),
        timbre: normalizeTrackTimbre(tObj.timbre),
        volume: clampTrackVolume(tObj.volume, 1),
        mute: Boolean(tObj.mute),
        solo: Boolean(tObj.solo),
        ...normalizedMixerSettings(tObj),
      };
      tracksById.set(id, normalizedCustom);
      customTracks.push(normalizedCustom);
    }
  }

  const normalizedTracks: EditorTrack[] = ordered ? (customTracks.length ? customTracks : defaults) : [
    tracksById.get(MELODY_TRACK_ID)!, tracksById.get(ACCOMP_TRACK_ID)!, ...customTracks,
  ];
  const validTrackIds = new Set(normalizedTracks.map((t) => t.id));
  const validEventIds = new Set<string>();
  for (const ev of events) {
    if (isSafeKey(ev.id)) {
      validEventIds.add(ev.id);
    }
  }

  const cleanNoteTracks: Record<string, string> = {};
  const rawNoteTracks =
    src.note_tracks && typeof src.note_tracks === "object" && !Array.isArray(src.note_tracks)
      ? (src.note_tracks as Record<string, unknown>)
      : null;

  if (rawNoteTracks) {
    for (const evId of Object.keys(rawNoteTracks)) {
      if (!Object.prototype.hasOwnProperty.call(rawNoteTracks, evId)) continue;
      if (!isSafeKey(evId) || !validEventIds.has(evId)) continue;
      const targetTrk = rawNoteTracks[evId];
      if (!isSafeKey(targetTrk) || !validTrackIds.has(targetTrk)) continue;
      cleanNoteTracks[evId] = targetTrk;
    }
  }

  return {
    ...(ordered && customTracks.length ? { ordered: true } : {}),
    tracks: normalizedTracks,
    note_tracks: cleanNoteTracks,
  };
}

export function resolveFallbackTrackIdForRole(role: string | undefined): string {
  return role === "accompaniment" ? ACCOMP_TRACK_ID : MELODY_TRACK_ID;
}

export function resolveNoteTrackIdFromNormalized(
  tracksMeta: EditorTracksV1,
  ev: TrackAssignableEvent
): string {
  const validIds = new Set(tracksMeta.tracks.map((t) => t.id));
  if (
    isSafeKey(ev.id) &&
    Object.prototype.hasOwnProperty.call(tracksMeta.note_tracks, ev.id)
  ) {
    const mapped = tracksMeta.note_tracks[ev.id];
    if (isSafeKey(mapped) && validIds.has(mapped)) {
      return mapped;
    }
  }
  const fallback = resolveFallbackTrackIdForRole(ev.role);
  return validIds.has(fallback) ? fallback : tracksMeta.tracks[0]?.id ?? fallback;
}

export function getNormalizedTracksForScore(score: TrackHostScore): EditorTracksV1 {
  if (score.editor_tracks_v1 === undefined && score.events.length && score.events.every((e) => e.role === "source")
      && (score.metadata?.source_format === "midi" || (score.parts?.length ?? 0) > 1)
      && getImportedTrackGroups(score).length <= MAX_EDITOR_TRACKS) {
    return buildImportedEditorTracks(score);
  }
  if (score.editor_tracks_v1 === undefined && (score.metadata?.variant === "sparse" || score.metadata?.variant === "flowing")) {
    const tracks = defaultTracks();
    tracks[0].name = normalizeTrackName(score.part_names?.P1, tracks[0].name);
    tracks[1].name = normalizeTrackName(score.part_names?.P2, tracks[1].name);
    return { tracks, note_tracks: {} };
  }
  return normalizeEditorTracks(score.editor_tracks_v1, score.events);
}

export function resolveNoteTrackId(score: TrackHostScore, ev: TrackAssignableEvent): string {
  return resolveNoteTrackIdFromNormalized(getNormalizedTracksForScore(score), ev);
}

export function buildTrackExportLayout(score: TrackHostScore) {
  const meta = getNormalizedTracksForScore(score);
  return {
    tracks: meta.tracks.map(({ id, name }) => ({ id, name })),
    assignments: score.events.map((ev) => ({ event_id: ev.id, track_id: resolveNoteTrackIdFromNormalized(meta, ev) })),
  };
}

export function trackExportSignature(score: TrackHostScore): string {
  return JSON.stringify(buildTrackExportLayout(score));
}

export function getTrackNoteCounts(score: TrackHostScore): Record<string, number> {
  const meta = getNormalizedTracksForScore(score);
  const counts: Record<string, number> = {};
  for (const t of meta.tracks) {
    counts[t.id] = 0;
  }
  for (const ev of score.events) {
    const trkId = resolveNoteTrackIdFromNormalized(meta, ev);
    counts[trkId] = (counts[trkId] ?? 0) + 1;
  }
  return counts;
}

export function buildAuditionMix(score: TrackHostScore, defaultTimbre: AuditionTimbre): AuditionMix {
  const normDefault = normalizeAuditionTimbre(defaultTimbre, "music_box");
  const meta = getNormalizedTracksForScore(score);
  const anySolo = meta.tracks.some((t) => t.solo);

  const tracks: AuditionMixTrack[] = meta.tracks.map((t) => ({
    ...t,
    resolvedTimbre: t.timbre === "inherit" ? normDefault : normalizeAuditionTimbre(t.timbre, normDefault),
    audible: !t.mute && (!anySolo || t.solo),
  }));

  const eventToTrack: Record<string, string> = {};
  for (const ev of score.events) {
    if (!isSafeKey(ev.id)) continue;
    eventToTrack[ev.id] = resolveNoteTrackIdFromNormalized(meta, ev);
  }

  return {
    defaultTimbre: normDefault,
    tracks,
    eventToTrack,
  };
}

export function stripEditorTracks<T extends { editor_tracks_v1?: unknown }>(score: T): T {
  if (!score || typeof score !== "object" || !("editor_tracks_v1" in score)) {
    return score;
  }
  const rest = { ...score };
  delete rest.editor_tracks_v1;
  return rest;
}

function generateNextCustomTrackId(existingTracks: readonly EditorTrack[]): string {
  const used = new Set(existingTracks.map((t) => t.id));
  let idx = 1;
  while (used.has(`trk_${idx}`)) {
    idx += 1;
  }
  return `trk_${idx}`;
}

export function addTrackOnScore<T extends TrackHostScore>(score: T, rawName?: string): T | null {
  const meta = getNormalizedTracksForScore(score);
  if (meta.tracks.length >= MAX_EDITOR_TRACKS) {
    return null;
  }
  const nextId = generateNextCustomTrackId(meta.tracks);
  const defaultName = `音轨 ${meta.tracks.length + 1}`;
  const name = normalizeTrackName(rawName, defaultName);
  const nextTrack: EditorTrack = {
    id: nextId,
    name,
    timbre: "inherit",
    volume: 1,
    mute: false,
    solo: false,
  };
  return {
    ...score,
    editor_tracks_v1: {
      ...meta,
      tracks: [...meta.tracks, nextTrack],
      note_tracks: { ...meta.note_tracks },
    },
  };
}

export function renameTrackOnScore<T extends TrackHostScore>(
  score: T,
  trackId: string,
  nextNameRaw: string
): T | null {
  const trimmed = normalizeTrackName(nextNameRaw, "");
  if (!trimmed) return null;
  const meta = getNormalizedTracksForScore(score);
  const existing = meta.tracks.find((t) => t.id === trackId);
  if (!existing || existing.name === trimmed) return null;
  return {
    ...score,
    editor_tracks_v1: {
      ...meta,
      tracks: meta.tracks.map((t) => (t.id === trackId ? { ...t, name: trimmed } : t)),
      note_tracks: { ...meta.note_tracks },
    },
  };
}

export function deleteTrackOnScore<T extends TrackHostScore>(score: T, trackId: string): T | null {
  if (trackId === MELODY_TRACK_ID || trackId === ACCOMP_TRACK_ID) {
    return null;
  }
  const meta = getNormalizedTracksForScore(score);
  if (!meta.tracks.some((t) => t.id === trackId)) {
    return null;
  }
  const counts = getTrackNoteCounts(score);
  if ((counts[trackId] ?? 0) > 0) {
    return null;
  }
  const nextTracks = meta.tracks.filter((t) => t.id !== trackId);
  if (!nextTracks.length) return null;
  const nextNoteTracks: Record<string, string> = {};
  for (const [evId, mapped] of Object.entries(meta.note_tracks)) {
    if (mapped !== trackId) {
      nextNoteTracks[evId] = mapped;
    }
  }
  return {
    ...score,
    editor_tracks_v1: {
      ...meta,
      tracks: nextTracks,
      note_tracks: nextNoteTracks,
    },
  };
}

export function updateTrackSettingsOnScore<T extends TrackHostScore>(
  score: T,
  trackId: string,
  patch: TrackSettingsPatch
): T | null {
  const meta = getNormalizedTracksForScore(score);
  const target = meta.tracks.find((t) => t.id === trackId);
  if (!target) return null;

  const nextTimbre =
    patch.timbre !== undefined ? normalizeTrackTimbre(patch.timbre) : target.timbre;
  const nextVol =
    patch.volume !== undefined ? clampTrackVolume(patch.volume, target.volume) : target.volume;
  const nextMute = patch.mute !== undefined ? Boolean(patch.mute) : target.mute;
  const nextSolo = patch.solo !== undefined ? Boolean(patch.solo) : target.solo;
  const nextGainDb = normalizeTrackGainDb(patch.gainDb ?? target.gainDb);
  const nextPan = normalizeTrackPan(patch.pan ?? target.pan);

  if (
    nextTimbre === target.timbre &&
    nextVol === target.volume &&
    nextMute === target.mute &&
    nextSolo === target.solo &&
    nextGainDb === (target.gainDb ?? 0) &&
    nextPan === (target.pan ?? 0)
  ) {
    return null;
  }

  const updated: EditorTrack = {
    id: target.id, name: target.name,
    timbre: nextTimbre, volume: nextVol, mute: nextMute, solo: nextSolo,
    ...normalizedMixerSettings({ gainDb: nextGainDb, pan: nextPan }),
  };
  return {
    ...score,
    editor_tracks_v1: {
      ...meta,
      tracks: meta.tracks.map((t) => t.id === trackId ? updated : t),
      note_tracks: { ...meta.note_tracks },
    },
  };
}

export function moveNotesToTrackOnScore<T extends TrackHostScore>(
  score: T,
  eventIds: readonly string[],
  targetTrackId: string
): T | null {
  if (eventIds.length === 0) return null;
  const meta = getNormalizedTracksForScore(score);
  if (!meta.tracks.some((t) => t.id === targetTrackId)) {
    return null;
  }
  const eventById = new Map<string, TrackAssignableEvent>();
  for (const ev of score.events) {
    eventById.set(ev.id, ev);
  }

  const nextNoteTracks: Record<string, string> = { ...meta.note_tracks };
  let changed = false;
  for (const id of eventIds) {
    const ev = eventById.get(id);
    if (!ev || !isSafeKey(id)) continue;
    const prevTrack = resolveNoteTrackIdFromNormalized(meta, ev);
    if (prevTrack === targetTrackId && Object.prototype.hasOwnProperty.call(nextNoteTracks, id)) {
      continue;
    }
    if (prevTrack !== targetTrackId || nextNoteTracks[id] !== targetTrackId) {
      nextNoteTracks[id] = targetTrackId;
      changed = true;
    }
  }

  if (!changed) return null;
  return {
    ...score,
    editor_tracks_v1: {
      ...meta,
      tracks: meta.tracks,
      note_tracks: nextNoteTracks,
    },
  };
}

/**
 * Ensures the UI active track ID points to an existing track on the score,
 * falling back to the fixed melody track when removed (e.g. via Undo/Redo).
 */
export function resolveValidActiveTrackId(
  score: TrackHostScore | null | undefined,
  candidateTrackId: string
): string {
  if (!score) return MELODY_TRACK_ID;
  const meta = getNormalizedTracksForScore(score);
  return meta.tracks.some((t) => t.id === candidateTrackId) ? candidateTrackId : meta.tracks[0]?.id ?? MELODY_TRACK_ID;
}
