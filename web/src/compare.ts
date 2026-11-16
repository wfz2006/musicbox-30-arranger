import {
  cmpFraction,
  formatFraction,
  normalizeFraction,
  parseFraction,
  type FractionVal,
} from "./score";

function parsePositiveScale(timeScale: string): FractionVal {
  const scale = parseFraction(timeScale);
  const zero: FractionVal = { n: 0n, d: 1n };
  if (cmpFraction(scale, zero) <= 0) {
    throw new Error(`time_scale must be strictly positive, got '${timeScale}'.`);
  }
  return scale;
}

function clampNonNegative(f: FractionVal): FractionVal {
  const zero: FractionVal = { n: 0n, d: 1n };
  return cmpFraction(f, zero) < 0 ? zero : f;
}

/** Map an exact quarter-note position on source timeline into candidate timeline via timeScale. */
export function mapSourcePosition(sourceQ: string, timeScale: string): string {
  const src = clampNonNegative(parseFraction(sourceQ));
  const scale = parsePositiveScale(timeScale);
  return formatFraction(normalizeFraction(src.n * scale.n, src.d * scale.d));
}

/** Map an exact quarter-note position on candidate timeline back to source timeline. */
export function mapTargetToSourcePosition(targetQ: string, timeScale: string): string {
  const tgt = clampNonNegative(parseFraction(targetQ));
  const scale = parsePositiveScale(timeScale);
  return formatFraction(normalizeFraction(tgt.n * scale.d, tgt.d * scale.n));
}

/** Map an exact quarter-note position between any two timelines having respective time scales relative to source. */
export function mapPositionBetweenScales(
  positionQ: string,
  fromTimeScale: string,
  toTimeScale: string
): string {
  const srcQ = mapTargetToSourcePosition(positionQ, fromTimeScale);
  return mapSourcePosition(srcQ, toTimeScale);
}

/** Map both endpoints of a source loop interval [startQ, endQ] into target quarter units. */
export function mapLoopRangeToTarget(
  sourceStartQ: string,
  sourceEndQ: string,
  timeScale: string
): { startQ: string; endQ: string } {
  return {
    startQ: mapSourcePosition(sourceStartQ, timeScale),
    endQ: mapSourcePosition(sourceEndQ, timeScale),
  };
}

/** Map both endpoints of a target loop interval [startQ, endQ] back into source quarter units. */
export function mapLoopRangeToSource(
  targetStartQ: string,
  targetEndQ: string,
  timeScale: string
): { startQ: string; endQ: string } {
  return {
    startQ: mapTargetToSourcePosition(targetStartQ, timeScale),
    endQ: mapTargetToSourcePosition(targetEndQ, timeScale),
  };
}
