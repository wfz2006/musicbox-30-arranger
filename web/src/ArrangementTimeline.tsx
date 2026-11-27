import type { WritableSource } from "@audio-ui/react";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { getNormalizedTracksForScore, resolveNoteTrackIdFromNormalized, type EditorTrack } from "./editorTracks";
import { fractionToNumber, parseFraction, type IssueWire, type ScoreWire } from "./score";
import { trackColor } from "./trackPalette";
import "./workspace.css";

interface TimelineProps {
  score: ScoreWire;
  tracks: readonly EditorTrack[];
  selectedTrackId: string;
  playing: boolean;
  followPlayhead: boolean;
  playheadSource: WritableSource<number>;
  issues: readonly IssueWire[];
  onSelectTrack: (id: string) => void;
  onOpenClip: (id: string, q: number) => void;
  onLocateIssue: (id: string) => void;
  onSeek: (q: number) => void;
}

interface Measure {
  start: number;
  end: number;
  label: string;
}

interface Clip {
  first: number;
  last: number;
  count: number;
  issueId: string | null;
}

const barLimit = 4;
const beatWidth = 18;

function timelineMeasures(score: ScoreWire): Measure[] {
  return score.measures.map((measure, index) => ({
    start: fractionToNumber(parseFraction(measure.start_q)),
    end: fractionToNumber(parseFraction(measure.end_q)),
    label: String(index + 1),
  }));
}

function findMeasure(measures: readonly Measure[], onset: number): number {
  let low = 0, high = measures.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (measures[middle].end <= onset) low = middle + 1;
    else high = middle;
  }
  return low;
}

function buildTrackClips(score: ScoreWire, measures: Measure[], issues: readonly IssueWire[]): Map<string, Clip[]> {
  const meta = getNormalizedTracksForScore(score);
  const warnings = new Set(issues.flatMap(item => item.event_ids ?? []));
  const barsByTrack = new Map(meta.tracks.map(track => [track.id, Array.from({ length: measures.length }, () =>
    ({ count: 0, issueId: null as string | null }))]));
  for (const note of score.events) {
    const index = findMeasure(measures, fractionToNumber(parseFraction(note.onset_q)));
    const cell = barsByTrack.get(resolveNoteTrackIdFromNormalized(meta, note))?.[index];
    if (!cell) continue;
    cell.count++;
    if (!cell.issueId && warnings.has(note.id)) cell.issueId = note.id;
  }

  const result = new Map<string, Clip[]>();
  for (const [id, bars] of barsByTrack) {
    const clips: Clip[] = [];
    bars.forEach((bar, index) => {
      if (!bar.count) return;
      const last = clips.at(-1);
      if (last && last.last === index - 1 && index % barLimit !== 0) {
        last.last = index;
        last.count += bar.count;
        last.issueId ??= bar.issueId;
      } else {
        clips.push({ first: index, last: index, count: bar.count, issueId: bar.issueId });
      }
    });
    result.set(id, clips);
  }
  return result;
}

function handleClipKey(event: KeyboardEvent<HTMLButtonElement>, next: (index: number) => void, index: number, length: number) {
  const target = {
    ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: length - 1,
  }[event.key];
  if (target === undefined) return;
  event.preventDefault();
  next(Math.max(0, Math.min(length - 1, target)));
}

export function ArrangementTimeline({
  score, tracks, selectedTrackId, playing, followPlayhead, playheadSource, issues,
  onSelectTrack, onOpenClip, onLocateIssue, onSeek,
}: TimelineProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const cursorRef = useRef<HTMLDivElement>(null);
  const [innerWidth, setInnerWidth] = useState(380);
  const [focusIndices, setFocusIndices] = useState<Record<string, number>>({});
  const measures = useMemo(() => timelineMeasures(score), [score.measures]);
  const clips = useMemo(() => buildTrackClips(score, measures, issues), [score, measures, issues]);
  const total = Math.max(4, measures.at(-1)?.end ?? 4);
  const scale = Math.max(beatWidth, Math.min(beatWidth * 3, innerWidth / total));
  const width = Math.max(innerWidth, total * scale);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      const head = element.querySelector(".arrangement-timeline-corner")?.getBoundingClientRect().width ?? 105;
      setInnerWidth(Math.max(0, entry.contentRect.width - head));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const scroll = scrollRef.current;
    const cursor = cursorRef.current;
    if (!scroll || !cursor) return;
    const update = () => {
      const left = Math.min(total * scale, playheadSource.getSnapshot() * scale);
      cursor.style.transform = `translate3d(${left}px, 0, 0)`;
      const offset = left - scroll.scrollLeft;
      const outsideViewport = offset < 0 || offset > innerWidth - 24;
      if (outsideViewport && (followPlayhead || !playing)) {
        scroll.scrollLeft = Math.max(0, left - innerWidth * 0.36);
      }
    };
    update();
    return playheadSource.subscribe(update);
  }, [followPlayhead, innerWidth, playing, playheadSource, scale, total]);

  const focusClip = (id: string, index: number) => {
    setFocusIndices(current => ({ ...current, [id]: index }));
    scrollRef.current?.querySelector<HTMLButtonElement>(`[data-testid="${CSS.escape(`timeline-clip-${id}-${index}`)}"]`)?.focus();
  };

  return (
    <section className="arrangement-timeline" aria-label="轨道时间线" data-testid="arrangement-timeline">
      <div className="arrangement-timeline-viewport" ref={scrollRef}>
        <div className="arrangement-timeline-row arrangement-timeline-ruler">
          <span className="arrangement-timeline-corner">轨道 · 小节</span>
          <div
            className="arrangement-timeline-rail"
            style={{ width }}
            aria-label="小节标尺"
            onPointerDown={event => {
              if (event.button !== 0) return;
              const q = (event.clientX - event.currentTarget.getBoundingClientRect().left) / scale;
              onSeek(Math.max(0, Math.min(q, total)));
            }}
          >
            {measures.map((bar, index) => (
              <span key={bar.label} style={{ left: bar.start * scale }} aria-hidden="true">
                {index % barLimit === 0 || bar.end - bar.start >= 2 ? bar.label : ""}
              </span>
            ))}
          </div>
        </div>
        <div className="arrangement-timeline-lanes">
          <div className="arrangement-timeline-cursor" ref={cursorRef} aria-hidden="true"/>
          {tracks.map(track => {
            const trackClips = clips.get(track.id) ?? [];
            const active = track.id === selectedTrackId;
            const focusIndex = Math.min(focusIndices[track.id] ?? 0, trackClips.length - 1);
            return (
              <div key={track.id} className="arrangement-timeline-row" data-active={String(active)} style={{ "--lane-color": trackColor(track.id) } as React.CSSProperties}>
                <button className="arrangement-timeline-track" type="button" data-testid={`timeline-track-${track.id}`} aria-pressed={active}
                  title={track.name} onClick={() => onSelectTrack(track.id)}>
                  <span aria-hidden="true" className="arrangement-timeline-dot"/>{track.name}
                </button>
                <div className="arrangement-timeline-content" style={{ width }}>
                  {measures.map(bar => <span className="arrangement-timeline-beat" key={bar.label} style={{ left: bar.start * scale }}/>)}
                  {trackClips.map((clip, index) => {
                    const start = measures[clip.first].start;
                    const span = measures[clip.last].end - start;
                    const label = clip.first === clip.last ? `第 ${clip.first + 1} 小节` : `第 ${clip.first + 1}–${clip.last + 1} 小节`;
                    const clipWidth = Math.max(13, span * scale - 3);
                    const title = `${track.name} · ${label} · ${clip.count} 音`;
                    return (
                      <div className="arrangement-timeline-clip" key={clip.first} style={{ left: start * scale + 1, width: clipWidth }}>
                        <button type="button" data-testid={`timeline-clip-${track.id}-${index}`} title={title}
                          aria-label={title} tabIndex={focusIndex === index ? 0 : -1}
                          onFocus={() => setFocusIndices(current => current[track.id] === index ? current : { ...current, [track.id]: index })}
                          onKeyDown={event => handleClipKey(event, next => focusClip(track.id, next), index, trackClips.length)}
                          onClick={event => event.detail === 0 ? onOpenClip(track.id, start) : onSelectTrack(track.id)}
                          onDoubleClick={() => onOpenClip(track.id, start)}>
                          {clipWidth >= 50 && <span>{label}</span>}
                        </button>
                        {clip.issueId && <button type="button" className="arrangement-timeline-conflict"
                          title="定位机芯冲突" aria-label={`${title} · 定位机芯冲突`} tabIndex={focusIndex === index ? 0 : -1}
                          onClick={() => { if (clip.issueId) onLocateIssue(clip.issueId); }}>!</button>}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
