"""Headless in-process session backend for running musicbox_agent_mcp without GUI/browser."""
from __future__ import annotations

import copy
from datetime import datetime, timezone
from fractions import Fraction as F
import os
from pathlib import Path
from typing import Any
import uuid

from musicbox_core.agent_ops import (
    MAX_AGENT_BATCH_OPS,
    MELODY_TRACK_ID,
    apply_agent_operations,
    build_phrase_candidate,
    build_track_export_layout,
    collect_live_mechanism_hints,
    default_profile,
    format_fraction,
    get_normalized_tracks_for_score,
    new_blank_score,
    parse_fraction_value,
    preview_agent_operations_dry_run,
    resolve_note_track_id_from_normalized,
)
from musicbox_core.analysis import build_pitch_occupancy
from musicbox_core.audio_render import DEFAULT_SAMPLE_RATE, render_score_to_wav_bytes
from musicbox_core.model import pitch_name
from musicbox_core.project_io import (
    ProjectFormatError,
    load_project_file,
    save_project_file,
    validate_and_sanitize_project,
)
from musicbox_web.contracts import get_profile, score_from_wire
from musicbox_web.service import (
    ServiceError,
    analyze_wire_score,
    analyze_wire_voices,
    arrange_wire_score,
    export_wire_revision,
    import_uploaded_score,
    validate_wire_revision,
)

MAX_HISTORY_ENTRIES = 200
MAX_INSPECT_SPAN = 16
MAX_INSPECT_PAGE_NOTES = 256
MAX_LIVE_HINTS = 24


def _ok(data: dict[str, Any]) -> dict[str, Any]:
    return {"api_version": 1, "ok": True, "data": data}


def _err(code: str, message: str, extra: dict[str, Any] | None = None) -> dict[str, Any]:
    err_obj: dict[str, Any] = {"code": code, "message": message}
    if extra:
        err_obj.update(extra)
    return {"api_version": 1, "ok": False, "error": err_obj}


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


class HeadlessAgentSession:
    """In-memory headless workbench implementing the same connect/invoke_tool interface as LoopbackAgentClient."""

    is_headless = True

    def __init__(self, workspace_dir: str | Path) -> None:
        root = Path(workspace_dir).expanduser().resolve()
        root.mkdir(parents=True, exist_ok=True)
        if not root.is_dir():
            raise ValueError(f"Workspace path is not a directory: {root}")
        self.workspace_root: Path = root
        self.profile: dict[str, Any] = get_profile()

        self._project_id: str = f"headless_{uuid.uuid4().hex[:8]}"
        self._title: str = "未命名八音盒作品"
        self._mode: str = "manual"
        self._source: dict[str, Any] | None = None
        self._source_resolved_path: Path | None = None
        self._variants: dict[str, dict[str, Any]] = {}
        self._arrangement_groups: list[dict[str, Any]] = []
        self._active_group_id: str | None = None
        self._active_slot: str = "custom_draft"
        self._active_track_id: str = MELODY_TRACK_ID
        self._score: dict[str, Any] = new_blank_score(self._title, measure_count=4)
        self._past: list[dict[str, Any]] = []
        self._future: list[dict[str, Any]] = []
        self._generation: int = 1
        self._phrase_candidates: list[dict[str, Any]] = []
        self._request_receipts: dict[str, dict[str, Any]] = {}

    @property
    def revision_token(self) -> str:
        return f"headless:{self._active_slot}:{self._generation}"

    def _bump_revision(self) -> str:
        self._generation += 1
        return self.revision_token

    def _push_history(self, prev_score: dict[str, Any]) -> None:
        self._past.append(copy.deepcopy(prev_score))
        if len(self._past) > MAX_HISTORY_ENTRIES:
            self._past.pop(0)
        self._future.clear()

    def _resolve_workspace_path(self, raw_path: str, *, for_write: bool = False) -> Path:
        if not isinstance(raw_path, str) or not raw_path.strip():
            raise ValueError("路径不能为空。")
        raw = Path(raw_path.strip())
        candidate = raw if raw.is_absolute() else (self.workspace_root / raw)

        # Reject symlinks anywhere along existing path components before resolve
        check = self.workspace_root
        try:
            rel_parts = candidate.relative_to(self.workspace_root).parts if candidate.is_absolute() else raw.parts
        except ValueError:
            rel_parts = None

        if rel_parts is not None:
            for part in rel_parts:
                if part in ("", "."):
                    continue
                if part == "..":
                    raise PermissionError("禁止使用 '..' 越界访问工作区外路径。")
                check = check / part
                if check.exists() and check.is_symlink():
                    raise PermissionError(f"禁止通过符号链接访问路径: {raw_path}")

        resolved = candidate.resolve(strict=False)
        if resolved != self.workspace_root and self.workspace_root not in resolved.parents:
            raise PermissionError(f"路径 '{raw_path}' 超出工作区沙箱 '{self.workspace_root}'。")
        if resolved == self.workspace_root:
            raise ValueError("目标路径必须是文件，不能是工作区根目录。")

        if for_write:
            if candidate.exists() and candidate.is_symlink():
                raise PermissionError(f"禁止写入符号链接目标: {raw_path}")
            if self._source_resolved_path is not None and resolved.exists():
                is_same = False
                try:
                    is_same = os.path.samefile(resolved, self._source_resolved_path)
                except OSError:
                    is_same = False
                if is_same:
                    raise PermissionError("禁止覆写已导入的原始乐谱文件。")
        return resolved

    def _build_project_v1(self) -> dict[str, Any]:
        self._sync_active_slot_to_storage()
        variants_copy = copy.deepcopy(self._variants)
        if self._active_slot in ("sparse", "flowing"):
            variants_copy[self._active_slot] = copy.deepcopy(self._score)
        proj: dict[str, Any] = {
            "schema_version": 1,
            "project_id": self._project_id,
            "title": self._title,
            "updated_at": _now_iso(),
            "mode": self._mode,
            "source": copy.deepcopy(self._source),
            "variants": variants_copy,
            "active_revision": {
                "score": copy.deepcopy(self._score),
                "arrange_selection": None,
            },
            "preview_settings": {
                "timbre": "music_box",
                "volume": 0.75,
                "loopEnabled": False,
                "loopStartQ": 0.0,
                "loopEndQ": 4.0,
            },
            "active_group_id": self._active_group_id,
            "active_variant_key": self._active_slot if self._active_slot in ("sparse", "flowing", "custom_draft") else "custom_draft",
        }
        if self._arrangement_groups:
            proj["arrangement_groups"] = copy.deepcopy(self._arrangement_groups)
        if self._active_slot == "custom_draft":
            proj["custom_draft"] = copy.deepcopy(self._score)
        if self._phrase_candidates:
            proj["phrase_comparisons"] = [
                {
                    "id": c["id"],
                    "name": c["name"],
                    "slotKey": self._active_slot,
                    "fromMeasure": c["request"]["from_measure"],
                    "toMeasure": c["request"]["to_measure"],
                    "before": copy.deepcopy(c["before"]),
                    "after": copy.deepcopy(c["after"]),
                    "summary": c["summary"],
                }
                for c in self._phrase_candidates
            ]
        return validate_and_sanitize_project(proj)

    def _sync_active_slot_to_storage(self) -> None:
        if self._active_slot in ("sparse", "flowing") and self._active_group_id:
            for grp in self._arrangement_groups:
                if grp["group_id"] == self._active_group_id:
                    grp.setdefault("edited_variants", {})[self._active_slot] = copy.deepcopy(self._score)
                    grp["active_variant"] = self._active_slot
                    break
        if self._active_slot in ("sparse", "flowing", "custom_draft"):
            self._variants[self._active_slot] = copy.deepcopy(self._score)

    async def connect(self, pair_code: str) -> dict[str, Any]:
        del pair_code
        return _ok(
            {
                "connected": True,
                "mode": "headless",
                "workspace": str(self.workspace_root),
                "revision": self.revision_token,
            }
        )

    async def invoke_tool(self, kind: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        args = dict(payload or {})
        try:
            if kind == "get_context":
                return self._handle_get_context()
            if kind == "get_overview":
                return self._handle_get_overview(args)
            if kind == "inspect_score":
                return self._handle_inspect_score(args)
            if kind == "apply_batch":
                return self._handle_apply_batch(args)
            if kind == "validate":
                return self._handle_validate(args)
            if kind == "arrange_preview":
                return self._handle_arrange_preview(args)
            if kind == "request_status":
                return self._handle_request_status(args)
            if kind == "workspace":
                return self._handle_workspace(args)
            return _err("UNKNOWN_TOOL", f"Headless 模式不支持工具 '{kind}'。")
        except ServiceError as exc:
            return _err(exc.code.upper(), exc.message, {"issues": exc.issues})
        except ProjectFormatError as exc:
            return _err("INVALID_PROJECT_FILE", str(exc))
        except PermissionError as exc:
            return _err("WORKSPACE_PATH_FORBIDDEN", str(exc))
        except FileNotFoundError as exc:
            return _err("FILE_NOT_FOUND", str(exc))
        except ValueError as exc:
            return _err("INVALID_OPERATION", str(exc))

    def _get_target_score(self, target: str) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
        if target == "source":
            if self._source is None:
                return None, _err("NO_SOURCE_SCORE", "当前无头工程尚未导入参考原谱。")
            return self._source["score"], None
        return self._score, None

    def _handle_get_context(self) -> dict[str, Any]:
        tracks_meta = get_normalized_tracks_for_score(self._score)
        live_hints = collect_live_mechanism_hints(self._score, self.profile)
        measures = self._score.get("measures", [])
        return _ok(
            {
                "mode": "headless",
                "connected": True,
                "revision": self.revision_token,
                "project_id": self._project_id,
                "title": self._title,
                "slot_key": self._active_slot,
                "editable": True,
                "paused": False,
                "allow_source_read": True,
                "has_source_score": self._source is not None,
                "source_filename": self._source["filename"] if self._source else None,
                "measure_count": len(measures),
                "total_q": self._score.get("total_q", "0"),
                "event_count": len(self._score.get("events", [])),
                "tempos": self._score.get("tempos", []),
                "tracks": tracks_meta["tracks"],
                "active_track_id": self._active_track_id,
                "profile": self.profile,
                "live_hints": live_hints[:MAX_LIVE_HINTS],
                "live_hints_total": len(live_hints),
                "live_hints_truncated": len(live_hints) > MAX_LIVE_HINTS,
                "undo_depth": len(self._past),
                "redo_depth": len(self._future),
                "phrase_candidates": [
                    {
                        "id": c["id"],
                        "name": c["name"],
                        "summary": c["summary"],
                        "from_measure": c["request"]["from_measure"],
                        "to_measure": c["request"]["to_measure"],
                    }
                    for c in self._phrase_candidates
                ],
                "capabilities": {
                    "headless": True,
                    "dry_run": True,
                    "max_batch_ops": MAX_AGENT_BATCH_OPS,
                    "max_inspect_span": MAX_INSPECT_SPAN,
                    "operations": [
                        "add_note",
                        "update_note",
                        "delete_note",
                        "assign_track",
                        "append_measures",
                        "clear_range",
                        "copy_range",
                        "transpose_range",
                        "set_velocity_curve",
                        "set_tempo",
                        "create_track",
                        "propose_phrase",
                    ],
                },
            }
        )

    def _handle_get_overview(self, args: dict[str, Any]) -> dict[str, Any]:
        target = str(args.get("target", "working"))
        score, err = self._get_target_score(target)
        if err:
            return err
        assert score is not None
        res = analyze_wire_score(
            score,
            include_overview=True,
            include_musicality=False,
            from_measure=args.get("from_measure"),
            to_measure=args.get("to_measure"),
            include_harmony=bool(args.get("include_harmony", True)),
        )
        overview = dict(res["overview"])
        overview["target"] = target
        overview["revision"] = self.revision_token
        return _ok(overview)

    def _handle_inspect_score(self, args: dict[str, Any]) -> dict[str, Any]:
        target = str(args.get("target", "working"))
        score, err = self._get_target_score(target)
        if err:
            return err
        assert score is not None
        from_m = int(args["from_measure"])
        to_m = int(args["to_measure"])
        measures = score.get("measures", [])
        if from_m < 1 or to_m < from_m or to_m > len(measures):
            return _err("OUT_OF_SCORE_BOUNDS", f"小节范围 [{from_m}, {to_m}] 超出 1..{len(measures)}。")
        if to_m - from_m + 1 > MAX_INSPECT_SPAN:
            return _err("INVALID_OPERATION", f"单次最多查询 {MAX_INSPECT_SPAN} 小节。")

        start_q = parse_fraction_value(measures[from_m - 1]["start_q"])
        end_q = parse_fraction_value(measures[to_m - 1]["end_q"])
        track_filter = args.get("track_id")
        include_refs = bool(args.get("include_source_refs", False))
        include_occ = bool(args.get("include_occupancy", False))
        offset = 0
        if args.get("cursor") is not None:
            try:
                offset = max(0, int(str(args["cursor"])))
            except ValueError:
                return _err("INVALID_OPERATION", "cursor 无效。")

        tracks_meta = get_normalized_tracks_for_score(score)
        matched: list[dict[str, Any]] = []
        for ev in score.get("events", []):
            onset = parse_fraction_value(ev["onset_q"])
            if onset < start_q or onset >= end_q:
                continue
            ev_track = resolve_note_track_id_from_normalized(tracks_meta, ev)
            if track_filter and ev_track != track_filter:
                continue
            bar = next(
                (m for m in measures[from_m - 1 : to_m] if parse_fraction_value(m["start_q"]) <= onset < parse_fraction_value(m["end_q"])),
                measures[from_m - 1],
            )
            rel_q = onset - parse_fraction_value(bar["start_q"])
            beat_type = int(bar.get("beat_type", 4))
            beat_in_measure = F(1) + rel_q * F(beat_type, 4)
            note_item: dict[str, Any] = {
                "id": ev["id"],
                "midi": int(ev["midi"]),
                "pitch": pitch_name(int(ev["midi"])),
                "onset_q": ev["onset_q"],
                "duration_q": ev["duration_q"],
                "velocity": ev.get("velocity"),
                "measure": int(bar["measure_index"]) + 1,
                "measure_offset_q": format_fraction(rel_q),
                "beat_in_measure": format_fraction(beat_in_measure),
                "on_strong_beat": rel_q == 0,
                "track_id": ev_track,
                "role": ev.get("role", "melody"),
                "voice": ev.get("voice", "1"),
            }
            if include_refs and ev.get("source_refs"):
                note_item["source_ref"] = ev["source_refs"][0]
            matched.append(note_item)

        page = matched[offset : offset + MAX_INSPECT_PAGE_NOTES]
        next_cursor = str(offset + MAX_INSPECT_PAGE_NOTES) if offset + MAX_INSPECT_PAGE_NOTES < len(matched) else None
        out: dict[str, Any] = {
            "target": target,
            "revision": self.revision_token,
            "from_measure": from_m,
            "to_measure": to_m,
            "total_notes_in_range": len(matched),
            "notes": page,
            "next_cursor": next_cursor,
        }
        if include_occ:
            ir = score_from_wire(score)
            out["occupancy"] = build_pitch_occupancy(ir, from_measure=from_m, to_measure=to_m)
        return _ok(out)

    def _handle_apply_batch(self, args: dict[str, Any]) -> dict[str, Any]:
        request_id = str(args.get("request_id", "")).strip()
        expected_rev = str(args.get("expected_revision", "")).strip()
        operations = args.get("operations", [])
        dry_run = bool(args.get("dry_run", False))

        if not dry_run and request_id in self._request_receipts:
            return copy.deepcopy(self._request_receipts[request_id])

        if expected_rev != self.revision_token:
            return _err(
                "REVISION_CONFLICT",
                f"期望 revision '{expected_rev}' 已过期，当前为 '{self.revision_token}'。",
                {"current_revision": self.revision_token},
            )

        if not isinstance(operations, list):
            return _err("INVALID_OPERATION", "operations 必须是数组。")

        # Special handling for propose_phrase
        has_phrase = any(isinstance(op, dict) and op.get("op") == "propose_phrase" for op in operations)
        if has_phrase:
            if len(operations) != 1:
                return _err("INVALID_OPERATION", "propose_phrase 必须作为单条操作独立提交。")
            op = dict(operations[0])
            op.pop("op", None)
            candidate = build_phrase_candidate(self._score, self.profile, self.revision_token, op)
            cand_id = f"phr_cand_{len(self._phrase_candidates) + 1}"
            candidate["id"] = cand_id
            if not dry_run:
                self._phrase_candidates.append(candidate)
            receipt = _ok(
                {
                    "status": "proposed",
                    "dry_run": dry_run,
                    "revision": self.revision_token,
                    "candidate_id": cand_id,
                    "name": candidate["name"],
                    "summary": candidate["summary"],
                    "change_count": len(candidate["changes"]),
                    "changed_ids": candidate["changedIds"],
                }
            )
            if not dry_run and request_id:
                self._request_receipts[request_id] = copy.deepcopy(receipt)
            return receipt

        if dry_run:
            preview = preview_agent_operations_dry_run(
                self._score, operations, self.profile, self._active_track_id, max_hints=MAX_LIVE_HINTS
            )
            if not preview["ok"]:
                return _err(preview["code"], preview["message"], {"op_index": preview.get("op_index")})
            return _ok({**preview, "revision": self.revision_token})

        res = apply_agent_operations(self._score, operations, self.profile, self._active_track_id)
        if not res["ok"]:
            return _err(res["code"], res["message"], {"op_index": res.get("op_index")})

        if res["status"] == "applied":
            self._push_history(self._score)
            self._score = res["nextScore"]
            self._sync_active_slot_to_storage()
            self._bump_revision()

        live_hints = collect_live_mechanism_hints(self._score, self.profile)
        receipt = _ok(
            {
                "status": res["status"],
                "code": res["code"],
                "revision": self.revision_token,
                "created_note_ids": res["createdNoteIds"],
                "stats": res["stats"],
                "live_hints": live_hints[:MAX_LIVE_HINTS],
                "live_hints_total": len(live_hints),
                "live_hints_truncated": len(live_hints) > MAX_LIVE_HINTS,
            }
        )
        if request_id:
            self._request_receipts[request_id] = copy.deepcopy(receipt)
        return receipt

    def _handle_validate(self, args: dict[str, Any]) -> dict[str, Any]:
        expected_rev = str(args.get("expected_revision", "")).strip()
        if expected_rev and expected_rev != self.revision_token:
            return _err(
                "REVISION_CONFLICT",
                f"期望 revision '{expected_rev}' 已过期，当前为 '{self.revision_token}'。",
                {"current_revision": self.revision_token},
            )
        include_musicality = bool(args.get("include_musicality", True))
        report = validate_wire_revision(
            self.revision_token, self._score, include_musicality=include_musicality
        )
        return _ok({**report, "revision": self.revision_token})

    def _handle_arrange_preview(self, args: dict[str, Any]) -> dict[str, Any]:
        mode = str(args.get("mode", "status"))
        if mode == "status":
            active_grp = next((g for g in self._arrangement_groups if g["group_id"] == self._active_group_id), None)
            return _ok(
                {
                    "mode": "status",
                    "has_source_score": self._source is not None,
                    "active_group_id": self._active_group_id,
                    "active_slot": self._active_slot,
                    "analysis": active_grp["analysis"] if active_grp else {},
                    "changes": active_grp["changes"] if active_grp else {},
                    "groups_count": len(self._arrangement_groups),
                }
            )
        if self._source is None:
            return _err("NO_SOURCE_SCORE", "请先使用 musicbox_workspace(action='import_file') 导入钢琴原谱。")
        if mode == "suggest_roles":
            roles = analyze_wire_voices(self._source["score"], args.get("options"))
            return _ok({"mode": "suggest_roles", **roles})
        if mode == "preview":
            opts = args.get("options") or {}
            res = arrange_wire_score(self._source["score"], opts)
            commit = bool(args.get("commit_as_group", False))
            group_id: str | None = None
            if commit and res.get("status") == "ok" and res.get("variants"):
                group_id = f"grp_{len(self._arrangement_groups) + 1}"
                variants = res["variants"]
                self._arrangement_groups.append(
                    {
                        "group_id": group_id,
                        "label": f"AI 编曲方案 {len(self._arrangement_groups) + 1}",
                        "created_at": _now_iso(),
                        "options": copy.deepcopy(opts),
                        "selected": res.get("candidates", [None])[0] if res.get("candidates") else None,
                        "analysis": res.get("analysis", {}),
                        "changes": res.get("changes", {}),
                        "snapshots": copy.deepcopy(variants),
                        "edited_variants": copy.deepcopy(variants),
                        "active_variant": "flowing" if "flowing" in variants else "sparse",
                    }
                )
                self._mode = "arranged"
                self._active_group_id = group_id
                for k, v in variants.items():
                    self._variants[k] = copy.deepcopy(v)
            summary_variants = {
                k: {
                    "measure_count": v.get("measure_count"),
                    "event_count": v.get("event_count"),
                    "total_q": v.get("total_q"),
                }
                for k, v in (res.get("variants") or {}).items()
            }
            return _ok(
                {
                    "mode": "preview",
                    "status": res["status"],
                    "committed_group_id": group_id,
                    "analysis": res["analysis"],
                    "changes": res["changes"],
                    "candidates_count": len(res.get("candidates", [])),
                    "variants_summary": summary_variants,
                }
            )
        return _err("INVALID_OPERATION", f"不支持的 arrange_preview mode: '{mode}'。")

    def _handle_request_status(self, args: dict[str, Any]) -> dict[str, Any]:
        req_id = str(args.get("request_id", "")).strip()
        if req_id in self._request_receipts:
            return copy.deepcopy(self._request_receipts[req_id])
        return _err("UNKNOWN_REQUEST", f"未找到 request_id '{req_id}' 的执行记录。")

    def _handle_workspace(self, args: dict[str, Any]) -> dict[str, Any]:
        action = str(args.get("action", "")).strip()

        if action == "new_score":
            title = str(args.get("title") or "未命名八音盒作品").strip()
            self._project_id = f"headless_{uuid.uuid4().hex[:8]}"
            self._title = title
            self._mode = "manual"
            self._source = None
            self._source_resolved_path = None
            self._variants = {}
            self._arrangement_groups = []
            self._active_group_id = None
            self._active_slot = "custom_draft"
            self._score = new_blank_score(
                title,
                measure_count=int(args.get("measure_count", 4)),
                beats=int(args.get("beats", 4)),
                beat_type=int(args.get("beat_type", 4)),
                bpm=str(args.get("bpm", "120")),
            )
            self._past.clear()
            self._future.clear()
            self._phrase_candidates.clear()
            self._bump_revision()
            return _ok(
                {
                    "action": "new_score",
                    "title": self._title,
                    "revision": self.revision_token,
                    "measure_count": self._score["measure_count"],
                    "total_q": self._score["total_q"],
                }
            )

        if action == "import_file":
            rel_path = str(args.get("path", ""))
            resolved = self._resolve_workspace_path(rel_path, for_write=False)
            if not resolved.is_file():
                raise FileNotFoundError(f"文件不存在: {rel_path}")
            imported = import_uploaded_score(
                resolved.name,
                resolved.read_bytes(),
                initial_bpm=args.get("initial_bpm"),
            )
            score_wire = imported["score"]
            ext = resolved.suffix.lower()
            kind = "midi" if ext in (".mid", ".midi") else "musicxml"
            self._project_id = f"headless_{uuid.uuid4().hex[:8]}"
            self._title = resolved.stem
            self._mode = "draft_import"
            self._source = {"filename": resolved.name, "kind": kind, "score": copy.deepcopy(score_wire)}
            self._source_resolved_path = resolved
            self._arrangement_groups = []
            self._active_group_id = None
            self._active_slot = "custom_draft"
            self._score = copy.deepcopy(score_wire)
            self._variants = {"custom_draft": copy.deepcopy(score_wire)}
            self._past.clear()
            self._future.clear()
            self._phrase_candidates.clear()
            self._bump_revision()
            return _ok(
                {
                    "action": "import_file",
                    "filename": resolved.name,
                    "kind": kind,
                    "revision": self.revision_token,
                    "measure_count": score_wire["measure_count"],
                    "event_count": score_wire["event_count"],
                    "total_q": score_wire["total_q"],
                }
            )

        if action == "open_project":
            rel_path = str(args.get("path", ""))
            resolved = self._resolve_workspace_path(rel_path, for_write=False)
            if not resolved.is_file():
                raise FileNotFoundError(f"工程文件不存在: {rel_path}")
            proj = load_project_file(resolved)
            self._project_id = proj["project_id"]
            self._title = proj["title"]
            self._mode = proj["mode"]
            self._source = proj.get("source")
            self._source_resolved_path = None
            self._variants = dict(proj.get("variants") or {})
            self._arrangement_groups = list(proj.get("arrangement_groups") or [])
            self._active_group_id = proj.get("active_group_id")
            self._active_slot = proj.get("active_variant_key") or "custom_draft"
            self._score = copy.deepcopy(proj["active_revision"]["score"])
            self._past.clear()
            self._future.clear()
            self._phrase_candidates.clear()
            self._bump_revision()
            return _ok(
                {
                    "action": "open_project",
                    "project_id": self._project_id,
                    "title": self._title,
                    "mode": self._mode,
                    "revision": self.revision_token,
                    "measure_count": self._score["measure_count"],
                    "event_count": self._score["event_count"],
                }
            )

        if action == "save_project":
            rel_path = str(args.get("path", ""))
            resolved = self._resolve_workspace_path(rel_path, for_write=True)
            proj = self._build_project_v1()
            byte_size = save_project_file(resolved, proj)
            return _ok(
                {
                    "action": "save_project",
                    "path": str(resolved.relative_to(self.workspace_root)).replace("\\", "/"),
                    "bytes": byte_size,
                    "revision": self.revision_token,
                }
            )

        if action == "export_file":
            rel_path = str(args.get("path", ""))
            resolved = self._resolve_workspace_path(rel_path, for_write=True)
            fmt = str(args.get("format") or "").strip().lower()
            if not fmt:
                ext = resolved.suffix.lower()
                fmt = "midi" if ext in (".mid", ".midi") else "musicxml"
            layout = args.get("layout")
            track_layout = build_track_export_layout(self._score) if layout == "arrangement" else None
            file_bytes, media_type, report = export_wire_revision(
                self.revision_token,
                self._score,
                fmt,
                layout=layout,
                track_layout=track_layout,
            )
            resolved.parent.mkdir(parents=True, exist_ok=True)
            resolved.write_bytes(file_bytes)
            return _ok(
                {
                    "action": "export_file",
                    "path": str(resolved.relative_to(self.workspace_root)).replace("\\", "/"),
                    "format": fmt,
                    "layout": layout,
                    "media_type": media_type,
                    "bytes": len(file_bytes),
                    "readback_passed": bool(report.get("passed")),
                    "revision": self.revision_token,
                }
            )

        if action == "render_wav":
            rel_path = str(args.get("path", ""))
            resolved = self._resolve_workspace_path(rel_path, for_write=True)
            wav_bytes, meta = render_score_to_wav_bytes(
                self._score,
                sample_rate=int(args.get("sample_rate") or DEFAULT_SAMPLE_RATE),
                from_measure=args.get("from_measure"),
                to_measure=args.get("to_measure"),
            )
            resolved.parent.mkdir(parents=True, exist_ok=True)
            resolved.write_bytes(wav_bytes)
            return _ok(
                {
                    "action": "render_wav",
                    "path": str(resolved.relative_to(self.workspace_root)).replace("\\", "/"),
                    "revision": self.revision_token,
                    **meta,
                }
            )

        if action == "undo":
            if not self._past:
                return _err("NOTHING_TO_UNDO", "撤销栈为空。")
            self._future.append(copy.deepcopy(self._score))
            self._score = self._past.pop()
            self._sync_active_slot_to_storage()
            self._bump_revision()
            return _ok(
                {
                    "action": "undo",
                    "revision": self.revision_token,
                    "undo_depth": len(self._past),
                    "redo_depth": len(self._future),
                }
            )

        if action == "redo":
            if not self._future:
                return _err("NOTHING_TO_REDO", "重做栈为空。")
            self._past.append(copy.deepcopy(self._score))
            self._score = self._future.pop()
            self._sync_active_slot_to_storage()
            self._bump_revision()
            return _ok(
                {
                    "action": "redo",
                    "revision": self.revision_token,
                    "undo_depth": len(self._past),
                    "redo_depth": len(self._future),
                }
            )

        if action == "list_variants":
            items: list[dict[str, Any]] = []
            for key, sc in self._variants.items():
                items.append(
                    {
                        "slot": key,
                        "active": key == self._active_slot,
                        "measure_count": sc.get("measure_count"),
                        "event_count": sc.get("event_count"),
                    }
                )
            return _ok(
                {
                    "action": "list_variants",
                    "active_slot": self._active_slot,
                    "active_group_id": self._active_group_id,
                    "variants": items,
                    "groups": [
                        {
                            "group_id": g["group_id"],
                            "label": g["label"],
                            "active_variant": g.get("active_variant"),
                            "available_variants": sorted(g.get("edited_variants", {}).keys()),
                        }
                        for g in self._arrangement_groups
                    ],
                }
            )

        if action == "switch_variant":
            slot = str(args.get("variant") or "").strip()
            group_id = args.get("group_id")
            target_score: dict[str, Any] | None = None
            if group_id:
                grp = next((g for g in self._arrangement_groups if g["group_id"] == group_id), None)
                if grp is None:
                    return _err("UNKNOWN_GROUP", f"方案组 '{group_id}' 不存在。")
                target_score = (grp.get("edited_variants") or {}).get(slot) or (grp.get("snapshots") or {}).get(slot)
                if target_score is None:
                    return _err("UNKNOWN_VARIANT", f"方案组 '{group_id}' 不包含变体 '{slot}'。")
                self._sync_active_slot_to_storage()
                self._active_group_id = group_id
                self._active_slot = slot
            else:
                target_score = self._variants.get(slot)
                if target_score is None:
                    return _err("UNKNOWN_VARIANT", f"变体槽位 '{slot}' 不存在。")
                self._sync_active_slot_to_storage()
                self._active_slot = slot
            self._score = copy.deepcopy(target_score)
            self._past.clear()
            self._future.clear()
            self._bump_revision()
            return _ok(
                {
                    "action": "switch_variant",
                    "active_slot": self._active_slot,
                    "active_group_id": self._active_group_id,
                    "revision": self.revision_token,
                    "event_count": self._score["event_count"],
                }
            )

        if action == "adopt_phrase":
            cand_id = str(args.get("candidate_id") or "").strip()
            cand = next((c for c in self._phrase_candidates if c["id"] == cand_id), None)
            if cand is None:
                return _err("UNKNOWN_CANDIDATE", f"乐句候选 '{cand_id}' 不存在。")
            self._push_history(self._score)
            self._score = copy.deepcopy(cand["after"])
            self._sync_active_slot_to_storage()
            self._phrase_candidates = [c for c in self._phrase_candidates if c["id"] != cand_id]
            self._bump_revision()
            return _ok(
                {
                    "action": "adopt_phrase",
                    "candidate_id": cand_id,
                    "name": cand["name"],
                    "revision": self.revision_token,
                    "event_count": self._score["event_count"],
                }
            )

        return _err("INVALID_OPERATION", f"不支持的 workspace action: '{action}'。")
