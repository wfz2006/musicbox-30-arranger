import { describe, expect, it } from "vitest";
import {
  addMeasureCommand,
  applyScoreMutationCommand,
  applyTrackMutationCommand,
  copySelectionToClipboard,
  createEditorSession,
  deleteNotesOnScore,
  insertNoteOnScore,
  moveNotesOnScore,
  pasteClipboardOnScore,
  redoEditor,
  resizeNotesOnScore,
  setNotesVelocityOnScore,
  setSingleTempoBpmCommand,
  undoEditor,
} from "./editorCommands";
import { addTrackOnScore, moveNotesToTrackOnScore } from "./editorTracks";
import { applyValidationResponse, createRevisionState, newScore, parseFraction } from "./score";

const ALLOWED_30 = [
  53, 55, 60, 62, 64, 65, 67, 69, 70, 71,
  72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89,
  91, 93,
];

describe("manual composition editor commands & undo/redo history", () => {
  it("materializes the legacy imported track map on first write", () => {
    const score = newScore();
    score.metadata = { source_format: "midi" };
    score.parts = ["T1_C0", "T2_C1", "T3_C2"];
    score.part_names = { T1_C0: "Lead", T2_C1: "Bass", T3_C2: "Counter" };
    score.events = score.parts.map((part, i) => ({ id: `src_${i}`, midi: 72 + i, onset_q: "0", duration_q: "1", role: "source", source_refs: [], part, staff: "1", voice: "1" }));
    const next = insertNoteOnScore(score, { midi: 67, onsetQ: parseFraction("1"), durationQ: parseFraction("1"), activeTrackId: "import_3" })!;
    expect(next.score.editor_tracks_v1?.tracks.map((t) => t.name)).toEqual(["Lead", "Bass", "Counter"]);
    expect(next.score.editor_tracks_v1?.note_tracks).toMatchObject({ src_0: "import_1", src_1: "import_2", src_2: "import_3", [next.event.id]: "import_3" });
  });
  it("inserts notes, rejects unavailable pitches, and expands full measures on paste/move past bar end", () => {
    const blank = newScore();
    // Disallowed pitch MIDI 54 (F#3) must not be inserted
    expect(
      insertNoteOnScore(blank, {
        midi: 54,
        onsetQ: parseFraction("0"),
        durationQ: parseFraction("1/2"),
        allowedPitches: ALLOWED_30,
      })
    ).toBeNull();

    // Insert C5@0, D5@1/2, C5@1 each 1/2q
    const r1 = insertNoteOnScore(blank, {
      midi: 72,
      onsetQ: parseFraction("0"),
      durationQ: parseFraction("1/2"),
      allowedPitches: ALLOWED_30,
    })!;
    const r2 = insertNoteOnScore(r1.score, {
      midi: 74,
      onsetQ: parseFraction("1/2"),
      durationQ: parseFraction("1/2"),
      allowedPitches: ALLOWED_30,
    })!;
    const r3 = insertNoteOnScore(r2.score, {
      midi: 72,
      onsetQ: parseFraction("1"),
      durationQ: parseFraction("1/2"),
      allowedPitches: ALLOWED_30,
    })!;

    expect(r3.score.event_count).toBe(3);
    expect(r3.score.measure_count).toBe(1);
    expect(r3.score.total_q).toBe("4");

    // Copy all 3 and paste at 4q -> 4q, 9/2q, 5q -> extends to 2 complete 4/4 measures (8q)
    const clip = copySelectionToClipboard(r3.score, r3.score.events.map((e) => e.id));
    expect(clip.map((c) => c.relOnsetQ)).toEqual(["0", "1/2", "1"]);

    const pasted = pasteClipboardOnScore(r3.score, clip, parseFraction("4"))!;
    expect(pasted.createdIds).toHaveLength(3);
    expect(new Set(pasted.score.events.map((e) => e.id)).size).toBe(6);
    expect(pasted.score.measure_count).toBe(2);
    expect(pasted.score.total_q).toBe("8");
    const tailOnsets = pasted.score.events
      .filter((e) => pasted.createdIds.includes(e.id))
      .map((e) => e.onset_q);
    expect(tailOnsets).toEqual(["4", "9/2", "5"]);

    // Deleting notes never shrinks existing measures
    const deletedAll = deleteNotesOnScore(
      pasted.score,
      pasted.score.events.map((e) => e.id)
    )!;
    expect(deletedAll.event_count).toBe(0);
    expect(deletedAll.measure_count).toBe(2);
    expect(deletedAll.total_q).toBe("8");
  });

  it("treats batch move/paste as single undoable command and mints fresh stale revisions on undo/redo", () => {
    const baseRev = createRevisionState(newScore());
    let session = createEditorSession(baseRev);

    // Insert 2 notes
    session = applyScoreMutationCommand(session, (sc) => {
      const res = insertNoteOnScore(sc, {
        midi: 72,
        onsetQ: parseFraction("0"),
        durationQ: parseFraction("1/16"),
        allowedPitches: ALLOWED_30,
      });
      return res?.score ?? null;
    }).session;
    session = applyScoreMutationCommand(session, (sc) => {
      const res = insertNoteOnScore(sc, {
        midi: 76,
        onsetQ: parseFraction("1"),
        durationQ: parseFraction("1/2"),
        allowedPitches: ALLOWED_30,
      });
      return res?.score ?? null;
    }).session;

    // Pretend current revision passed validation before batch move
    const passedBefore = applyValidationResponse(session.present!, {
      revision_id: session.present!.revisionId,
      passed: true,
      issues: [],
    });
    session = { ...session, present: passedBefore };
    const passedRevId = passedBefore.revisionId;

    // Batch move only the second note +1/2q while keeping short 1/16q note intact
    const secondId = session.present!.score.events[1].id;
    session = applyScoreMutationCommand(session, (sc) =>
      moveNotesOnScore(sc, [secondId], parseFraction("1/2"))
    ).session;
    expect(session.present!.score.events[0].duration_q).toBe("1/16");
    expect(session.present!.score.events[1].onset_q).toBe("3/2");
    expect(session.present!.validation.status).toBe("stale");

    // Undo restores score but MUST generate a brand-new revisionId & stay stale (not pass!)
    const undone = undoEditor(session);
    expect(undone.changed).toBe(true);
    session = undone.session;
    expect(session.present!.score.events[1].onset_q).toBe("1");
    expect(session.present!.revisionId).not.toBe(passedRevId);
    expect(session.present!.validation.status).toBe("stale");
    expect(session.present!.validation.passed).toBe(false);

    // Redo also generates a new revisionId & stays stale
    const redone = redoEditor(session);
    expect(redone.changed).toBe(true);
    session = redone.session;
    expect(session.present!.score.events[1].onset_q).toBe("3/2");
    expect(session.present!.validation.status).toBe("stale");
  });

  it("supports addMeasureCommand and setSingleTempoBpmCommand cleanly", () => {
    let session = createEditorSession(createRevisionState(newScore()));
    session = addMeasureCommand(session).session;
    expect(session.present!.score.measure_count).toBe(2);
    expect(session.present!.score.total_q).toBe("8");

    session = setSingleTempoBpmCommand(session, "144").session;
    expect(session.present!.score.tempos[0].quarter_bpm).toBe("144");
  });

  it("resizes selected notes by exact deltaQ, clamps safely, and updates velocities 1-127 with single undo", () => {
    let session = createEditorSession(createRevisionState(newScore()));
    session = applyScoreMutationCommand(session, (sc) => {
      const r1 = insertNoteOnScore(sc, {
        midi: 72,
        onsetQ: parseFraction("0"),
        durationQ: parseFraction("1/2"),
        allowedPitches: ALLOWED_30,
      });
      return r1?.score ?? null;
    }).session;
    const noteId = session.present!.score.events[0].id;

    // Resize +1/4q -> 3/4q; undo restores 1/2q
    session = applyScoreMutationCommand(session, (sc) =>
      resizeNotesOnScore(sc, [noteId], parseFraction("1/4"))
    ).session;
    expect(session.present!.score.events[0].duration_q).toBe("3/4");

    session = undoEditor(session).session;
    expect(session.present!.score.events[0].duration_q).toBe("1/2");

    // Shrinking past minimum stops at minimum step (1/4q on 1/4q floor, or returns null when already at floor)
    session = applyScoreMutationCommand(session, (sc) =>
      resizeNotesOnScore(sc, [noteId], parseFraction("-1/4"), parseFraction("1/4"))
    ).session;
    expect(session.present!.score.events[0].duration_q).toBe("1/4");
    expect(
      resizeNotesOnScore(session.present!.score, [noteId], parseFraction("-1/4"), parseFraction("1/4"))
    ).toBeNull();

    // Update velocity clamped into 1..127 and reversible in 1 undo
    session = applyScoreMutationCommand(session, (sc) =>
      setNotesVelocityOnScore(sc, [{ id: noteId, velocity: 150 }])
    ).session;
    expect(session.present!.score.events[0].velocity).toBe(127);

    session = applyScoreMutationCommand(session, (sc) =>
      setNotesVelocityOnScore(sc, [{ id: noteId, velocity: 0 }])
    ).session;
    expect(session.present!.score.events[0].velocity).toBe(1);

    session = undoEditor(session).session;
    expect(session.present!.score.events[0].velocity).toBe(127);
  });

  it("preserves revisionId & pass status across track moves/mix edits, prunes note_tracks on delete, and isolates reused IDs", () => {
    let rev = createRevisionState(newScore(), "pass");
    rev = { ...rev, revisionId: "rev_pass_fixed" };
    let session = createEditorSession(rev);

    // Insert 1 note -> note exists; mark pass for test of pure track move/mix preservation
    session = applyScoreMutationCommand(session, (sc) => {
      const ins = insertNoteOnScore(sc, {
        midi: 72,
        onsetQ: parseFraction("0"),
        durationQ: parseFraction("1/4"),
        allowedPitches: ALLOWED_30,
      });
      return ins?.score ?? null;
    }).session;
    const id1 = session.present!.score.events[0].id;
    session = { ...session, present: { ...session.present!, revisionId: "rev_track_base", validation: { ...session.present!.validation, status: "pass" } } };

    // Add custom track & move id1 to it -> physical revisionId and validation pass status stay intact!
    session = applyTrackMutationCommand(session, (sc) => addTrackOnScore(sc, "高声部")).session;
    const customId = session.present!.score.editor_tracks_v1!.tracks[2].id;
    session = applyTrackMutationCommand(session, (sc) => moveNotesToTrackOnScore(sc, [id1], customId)).session;
    expect(session.present!.revisionId).toBe("rev_track_base");
    expect(session.present!.validation.status).toBe("pass");
    expect(session.present!.score.editor_tracks_v1!.note_tracks[id1]).toBe(customId);

    // Undo restores prior track assignment while preserving revisionId
    session = undoEditor(session).session;
    expect(session.present!.score.editor_tracks_v1!.note_tracks[id1]).toBeUndefined();
    expect(session.present!.revisionId).toBe("rev_track_base");

    // Redo restores custom track assignment; deleting id1 cleans note_tracks so next inserted note gets default track!
    session = redoEditor(session).session;
    expect(session.present!.score.editor_tracks_v1!.note_tracks[id1]).toBe(customId);
    session = applyScoreMutationCommand(session, (sc) => deleteNotesOnScore(sc, [id1])).session;
    expect(session.present!.score.editor_tracks_v1!.note_tracks[id1]).toBeUndefined();

    session = applyScoreMutationCommand(session, (sc) => {
      const ins2 = insertNoteOnScore(sc, {
        midi: 74,
        onsetQ: parseFraction("1"),
        durationQ: parseFraction("1/4"),
        allowedPitches: ALLOWED_30,
        activeTrackId: "melody",
      });
      return ins2?.score ?? null;
    }).session;
    const reusedId = session.present!.score.events[0].id;
    expect(reusedId).toBe(id1);
    expect(session.present!.score.editor_tracks_v1!.note_tracks[reusedId]).toBeUndefined();
  });
});
