import { describe, expect, it } from "vitest";
import {
  advanceCollabRevisionBinding,
  applyAgentOperations,
  commitAgentOperationsOnSession,
  formatCollabSlotKey,
  mintCollabRevisionBinding,
  previewAgentOperationsDryRun,
  type AgentEditOp,
} from "./agentEdits";
import { createEditorSession, redoEditor, undoEditor } from "./editorCommands";
import { addTrackOnScore, MELODY_TRACK_ID, resolveNoteTrackId } from "./editorTracks";
import { collectLiveMechanismHints } from "./liveMechanismHints";
import {
  applyValidationResponse,
  createRevisionState,
  newScore,
  type ProfileWire,
  type ScoreWire,
} from "./score";

const PROFILE_30: ProfileWire = {
  id: "musicbox-30-v1",
  pitches: [
    53, 55, 60, 62, 64, 65, 67, 69, 70, 71,
    72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89,
    91, 93,
  ],
  min_bpm: 100,
  max_bpm: 220,
  min_repeat_q: "1",
};

function makeDeterministicNonce(): () => string {
  let seq = 0;
  return () => {
    seq += 1;
    return `n${String(seq).padStart(4, "0")}`;
  };
}

function makeRichScore(): ScoreWire {
  const base = newScore("W8A 协作测试");
  return {
    ...base,
    events: [
      {
        id: "mel_001",
        midi: 72,
        onset_q: "0",
        duration_q: "1",
        role: "melody",
        source_refs: [
          {
            part: "P1",
            measure: "1",
            measure_index: 0,
            note_index: 1,
            onset_q: "0",
            duration_q: "1",
            voice: "1",
            staff: "1",
            midi: 72,
            pitch: "C5",
          },
        ],
        part: "P1",
        voice: "1",
        staff: "1",
        velocity: 96,
      },
      {
        id: "acc_001",
        midi: 60,
        onset_q: "2",
        duration_q: "1",
        role: "accompaniment",
        source_refs: [
          {
            part: "P1",
            measure: "1",
            measure_index: 0,
            note_index: 2,
            onset_q: "2",
            duration_q: "1",
            voice: "2",
            staff: "2",
            midi: 60,
            pitch: "C4",
          },
        ],
        part: "P1",
        voice: "2",
        staff: "2",
        velocity: 70,
      },
    ],
    event_count: 2,
  };
}

describe("W8A transactional agent edits & collaboration revision bindings", () => {
  it("preserves exact 3/4q duration without quantization and preserves provenance on assign_track", () => {
    const scoreWithCustom = addTrackOnScore(makeRichScore(), "高音点缀")!;
    const customTrackId = scoreWithCustom.editor_tracks_v1!.tracks[2].id;
    const beforeSnapshot = JSON.stringify(scoreWithCustom);

    const res = applyAgentOperations(
      scoreWithCustom,
      [
        {
          op: "update_note",
          note_id: "mel_001",
          changes: { duration_q: "3/4", onset_q: "1/8" },
        },
        {
          op: "assign_track",
          note_id: "mel_001",
          track_id: customTrackId,
        },
      ],
      PROFILE_30
    );

    expect(res.ok).toBe(true);
    if (!res.ok || res.status !== "applied") return;

    // Input score remains untouched
    expect(JSON.stringify(scoreWithCustom)).toBe(beforeSnapshot);

    const updated = res.nextScore.events.find((e) => e.id === "mel_001")!;
    expect(updated.id).toBe("mel_001");
    expect(updated.duration_q).toBe("3/4");
    expect(updated.onset_q).toBe("1/8");
    expect(updated.velocity).toBe(96);
    expect(updated.role).toBe("melody");
    expect(updated.source_refs).toEqual(scoreWithCustom.events[0].source_refs);
    expect(resolveNoteTrackId(res.nextScore, updated)).toBe(customTrackId);
    expect(res.stats.updatedCount).toBe(1);
    expect(res.stats.assignedTrackCount).toBe(1);
    expect(res.stats.affectedMeasures).toEqual([1]);
    expect(res.stats.mechanismChanged).toBe(true);
  });

  it("assign_track-only changes collab revision while keeping physical revisionId and validation pass intact", () => {
    const sc = addTrackOnScore(makeRichScore(), "装饰轨")!;
    const customTrackId = sc.editor_tracks_v1!.tracks[2].id;
    const validatedRev = applyValidationResponse(createRevisionState(sc, "stale"), {
      revision_id: "",
      passed: true,
      issues: [],
    });
    const rev = applyValidationResponse(createRevisionState(sc, "stale"), {
      revision_id: "__placeholder__",
      passed: false,
      issues: [],
    });
    expect(validatedRev.validation.status).toBe("stale");
    const passedRev = applyValidationResponse(rev, {
      revision_id: rev.revisionId,
      passed: true,
      issues: [],
    });
    expect(passedRev.validation.status).toBe("pass");

    const session = createEditorSession(passedRev);
    const nonce = makeDeterministicNonce();
    const binding0 = mintCollabRevisionBinding(
      {
        windowId: "win_a",
        projectId: "proj_1",
        contextEpoch: 1,
        slotKey: "target",
        editable: true,
        generation: 1,
        authEpoch: 1,
        physicalRevisionId: passedRev.revisionId,
      },
      nonce
    );

    const commitRes = commitAgentOperationsOnSession(
      session,
      binding0,
      binding0.token,
      [{ op: "assign_track", note_id: "mel_001", track_id: customTrackId }],
      PROFILE_30,
      nonce
    );

    expect(commitRes.ok).toBe(true);
    if (!commitRes.ok || commitRes.status !== "applied") return;

    expect(commitRes.stats.mechanismChanged).toBe(false);
    expect(commitRes.nextSession.present!.revisionId).toBe(passedRev.revisionId);
    expect(commitRes.nextSession.present!.validation.status).toBe("pass");
    expect(commitRes.nextSession.past).toHaveLength(1);
    expect(commitRes.nextBinding.token).not.toBe(binding0.token);
    expect(commitRes.nextBinding.generation).toBe(binding0.generation + 1);

    const evAfter = commitRes.nextSession.present!.score.events.find((e) => e.id === "mel_001")!;
    expect(evAfter).toEqual(sc.events[0]);
    expect(resolveNoteTrackId(commitRes.nextSession.present!.score, evAfter)).toBe(customTrackId);
  });

  it("rolls back entire batch when 2nd op fails and rejects disallowed pitches or out-of-bounds edits", () => {
    const sc = makeRichScore();
    const initialJson = JSON.stringify(sc);

    // Op 0 is valid add_note; Op 1 references nonexistent note_id -> nothing committed!
    const failMissing = applyAgentOperations(
      sc,
      [
        { op: "add_note", midi: 76, onset_q: "1", duration_q: "1/2" },
        { op: "delete_note", note_id: "missing_999" },
      ],
      PROFILE_30
    );
    expect(failMissing.ok).toBe(false);
    if (!failMissing.ok) {
      expect(failMissing.op_index).toBe(1);
      expect(failMissing.code).toBe("UNKNOWN_NOTE");
    }
    expect(JSON.stringify(sc)).toBe(initialJson);

    // Disallowed pitch MIDI 54 rejected
    const failPitch = applyAgentOperations(
      sc,
      [{ op: "add_note", midi: 54, onset_q: "3", duration_q: "1/2" }],
      PROFILE_30
    );
    expect(failPitch.ok).toBe(false);
    if (!failPitch.ok) {
      expect(failPitch.op_index).toBe(0);
      expect(failPitch.code).toBe("DISALLOWED_PITCH");
    }

    // Unknown track rejected
    const failTrack = applyAgentOperations(
      sc,
      [{ op: "assign_track", note_id: "mel_001", track_id: "trk_missing" }],
      PROFILE_30
    );
    expect(failTrack.ok).toBe(false);
    if (!failTrack.ok) {
      expect(failTrack.op_index).toBe(0);
      expect(failTrack.code).toBe("UNKNOWN_TRACK");
    }

    // Out of bounds rejected when total_q = 4
    const failBounds = applyAgentOperations(
      sc,
      [{ op: "add_note", midi: 74, onset_q: "7/2", duration_q: "1" }],
      PROFILE_30
    );
    expect(failBounds.ok).toBe(false);
    if (!failBounds.ok) {
      expect(failBounds.op_index).toBe(0);
      expect(failBounds.code).toBe("OUT_OF_SCORE_BOUNDS");
    }

    // Invalid types / oversized batch (>32) / append_measures (>4) rejected
    const failBadType = applyAgentOperations(
      sc,
      [{ op: "update_note", note_id: "mel_001", changes: { onset_q: 1 as unknown as string } }],
      PROFILE_30
    );
    expect(failBadType.ok).toBe(false);
    if (!failBadType.ok) {
      expect(failBadType.op_index).toBe(0);
      expect(failBadType.code).toBe("INVALID_OPERATION");
    }

    const failAppendCount = applyAgentOperations(
      sc,
      [{ op: "append_measures", count: 33 }],
      PROFILE_30
    );
    expect(failAppendCount.ok).toBe(false);
    if (!failAppendCount.ok) {
      expect(failAppendCount.code).toBe("INVALID_OPERATION");
    }

    const tooMany: AgentEditOp[] = Array.from({ length: 129 }, () => ({
      op: "append_measures",
      count: 1,
    }));
    const failTooMany = applyAgentOperations(sc, tooMany, PROFILE_30);
    expect(failTooMany.ok).toBe(false);
    if (!failTooMany.ok) {
      expect(failTooMany.op_index).toBeNull();
      expect(failTooMany.code).toBe("TOO_MANY_OPERATIONS");
    }
  });

  it("allows cross-track 3/4q same-pitch conflict in draft and surfaces live repeat_gap hint", () => {
    const sc = makeRichScore(); // mel_001 = C5 (72) @ 0q on melody track
    const res = applyAgentOperations(
      sc,
      [
        {
          op: "add_note",
          midi: 72,
          onset_q: "3/4",
          duration_q: "1/4",
          track_id: "accompaniment",
          velocity: 64,
        },
      ],
      PROFILE_30
    );

    expect(res.ok).toBe(true);
    if (!res.ok || res.status !== "applied") return;

    const added = res.nextScore.events.find((e) => e.id === res.createdNoteIds[0])!;
    expect(added.role).toBe("accompaniment");
    expect(resolveNoteTrackId(res.nextScore, added)).toBe("accompaniment");

    const hints = collectLiveMechanismHints(res.nextScore, PROFILE_30);
    const gapHint = hints.find((h) => h.code === "repeat_gap");
    expect(gapHint).toBeDefined();
    expect(gapHint!.gap_q).toBe("3/4");
    expect(gapHint!.event_ids).toEqual(["mel_001", added.id]);
  });

  it("commits multi-op batch as one Undo/Redo step and never reuses collab revision tokens after Undo", () => {
    const sc = makeRichScore();
    const initialRev = applyValidationResponse(createRevisionState(sc, "stale"), {
      revision_id: "placeholder",
      passed: false,
      issues: [],
    });
    const passedRev = applyValidationResponse(initialRev, {
      revision_id: initialRev.revisionId,
      passed: true,
      issues: [],
    });
    const session0 = createEditorSession(passedRev);
    const nonce = makeDeterministicNonce();
    const binding0 = mintCollabRevisionBinding(
      {
        windowId: "win_1",
        projectId: "proj_1",
        contextEpoch: 2,
        slotKey: formatCollabSlotKey("sparse", "grp_1"),
        editable: true,
        generation: 1,
        authEpoch: 1,
        physicalRevisionId: passedRev.revisionId,
      },
      nonce
    );

    // Multi-op batch: append 1 measure + add note in measure 2 + delete acc_001
    const res1 = commitAgentOperationsOnSession(
      session0,
      binding0,
      binding0.token,
      [
        { op: "append_measures", count: 1 },
        { op: "add_note", midi: 79, onset_q: "4", duration_q: "1", track_id: MELODY_TRACK_ID },
        { op: "delete_note", note_id: "acc_001" },
      ],
      PROFILE_30,
      nonce
    );

    if (!res1.ok) throw new Error(`res1 failed: ${res1.code} - ${res1.message} (op_index=${res1.op_index})`);
    expect(res1.status).toBe("applied");
    if (res1.status !== "applied") return;

    expect(res1.nextSession.past).toHaveLength(1);
    expect(res1.nextSession.present!.validation.status).toBe("stale");
    expect(res1.nextSession.present!.revisionId).not.toBe(passedRev.revisionId);
    expect(res1.nextSession.present!.score.measure_count).toBe(2);
    expect(res1.nextSession.present!.score.total_q).toBe("8");
    expect(res1.nextSession.present!.score.events.map((e) => e.id)).toEqual([
      "mel_001",
      res1.createdNoteIds[0],
    ]);
    expect(res1.stats.affectedMeasures).toEqual([1, 2]);

    // Single Undo restores original score (1 measure, mel_001 + acc_001)
    const undoRes = undoEditor(res1.nextSession);
    expect(undoRes.changed).toBe(true);
    expect(undoRes.session.present!.score).toEqual(sc);

    // App advances collab binding monotonically on Undo so prior tokens NEVER wrap or validate again
    const bindingAfterUndo = advanceCollabRevisionBinding(
      res1.nextBinding,
      { physicalRevisionId: undoRes.session.present!.revisionId },
      nonce
    );
    expect(bindingAfterUndo.generation).toBeGreaterThan(res1.nextBinding.generation);
    expect(bindingAfterUndo.token).not.toBe(binding0.token);
    expect(bindingAfterUndo.token).not.toBe(res1.nextBinding.token);

    // Submitting with stale token (either binding0 or res1.nextBinding) fails with REVISION_CONFLICT
    const staleSubmit = commitAgentOperationsOnSession(
      undoRes.session,
      bindingAfterUndo,
      binding0.token,
      [{ op: "append_measures", count: 1 }],
      PROFILE_30,
      nonce
    );
    expect(staleSubmit.ok).toBe(false);
    if (!staleSubmit.ok) {
      expect(staleSubmit.code).toBe("REVISION_CONFLICT");
    }

    // Single Redo restores entire multi-op batch
    const redoRes = redoEditor(undoRes.session);
    expect(redoRes.changed).toBe(true);
    expect(redoRes.session.present!.score.measure_count).toBe(2);
    expect(redoRes.session.present!.score.events.map((e) => e.id)).toEqual([
      "mel_001",
      res1.createdNoteIds[0],
    ]);
  });

  it("returns NO_CHANGE without creating history or mutating score/binding on no-op batches", () => {
    const sc = makeRichScore();
    const rev = createRevisionState(sc, "stale");
    const session = createEditorSession(rev);
    const nonce = makeDeterministicNonce();
    const binding = mintCollabRevisionBinding(
      {
        windowId: "win_nc",
        projectId: "proj_nc",
        contextEpoch: 1,
        slotKey: "target",
        editable: true,
        generation: 1,
        authEpoch: 1,
        physicalRevisionId: rev.revisionId,
      },
      nonce
    );

    // Redundant update + assign to already-resolved track + cancel-out add/delete
    const noOp1 = commitAgentOperationsOnSession(
      session,
      binding,
      binding.token,
      [
        { op: "update_note", note_id: "mel_001", changes: { onset_q: "0/1", duration_q: "2/2" } },
        { op: "assign_track", note_id: "mel_001", track_id: "melody" },
      ],
      PROFILE_30,
      nonce
    );
    expect(noOp1.ok).toBe(true);
    if (!noOp1.ok || noOp1.status !== "no_change") return;
    expect(noOp1.code).toBe("NO_CHANGE");
    expect(noOp1.nextSession).toBe(session);
    expect(noOp1.nextBinding).toBe(binding);
    expect(noOp1.nextSession.past).toHaveLength(0);

    const noOp2 = applyAgentOperations(sc, [], PROFILE_30);
    expect(noOp2.ok).toBe(true);
    if (noOp2.ok) {
      expect(noOp2.status).toBe("no_change");
      expect(noOp2.nextScore).toBe(sc);
    }
  });

  it("supports Phase 1 arrangement primitives, relative measure placement, and dry_run conflict diffing", () => {
    const sc = makeRichScore();

    // 1. append_measures + create_track + add_note via measure/measure_offset_q + set_tempo + set_velocity_curve
    const res1 = applyAgentOperations(
      sc,
      [
        { op: "append_measures", count: 1 },
        { op: "create_track", name: "高音点缀", timbre: "music_box" },
        { op: "add_note", midi: 79, measure: 2, measure_offset_q: "1/2", duration_q: "1/2", velocity: 72, track_id: "accompaniment" },
        { op: "set_tempo", onset_q: "0", bpm: "132" },
        { op: "set_velocity_curve", from_measure: 1, to_measure: 2, track_id: "accompaniment", start_velocity: 56, end_velocity: 84 },
      ],
      PROFILE_30
    );
    if (!res1.ok) throw new Error(`res1 failed: ${res1.code} - ${res1.message} (op_index=${res1.op_index})`);
    expect(res1.status).toBe("applied");
    if (res1.status !== "applied") return;
    expect(res1.stats.createdTrackIds?.length).toBe(1);
    expect(res1.stats.tempoChanged).toBe(true);
    expect(res1.nextScore.tempos[0].quarter_bpm).toBe("132");
    const addedNote = res1.nextScore.events.find((e) => e.id === res1.createdNoteIds[0]);
    expect(addedNote?.onset_q).toBe("9/2");

    // 2. copy_range (auto-extends measures) + transpose_range + clear_range(preserve_melody)
    const res2 = applyAgentOperations(
      res1.nextScore,
      [
        { op: "copy_range", from_measure: 1, to_measure: 1, target_measure: 3, transpose_semitones: 0 },
        { op: "transpose_range", from_measure: 3, to_measure: 3, track_id: "accompaniment", semitones: 2 },
        { op: "clear_range", from_measure: 3, to_measure: 3, preserve_melody: true },
      ],
      PROFILE_30
    );
    expect(res2.ok).toBe(true);
    if (!res2.ok || res2.status !== "applied") return;
    expect(res2.nextScore.measures.length).toBeGreaterThanOrEqual(3);
    const bar3Notes = res2.nextScore.events.filter((e) => Number(e.onset_q.split("/")[0]) / Number(e.onset_q.split("/")[1] ?? 1) >= 8);
    expect(bar3Notes.length).toBeGreaterThan(0);
    expect(bar3Notes.every((e) => e.role === "melody")).toBe(true);

    // 3. dry_run preview surfaces newly introduced repeat_gap without mutating original score
    const dry = previewAgentOperationsDryRun(
      sc,
      [{ op: "add_note", midi: 72, measure: 1, measure_offset_q: "1/2", duration_q: "1/2", track_id: "accompaniment" }],
      PROFILE_30
    );
    expect(dry.ok).toBe(true);
    if (!dry.ok) return;
    expect(dry.dry_run).toBe(true);
    expect(dry.after_hint_count).toBeGreaterThan(dry.before_hint_count);
    expect(dry.added_hints.some((h) => h.code === "repeat_gap")).toBe(true);
    expect(sc.events.length).toBe(2);
  });
});
