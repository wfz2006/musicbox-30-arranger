import { describe, expect, it } from "vitest";
import { mintCollabRevisionBinding } from "./agentEdits";
import {
  buildAgentApplyReceiptLiveHints,
  buildAgentContextData,
  classifyAgentDisconnect,
  formatAgentBatchSummary,
  inspectScoreSlice,
  isWindowAuthOutcomeSuperseded,
  type AgentWindowSessionInfo,
} from "./agentLink";
import { createRevisionState, formatFraction, newScore, normalizeFraction, type ProfileWire, type ScoreWire } from "./score";

const PROFILE_30: ProfileWire = {
  id: "musicbox-30-v1",
  pitches: [60, 62, 64, 65, 67, 69, 71, 72],
  min_bpm: 100,
  max_bpm: 220,
  min_repeat_q: "1",
};

function makeScoreWithNotes(count: number): ScoreWire {
  const base = newScore("Inspect Test");
  const events = Array.from({ length: count }, (_, idx) => {
    const onsetQ = formatFraction(normalizeFraction(BigInt(idx), 8n));
    return {
      id: `n_${String(idx + 1).padStart(4, "0")}`,
      midi: 72,
      onset_q: onsetQ,
      duration_q: "1/8",
      role: idx % 2 === 0 ? "melody" : "accompaniment",
      source_refs: [
        {
          part: "P1",
          measure: "1",
          measure_index: 0,
          note_index: idx,
          onset_q: onsetQ,
          duration_q: "1/8",
          voice: "1",
          staff: "1",
          midi: 72,
          pitch: "C5",
          path: "C:/secret/piano.musicxml",
        } as unknown as ScoreWire["events"][0]["source_refs"][0],
      ],
      part: "P1",
      voice: "1",
      staff: "1",
      velocity: 88,
    };
  });
  const maxMeasure = Math.max(1, Math.ceil(count / 32));
  const measures = Array.from({ length: maxMeasure }, (_, i) => ({
    measure_index: i,
    measure: String(i + 1),
    start_q: String(i * 4),
    end_q: String((i + 1) * 4),
    length_q: "4",
    nominal_q: "4",
    beats: 4,
    beat_type: 4,
    implicit: false,
  }));
  return {
    ...base,
    measure_count: measures.length,
    total_q: String(measures.length * 4),
    measures,
    events,
    event_count: events.length,
  };
}

describe("W8B agentLink inspect pagination, path stripping, and context summary", () => {
  it("caps page size at 256 notes, binds cursor to revision, includes beat_in_measure/occupancy, and strips source_refs/paths by default", () => {
    const sc = makeScoreWithNotes(270);
    const page1 = inspectScoreSlice({
      target: "working",
      fromMeasure: 1,
      toMeasure: 10,
      includeOccupancy: true,
      allowSourceRead: false,
      workingScore: sc,
      workingRevision: "rev_tok_1",
      sourceScore: null,
      sourceRevision: "src_1",
    });

    expect(page1.ok).toBe(true);
    if (!page1.ok) return;
    expect(page1.data.returned_count).toBe(256);
    expect(page1.data.total_matching_notes).toBe(270);
    expect(page1.data.has_more).toBe(true);
    expect(typeof page1.data.next_cursor).toBe("string");
    expect(page1.data.occupancy).toBeTruthy();

    const notes1 = page1.data.notes as Array<Record<string, unknown>>;
    expect("source_refs" in notes1[0]).toBe(false);
    expect(JSON.stringify(page1.data)).not.toContain("secret");
    expect(notes1[0]).toEqual({
      id: "n_0001",
      midi: 72,
      pitch: "C5",
      onset_q: "0",
      duration_q: "1/8",
      velocity: 88,
      measure: 1,
      measure_offset_q: "0",
      beat_in_measure: "1",
      on_strong_beat: true,
      track_id: "melody",
      role: "melody",
      voice: "1",
    });

    // Page 2 with matching revision succeeds
    const page2 = inspectScoreSlice({
      target: "working",
      fromMeasure: 1,
      toMeasure: 10,
      cursor: String(page1.data.next_cursor),
      allowSourceRead: false,
      workingScore: sc,
      workingRevision: "rev_tok_1",
      sourceScore: null,
      sourceRevision: "src_1",
    });
    expect(page2.ok).toBe(true);
    if (!page2.ok) return;
    expect(page2.data.returned_count).toBe(14);
    expect(page2.data.has_more).toBe(false);
    expect(page2.data.next_cursor).toBeNull();

    // Old cursor rejected when revision changes
    const stalePage2 = inspectScoreSlice({
      target: "working",
      fromMeasure: 1,
      toMeasure: 10,
      cursor: String(page1.data.next_cursor),
      allowSourceRead: false,
      workingScore: sc,
      workingRevision: "rev_tok_2",
      sourceScore: null,
      sourceRevision: "src_1",
    });
    expect(stalePage2.ok).toBe(false);
    if (!stalePage2.ok) {
      expect(stalePage2.error.code).toBe("REVISION_CONFLICT");
    }
  });

  it("enforces allowSourceRead and 16-measure cap on inspectScoreSlice", () => {
    const sc = makeScoreWithNotes(16);
    const denied = inspectScoreSlice({
      target: "source",
      fromMeasure: 1,
      toMeasure: 1,
      allowSourceRead: false,
      workingScore: sc,
      workingRevision: "rev_1",
      sourceScore: sc,
      sourceRevision: "src_1",
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.error.code).toBe("SOURCE_READ_NOT_ALLOWED");
    }

    const tooWide = inspectScoreSlice({
      target: "working",
      fromMeasure: 1,
      toMeasure: 17,
      allowSourceRead: true,
      workingScore: sc,
      workingRevision: "rev_1",
      sourceScore: sc,
      sourceRevision: "src_1",
    });
    expect(tooWide.ok).toBe(false);
    if (!tooWide.ok) {
      expect(tooWide.error.code).toBe("INVALID_OPERATION");
    }
  });

  it("formats Chinese batch summary and exposes bounded context payload", () => {
    const summary = formatAgentBatchSummary("减少伴奏密度", {
      addedCount: 0,
      updatedCount: 2,
      deletedCount: 1,
      assignedTrackCount: 0,
      appendedMeasuresCount: 0,
      createdNoteIds: [],
      updatedNoteIds: ["a", "b"],
      deletedNoteIds: ["c"],
      reassignedNoteIds: [],
      affectedMeasures: [5, 6],
      focusOnsetQ: "16",
      focusMidi: 60,
      focusNoteId: "a",
      mechanismChanged: true,
    });
    expect(summary).toBe("AI · 第 5–6 小节：改 2 音、删 1 音（减少伴奏密度）");

    const sc = makeScoreWithNotes(4);
    const rev = createRevisionState(sc, "pass");
    const binding = mintCollabRevisionBinding({
      windowId: "win_1",
      projectId: "proj_1",
      contextEpoch: 1,
      slotKey: "sparse:grp_1",
      editable: true,
      generation: 3,
      authEpoch: 2,
      physicalRevisionId: rev.revisionId,
    });
    const ctx = buildAgentContextData({
      collabBinding: binding,
      activeView: "sparse",
      slotLabel: "简洁版",
      projectTitle: "测试曲谱",
      paused: false,
      allowSourceRead: false,
      hasSourceScore: true,
      sourceScore: sc,
      targetRevision: rev,
      activeTrackId: "melody",
      profile: PROFILE_30,
      liveHints: [],
    });
    expect(ctx.revision).toBe(binding.token);
    expect(ctx.slot_label).toBe("简洁版");
    expect(ctx.allow_source_read).toBe(false);
    expect("source_summary" in ctx).toBe(false);
  });

  it("builds structured live mechanism hints for apply_batch receipts and classifies disconnect reasons", () => {
    const base = newScore("机芯回执");
    const sc: ScoreWire = {
      ...base,
      total_q: "8",
      measure_count: 2,
      event_count: 2,
      events: [
        {
          id: "mel_1",
          midi: 72, // C5 (in PROFILE_30)
          onset_q: "0",
          duration_q: "1/2",
          role: "melody",
          source_refs: [],
          part: "P1",
          voice: "1",
          staff: "1",
        },
        {
          id: "acc_1",
          midi: 72, // C5 across tracks, 1/2q gap
          onset_q: "1/2",
          duration_q: "1/2",
          role: "accompaniment",
          source_refs: [],
          part: "P1",
          voice: "2",
          staff: "2",
        },
      ],
    };
    const receiptHints = buildAgentApplyReceiptLiveHints(sc, PROFILE_30, "rev_hint_1", 4);
    expect(receiptHints.live_hint_count).toBe(1);
    expect(receiptHints.live_hint_total).toBe(1);
    expect(receiptHints.live_hints_truncated).toBe(false);
    expect(receiptHints.live_hints_revision).toBe("rev_hint_1");
    expect(receiptHints.live_hints).toEqual([
      expect.objectContaining({
        code: "repeat_gap",
        event_ids: ["mel_1", "acc_1"],
        midi: 72,
        onset_q: "1/2",
        previous_onset_q: "0",
        gap_q: "1/2",
      }),
    ]);

    // Verify truncation flag when hint count exceeds maxHints
    const manyHintsScore: ScoreWire = {
      ...sc,
      event_count: 3,
      events: [
        ...sc.events,
        {
          id: "mel_2",
          midi: 72,
          onset_q: "3/4",
          duration_q: "1/2",
          role: "melody",
          source_refs: [],
          part: "P1",
          voice: "1",
          staff: "1",
        },
      ],
    };
    const truncHints = buildAgentApplyReceiptLiveHints(manyHintsScore, PROFILE_30, "rev_hint_2", 1);
    expect(truncHints.live_hint_count).toBe(2);
    expect(truncHints.live_hint_total).toBe(2);
    expect(truncHints.live_hints_truncated).toBe(true);
    expect(truncHints.live_hints).toHaveLength(1);

    expect(classifyAgentDisconnect("HEARTBEAT_TIMEOUT_SUSPECTED_SUSPEND").category).toBe("transient_comm_drop");
    expect(classifyAgentDisconnect("RECOVERY_GRACE_EXPIRED").category).toBe("timeout_evicted");
    expect(classifyAgentDisconnect("VIEW_SWITCHED").category).toBe("score_or_view_switched");
    expect(classifyAgentDisconnect("USER_DISCONNECTED").category).toBe("user_disconnected");
    expect(classifyAgentDisconnect("PROCESS_RESTARTED").category).toBe("process_restarted");
  });

  it("detects superseded window auth outcomes across epoch advance, user pause, source-hold, and session swap", () => {
    const baseSess: AgentWindowSessionInfo = {
      windowId: "win_1",
      windowToken: "tok_1",
      pairCode: null,
      pairExpiresAtMs: null,
      status: "paused",
      allowSourceRead: false,
      authEpoch: 7,
      slotLabel: "盒谱编辑",
      statusNote: null,
    };

    expect(
      isWindowAuthOutcomeSuperseded({
        startedWindowToken: "tok_1",
        sentAuthEpoch: 7,
        sentPaused: false,
        currentSession: baseSess,
        currentAuthEpoch: 7,
        currentUserPaused: false,
      })
    ).toBe(false);

    // Undo / newer local pause bumped authEpoch to 8 -> older epoch 7 (200 / 409 / network error) is superseded
    expect(
      isWindowAuthOutcomeSuperseded({
        startedWindowToken: "tok_1",
        sentAuthEpoch: 7,
        sentPaused: false,
        currentSession: { ...baseSess, authEpoch: 8, userPaused: true },
        currentAuthEpoch: 8,
        currentUserPaused: true,
      })
    ).toBe(true);

    // Defensive check even before epoch change if user paused or viewing source while unpause request was in flight
    expect(
      isWindowAuthOutcomeSuperseded({
        startedWindowToken: "tok_1",
        sentAuthEpoch: 7,
        sentPaused: false,
        currentSession: { ...baseSess, sourceViewHold: true },
        currentAuthEpoch: 7,
        currentUserPaused: false,
      })
    ).toBe(true);

    // Different window session token -> superseded
    expect(
      isWindowAuthOutcomeSuperseded({
        startedWindowToken: "tok_1",
        sentAuthEpoch: 7,
        sentPaused: false,
        currentSession: { ...baseSess, windowToken: "tok_2" },
        currentAuthEpoch: 7,
        currentUserPaused: false,
      })
    ).toBe(true);
  });
});
