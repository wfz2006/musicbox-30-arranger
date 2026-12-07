import { useEffect, useState } from "react";
import { CommittedRangeInput } from "./CommittedRangeInput";
import type { EditorTrack, MixerChannelSettings, TrackSettingsPatch } from "./editorTracks";
import type { MixerMeterSnapshot, WorkbenchPlayer } from "./playback";
import { trackColor } from "./trackPalette";
import { AUDITION_TIMBRES } from "./timbres";
import "./MixConsole.css";

interface Props {
  tracks: readonly EditorTrack[];
  activeId: string;
  scope: string;
  player: WorkbenchPlayer | null;
  exporting: boolean;
  exportProgress?: number;
  canExport: boolean;
  canUndo: boolean;
  onSelect: (id: string) => void;
  onUpdate: (id: string, patch: TrackSettingsPatch) => void;
  onGesture: (active: boolean) => void;
  onExport: () => void;
  onUndo: () => void;
}

function levelText(peak: number) {
  return peak > 0.001 ? (20 * Math.log10(peak)).toFixed(1) + " dBFS" : "−∞ dBFS";
}

function PeakMeter({ label, peak, testId }: { label: string; peak: number; testId: string }) {
  return <div className="mix-meter">
    <span>{label}</span>
    <meter aria-label={label} min={0} max={1} low={0.65} high={0.9} optimum={0}
      value={Math.max(0, Math.min(1, peak))} data-testid={testId} data-peak={peak} />
    <output>{levelText(peak)}</output>
  </div>;
}

function panText(pan: number) {
  return pan === 0 ? "居中" : `${pan < 0 ? "左" : "右"} ${Math.round(Math.abs(pan) * 100)}%`;
}

export function MixConsole({ tracks, activeId, scope, player, exporting, exportProgress = 0, canExport, canUndo, onSelect, onUpdate, onGesture, onExport, onUndo }: Props) {
  const [levels, setLevels] = useState<MixerMeterSnapshot | null>(null);
  useEffect(() => player ? player.subscribeMeters(setLevels) : undefined, [player]);
  const anySolo = tracks.some(track => track.solo);
  return <section className="mix-console" aria-label="混音台" data-testid="mix-console">
    <header className="mix-head">
      <div>
        <h2>混音台</h2>
        <p>输入表读取音色输出。通道表读取推子、声像和静音后的信号。</p>
      </div>
      <div className="mix-mute-solo">
        <button type="button" className="btn btn-small" data-testid="mix-undo" onClick={onUndo} disabled={!canUndo}>撤销</button>
        <button type="button" className="btn btn-primary" data-testid="mix-export-wav" onClick={onExport} disabled={exporting || !canExport}>
          {exporting ? `正在渲染 ${Math.round(exportProgress * 100)}%…` : "导出试听 WAV"}
        </button>
      </div>
    </header>
    <div className="mix-strips">
      {tracks.map(track => {
        const peak = levels?.trackMeters[track.id];
        const gainDb = track.gainDb ?? 0;
        const pan = track.pan ?? 0;
        const parameter = (key: keyof MixerChannelSettings, value: number) => ({ [key]: value });
        const preview = (key: keyof MixerChannelSettings, value: number) => player?.previewTrackMix(track.id, parameter(key, value));
        const cancel = () => player?.clearTrackMixPreview(track.id);
        return <article key={track.id} className="mix-strip" data-selected={activeId === track.id}
          data-audible={!track.mute && (!anySolo || track.solo)}>
          <button type="button" className="mix-track" aria-pressed={activeId === track.id} onClick={() => onSelect(track.id)}>
            <span className="mix-track-dot" style={{ backgroundColor: trackColor(track.id) }} />{track.name}
          </button>
          <label>音色
            <select value={track.timbre} aria-label={`${track.name}音色`}
              onChange={event => onUpdate(track.id, { timbre: event.target.value as EditorTrack["timbre"] })}>
              <option value="inherit">跟随默认</option>
              {AUDITION_TIMBRES.map(timbre => <option key={timbre.id} value={timbre.id}>{timbre.label}</option>)}
            </select>
          </label>
          <PeakMeter label="输入" peak={peak?.inputPeak ?? 0} testId={`mix-input-${track.id}`} />
          <PeakMeter label="通道" peak={peak?.outputPeak ?? 0} testId={`mix-output-${track.id}`} />
          <label className="mix-parameter"><span>增益</span><output>{gainDb > 0 ? "+" : ""}{gainDb.toFixed(1)} dB</output>
            <CommittedRangeInput min={-60} max={12} step={0.5} value={gainDb} scopeKey={`${scope}:${track.id}:gain`}
              aria-label={`${track.name}增益`} data-testid={`mix-gain-${track.id}`}
              formatTitle={value => value.toFixed(1) + " dB"} onDragActiveChange={onGesture}
              onPreviewValue={value => preview("gainDb", value)} onCancelPreview={cancel}
              onCommitValue={value => onUpdate(track.id, { gainDb: value })} />
          </label>
          <label className="mix-parameter"><span>声像</span><output>{panText(pan)}</output>
            <CommittedRangeInput min={-1} max={1} step={0.01} value={pan} scopeKey={`${scope}:${track.id}:pan`}
              aria-label={`${track.name}声像`} data-testid={`mix-pan-${track.id}`}
              formatTitle={panText} onDragActiveChange={onGesture}
              onPreviewValue={value => preview("pan", value)} onCancelPreview={cancel}
              onCommitValue={value => onUpdate(track.id, { pan: value })} />
          </label>
          <div className="mix-mute-solo">
            <button className="btn btn-small" type="button" aria-pressed={track.mute} data-testid={`mix-mute-${track.id}`}
              onClick={() => onUpdate(track.id, { mute: !track.mute })}>静音</button>
            <button className="btn btn-small" type="button" aria-pressed={track.solo} data-testid={`mix-solo-${track.id}`}
              onClick={() => onUpdate(track.id, { solo: !track.solo })}>独听</button>
          </div>
        </article>;
      })}
      <article className="mix-strip mix-master">
        <strong>立体声总线</strong>
        <PeakMeter label="限幅前峰值" peak={levels?.masterPeak ?? 0} testId="mix-master-peak" />
        <output className="mix-clip" data-clipped={levels?.masterClipped === true} data-testid="mix-clip" aria-live="polite">
          {levels?.masterClipped ? "过载 · 已限幅" : "余量正常"}
        </output>
      </article>
    </div>
  </section>;
}
