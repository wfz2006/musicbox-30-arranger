import { ACCOMP_TRACK_ID, MELODY_TRACK_ID } from "./editorTracks";

const customColors = ["var(--custom-track)", "#526e9d", "#856621", "#a25376", "#54773d", "#976541"];

export function trackColor(trackId: string): string {
  if (trackId === MELODY_TRACK_ID) return "var(--accent)";
  if (trackId === ACCOMP_TRACK_ID) return "var(--steel)";
  const match = /^trk_(\d+)$/.exec(trackId);
  if (match) return customColors[(Number(match[1]) - 1) % customColors.length] ?? customColors[0];
  const index = Array.from(trackId).reduce((value, letter) => (value * 31 + letter.charCodeAt(0)) % customColors.length, 0);
  return customColors[index];
}
