"""FastAPI application providing same-origin API and built frontend assets."""
from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, Form, Request, Response, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool

from musicbox_web.agent_bridge import AgentBridgeManager, create_agent_router
from musicbox_web.service import (
    BadRequestError,
    MAX_UPLOAD_BYTES,
    PayloadTooLargeError,
    ServiceError,
    analyze_wire_score,
    analyze_wire_voices,
    arrange_wire_score,
    export_wire_revision,
    get_profile,
    import_uploaded_score,
    validate_wire_revision,
)

DEFAULT_DIST_DIR = Path(__file__).resolve().parents[1] / "web" / "dist"


class ArrangeRequest(BaseModel):
    source: dict[str, Any]
    options: dict[str, Any] | None = None


class RevisionScoreRequest(BaseModel):
    revision_id: str
    score: dict[str, Any]
    include_musicality: bool = False


class AnalyzeScoreRequest(BaseModel):
    score: dict[str, Any]
    include_overview: bool = True
    include_musicality: bool = True
    from_measure: int | None = None
    to_measure: int | None = None
    include_harmony: bool = True


class ExportRequest(RevisionScoreRequest):
    layout: str | None = None
    track_layout: dict[str, Any] | None = None
    filename: str | None = None


def create_app(
    dist_dir: Path | None = None,
    *,
    agent_bridge: AgentBridgeManager | None = None,
) -> FastAPI:
    """Build and configure the local workbench FastAPI instance."""
    app = FastAPI(title="30-Note Music Box Workbench", version="1.0.0")
    static_root = dist_dir if dist_dir is not None else DEFAULT_DIST_DIR
    bridge_manager = agent_bridge if agent_bridge is not None else AgentBridgeManager()
    app.state.agent_bridge = bridge_manager

    @app.exception_handler(ServiceError)
    async def _handle_service_error(_request: Request, exc: ServiceError) -> JSONResponse:
        return JSONResponse(status_code=exc.status_code, content=exc.to_payload())

    @app.exception_handler(RequestValidationError)
    async def _handle_validation_error(_request: Request, exc: RequestValidationError) -> JSONResponse:
        return JSONResponse(
            status_code=400,
            content={
                "code": "bad_request",
                "message": "Invalid request payload.",
                "issues": [{"code": "bad_request", "message": str(err.get("msg", err)), "event_ids": []} for err in exc.errors()],
            },
        )

    @app.get("/api/v1/health")
    async def api_health(response: Response) -> dict[str, str]:
        instance_id = os.environ.get("MUSICBOX_INSTANCE_ID", "").strip()
        if instance_id:
            response.headers["X-Musicbox-Instance-Id"] = instance_id
        return {"status": "ok"}

    @app.get("/api/v1/profile")
    async def api_profile() -> dict[str, Any]:
        return get_profile()

    @app.post("/api/v1/import")
    async def api_import(
        file: UploadFile = File(...),
        initial_bpm: str | None = Form(default=None),
        import_choice: list[str] | None = Form(default=None),
    ) -> dict[str, Any]:
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = await file.read(1024 * 1024)
            if not chunk:
                break
            total += len(chunk)
            if total > MAX_UPLOAD_BYTES:
                raise PayloadTooLargeError(
                    "upload_too_large",
                    f"Uploaded file exceeds {MAX_UPLOAD_BYTES} bytes limit.",
                )
            chunks.append(chunk)
        content = b"".join(chunks)
        return await run_in_threadpool(
            import_uploaded_score,
            file.filename or "upload",
            content,
            initial_bpm=initial_bpm,
            import_choices=frozenset(import_choice or ()),
        )

    @app.post("/api/v1/arrange")
    def api_arrange(payload: ArrangeRequest) -> dict[str, Any]:
        return arrange_wire_score(payload.source, payload.options)

    @app.post("/api/v1/analyze-voices")
    def api_analyze_voices(payload: ArrangeRequest) -> dict[str, Any]:
        return analyze_wire_voices(payload.source, payload.options)

    @app.post("/api/v1/analyze-score")
    def api_analyze_score(payload: AnalyzeScoreRequest) -> dict[str, Any]:
        return analyze_wire_score(
            payload.score,
            include_overview=payload.include_overview,
            include_musicality=payload.include_musicality,
            from_measure=payload.from_measure,
            to_measure=payload.to_measure,
            include_harmony=payload.include_harmony,
        )

    @app.post("/api/v1/validate")
    def api_validate(payload: RevisionScoreRequest) -> dict[str, Any]:
        return validate_wire_revision(
            payload.revision_id,
            payload.score,
            include_musicality=payload.include_musicality,
        )

    @app.post("/api/v1/export/{file_format}")
    def api_export(file_format: str, payload: ExportRequest) -> Response:
        file_bytes, media_type, report = export_wire_revision(
            payload.revision_id,
            payload.score,
            file_format,
            layout=payload.layout,
            track_layout=payload.track_layout,
        )
        fmt_lower = file_format.strip().lower()
        ext = ".mid" if fmt_lower == "midi" else ".musicxml"
        safe_rev = "".join(ch if (ch.isascii() and (ch.isalnum() or ch in "-_")) else "_" for ch in payload.revision_id).strip("_") or "rev"
        metadata = payload.score.get("metadata") if isinstance(payload.score, dict) else None
        hint = str(payload.filename or "").strip()
        if hint:
            hint = Path(hint).name
            for _ext in (".musicxml", ".midi", ".mid"):
                if hint.lower().endswith(_ext):
                    hint = hint[: -len(_ext)]
                    break
            hint = hint.strip()[:80]
        raw_title = hint or str((metadata or {}).get("title") or "").strip()
        ascii_title = "".join(ch if (ch.isascii() and (ch.isalnum() or ch in "-_")) else "_" for ch in raw_title)
        ascii_title = ascii_title.strip("_")[:80]
        suffix = "_tracks" if payload.layout == "arrangement" else ""
        base_name = ascii_title or f"musicbox_{safe_rev}"
        fallback = f"{base_name}{suffix}{ext}"
        if raw_title:
            from urllib.parse import quote

            disposition = f"attachment; filename=\"{fallback}\"; filename*=UTF-8''{quote(raw_title + suffix + ext, safe='')}"
        else:
            disposition = f'attachment; filename="{fallback}"'
        header_rev = "".join(
            ch for ch in payload.revision_id if ch.isascii() and ch.isprintable() and ch not in "\r\n"
        ).strip() or safe_rev
        return Response(
            content=file_bytes,
            media_type=media_type,
            headers={
                "X-Revision-Id": header_rev,
                "X-Readback-Status": str(report.get("status", "pass")),
                "Content-Disposition": disposition,
                "Cache-Control": "no-store",
            },
        )

    app.include_router(create_agent_router(bridge_manager))

    @app.api_route("/api/{rest:path}", methods=["GET", "POST", "PUT", "DELETE", "PATCH"])
    async def api_not_found(rest: str) -> JSONResponse:
        raise BadRequestError("not_found", f"Unknown API route '/api/{rest}'.")

    assets_dir = static_root / "assets"
    if assets_dir.is_dir():
        app.mount("/assets", StaticFiles(directory=assets_dir), name="assets")

    @app.get("/{full_path:path}")
    async def serve_spa(full_path: str) -> Response:
        index_html = static_root / "index.html"
        if not index_html.is_file():
            return JSONResponse(
                status_code=503,
                content={
                    "code": "frontend_not_built",
                    "message": "Frontend bundle not found in web/dist. Run 'npm --prefix web run build' first.",
                    "issues": [],
                },
            )
        if full_path:
            candidate = (static_root / full_path).resolve()
            root_resolved = static_root.resolve()
            if root_resolved in candidate.parents and candidate.is_file():
                return FileResponse(candidate)
        return FileResponse(index_html, headers={"Cache-Control": "no-store"})

    return app


app = create_app()
