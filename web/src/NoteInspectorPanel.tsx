import React, { useState } from "react";
import { CommittedRangeInput } from "./CommittedRangeInput";
import type { EditorTrack } from "./editorTracks";
import {
  addFraction,
  formatFraction,
  midiToName,
  parseFraction,
  stepAllowedPitch,
  subFraction,
  type NoteEventWire,
} from "./score";
import type { DragPreviewSummary } from "./workbenchHelpers";

interface NoteInspectorPanelProps {
  selectedEvent: NoteEventWire | null;
  selectedCount: number;
  isReadOnlyView: boolean;
  allowedPitches: readonly number[];
  tracks?: readonly EditorTrack[];
  selectedTrackId?: string;
  scoreScopeKey?: string;
  onMoveSelectedToTrack?: (targetTrackId: string) => void;
  dragPreview: DragPreviewSummary | null;
  onsetDraft: string;
  onChangeOnsetDraft: (val: string) => void;
  onEditNote: (
    eventId: string,
    patch: { midi?: number; onset_q?: string; duration_q?: string; velocity?: number }
  ) => void;
  onInvalidOnsetExpr: (raw: string) => void;
  onVelocityDragActiveChange?: (active: boolean) => void;
  onClose?: () => void;
}

export const NoteInspectorPanel: React.FC<NoteInspectorPanelProps> = ({
  selectedEvent,
  selectedCount,
  isReadOnlyView,
  allowedPitches,
  tracks,
  selectedTrackId,
  scoreScopeKey = "default",
  onMoveSelectedToTrack,
  dragPreview,
  onsetDraft,
  onChangeOnsetDraft,
  onEditNote,
  onInvalidOnsetExpr,
  onVelocityDragActiveChange,
  onClose,
}) => {
  const [velPreview, setVelPreview] = useState<{ scopeKey: string; value: number } | null>(null);
  const velScopeKey = `${scoreScopeKey}:${selectedEvent?.id ?? "none"}`;
  const committedVelocity = selectedEvent?.velocity ?? 90;
  const effectiveVelocity =
    selectedEvent && velPreview && velPreview.scopeKey === velScopeKey
      ? velPreview.value
      : committedVelocity;

  const trackLabel =
    tracks?.find((t) => t.id === selectedTrackId)?.name ??
    (selectedEvent?.role === "accompaniment" ? "伴奏" : selectedEvent?.role === "melody" ? "主旋律" : "音符");

  return (
    <section
      id="inspector-note-section"
      className="panel-card inspector-card"
      data-testid="selected-note-panel"
      tabIndex={-1}
    >
      <div className="panel-card-head">
        <h2>音符属性</h2>
        {selectedCount > 0 && (
          <span className="count-pill">
            {selectedCount > 1 ? `已选 ${selectedCount} 音` : trackLabel}
          </span>
        )}
        {onClose && (
          <button type="button" className="btn btn-small workspace-inspector-close" data-testid="close-note-inspector-btn"
            aria-label="收起音符属性" onClick={onClose}>收起</button>
        )}
      </div>

      {!selectedEvent ? (
        <p className="muted-copy">在钢琴卷帘中点击、写音或框选任意音符。</p>
      ) : (
        <div className="meta-list inspector-list">
          <div className="inspector-primary-row">
            <span className="inspector-pitch-big">
              {midiToName(selectedEvent.midi)}
            </span>
            <span className="inspector-pitch-meta">
              MIDI {selectedEvent.midi} · <code>{selectedEvent.id}</code>
            </span>
          </div>

          <div className="inspector-timing-grid">
            <div className="metric-chip">
              <span className="metric-label">起音</span>
              <strong className="metric-val">{selectedEvent.onset_q}q</strong>
            </div>
            <div className="metric-chip">
              <span className="metric-label">时值</span>
              <strong className="metric-val">{selectedEvent.duration_q}q</strong>
            </div>
            <div className="metric-chip metric-chip--span2">
              <span className="metric-label">力度</span>
              <strong className="metric-val" data-testid="inspector-velocity-val">
                {effectiveVelocity}
              </strong>
            </div>
          </div>

          {!isReadOnlyView && (
            <label className="inspector-vel-row">
              <span>力度 (1–127)</span>
              <CommittedRangeInput
                min={1}
                max={127}
                step={1}
                value={committedVelocity}
                scopeKey={velScopeKey}
                data-testid="inspector-velocity-slider"
                aria-label="音符力度"
                onPreviewValue={(val) => setVelPreview({ scopeKey: velScopeKey, value: val })}
                onCancelPreview={() => setVelPreview(null)}
                onDragActiveChange={onVelocityDragActiveChange}
                onCommitValue={(finalVel) => {
                  setVelPreview(null);
                  onEditNote(selectedEvent.id, { velocity: finalVel });
                }}
              />
            </label>
          )}

          {!isReadOnlyView && tracks && tracks.length > 0 && onMoveSelectedToTrack && (
            <label className="inspector-vel-row">
              <span>所属试听轨</span>
              <select
                data-testid="inspector-track-select"
                aria-label="所属试听轨"
                value={selectedTrackId ?? "melody"}
                onChange={(e) => onMoveSelectedToTrack(e.target.value)}
              >
                {tracks.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
          )}

          {dragPreview && (
            <div
              className={`drag-preview-box ${dragPreview.allAllowed ? "drag-preview-box--valid" : "drag-preview-box--invalid"}`}
              data-testid="inspector-drag-preview"
            >
              <strong>{dragPreview.allAllowed ? "拖动预览" : "拖动预览 · 机芯不支持"}</strong>
              <div>{dragPreview.hudText}</div>
            </div>
          )}

          {!isReadOnlyView && (
            <>
              <div className="inspector-edit-row">
                <div className="nudge-row">
                  <button
                    type="button"
                    className="btn btn-small"
                    data-testid="pitch-down-btn"
                    onClick={() =>
                      onEditNote(selectedEvent.id, {
                        midi: stepAllowedPitch(selectedEvent.midi, -1, allowedPitches),
                      })
                    }
                  >
                    音高 -1
                  </button>
                  <button
                    type="button"
                    className="btn btn-small"
                    data-testid="pitch-up-btn"
                    onClick={() =>
                      onEditNote(selectedEvent.id, {
                        midi: stepAllowedPitch(selectedEvent.midi, 1, allowedPitches),
                      })
                    }
                  >
                    音高 +1
                  </button>
                </div>

                <label className="field-row compact-field">
                  <span className="sr-only">指定 30 音高</span>
                  <select
                    data-testid="selected-pitch-select"
                    aria-label="指定 30 音高"
                    value={selectedEvent.midi}
                    onChange={(e) =>
                      onEditNote(selectedEvent.id, { midi: Number(e.target.value) })
                    }
                  >
                    {!allowedPitches.includes(selectedEvent.midi) && (
                      <option value={selectedEvent.midi}>
                        {midiToName(selectedEvent.midi)} ({selectedEvent.midi} · 超出机芯)
                      </option>
                    )}
                    {allowedPitches.map((p) => (
                      <option key={p} value={p}>
                        {midiToName(p)} (MIDI {p})
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <div className="nudge-row">
                <button
                  type="button"
                  className="btn btn-small"
                  data-testid="onset-minus-one-btn"
                  onClick={() => {
                    const next = subFraction(parseFraction(selectedEvent.onset_q), { n: 1n, d: 1n });
                    onEditNote(selectedEvent.id, { onset_q: formatFraction(next) });
                  }}
                >
                  -1q
                </button>
                <button
                  type="button"
                  className="btn btn-small"
                  data-testid="onset-minus-half-btn"
                  onClick={() => {
                    const next = subFraction(parseFraction(selectedEvent.onset_q), { n: 1n, d: 2n });
                    onEditNote(selectedEvent.id, { onset_q: formatFraction(next) });
                  }}
                >
                  -1/2q
                </button>
                <button
                  type="button"
                  className="btn btn-small"
                  data-testid="onset-plus-half-btn"
                  onClick={() => {
                    const next = addFraction(parseFraction(selectedEvent.onset_q), { n: 1n, d: 2n });
                    onEditNote(selectedEvent.id, { onset_q: formatFraction(next) });
                  }}
                >
                  +1/2q
                </button>
                <button
                  type="button"
                  className="btn btn-small"
                  data-testid="onset-plus-one-btn"
                  onClick={() => {
                    const next = addFraction(parseFraction(selectedEvent.onset_q), { n: 1n, d: 1n });
                    onEditNote(selectedEvent.id, { onset_q: formatFraction(next) });
                  }}
                >
                  +1q
                </button>
              </div>

              <form
                className="inline-form"
                onSubmit={(ev) => {
                  ev.preventDefault();
                  try {
                    const normalized = formatFraction(parseFraction(onsetDraft));
                    onEditNote(selectedEvent.id, { onset_q: normalized });
                  } catch {
                    onInvalidOnsetExpr(onsetDraft);
                  }
                }}
              >
                <input
                  type="text"
                  value={onsetDraft}
                  data-testid="onset-exact-input"
                  aria-label="精确起音分数拍"
                  onChange={(e) => onChangeOnsetDraft(e.target.value)}
                />
                <button type="submit" className="btn btn-small">
                  应用拍位
                </button>
              </form>
            </>
          )}
        </div>
      )}
    </section>
  );
};
