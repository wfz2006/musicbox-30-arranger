import { useMemo } from "react";
import type { ProjectPhraseComparison } from "./projectStore";
import { describePhraseChanges, type PhraseChange, type PhraseRequest } from "./phrase";
import { PhrasePanel } from "./PhrasePanel";
import { parseFraction, fractionToNumber, type ScoreWire } from "./score";

export function matchesPhraseScore(current: ScoreWire, saved: ScoreWire): boolean {
  return current === saved || JSON.stringify(current) === JSON.stringify(saved);
}

interface Props {
  score: ScoreWire;
  revision: string;
  items: ProjectPhraseComparison[];
  selectedId: string;
  selectedNotes: string[];
  error: string | null;
  lastUndoScore?: ScoreWire;
  onSelect: (item: ProjectPhraseComparison) => void;
  onGenerate: (request: PhraseRequest) => void;
  onAdopt: (item: ProjectPhraseComparison) => void;
  onDiscard: (id: string) => void;
  onAudition: (score: ScoreWire, start: number, end: number) => void;
  onLocate: (change: PhraseChange) => void;
  onUndo: (item: ProjectPhraseComparison) => void;
}

export function PhraseWorkspace(props: Props) {
  const item = props.items.find(entry => entry.id === props.selectedId) ?? props.items.at(-1);
  const candidate = useMemo(() => {
    if (!item) return null;
    const bars = item.before.measures;
    const start = bars[Math.max(0, item.fromMeasure - 2)];
    const end = bars[item.toMeasure - 1];
    if (!start || !end) return null;
    const changes = describePhraseChanges(item.before, item.after);
    return {
      name: item.name, summary: item.summary ?? `改动 ${changes.length} 个音符`, changes,
      startQ: fractionToNumber(parseFraction(start.start_q)),
      endQ: fractionToNumber(parseFraction(end.end_q)),
    };
  }, [item]);
  const match = useMemo(() => item ? {
    base: matchesPhraseScore(props.score, item.before), after: matchesPhraseScore(props.score, item.after),
    undo: !!props.lastUndoScore && matchesPhraseScore(props.lastUndoScore, item.before),
  } : null, [item, props.score, props.lastUndoScore]);
  return <section data-testid="phrase-workspace" aria-label="乐句编配">
    {props.items.length > 0 && <label>已存候选 <select data-testid="phrase-version" value={item?.id ?? ""}
      onChange={e => { const chosen = props.items.find(entry => entry.id === e.target.value); if (chosen) props.onSelect(chosen); }}>
      {props.items.map(entry => <option key={entry.id} value={entry.id}>{entry.name} · {entry.fromMeasure}–{entry.toMeasure} 小节</option>)}
    </select></label>}
    <PhrasePanel score={props.score} revision={props.revision} candidate={candidate} selectedNoteIds={props.selectedNotes}
      fromMeasure={item?.fromMeasure} toMeasure={item?.toMeasure}
      canAdopt={Boolean(match?.base)} adopted={Boolean(match?.after)} canUndo={Boolean(match?.after && match.undo)}
      error={props.error} onGenerate={props.onGenerate} onUndo={() => item && props.onUndo(item)} onLocate={props.onLocate}
      onAdopt={() => item && props.onAdopt(item)} onDiscard={() => item && props.onDiscard(item.id)}
      onAudition={side => item && candidate && props.onAudition(item[side], candidate.startQ, candidate.endQ)} />
    {item && !match?.base && !match?.after && <p>当前谱面已修改。可以继续对照试听，采用前请基于当前谱面重新生成。</p>}
  </section>;
}
