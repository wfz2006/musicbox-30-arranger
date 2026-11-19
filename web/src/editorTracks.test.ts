import { describe, expect, it } from "vitest";
import {
  ACCOMP_TRACK_ID,
  addTrackOnScore,
  buildImportedEditorTracks,
  buildAuditionMix,
  deleteTrackOnScore,
  getTrackNoteCounts,
  MAX_EDITOR_TRACKS,
  MELODY_TRACK_ID,
  moveNotesToTrackOnScore,
  normalizeEditorTracks,
  renameTrackOnScore,
  resolveValidActiveTrackId,
  stripEditorTracks,
  updateTrackSettingsOnScore,
} from "./editorTracks";
import { newScore, type ScoreWire } from "./score";

function sampleScore(): ScoreWire {
  const sc = newScore("Track Test");
  sc.events = [
    {
      id: "ev_mel",
      midi: 72,
      onset_q: "0",
      duration_q: "1/2",
      role: "melody",
      source_refs: [{ part: "P1", measure: "1", measure_index: 0, note_index: 0, onset_q: "0", duration_q: "1/2", voice: "1", staff: "1", midi: 72, pitch: "C5" }],
      part: "P1",
      voice: "1",
      staff: "1",
      velocity: 92,
    },
    {
      id: "ev_acc",
      midi: 60,
      onset_q: "0",
      duration_q: "1/2",
      role: "accompaniment",
      source_refs: [{ part: "P1", measure: "1", measure_index: 0, note_index: 1, onset_q: "0", duration_q: "1/2", voice: "2", staff: "2", midi: 60, pitch: "C4" }],
      part: "P1",
      voice: "2",
      staff: "2",
      velocity: 68,
    },
  ];
  sc.event_count = 2;
  return sc;
}

describe("editorTracks normalization, isolation, mix routing and stripping", () => {
  it("preserves eight imported groups, display order and full names through a rename", () => {
    const score = sampleScore();
    score.parts = Array.from({ length: 8 }, (_, i) => `T1_C${i}`);
    score.part_names = Object.fromEntries(score.parts.map((part, i) => [part, `相同轨名 · Ch ${i + 1}`]));
    score.metadata = { source_format: "midi", tracks: [{ track_index: 1, name: "相同轨名", pitched_note_count: 8 }] };
    score.events = score.parts.map((part, i) => ({ ...score.events[0], id: `src_${i}`, part, role: "source",
      source_refs: [{ ...score.events[0].source_refs[0], track_index: 1, channel: i }] }));
    const draft = { ...score, editor_tracks_v1: buildImportedEditorTracks(score) };
    const first = draft.editor_tracks_v1.tracks[0].id;
    const longName = "松风与远山".repeat(10);
    const renamed = renameTrackOnScore(draft, first, longName)!;
    const meta = normalizeEditorTracks(renamed.editor_tracks_v1, score.events);
    expect(meta.tracks.map((t) => t.name)).toEqual([longName, ...score.parts.slice(1).map((p) => score.part_names[p])]);
    expect(Object.values(getTrackNoteCounts(renamed))).toEqual(Array(8).fill(1));
    expect(resolveValidActiveTrackId(renamed, "missing")).toBe(first);
  });
  it("normalizes corrupt metadata safely, blocks prototype keys, and caps at 8 tracks", () => {
    const sc = sampleScore();
    const pollutedRaw = JSON.parse(
      `{"tracks":[{"id":"__proto__","name":"bad"},{"id":"melody","name":"主","volume":3},{"id":"trk_a","name":"自定义","timbre":"music_box_warm","mute":true,"solo":true}],"note_tracks":{"__proto__":"trk_a","ghost_ev":"trk_a","ev_acc":"missing_trk","ev_mel":"trk_a"}}`
    );

    const norm = normalizeEditorTracks(pollutedRaw, sc.events);
    expect(norm.tracks.map((t) => t.id)).toEqual([MELODY_TRACK_ID, ACCOMP_TRACK_ID, "trk_a"]);
    expect(norm.tracks[0].volume).toBe(1);
    expect(norm.tracks[2].timbre).toBe("music_box_warm");
    expect(Object.keys(norm.note_tracks)).toEqual(["ev_mel"]);
    expect(norm.note_tracks.ev_mel).toBe("trk_a");
    expect(Object.prototype.hasOwnProperty.call(norm.note_tracks, "__proto__")).toBe(false);

    // Enforces MAX_EDITOR_TRACKS = 8
    let cur = sc;
    for (let i = 0; i < 10; i += 1) {
      cur = addTrackOnScore(cur, `轨${i + 1}`) ?? cur;
    }
    expect(cur.editor_tracks_v1!.tracks.length).toBe(MAX_EDITOR_TRACKS);
    expect(addTrackOnScore(cur, "overflow")).toBeNull();
  });

  it("refuses deleting non-empty custom tracks, preserves note provenance on move, and computes mute>solo mix", () => {
    let sc = sampleScore();
    sc = addTrackOnScore(sc, "副旋律")!;
    const customId = sc.editor_tracks_v1!.tracks[2].id;
    sc = renameTrackOnScore(sc, customId, "高音装饰")!;
    sc = moveNotesToTrackOnScore(sc, ["ev_mel"], customId)!;

    // Notes keep exact role & source_refs when moved across tracks
    expect(sc.events[0].role).toBe("melody");
    expect(sc.events[0].source_refs).toEqual([
      { part: "P1", measure: "1", measure_index: 0, note_index: 0, onset_q: "0", duration_q: "1/2", voice: "1", staff: "1", midi: 72, pitch: "C5" },
    ]);
    expect(getTrackNoteCounts(sc)).toEqual({
      melody: 0,
      accompaniment: 1,
      [customId]: 1,
    });

    // Cannot delete non-empty track; works once emptied
    expect(deleteTrackOnScore(sc, customId)).toBeNull();
    expect(deleteTrackOnScore(sc, MELODY_TRACK_ID)).toBeNull();

    sc = updateTrackSettingsOnScore(sc, customId, { solo: true, mute: true, timbre: "glockenspiel", volume: 0.6 })!;
    sc = updateTrackSettingsOnScore(sc, ACCOMP_TRACK_ID, { solo: true, timbre: "inherit" })!;
    const mix = buildAuditionMix(sc, "music_box_warm");
    const tCustom = mix.tracks.find((t) => t.id === customId)!;
    const tAcc = mix.tracks.find((t) => t.id === ACCOMP_TRACK_ID)!;
    const tMel = mix.tracks.find((t) => t.id === MELODY_TRACK_ID)!;

    // Mute overrides Solo! Un-soloed melody muted by active solo on accompaniment
    expect(tCustom.audible).toBe(false);
    expect(tCustom.resolvedTimbre).toBe("glockenspiel");
    expect(tAcc.audible).toBe(true);
    expect(tAcc.resolvedTimbre).toBe("music_box_warm");
    expect(tMel.audible).toBe(false);
    expect(mix.eventToTrack).toEqual({ ev_mel: customId, ev_acc: ACCOMP_TRACK_ID });

    // Empty and delete custom track cleanly
    sc = moveNotesToTrackOnScore(sc, ["ev_mel"], MELODY_TRACK_ID)!;
    sc = deleteTrackOnScore(sc, customId)!;
    expect(sc.editor_tracks_v1!.tracks).toHaveLength(2);
  });

  it("stripEditorTracks removes local track metadata without altering events, fractions, or provenance", () => {
    let sc = sampleScore();
    sc = addTrackOnScore(sc, "副轨")!;
    sc = moveNotesToTrackOnScore(sc, ["ev_mel"], sc.editor_tracks_v1!.tracks[2].id)!;
    const stripped = stripEditorTracks(sc);

    expect("editor_tracks_v1" in stripped).toBe(false);
    expect(stripped.events).toEqual(sc.events);
    expect(stripped.tempos).toEqual(sc.tempos);
  });

  it("resolveValidActiveTrackId preserves valid track and falls back to melody when track disappears", () => {
    const base = sampleScore();
    const withCustom = addTrackOnScore(base, "点缀")!;
    const customId = withCustom.editor_tracks_v1!.tracks[2].id;

    expect(resolveValidActiveTrackId(withCustom, customId)).toBe(customId);
    expect(resolveValidActiveTrackId(withCustom, ACCOMP_TRACK_ID)).toBe(ACCOMP_TRACK_ID);
    expect(resolveValidActiveTrackId(base, customId)).toBe(MELODY_TRACK_ID);
    expect(resolveValidActiveTrackId(null, customId)).toBe(MELODY_TRACK_ID);
  });
});
