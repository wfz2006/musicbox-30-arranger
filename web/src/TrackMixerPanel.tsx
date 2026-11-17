import React, { useEffect, useState } from "react";
import { CommittedRangeInput } from "./CommittedRangeInput";
import {
  ACCOMP_TRACK_ID,
  MAX_EDITOR_TRACKS,
  MELODY_TRACK_ID,
  type EditorTrack,
  type TrackTimbreSetting,
} from "./editorTracks";
import { AUDITION_TIMBRES } from "./timbres";

interface TrackMixerPanelProps {
  tracks: readonly EditorTrack[];
  trackCounts: Record<string, number>;
  activeTrackId: string;
  selectedCount: number;
  isReadOnlyView: boolean;
  scoreScopeKey?: string;
  onSelectActiveTrack: (trackId: string) => void;
  onAddTrack: () => void;
  onRenameTrack: (trackId: string, nextName: string) => void;
  onDeleteTrack: (trackId: string) => void;
  onUpdateTrackSettings: (
    trackId: string,
    patch: Partial<Pick<EditorTrack, "timbre" | "volume" | "mute" | "solo">>
  ) => void;
  onPreviewTrackVolume?: (trackId: string, volume: number) => void;
  onCancelTrackVolumePreview?: (trackId: string) => void;
  onVolumeDragActiveChange?: (active: boolean) => void;
  onMoveSelectedToTrack: (targetTrackId: string) => void;
}

export const TrackMixerPanel: React.FC<TrackMixerPanelProps> = ({
  tracks,
  trackCounts,
  activeTrackId,
  selectedCount,
  isReadOnlyView,
  scoreScopeKey = "default",
  onSelectActiveTrack,
  onAddTrack,
  onRenameTrack,
  onDeleteTrack,
  onUpdateTrackSettings,
  onPreviewTrackVolume,
  onCancelTrackVolumePreview,
  onVolumeDragActiveChange,
  onMoveSelectedToTrack,
}) => {
  const [editingTrackId, setEditingTrackId] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState<string>("");
  const [moveTargetId, setMoveTargetId] = useState<string>(activeTrackId || MELODY_TRACK_ID);

  useEffect(() => {
    if (!tracks.some((t) => t.id === moveTargetId)) {
      setMoveTargetId(tracks[0]?.id ?? MELODY_TRACK_ID);
    }
  }, [tracks, moveTargetId]);

  useEffect(() => {
    setMoveTargetId(activeTrackId || MELODY_TRACK_ID);
  }, [activeTrackId]);

  if (isReadOnlyView) {
    return null;
  }

  return (
    <section className="panel-card sidebar-section tracks-panel" data-testid="tracks-mixer-panel">
      <div className="panel-card-head">
        <h2>试听音轨 ({tracks.length}/{MAX_EDITOR_TRACKS})</h2>
        <button
          type="button"
          className="btn btn-small"
          data-testid="add-track-btn"
          disabled={tracks.length >= MAX_EDITOR_TRACKS}
          title={tracks.length >= MAX_EDITOR_TRACKS ? "最多支持 8 条音轨" : "新建试听音轨"}
          onClick={onAddTrack}
        >
          + 新建轨
        </button>
      </div>

      <div className="track-list" role="list" aria-label="试听音轨列表">
        {tracks.map((track) => {
          const isActive = track.id === activeTrackId;
          const isFixed = track.id === MELODY_TRACK_ID || track.id === ACCOMP_TRACK_ID;
          const count = trackCounts[track.id] ?? 0;
          const isEditing = editingTrackId === track.id;
          const badgeClass =
            track.id === MELODY_TRACK_ID
              ? "track-dot--melody"
              : track.id === ACCOMP_TRACK_ID
                ? "track-dot--accomp"
                : "track-dot--custom";

          return (
            <div
              key={track.id}
              role="listitem"
              data-testid={`track-row-${track.id}`}
              data-active={isActive ? "true" : "false"}
              className={`track-row ${isActive ? "track-row--active" : ""}`}
            >
              <div className="track-row-top">
                {isEditing ? (
                  <form
                    className="track-rename-form"
                    onSubmit={(ev) => {
                      ev.preventDefault();
                      const trimmed = nameDraft.trim();
                      if (trimmed) {
                        onRenameTrack(track.id, trimmed);
                      }
                      setEditingTrackId(null);
                    }}
                  >
                    <input
                      type="text"
                      value={nameDraft}
                      maxLength={32}
                      autoFocus
                      data-testid={`track-rename-input-${track.id}`}
                      aria-label="轨名称"
                      onChange={(e) => setNameDraft(e.target.value)}
                      onKeyDown={(e) => {
                        e.stopPropagation();
                        if (e.key === "Escape") {
                          e.preventDefault();
                          setEditingTrackId(null);
                        }
                      }}
                    />
                    <button type="submit" className="btn btn-small" data-testid={`track-rename-save-${track.id}`}>
                      存
                    </button>
                  </form>
                ) : (
                  <button
                    type="button"
                    className="track-select-btn"
                    data-testid={`track-select-${track.id}`}
                    aria-pressed={isActive}
                    title={`点击切换写音与粘贴目标轨为「${track.name}」（不改谱）`}
                    onClick={() => onSelectActiveTrack(track.id)}
                  >
                    <span className={`track-dot ${badgeClass}`} aria-hidden="true" />
                    <span className="track-name" data-testid={`track-name-${track.id}`}>
                      {track.name}
                    </span>
                    {isActive && <span className="track-active-tag">当前</span>}
                  </button>
                )}

                <div className="track-top-actions">
                  <span className="track-count tabular-num" data-testid={`track-count-${track.id}`}>
                    {count}
                  </span>
                  {!isFixed && !isEditing && (
                    <>
                      <button
                        type="button"
                        className="btn-icon-mini"
                        data-testid={`track-rename-btn-${track.id}`}
                        title="重命名此轨"
                        aria-label={`重命名 ${track.name}`}
                        onClick={() => {
                          setEditingTrackId(track.id);
                          setNameDraft(track.name);
                        }}
                      >
                        ✎
                      </button>
                      <button
                        type="button"
                        className="btn-icon-mini"
                        data-testid={`track-delete-btn-${track.id}`}
                        title={count > 0 ? "先将此轨音符移走后再删除" : "删除空轨"}
                        aria-label={`删除 ${track.name}`}
                        onClick={() => onDeleteTrack(track.id)}
                      >
                        ×
                      </button>
                    </>
                  )}
                </div>
              </div>

              <div className="track-row-controls">
                <select
                  className="track-timbre-select"
                  data-testid={`track-timbre-${track.id}`}
                  aria-label={`${track.name} 试听音色`}
                  value={track.timbre}
                  onChange={(e) =>
                    onUpdateTrackSettings(track.id, {
                      timbre: e.target.value as TrackTimbreSetting,
                    })
                  }
                >
                  <option value="inherit">跟随默认</option>
                  {AUDITION_TIMBRES.map((spec) => (
                    <option key={spec.id} value={spec.id}>
                      {spec.label}
                    </option>
                  ))}
                </select>

                <CommittedRangeInput
                  className="track-vol-slider"
                  min={0}
                  max={1}
                  step={0.05}
                  value={track.volume}
                  scopeKey={`${scoreScopeKey}:${track.id}`}
                  data-testid={`track-volume-${track.id}`}
                  aria-label={`${track.name} 音量`}
                  formatTitle={(v) => `音量 ${Math.round(v * 100)}%`}
                  onPreviewValue={(val) => onPreviewTrackVolume?.(track.id, val)}
                  onCancelPreview={() => onCancelTrackVolumePreview?.(track.id)}
                  onDragActiveChange={onVolumeDragActiveChange}
                  onCommitValue={(finalVolume) =>
                    onUpdateTrackSettings(track.id, { volume: finalVolume })
                  }
                />

                <button
                  type="button"
                  className={`btn-ms ${track.mute ? "btn-ms--mute-on" : ""}`}
                  data-testid={`track-mute-${track.id}`}
                  aria-pressed={track.mute}
                  title="静音（优先于独听）"
                  onClick={() => onUpdateTrackSettings(track.id, { mute: !track.mute })}
                >
                  M
                </button>
                <button
                  type="button"
                  className={`btn-ms ${track.solo ? "btn-ms--solo-on" : ""}`}
                  data-testid={`track-solo-${track.id}`}
                  aria-pressed={track.solo}
                  title="独听此轨"
                  onClick={() => onUpdateTrackSettings(track.id, { solo: !track.solo })}
                >
                  S
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {selectedCount > 0 && (
        <div className="track-move-bar" data-testid="track-move-bar">
          <span className="muted-copy">所选 {selectedCount} 音 →</span>
          <select
            className="track-move-select"
            data-testid="move-selection-track-select"
            aria-label="目标音轨"
            value={moveTargetId}
            onChange={(e) => setMoveTargetId(e.target.value)}
          >
            {tracks.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="btn btn-small"
            data-testid="move-selection-track-btn"
            onClick={() => onMoveSelectedToTrack(moveTargetId)}
          >
            移入
          </button>
        </div>
      )}

      <p className="muted-copy track-export-note" data-testid="track-export-clarity-note">
        导出包含全部音轨（完整 30 音谱）；音色/音量/静音/独听仅作工程内试听，不影响主导出与校验。
      </p>
    </section>
  );
};
