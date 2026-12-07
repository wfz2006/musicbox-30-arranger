"""Service layer bridging HTTP API endpoints and musicbox_core without leaking local paths."""
from __future__ import annotations

from pathlib import Path
import tempfile
from typing import Any

from musicbox_core.analysis import build_score_overview, evaluate_musicality
from musicbox_core.arrange import arrange_score
from musicbox_core.exporter import export_score_file
from musicbox_core.importer import load_score
from musicbox_core.midi_import import load_midi
from musicbox_core.model import UnsupportedScoreError, serialize_rationals
from musicbox_web.import_diagnostics import describe_import_issue
from musicbox_core.voice_roles import suggest_source_roles
from musicbox_core.validation import validate_arrangement_midi, validate_score_file
from musicbox_web.contracts import (
    _strip_local_paths,
    check_score,
    get_profile,
    project_midi_tracks,
    score_from_wire,
    score_to_wire,
)

MAX_UPLOAD_BYTES = 20 * 1024 * 1024  # 20 MB upload cap


class ServiceError(Exception):
    """Structured error surfaced cleanly by the HTTP layer."""

    status_code: int = 400

    def __init__(
        self,
        code: str,
        message: str,
        issues: list[dict[str, Any]] | None = None,
        revision_id: str | None = None,
        extra: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.issues = serialize_rationals(issues or [])
        self.revision_id = revision_id
        self.extra = serialize_rationals(extra or {})

    def to_payload(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "code": self.code,
            "message": self.message,
            "issues": self.issues,
        }
        if self.revision_id is not None:
            payload["revision_id"] = self.revision_id
        payload.update(self.extra)
        return _strip_local_paths(payload)


class BadRequestError(ServiceError):
    status_code = 400


class PayloadTooLargeError(ServiceError):
    status_code = 413


class ValidationFailedError(ServiceError):
    status_code = 422


def import_uploaded_score(
    filename: str,
    content: bytes,
    initial_bpm: str | None = None,
    import_choices: frozenset[str] = frozenset(),
) -> dict[str, Any]:
    """Parse an uploaded .mid/.midi/.musicxml/.xml/.mxl file into a sanitized ScoreWire dict."""
    if not content:
        raise BadRequestError("empty_upload", "Uploaded file is empty.")
    if len(content) > MAX_UPLOAD_BYTES:
        raise PayloadTooLargeError(
            "upload_too_large",
            f"Uploaded file exceeds {MAX_UPLOAD_BYTES} bytes limit.",
        )

    safe_name = Path(filename or "upload").name
    ext = Path(safe_name).suffix.lower()
    if ext not in (".mid", ".midi", ".musicxml", ".xml", ".mxl"):
        raise ValidationFailedError(
            "unsupported_input",
            f"Unsupported file extension '{ext}'. Accepted formats: .mid, .midi, .musicxml, .xml, and .mxl.",
            issues=[{"code": "unsupported_input", "subcode": "unsupported_extension", "extension": ext, "event_ids": []}],
        )

    with tempfile.TemporaryDirectory(prefix="musicbox_import_") as tmp_dir:
        tmp_path = Path(tmp_dir) / f"input{ext}"
        tmp_path.write_bytes(content)
        try:
            score = (
                load_midi(tmp_path)
                if ext in (".mid", ".midi")
                else load_score(tmp_path, initial_bpm=initial_bpm, import_choices=import_choices)
            )
        except UnsupportedScoreError as exc:
            clean_exc_msg = exc.message.replace(str(tmp_path), safe_name).replace(str(tmp_dir), "")
            sanitized_issues = _strip_local_paths(
                [
                    describe_import_issue({
                        "code": issue.get("code", "unsupported_input"),
                        "message": str(issue.get("detail") or issue.get("message") or clean_exc_msg)
                        .replace(str(tmp_path), safe_name)
                        .replace(str(tmp_dir), ""),
                        "event_ids": issue.get("event_ids", []),
                        **{k: v for k, v in issue.items() if k not in ("path", "source_path", "code", "message", "event_ids")},
                    })
                    for issue in exc.issues
                ]
            )
            raise ValidationFailedError(
                "unsupported_input",
                clean_exc_msg,
                issues=sanitized_issues,
            ) from exc

    wire = score_to_wire(score)
    return {"score": wire}


def analyze_wire_voices(source_wire: dict[str, Any], options: dict[str, Any] | None = None) -> dict[str, Any]:
    try:
        return suggest_source_roles(score_from_wire(source_wire), options)
    except UnsupportedScoreError as exc:
        raise ValidationFailedError("unsupported_input", exc.message, issues=exc.issues) from exc


def arrange_wire_score(source_wire: dict[str, Any], options: dict[str, Any] | None = None) -> dict[str, Any]:
    """Run the existing arranger on a ScoreWire payload and return ScoreWire variants."""
    try:
        source_score = score_from_wire(source_wire)
    except UnsupportedScoreError as exc:
        raise ValidationFailedError("unsupported_input", exc.message, issues=exc.issues) from exc

    opts = dict(options or {})
    allowed_opts: dict[str, Any] = {}
    if "texture" in opts and opts["texture"] is not None:
        allowed_opts["texture"] = str(opts["texture"])
    for selector_key in ("melody_part", "melody_staff", "melody_voice"):
        if selector_key in opts and opts[selector_key] is not None:
            allowed_opts[selector_key] = str(opts[selector_key])
    if "transpose" in opts and opts["transpose"] is not None:
        try:
            allowed_opts["transpose"] = int(opts["transpose"])
        except (TypeError, ValueError) as exc:
            raise ValidationFailedError(
                "unsupported_input",
                f"Invalid transpose option: {opts['transpose']!r}",
                issues=[{"code": "invalid_transpose", "value": opts["transpose"]}],
            ) from exc
    if "time_scale" in opts and opts["time_scale"] is not None:
        allowed_opts["time_scale"] = opts["time_scale"]
    if "source_roles" in opts:
        allowed_opts["source_roles"] = opts["source_roles"]

    try:
        res = arrange_score(source_score, options=allowed_opts)
    except UnsupportedScoreError as exc:
        raise ValidationFailedError("unsupported_input", exc.message, issues=exc.issues) from exc

    clean_analysis = _strip_local_paths(serialize_rationals(res["analysis"]))
    variants_wire = {
        v_name: score_to_wire(v_score)
        for v_name, v_score in res.get("variants", {}).items()
    }
    return serialize_rationals(
        {
            "status": res["status"],
            "analysis": clean_analysis,
            "candidates": _strip_local_paths(res["candidates"]),
            "variants": variants_wire,
            "changes": _strip_local_paths(res["changes"]),
        }
    )


def _extract_track_map(score_wire: dict[str, Any]) -> dict[str, str] | None:
    raw = score_wire.get("editor_tracks_v1")
    if isinstance(raw, dict) and isinstance(raw.get("note_tracks"), dict):
        return {str(k): str(v) for k, v in raw["note_tracks"].items() if isinstance(k, str) and isinstance(v, str)}
    return None


def analyze_wire_score(
    score_wire: dict[str, Any],
    *,
    include_overview: bool = True,
    include_musicality: bool = True,
    from_measure: int | None = None,
    to_measure: int | None = None,
    include_harmony: bool = True,
) -> dict[str, Any]:
    """Compute shared structural overview and/or soft musicality report for a ScoreWire."""
    try:
        score = score_from_wire(score_wire)
    except UnsupportedScoreError as exc:
        raise ValidationFailedError("unsupported_input", exc.message, issues=exc.issues) from exc

    track_map = _extract_track_map(score_wire)
    out: dict[str, Any] = {}
    if include_overview:
        issues = check_score(score)
        out["overview"] = build_score_overview(
            score,
            from_measure=from_measure,
            to_measure=to_measure,
            include_harmony=include_harmony,
            track_map=track_map,
            issues=issues,
        )
    if include_musicality:
        out["musicality"] = evaluate_musicality(score, track_map=track_map)
    return out


def validate_wire_revision(
    revision_id: str,
    score_wire: dict[str, Any],
    *,
    include_musicality: bool = False,
) -> dict[str, Any]:
    """Evaluate 30-note music box rules for a specific revision_id and ScoreWire."""
    rev = str(revision_id or "").strip()
    if not rev:
        raise BadRequestError("missing_revision_id", "revision_id is required.")

    try:
        score = score_from_wire(score_wire)
    except UnsupportedScoreError as exc:
        raise ValidationFailedError("unsupported_input", exc.message, issues=exc.issues, revision_id=rev) from exc

    issues = check_score(score)
    if not issues:
        issues = _preflight_export_issues(score)
    result: dict[str, Any] = {
        "revision_id": rev,
        "passed": len(issues) == 0,
        "issues": issues,
    }
    if include_musicality:
        result["musicality"] = evaluate_musicality(score, track_map=_extract_track_map(score_wire))
    return result


def _preflight_export_issues(score: Any) -> list[dict[str, Any]]:
    """Check that every note segment is representable by the MusicXML writer.

    BUG-07 in the w14-rc.1 report: /validate could say "passed" while /export
    returned 500 on a non-representable duration.  This runs the same segmentation
    and duration check as the writer without paying for a full XML serialization.
    """
    from musicbox_core.musicxml_writer import check_representable

    try:
        check_representable(score)
    except ValueError as exc:
        return [{
            "code": "export_preflight_failed",
            "severity": "error",
            "message": f"MusicXML 无法精确写出：{exc}",
            "event_ids": [],
        }]
    return []


def export_wire_revision(
    revision_id: str,
    score_wire: dict[str, Any],
    file_format: str,
    *,
    layout: str | None = None,
    track_layout: dict[str, Any] | None = None,
) -> tuple[bytes, str, dict[str, Any]]:
    """Validate rules, write a single format in an isolated temp dir, independently read back, and return bytes."""
    rev = str(revision_id or "").strip()
    if not rev:
        raise BadRequestError("missing_revision_id", "revision_id is required.")

    fmt = str(file_format or "").strip().lower()
    if layout not in (None, "arrangement") or (layout == "arrangement" and fmt != "midi") or (layout is None and track_layout is not None):
        raise BadRequestError("invalid_export_layout", "分轨布局仅用于编曲 MIDI。", revision_id=rev)
    if fmt == "midi":
        ext = ".mid"
        media_type = "audio/midi"
    elif fmt == "musicxml":
        ext = ".musicxml"
        media_type = "application/vnd.recordare.musicxml+xml"
    else:
        raise BadRequestError(
            "invalid_export_format",
            f"Unsupported export format '{file_format}'. Expected 'midi' or 'musicxml'.",
            revision_id=rev,
        )

    try:
        score = score_from_wire(score_wire)
    except UnsupportedScoreError as exc:
        raise ValidationFailedError("unsupported_input", exc.message, issues=exc.issues, revision_id=rev) from exc

    rule_issues = check_score(score)
    if rule_issues:
        first_code = str(rule_issues[0].get("code", "rule_validation_failed"))
        raise ValidationFailedError(
            first_code,
            f"Score failed 30-note music box rules: {rule_issues[0].get('message')}",
            issues=rule_issues,
            revision_id=rev,
        )

    if layout == "arrangement":
        try:
            score = project_midi_tracks(score, track_layout)
        except UnsupportedScoreError as exc:
            raise ValidationFailedError("invalid_track_layout", exc.message, issues=exc.issues, revision_id=rev) from exc

    with tempfile.TemporaryDirectory(prefix="musicbox_export_") as tmp_dir:
        out_path = Path(tmp_dir) / f"export{ext}"
        try:
            export_score_file(score, out_path, fmt)
        except UnsupportedScoreError as exc:
            raise ValidationFailedError("unsupported_input", exc.message, issues=exc.issues, revision_id=rev) from exc
        except ValueError as exc:
            msg = f"MusicXML 无法精确写出：{exc}" if fmt == "musicxml" else str(exc)
            raise ValidationFailedError(
                "export_preflight_failed",
                msg,
                issues=[{"code": "export_preflight_failed", "severity": "error", "message": msg, "event_ids": []}],
                revision_id=rev,
            ) from exc

        report = _strip_local_paths(validate_arrangement_midi(score, out_path) if layout == "arrangement"
                                    else validate_score_file(score, out_path, fmt))
        if not report.get("passed"):
            issues = report.get("issues", [])
            first_code = str(issues[0].get("code", "export_readback_failed")) if issues else "export_readback_failed"
            first_msg = str(issues[0].get("message", "Export readback validation failed.")) if issues else "Export readback validation failed."
            raise ValidationFailedError(
                first_code,
                first_msg,
                issues=issues,
                revision_id=rev,
                extra={"report": report},
            )
        file_bytes = out_path.read_bytes()

    return file_bytes, media_type, report
