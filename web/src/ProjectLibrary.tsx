import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  appendProjectVersion,
  archiveLibraryProject,
  copyLibraryProject,
  getLibraryProject,
  listLibraryProjects,
  renameLibraryProject,
  restoreLibraryProject,
  restoreProjectVersion,
  type LibraryProjectEntry,
} from "./projectLibraryStore";
import { type ProjectContent, type ProjectV1 } from "./projectStore";
import { getNormalizedTracksForScore, resolveNoteTrackIdFromNormalized } from "./editorTracks";
import { fractionToNumber, parseFraction, type ScoreWire } from "./score";
import "./ProjectLibrary.css";

interface ProjectLibraryProps {
  open: boolean;
  onClose: () => void;
  onOpen: (project: ProjectV1) => void | Promise<void>;
  onNew: () => void | Promise<void>;
  activeId?: string;
  onRenameActive?: (title: string) => void;
  beforeMutateActive?: () => void | Promise<void>;
}

function visibleDate(iso: string): string {
  const time = new Date(iso);
  return Number.isNaN(time.getTime()) ? "日期未知" : time.toLocaleString("zh-CN", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function ProjectLibrary(props: ProjectLibraryProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  const busyRef = useRef(false);
  const [entries, setEntries] = useState<LibraryProjectEntry[]>([]);
  const [search, setSearch] = useState("");
  const [archived, setArchived] = useState(false);
  const [renaming, setRenaming] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    let cancelled = false;
    if (!props.open) {
      if (element.open) element.close();
      return;
    }
    if (!element.open) element.showModal();
    setLoaded(false);
    setError("");
    void listLibraryProjects().then(
      rows => { if (!cancelled) { setEntries(rows); setLoaded(true); } },
      err => { if (!cancelled) { setError(errorText(err)); setLoaded(true); } },
    );
    return () => { cancelled = true; };
  }, [props.open]);

  const filtered = entries.filter(entry => entry.archived === archived &&
    entry.title.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()));
  const recentId = entries.find(entry => !entry.archived)?.id;

  async function run(action: () => void | Promise<void>, refresh = true) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      await action();
      if (refresh) setEntries(await listLibraryProjects());
    } catch (err) {
      setError(errorText(err));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function update(entry: LibraryProjectEntry, action: () => Promise<unknown>) {
    if (entry.id === props.activeId) await props.beforeMutateActive?.();
    return action();
  }

  return (
    <dialog ref={dialog} className="project-library-dialog" aria-labelledby={headingId}
      data-testid="project-library" onCancel={e => { e.preventDefault(); if (!busyRef.current) props.onClose(); }}>
      <header>
        <h2 id={headingId}>项目库</h2>
        <button type="button" onClick={props.onClose} disabled={busy} className="btn btn-small" data-testid="library-close">关闭</button>
      </header>
      <div className="project-library-toolbar">
        <input type="search" aria-label="搜索工程" placeholder="搜索工程" value={search} data-testid="library-search"
          onChange={e => setSearch(e.target.value)} />
        <button type="button" aria-pressed={archived} className="btn btn-small" data-testid="library-show-archived"
          onClick={() => { setArchived(!archived); setRenaming(""); }}>{archived ? "返回工程" : "查看归档"}</button>
        <button type="button" className="btn btn-small btn-primary" data-testid="library-new" disabled={busy}
          onClick={() => void run(async () => { await props.onNew(); props.onClose(); }, false)}>新建工程</button>
      </div>
      {error && <p role="alert" className="project-library-error">{error}</p>}
      <div className="project-library-items" aria-busy={!loaded || busy}>
        {!loaded && <p>正在读取本地工程…</p>}
        {loaded && !filtered.length && !error && <p>{search.trim() ? "未找到匹配的工程。" : archived ? "归档中没有工程。" : "本地工程会在编辑后自动出现在这里。"}</p>}
        {loaded && filtered.map(entry => (
          <article key={entry.id} data-testid="library-row" data-project-id={entry.id} className="project-library-row">
            <div className="project-library-project-title">
              <strong>{entry.title}</strong>
              {entry.id === props.activeId && <span>当前编辑</span>}
              {entry.id !== props.activeId && entry.id === recentId && <span>最近工程</span>}
              <small><time dateTime={entry.updatedAt}>{visibleDate(entry.updatedAt)}</time>
                {entry.totalQ && ` · ${entry.totalQ}q`}{typeof entry.noteCount === "number" && ` · ${entry.noteCount} 音`}{typeof entry.measureCount === "number" && ` · ${entry.measureCount} 小节`}</small>
            </div>
            {renaming === entry.id ? (
              <form className="project-library-commands" onSubmit={e => {
                e.preventDefault();
                void run(async () => {
                  await update(entry, () => renameLibraryProject(entry.id, name));
                  if (entry.id === props.activeId) props.onRenameActive?.(name.trim().slice(0, 100));
                  setRenaming("");
                });
              }}>
                <input value={name} aria-label="工程名" data-testid="library-rename-input" required maxLength={100}
                  autoFocus onChange={e => setName(e.target.value)} />
                <button type="submit" data-testid="library-rename-save" className="btn btn-small" disabled={busy}>保存</button>
                <button type="button" className="btn btn-small" onClick={() => setRenaming("")}>取消</button>
              </form>
            ) : <div className="project-library-commands">
              {entry.archived ?
                <button type="button" data-testid="library-restore" className="btn btn-small" disabled={busy}
                  onClick={() => void run(() => restoreLibraryProject(entry.id))}>恢复</button> : <>
                  <button type="button" data-testid="library-open" className="btn btn-small btn-primary" disabled={busy}
                    onClick={() => void run(async () => {
                      const project = await getLibraryProject(entry.id);
                      if (!project) throw new Error("该工程已无法打开。");
                      await props.onOpen(project);
                      props.onClose();
                    }, false)}>打开</button>
                  <button type="button" data-testid="library-rename" className="btn btn-small" disabled={busy}
                    onClick={() => { setRenaming(entry.id); setName(entry.title); }}>重命名</button>
                  <button type="button" data-testid="library-copy" className="btn btn-small" disabled={busy}
                    onClick={() => void run(async () => { await update(entry, () => copyLibraryProject(entry.id)); })}>复制</button>
                  <button type="button" data-testid="library-archive" className="btn btn-small" disabled={busy}
                    onClick={() => void run(async () => { await update(entry, () => archiveLibraryProject(entry.id)); })}>归档</button>
                </>}
            </div>}
          </article>
        ))}
      </div>
    </dialog>
  );
}

interface ProjectVersionsProps {
  project: ProjectV1;
  onChange: (project: ProjectV1) => void | Promise<void>;
  onRestore: (project: ProjectV1) => void | Promise<void>;
  onAudition: (snapshot: ProjectContent, fromMeasure: number, toMeasure: number) => void | Promise<void>;
}

function windowNotes(score: ScoreWire, from: number, to: number) {
  type NoteSummary = { trackId: string; text: string };
  const lo = score.measures[from - 1];
  const hi = score.measures[to - 1];
  if (!lo || !hi) return new Map<string, NoteSummary>();
  const left = fractionToNumber(parseFraction(lo.start_q));
  const right = fractionToNumber(parseFraction(hi.end_q));
  const tracks = getNormalizedTracksForScore(score);
  const names = new Map(tracks.tracks.map(track => [track.id, track.name]));
  return new Map<string, NoteSummary>(score.events.flatMap(note => {
    const q = fractionToNumber(parseFraction(note.onset_q));
    const track = resolveNoteTrackIdFromNormalized(tracks, note);
    if (q < left || q >= right) return [];
    const velocity = typeof note.velocity === "number" ? ` · 力度 ${note.velocity}` : "";
    return [[note.id, {
      trackId: track,
      text: `${names.get(track) ?? track} · MIDI ${note.midi} · ${note.onset_q} 拍 · 时值 ${note.duration_q}${velocity}`,
    }]];
  }));
}

function compareVersions(current: ProjectContent, earlier: ProjectContent, from: number, to: number) {
  const before = windowNotes(earlier.active_revision.score, from, to);
  const now = windowNotes(current.active_revision.score, from, to);
  let removed = 0;
  let added = 0;
  let changed = 0;
  const details: string[] = [];
  for (const [id, previous] of before) {
    const note = now.get(id);
    if (!note) {
      removed++;
      if (details.length < 8) details.push(`移除 ${previous.text}`);
    } else if (previous.text !== note.text || previous.trackId !== note.trackId) {
      changed++;
      if (details.length < 8) details.push(`${previous.text} → ${note.text}`);
    }
  }
  for (const [id, note] of now) {
    if (before.has(id)) continue;
    added++;
    if (details.length < 8) details.push(`新增 ${note.text}`);
  }
  return { removed, added, changed, details };
}

export function ProjectVersions({ project, onChange, onRestore, onAudition }: ProjectVersionsProps) {
  const [name, setName] = useState("");
  const [selected, setSelected] = useState("");
  const [from, setFrom] = useState(1);
  const [to, setTo] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const versions = project.named_versions ?? [];
  const version = versions.find(item => item.id === selected) ?? versions.at(-1);
  const max = Math.min(project.active_revision.score.measures.length, version?.snapshot.active_revision.score.measures.length ?? 0);
  const validRange = from >= 1 && to >= from && to <= max && Number.isInteger(from) && Number.isInteger(to);
  const comparison = useMemo(() => version && validRange ? compareVersions(project, version.snapshot, from, to) : null,
    [project, version, validRange, from, to]);

  async function act(work: () => void | Promise<void>) {
    setBusy(true);
    setError("");
    try { await work(); } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  }

  return (
    <section className="project-versions" aria-label="命名版本" data-testid="project-versions">
      <h2>命名版本</h2>
      <form className="project-library-commands" onSubmit={e => {
        e.preventDefault();
        void act(async () => {
          const next = appendProjectVersion(project, name);
          await onChange(next);
          setSelected(next.named_versions!.at(-1)!.id);
          setName("");
        });
      }}>
        <input aria-label="版本名称" placeholder="版本名称" required value={name} maxLength={100}
          data-testid="version-name" onChange={e => setName(e.target.value)} />
        <button type="submit" className="btn btn-small" disabled={busy} data-testid="version-create">保存为版本</button>
      </form>
      {version && <>
        <label>历史版本 <select value={version.id} onChange={e => setSelected(e.target.value)} data-testid="version-select">
          {[...versions].reverse().map(item => <option value={item.id} key={item.id}>{item.name} · {visibleDate(item.created_at)}</option>)}
        </select></label>
        <div className="project-library-commands">
          <label>起始小节 <input type="number" min={1} max={max} value={from} data-testid="version-from" onChange={e => setFrom(+e.target.value)} /></label>
          <label>结束小节 <input type="number" min={from} max={max} value={to} data-testid="version-to" onChange={e => setTo(+e.target.value)} /></label>
        </div>
        <div className="project-library-commands">
          <button type="button" className="btn btn-small" disabled={busy || !validRange}
            data-testid="version-audition-current" onClick={() => void act(() => onAudition(project, from, to))}>试听当前稿</button>
          <button type="button" className="btn btn-small" disabled={busy || !validRange}
            data-testid="version-audition-history" onClick={() => void act(() => onAudition(version.snapshot, from, to))}>试听历史稿</button>
          <button type="button" className="btn btn-small" disabled={busy} data-testid="version-restore"
            onClick={() => void act(async () => {
              const restored = restoreProjectVersion(project, version.id);
              await onRestore(restored);
              setSelected(restored.named_versions!.at(-1)!.id);
            })}>恢复为新版本</button>
        </div>
        {comparison && <div data-testid="version-diff">
          <p>当前稿新增 {comparison.added} 音，移除 {comparison.removed} 音，变更 {comparison.changed} 音。</p>
          {comparison.details.length > 0 && <ul>{comparison.details.map((line, index) => <li key={index}>{line}</li>)}</ul>}
        </div>}
      </>}
      {error && <p role="alert" className="project-library-error">{error}</p>}
    </section>
  );
}
