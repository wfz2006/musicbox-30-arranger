import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  finishRangeGesture,
  startRangeGesture,
  stepRangeInput,
  type RangeGestureState,
} from "./rangeGesture";

export interface CommittedRangeInputProps {
  value: number;
  min: number;
  max: number;
  step: number;
  /** Unique token identifying both view/revision and target item (note or track). */
  scopeKey: string;
  disabled?: boolean;
  className?: string;
  "data-testid"?: string;
  "aria-label"?: string;
  formatTitle?: (displayValue: number) => string;
  onPreviewValue?: (val: number) => void;
  onCancelPreview?: () => void;
  onDragActiveChange?: (active: boolean) => void;
  onCommitValue: (finalVal: number) => void;
}

/**
 * Shared range slider that previews pointer drags cleanly, supports `pointercancel`
 * and target/revision invalidation, commits once on pointer release if changed,
 * and preserves immediate keyboard commits.
 */
export const CommittedRangeInput: React.FC<CommittedRangeInputProps> = ({
  value,
  min,
  max,
  step,
  scopeKey,
  disabled = false,
  className,
  "data-testid": testId,
  "aria-label": ariaLabel,
  formatTitle,
  onPreviewValue,
  onCancelPreview,
  onDragActiveChange,
  onCommitValue,
}) => {
  const [preview, setPreview] = useState<{ scopeKey: string; value: number } | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const gestureRef = useRef<RangeGestureState | null>(null);
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const valueRef = useRef(value);
  valueRef.current = value;

  const onPreviewRef = useRef(onPreviewValue);
  onPreviewRef.current = onPreviewValue;
  const onCancelRef = useRef(onCancelPreview);
  onCancelRef.current = onCancelPreview;
  const onDragActiveRef = useRef(onDragActiveChange);
  onDragActiveRef.current = onDragActiveChange;
  const onCommitRef = useRef(onCommitValue);
  onCommitRef.current = onCommitValue;

  const cleanupListenersRef = useRef<(() => void) | null>(null);

  const cleanupListeners = useCallback(() => {
    if (cleanupListenersRef.current) {
      cleanupListenersRef.current();
      cleanupListenersRef.current = null;
    }
  }, []);

  const cancelActiveGesture = useCallback(
    (preservePointerLockUntilUp = false) => {
      const g = gestureRef.current;
      setPreview(null);
      if (!g) {
        cleanupListeners();
        return;
      }
      if (!g.cancelled) {
        onCancelRef.current?.();
      }
      onDragActiveRef.current?.(false);
      if (preservePointerLockUntilUp && cleanupListenersRef.current) {
        gestureRef.current = { ...g, cancelled: true };
        return;
      }
      cleanupListeners();
      gestureRef.current = null;
    },
    [cleanupListeners]
  );

  useEffect(() => {
    return () => {
      // Abort when target/revision/modal scope changes; keep lock until physical pointerup
      // so stray Chromium native range `input` events cannot commit while button is down.
      cancelActiveGesture(true);
    };
  }, [scopeKey, disabled, cancelActiveGesture]);

  useEffect(() => {
    return () => {
      cleanupListeners();
      gestureRef.current = null;
    };
  }, [cleanupListeners]);

  const displayValue = preview && preview.scopeKey === scopeKey ? preview.value : value;

  const handlePointerDown = (e: React.PointerEvent<HTMLInputElement>) => {
    if (disabled) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;

    cleanupListeners();
    gestureRef.current = startRangeGesture(scopeKeyRef.current, valueRef.current, e.pointerId);
    onDragActiveRef.current?.(true);

    const matchesPointer = (ev: PointerEvent): boolean => {
      const g = gestureRef.current;
      if (!g) return false;
      return g.pointerId === null || ev.pointerId === 0 || g.pointerId === 0 || ev.pointerId === g.pointerId;
    };

    const handleWinUp = (ev: PointerEvent) => {
      if (!matchesPointer(ev)) return;
      cleanupListeners();
      const g = gestureRef.current;
      gestureRef.current = null;
      setPreview(null);
      onDragActiveRef.current?.(false);
      const domVal = inputRef.current ? Number(inputRef.current.value) : undefined;
      const res = finishRangeGesture(g, scopeKeyRef.current, domVal);
      if (res.commitValue !== null) {
        onCommitRef.current(res.commitValue);
      } else if (res.revertedToOrig) {
        onCancelRef.current?.();
      }
    };

    const handleWinCancel = (ev: PointerEvent) => {
      if (!matchesPointer(ev)) return;
      cancelActiveGesture(false);
    };

    window.addEventListener("pointerup", handleWinUp, true);
    window.addEventListener("pointercancel", handleWinCancel, true);
    cleanupListenersRef.current = () => {
      window.removeEventListener("pointerup", handleWinUp, true);
      window.removeEventListener("pointercancel", handleWinCancel, true);
    };
  };

  const handleKeyDown = () => {
    if (gestureRef.current?.cancelled) {
      cleanupListeners();
      gestureRef.current = null;
    }
  };

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const nextVal = Number(e.target.value);
    const res = stepRangeInput(gestureRef.current, scopeKeyRef.current, nextVal, valueRef.current);
    gestureRef.current = res.gesture;

    if (res.previewValue !== null) {
      setPreview({ scopeKey: scopeKeyRef.current, value: res.previewValue });
      onPreviewRef.current?.(res.previewValue);
      return;
    }

    setPreview(null);
    if (res.commitValue !== null) {
      onCommitRef.current(res.commitValue);
    }
  };

  return (
    <input
      ref={inputRef}
      type="range"
      className={className}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      value={displayValue}
      data-testid={testId}
      aria-label={ariaLabel}
      title={formatTitle ? formatTitle(displayValue) : undefined}
      onPointerDown={handlePointerDown}
      onPointerCancel={() => cancelActiveGesture(false)}
      onKeyDown={handleKeyDown}
      onChange={handleChange}
    />
  );
};
