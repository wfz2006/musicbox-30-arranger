import { useEffect, useMemo, useState } from "react";
import { ACCOMP_TRACK_ID, getNormalizedTracksForScore, MELODY_TRACK_ID } from "./editorTracks";
import { PHRASE_MODE_LABELS, type PhraseCandidate, type PhraseChange, type PhraseMode, type PhraseRequest } from "./phrase";
import { midiToName, type ScoreWire } from "./score";
import "./PhrasePanel.css";

export interface PhrasePanelProps {
  score: ScoreWire;
  revision: string;
  candidate: (Pick<PhraseCandidate, "name" | "summary" | "startQ" | "endQ"> & { changes?: PhraseChange[] }) | null;
  selectedNoteIds: readonly string[];
  fromMeasure?: number;
  toMeasure?: number;
  onGenerate: (request: PhraseRequest) => void;
  onAudition: (side: "before" | "after") => void;
  onAdopt: () => void;
  onDiscard: () => void;
  onUndo: () => void;
  onLocate?: (change: PhraseChange) => void;
  canAdopt: boolean;
  adopted: boolean;
  canUndo: boolean;
  error?: string | null;
}

export function PhrasePanel(props: PhrasePanelProps) {
  const { score, candidate, selectedNoteIds, fromMeasure, toMeasure } = props;
  const tracks = useMemo(() => getNormalizedTracksForScore(score).tracks, [score]);
  const [from, setFrom] = useState(String(fromMeasure ?? 1));
  const [to, setTo] = useState(String(toMeasure ?? Math.min(4, score.measures.length)));
  const [mode, setMode] = useState<PhraseMode>("thin_accompaniment");
  const [track, setTrack] = useState("");
  const [melody, setMelody] = useState("");
  const [lockMelody, setLockMelody] = useState(true);
  const [onlySelected, setOnlySelected] = useState(false);
  const [reference, setReference] = useState("1");
  const [name, setName] = useState("");

  useEffect(() => { if (fromMeasure !== undefined) setFrom(String(fromMeasure)); }, [fromMeasure]);
  useEffect(() => { if (toMeasure !== undefined) setTo(String(toMeasure)); }, [toMeasure]);

  const builtinMelody = tracks.some(t => t.id === MELODY_TRACK_ID);
  const protectedId = tracks.some(t => t.id === melody) ? melody : builtinMelody ? MELODY_TRACK_ID : "";
  const defaultTrack = mode === "thin_accompaniment" ? ACCOMP_TRACK_ID : MELODY_TRACK_ID;
  const trackId = tracks.find(t => t.id === track)?.id ?? tracks.find(t => t.id === defaultTrack)?.id ?? "";
  const octaveMode = mode === "octave_up" || mode === "octave_down";
  const trackOptions = tracks.map(t => <option key={t.id} value={t.id}>{t.name}</option>);
  const generate = () => props.onGenerate({
    from_measure: Number(from), to_measure: Number(to), mode, lock_melody: lockMelody, track_id: trackId,
    ...(protectedId ? { melody_track_id: protectedId } : {}),
    ...(mode === "match_register" ? { reference_from_measure: Number(reference) } : {}),
    ...(octaveMode && onlySelected ? { selected_note_ids: [...selectedNoteIds] } : {}),
    ...(name.trim() ? { name: name.trim() } : {}),
  });

  return <section className="panel-card sidebar-section phrase-panel" data-testid="phrase-panel" aria-label="乐句改编">
    <h2>乐句改编</h2>
    <div className="phrase-fields">
      <div className="phrase-range">
        <label>起始小节<input type="number" min="1" max={score.measures.length} value={from}
          data-testid="phrase-from" onChange={e => setFrom(e.target.value)} /></label>
        <label>结束小节<input type="number" min="1" max={score.measures.length} value={to}
          data-testid="phrase-to" onChange={e => setTo(e.target.value)} /></label>
      </div>
      <label>调整方式<select data-testid="phrase-mode" value={mode} onChange={e => {
        setMode(e.target.value as PhraseMode);
        setTrack("");
      }}>{Object.entries(PHRASE_MODE_LABELS).filter(([key]) => key !== "custom").map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
      <label>目标轨<select data-testid="phrase-track" value={trackId} onChange={e => setTrack(e.target.value)}>
        <option disabled value="">选择音轨</option>{trackOptions}
      </select></label>
      <label className="phrase-check"><input type="checkbox" data-testid="phrase-lock-melody"
        checked={lockMelody} onChange={e => setLockMelody(e.target.checked)} />锁定旋律</label>
      {lockMelody && !builtinMelody && <label>保护的旋律轨<select value={protectedId} data-testid="phrase-melody-track"
        onChange={e => setMelody(e.target.value)}><option value="">按音符角色</option>{trackOptions}</select></label>}
      {octaveMode && <label className="phrase-check"><input type="checkbox" data-testid="phrase-selected-only"
        checked={onlySelected} onChange={e => setOnlySelected(e.target.checked)} />只调整选中的音符（{selectedNoteIds.length}）</label>}
      {mode === "match_register" && <label>首次乐句的起始小节<input type="number" min="1" max={score.measures.length}
        data-testid="phrase-reference" value={reference} onChange={e => setReference(e.target.value)} /></label>}
      <label>候选名称<input data-testid="phrase-name" type="text" maxLength={80} placeholder="例如：副歌减伴奏"
        value={name} onChange={e => setName(e.target.value)} /></label>
      <button className="btn btn-small" type="button" data-testid="phrase-generate" disabled={!trackId || !props.revision}
        onClick={generate}>生成候选</button>
      {props.error && <p role="alert" data-testid="phrase-error" className="phrase-error">{props.error}</p>}
    </div>
    {candidate && <div className="phrase-result" data-testid="phrase-result">
      <strong>{candidate.name}</strong>
      <p data-testid="phrase-summary" aria-live="polite">{candidate.summary}</p>
      <div className="phrase-actions">
        <button type="button" className="btn btn-small" data-testid="phrase-preview-before"
          onClick={() => props.onAudition("before")}>试听原稿</button>
        <button type="button" className="btn btn-small" data-testid="phrase-preview-after"
          onClick={() => props.onAudition("after")}>试听候选</button>
      </div>
      {!!candidate.changes?.length && <details className="phrase-diff">
        <summary>逐音改动（{candidate.changes.length}）</summary>
        <ul>{candidate.changes.map(change => {
          const pitchText =
            change.fromMidi === null
              ? `+ ${change.toMidi !== null ? midiToName(change.toMidi) : ""}`
              : `${midiToName(change.fromMidi)}${change.toMidi === null ? " 减去" : " → " + midiToName(change.toMidi)}`;
          const label = `第 ${change.measure} 小节 · ${change.onsetQ}q · ${pitchText}`;
          return <li key={change.noteId}>{props.onLocate
            ? <button type="button" className="btn btn-small" onClick={() => props.onLocate?.(change)}>{label}</button>
            : label}</li>;
        })}</ul>
      </details>}
      <div className="phrase-actions">
        <button type="button" className="btn btn-small" data-testid="phrase-adopt" disabled={!props.canAdopt || props.adopted}
          onClick={props.onAdopt}>{props.adopted ? "已采用" : "采用候选"}</button>
        {props.canUndo && <button type="button" className="btn btn-small" data-testid="phrase-undo"
          onClick={props.onUndo}>撤销采用</button>}
        <button type="button" className="btn btn-small" data-testid="phrase-discard"
          onClick={props.onDiscard}>移除候选</button>
      </div>
    </div>}
  </section>;
}
