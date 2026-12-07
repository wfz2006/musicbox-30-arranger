import { describe, expect, it } from "vitest";
import { buildPhraseCandidate, type PhraseRequest } from "./phrase";
import { addMeasureToScore, newScore, type NoteEventWire, type ProfileWire, type ScoreWire } from "./score";

const profile: ProfileWire = {
  id: "test", pitches: [55, 60, 62, 64, 65, 67, 69, 70, 71, 72, 73, 74, 75, 76, 77, 79, 81, 83, 84, 86],
  min_bpm: 100, max_bpm: 220, min_repeat_q: "1",
};

function note(id: string, onset: string, midi: number, role = "accompaniment", duration = "1"): NoteEventWire {
  return {
    id, onset_q: onset, midi, role, duration_q: duration, source_refs: [], part: "P1", voice: "1", staff: "1", velocity: 80,
  };
}

function scoreWith(events: NoteEventWire[]): ScoreWire {
  let score = newScore("W11 四小节");
  for (let i = 1; i < 4; i++) score = addMeasureToScore(score);
  return { ...score, events, event_count: events.length };
}

const req: PhraseRequest = { from_measure: 2, to_measure: 2, lock_melody: true, mode: "thin_accompaniment" };

describe("乐句候选", () => {
  it("按起音组减伴奏，保留整和弦、锁定音、其他轨和选区外事件，基准谱不变", () => {
    const before = scoreWith([
      note("left", "3", 67), note("left-low", "3", 55), note("bass1", "4", 60), note("root", "9/2", 62), note("fifth", "9/2", 69),
      note("bass2", "5", 67), note("locked", "11/2", 72, "melody"), note("counter", "23/4", 65),
      note("tail", "15/2", 64, "accompaniment", "1"), note("right", "8", 71),
    ]);
    const imported = {
      tracks: ["melody", "accompaniment", "counter"].map(id => ({ id, name: id, timbre: "inherit" as const, volume: 0.8, mute: false, solo: false })),
      note_tracks: { counter: "counter", locked: "accompaniment", fifth: "accompaniment" }, ordered: true as const,
    };
    before.editor_tracks_v1 = imported;
    const unchanged = JSON.stringify(before);
    const candidate = buildPhraseCandidate(before, profile, "base-r3", req);
    expect(candidate.changedIds).toEqual(["root", "fifth"]);
    expect(candidate.after.events).toEqual(before.events.filter(e => !candidate.changedIds.includes(e.id)));
    expect(candidate.after.editor_tracks_v1).toEqual({ ...imported, note_tracks: { counter: "counter", locked: "accompaniment" } });
    for (const event of before.events.filter(e => !candidate.changedIds.includes(e.id))) {
      expect(candidate.after.events.find(note => note.id === event.id)).toBe(event);
    }
    expect(candidate.before).toBe(before);
    expect(JSON.stringify(before)).toBe(unchanged);
    expect([candidate.baseRevision, candidate.startQ, candidate.endQ]).toEqual(["base-r3", 0, 8]);
    expect(candidate.changes[0]).toEqual({ noteId: "root", measure: 2, onsetQ: "9/2", fromMidi: 62, toMidi: null });
  });

  it("按稳定轨 ID 定位有序导入轨；旋律角色不明时需明确指定", () => {
    const score = scoreWith([note("p", "4", 72, "source"), note("a1", "4", 60, "source"), note("a2", "5", 62, "source")]);
    score.editor_tracks_v1 = {
      ordered: true, tracks: ["import_1", "import_2"].map(id => ({ id, name: id, timbre: "inherit", volume: 1, mute: false, solo: false })),
      note_tracks: { p: "import_2", a1: "import_1", a2: "import_1" },
    };
    expect(() => buildPhraseCandidate(score, profile, "r", { ...req, track_id: "import_1" })).toThrow("指定受保护");
    const opts = { ...req, track_id: "import_1", melody_track_id: "import_2" };
    expect(buildPhraseCandidate(score, profile, "r", opts).changedIds).toEqual(["a2"]);
  });

  it("移八度只改指定音的音高，拒绝混入其他小节或轨的选中音", () => {
    const before = scoreWith([note("a", "4", 60), note("b", "5", 62), note("outside", "8", 71), note("m", "6", 71, "melody")]);
    const options: PhraseRequest = { ...req, mode: "octave_up", track_id: "accompaniment", selected_note_ids: ["b"] };
    const candidate = buildPhraseCandidate(before, profile, "r", options);
    expect(candidate.changes).toEqual([{ noteId: "b", measure: 2, onsetQ: "5", fromMidi: 62, toMidi: 74 }]);
    for (const ids of [[], ["b", "outside"], ["m"], ["missing"]]) {
      expect(() => buildPhraseCandidate(before, profile, "r", { ...options, selected_note_ids: ids })).toThrow("须全部位于");
    }
    expect(() => buildPhraseCandidate(before, profile, "r", { ...req, mode: "octave_up" })).toThrow("锁定");
  });

  it("跨选区边界的延音不能被移调；缺音和跨轨重复拨音均拦截", () => {
    const options: PhraseRequest = { ...req, mode: "octave_up", track_id: "accompaniment" };
    expect(() => buildPhraseCandidate(scoreWith([note("a", "15/2", 60)]), profile, "r", options)).toThrow("延伸");
    expect(() => buildPhraseCandidate(scoreWith([note("a", "4", 86)]), profile, "r", options)).toThrow("机芯");
    expect(() => buildPhraseCandidate(scoreWith([
      note("a", "4", 60), note("previous", "7/2", 72, "melody"),
    ]), profile, "r", options)).toThrow("间隔");
  });

  it("同节奏同音级的再现逐个匹配首次出现的实际八度，可保留原稿试听", () => {
    const before = scoreWith([note("r1", "0", 72, "melody"), note("r2", "1/3", 74, "melody"),
      note("t1", "8", 60, "melody"), note("t2", "25/3", 74, "melody")]);
    const opts: PhraseRequest = { from_measure: 3, to_measure: 3, mode: "match_register", reference_from_measure: 1, lock_melody: false };
    const candidate = buildPhraseCandidate(before, profile, "r", opts);
    expect(candidate.changes).toEqual([{ noteId: "t1", measure: 3, onsetQ: "8", fromMidi: 60, toMidi: 72 }]);
    expect([candidate.startQ, candidate.endQ]).toEqual([4, 12]);
    expect(before.events[2].midi).toBe(60);
    expect(() => buildPhraseCandidate(before, profile, "r", { ...opts, reference_from_measure: 3 })).toThrow("之前");
    before.events[3] = { ...before.events[3], onset_q: "17/2" };
    expect(() => buildPhraseCandidate(before, profile, "r", opts)).toThrow("不能逐音对应");
  });

  it("小节号越界、非整数、逆序以及没有可减伴奏的单击乐句均有明确反馈", () => {
    const before = scoreWith([note("anchor", "4", 60)]);
    for (const [from, to] of [[0, 1], [1, 5], [2.5, 3], [3, 1]]) {
      expect(() => buildPhraseCandidate(before, profile, "r", { ...req, from_measure: from, to_measure: to })).toThrow("连续范围");
    }
    expect(() => buildPhraseCandidate(before, profile, "r", req)).toThrow("当前写法已保留");
  });

  it("mode='custom' 支持 AI 自由编排伴奏候选、保护主旋律并拦截机芯冲突", () => {
    const before = scoreWith([
      note("m1", "4", 72, "melody"),
      note("a1", "4", 60, "accompaniment"),
      note("a2", "6", 67, "accompaniment"),
    ]);
    const custom = buildPhraseCandidate(before, profile, "r", {
      from_measure: 2,
      to_measure: 2,
      mode: "custom",
      lock_melody: true,
      track_id: "accompaniment",
      name: "流动分解和弦",
      notes: [
        { midi: 60, measure: 2, measure_offset_q: "0", duration_q: "1", velocity: 64 },
        { midi: 64, measure: 2, measure_offset_q: "1", duration_q: "1", velocity: 60 },
        { midi: 67, measure: 2, measure_offset_q: "2", duration_q: "2", velocity: 62 },
      ],
    });
    expect(custom.name).toBe("流动分解和弦");
    // Melody note preserved intact; accompaniment replaced with 3 custom notes
    expect(custom.after.events.some(e => e.id === "m1" && e.midi === 72)).toBe(true);
    expect(custom.after.events.filter(e => e.role === "accompaniment")).toHaveLength(3);
    expect(before.events).toHaveLength(3);

    // require_clean=true rejects repeat_gap against locked melody (C5 at 4q vs C5 at 9/2q)
    expect(() => buildPhraseCandidate(before, profile, "r", {
      from_measure: 2,
      to_measure: 2,
      mode: "custom",
      lock_melody: true,
      track_id: "accompaniment",
      notes: [{ midi: 72, measure: 2, measure_offset_q: "1/2", duration_q: "1/2" }],
    })).toThrow("机芯规则冲突");
  });
});
