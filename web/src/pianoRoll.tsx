import { createSource, PianoRoll, Timeline, type WritableSource } from "@audio-ui/react";
import type { Note as RollNote, NoteId } from "@audio-ui/core/piano-roll";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  fractionToNumber,
  midiToName,
  parseFraction,
  type IssueWire,
  type NoteEventWire,
  type ScoreWire,
} from "./score";

export interface WorkbenchPianoRollProps {
  score: ScoreWire;
  allowedPitches: readonly number[];
  readOnly: boolean;
  selectedId: string | null;
  issues: readonly IssueWire[];
  playheadSource: WritableSource<number>;
  zoomPxPerQ: number;
  scrollTrigger: { q: number; seq: number } | null;
  onSelectNote: (eventId: string | null) => void;
  onSeekQuarter: (q: number) => void;
  onPreviewPitch: (midi: number) => void;
  onCommitRollNotes: (nextNotes: RollNote[]) => void;
}

const DEFAULT_MIN_PITCH = 53; // F3
const DEFAULT_MAX_PITCH = 93; // A6
const ROW_HEIGHT_PX = 20;

export const WorkbenchPianoRoll: React.FC<WorkbenchPianoRollProps> = ({
  score,
  allowedPitches,
  readOnly,
  selectedId,
  issues,
  playheadSource,
  zoomPxPerQ,
  scrollTrigger,
  onSelectNote,
  onSeekQuarter,
  onPreviewPitch,
  onCommitRollNotes,
}) => {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [draftNotes, setDraftNotes] = useState<RollNote[] | null>(null);

  const allowedSet = useMemo(() => new Set(allowedPitches), [allowedPitches]);

  const { minPitch, maxPitch } = useMemo(() => {
    let minP = DEFAULT_MIN_PITCH;
    let maxP = DEFAULT_MAX_PITCH;
    for (const ev of score.events) {
      if (ev.midi < minP) minP = ev.midi;
      if (ev.midi > maxP) maxP = ev.midi;
    }
    return { minPitch: minP, maxPitch: maxP };
  }, [score.events]);

  const durationQ = useMemo(() => {
    const val = fractionToNumber(parseFraction(score.total_q));
    return Math.max(4, val);
  }, [score.total_q]);

  const baseRollNotes = useMemo<RollNote[]>(
    () =>
      score.events.map((ev) => ({
        id: ev.id,
        pitch: ev.midi,
        start: fractionToNumber(parseFraction(ev.onset_q)),
        length: Math.max(0.125, fractionToNumber(parseFraction(ev.duration_q))),
        velocity: ev.velocity !== null && ev.velocity !== undefined ? ev.velocity / 127 : 0.78,
      })),
    [score.events]
  );

  // Clear local drag preview whenever committed score events change
  useEffect(() => {
    setDraftNotes(null);
  }, [score.events]);

  const eventMap = useMemo(() => {
    const map = new Map<string, NoteEventWire>();
    for (const ev of score.events) {
      map.set(ev.id, ev);
    }
    return map;
  }, [score.events]);

  const issueEventIds = useMemo(() => {
    const set = new Set<string>();
    for (const issue of issues) {
      for (const id of issue.event_ids ?? []) {
        set.add(id);
      }
    }
    return set;
  }, [issues]);

  // Scroll horizontal viewport when jumping to an issue or transport marker
  useEffect(() => {
    if (!scrollTrigger || !viewportRef.current) return;
    const container = viewportRef.current;
    const targetLeft = Math.max(0, scrollTrigger.q * zoomPxPerQ - container.clientWidth * 0.35);
    container.scrollTo({ left: targetLeft, behavior: "smooth" });
  }, [scrollTrigger, zoomPxPerQ]);

  const selection = useMemo<readonly NoteId[]>(
    () => (selectedId ? [selectedId] : []),
    [selectedId]
  );

  const activeNotes = draftNotes ?? baseRollNotes;
  const rowCount = maxPitch - minPitch + 1;
  const gridHeightPx = rowCount * ROW_HEIGHT_PX;

  return (
    <div className="roll-outer">
      <Timeline.Root
        duration={durationQ}
        zoom={zoomPxPerQ}
        minZoom={12}
        maxZoom={96}
        snapStep={0.25}
        step={0.25}
        largeStep={4}
        source={playheadSource}
        onPositionChange={(q) => onSeekQuarter(q)}
        onPositionCommitted={(q) => onSeekQuarter(q)}
      >
        <Timeline.Viewport ref={viewportRef} className="roll-viewport" data-testid="piano-roll-viewport">
          <div className="roll-surface" style={{ gridTemplateColumns: "88px max-content" }}>
            <div className="roll-corner">音高 / 小节</div>

            <Timeline.Ruler
              className="roll-ruler"
              data-testid="timeline-ruler"
              aria-label="乐谱时间标尺"
              getAriaValueText={(q) => `第 ${q.toFixed(2)} 拍`}
            >
              {score.measures.map((m) => (
                <Timeline.Mark
                  key={m.measure_index}
                  value={fractionToNumber(parseFraction(m.start_q))}
                  className="roll-measure-mark"
                >
                  <span>m{m.measure}</span>
                </Timeline.Mark>
              ))}
              <Timeline.Playhead className="roll-playhead-cap" />
            </Timeline.Ruler>

            <PianoRoll.Root
              value={activeNotes}
              minPitch={minPitch}
              maxPitch={maxPitch}
              minLength={0.125}
              mode="select"
              disabled={readOnly}
              selection={selection}
              onSelectionChange={(sel) => {
                const first = sel.length > 0 ? String(sel[0]) : null;
                onSelectNote(first);
              }}
              onValueChange={(nextNotes) => {
                if (readOnly) return;
                setDraftNotes(nextNotes);
              }}
              onValueCommitted={(nextNotes) => {
                setDraftNotes(null);
                if (readOnly) return;
                onCommitRollNotes(nextNotes);
              }}
              onNoteOn={(pitch, details) => {
                if (!readOnly && !allowedSet.has(pitch)) {
                  details.cancel();
                  return;
                }
                onPreviewPitch(pitch);
              }}
              className="roll-root-contents"
            >
              <PianoRoll.Keys
                className="roll-keys"
                style={{ height: `${gridHeightPx}px` }}
                aria-label="琴键音高"
              >
                <PianoRoll.Rows>
                  {(pitch) => {
                    const isAllowed = allowedSet.has(pitch);
                    const disabled = !readOnly && !isAllowed;
                    return (
                      <PianoRoll.Key
                        key={pitch}
                        pitch={pitch}
                        disabled={disabled}
                        data-testid={`piano-key-${pitch}`}
                        data-unavailable={isAllowed ? "false" : "true"}
                        className={`roll-key ${isAllowed ? "roll-key--allowed" : "roll-key--disabled"}`}
                        title={
                          isAllowed
                            ? `${midiToName(pitch)} (MIDI ${pitch} · 30音可用)`
                            : `${midiToName(pitch)} (MIDI ${pitch} · 机芯不可用音已禁用)`
                        }
                      >
                        <span className="roll-key-text">
                          {midiToName(pitch)}
                          {!isAllowed ? " ×" : ""}
                        </span>
                      </PianoRoll.Key>
                    );
                  }}
                </PianoRoll.Rows>
              </PianoRoll.Keys>

              <PianoRoll.Grid
                className="roll-grid"
                style={{ height: `${gridHeightPx}px` }}
                aria-label="钢琴卷帘音符网格"
                data-testid="piano-roll-grid"
              >
                <PianoRoll.Rows>
                  {(pitch) => {
                    const isAllowed = allowedSet.has(pitch);
                    return (
                      <PianoRoll.Row
                        key={pitch}
                        pitch={pitch}
                        data-unavailable={isAllowed ? "false" : "true"}
                        className={`roll-row ${isAllowed ? "roll-row--allowed" : "roll-row--disabled"}`}
                      />
                    );
                  }}
                </PianoRoll.Rows>

                {score.measures.map((m) => (
                  <div
                    key={`bar-${m.measure_index}`}
                    className="roll-barline"
                    style={{
                      left: `calc(var(--timeline-unit) * ${fractionToNumber(parseFraction(m.start_q))})`,
                    }}
                  />
                ))}

                <PianoRoll.Notes>
                  {(note) => {
                    const idStr = String(note.id);
                    const wire = eventMap.get(idStr);
                    const hasIssue = issueEventIds.has(idStr);
                    const isSelected = selectedId === idStr;
                    const outOfPreset = !allowedSet.has(note.pitch);
                    return (
                      <PianoRoll.Note
                        key={idStr}
                        note={note}
                        data-testid={`roll-note-${idStr}`}
                        data-pitch={note.pitch}
                        data-onset-q={wire?.onset_q ?? String(note.start)}
                        data-selected={isSelected ? "true" : "false"}
                        data-has-issue={hasIssue ? "true" : "false"}
                        data-role={wire?.role ?? "source"}
                        className={[
                          "roll-note",
                          isSelected ? "roll-note--selected" : "",
                          hasIssue ? "roll-note--issue" : "",
                          outOfPreset && !readOnly ? "roll-note--out-of-range" : "",
                        ]
                          .filter(Boolean)
                          .join(" ")}
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectNote(idStr);
                        }}
                      >
                        <span className="roll-note-label">
                          {hasIssue ? "⚠ " : ""}
                          {midiToName(note.pitch)}
                        </span>
                        {!readOnly && <PianoRoll.NoteHandle edge="end" className="roll-note-handle" />}
                      </PianoRoll.Note>
                    );
                  }}
                </PianoRoll.Notes>

                <PianoRoll.Marquee className="roll-marquee" />
                <Timeline.Playhead className="roll-playhead-line" />
              </PianoRoll.Grid>
            </PianoRoll.Root>
          </div>
        </Timeline.Viewport>
      </Timeline.Root>
    </div>
  );
};

export function createPlayheadSource(): WritableSource<number> {
  return createSource(0);
}
