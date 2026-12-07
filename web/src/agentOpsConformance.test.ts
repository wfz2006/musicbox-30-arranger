import { describe, expect, it } from "vitest";
import fixtureJson from "../../tests/fixtures/agent_ops_conformance.json";
import { applyAgentOperations, previewAgentOperationsDryRun, type AgentEditOp } from "./agentEdits";
import { getNormalizedTracksForScore } from "./editorTracks";
import type { ProfileWire, ScoreWire } from "./score";

interface ConformanceFixture {
  profile: ProfileWire;
  base_score: ScoreWire;
  cases: Array<{
    name: string;
    operations: AgentEditOp[];
    expected: Record<string, unknown>;
  }>;
  dry_run_case: {
    name: string;
    operations: AgentEditOp[];
    expected: Record<string, unknown>;
  };
}

const fixture = fixtureJson as unknown as ConformanceFixture;

describe("agent_ops cross-language conformance fixture (TS side)", () => {
  for (const tc of fixture.cases) {
    it(tc.name, () => {
      const res = applyAgentOperations(fixture.base_score, tc.operations, fixture.profile);
      expect(res.ok).toBe(tc.expected.ok);
      if (!res.ok) {
        expect(res.code).toBe(tc.expected.code);
        expect(res.op_index).toBe(tc.expected.op_index);
        return;
      }
      expect(res.status).toBe(tc.expected.status);
      if (tc.expected.createdNoteIds !== undefined) {
        expect(res.createdNoteIds).toEqual(tc.expected.createdNoteIds);
      }
      if (tc.expected.updatedNoteIds !== undefined) {
        expect(res.stats.updatedNoteIds).toEqual(tc.expected.updatedNoteIds);
      }
      if (tc.expected.deletedNoteIds !== undefined) {
        expect(res.stats.deletedNoteIds).toEqual(tc.expected.deletedNoteIds);
      }
      if (tc.expected.reassignedNoteIds !== undefined) {
        expect(res.stats.reassignedNoteIds).toEqual(tc.expected.reassignedNoteIds);
      }
      if (tc.expected.createdTrackIds !== undefined) {
        expect(res.stats.createdTrackIds).toEqual(tc.expected.createdTrackIds);
      }
      if (tc.expected.appendedMeasuresCount !== undefined) {
        expect(res.stats.appendedMeasuresCount).toBe(tc.expected.appendedMeasuresCount);
      }
      if (tc.expected.tempoChanged !== undefined) {
        expect(res.stats.tempoChanged).toBe(tc.expected.tempoChanged);
      }
      if (tc.expected.measure_count !== undefined) {
        expect(res.nextScore.measure_count).toBe(tc.expected.measure_count);
      }
      if (tc.expected.total_q !== undefined) {
        expect(res.nextScore.total_q).toBe(tc.expected.total_q);
      }
      if (tc.expected.event_count !== undefined) {
        expect(res.nextScore.event_count).toBe(tc.expected.event_count);
      }
      if (tc.expected.events_signature !== undefined) {
        const sig = res.nextScore.events.map((ev) => [
          ev.id,
          ev.midi,
          ev.onset_q,
          ev.duration_q,
          ev.velocity ?? null,
          ev.role,
        ]);
        expect(sig).toEqual(tc.expected.events_signature);
      }
      if (tc.expected.track_ids !== undefined) {
        const tracks = getNormalizedTracksForScore(res.nextScore);
        expect(tracks.tracks.map((t) => t.id)).toEqual(tc.expected.track_ids);
      }
      if (tc.expected.note_tracks !== undefined) {
        const tracks = getNormalizedTracksForScore(res.nextScore);
        expect(tracks.note_tracks).toEqual(tc.expected.note_tracks);
      }
      if (tc.expected.tempos !== undefined) {
        expect(res.nextScore.tempos.map((t) => [t.onset_q, t.quarter_bpm])).toEqual(tc.expected.tempos);
      }
    });
  }

  it(fixture.dry_run_case.name, () => {
    const res = previewAgentOperationsDryRun(
      fixture.base_score,
      fixture.dry_run_case.operations,
      fixture.profile
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.dry_run).toBe(true);
    expect(res.status).toBe(fixture.dry_run_case.expected.status);
    expect(res.before_hint_count).toBe(fixture.dry_run_case.expected.before_hint_count);
    expect(res.after_hint_count).toBe(fixture.dry_run_case.expected.after_hint_count);
    expect(res.added_hints.map((h) => h.code)).toEqual(fixture.dry_run_case.expected.added_hint_codes);
  });
});
