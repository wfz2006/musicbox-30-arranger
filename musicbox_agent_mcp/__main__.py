"""CLI entrypoint for the Thirty-Note Music Box Workbench stdio MCP adapter."""
from __future__ import annotations

import argparse
import os
from pathlib import Path
import sys

if __package__ in (None, ""):
    _repo_root = str(Path(__file__).resolve().parents[1])
    if _repo_root not in sys.path:
        sys.path.insert(0, _repo_root)
    __package__ = "musicbox_agent_mcp"

from . import configure_stderr_logging
from .client import DEFAULT_WORKBENCH_URL, LoopbackAgentClient, resolve_workbench_url
from .server import build_mcp_server


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="python -m musicbox_agent_mcp",
        description="Thirty-Note Music Box Workbench local loopback MCP stdio adapter.",
    )
    parser.add_argument(
        "--workbench-url",
        default=None,
        help=(
            f"Loopback workbench base URL (default: $MUSICBOX_WORKBENCH_URL or {DEFAULT_WORKBENCH_URL}). "
            "Use http://127.0.0.1:41735 for start-musicbox.ps1 or http://127.0.0.1:41745 for MusicBoxWorkbench.exe."
        ),
    )
    parser.add_argument(
        "--remember-session",
        metavar="PROFILE",
        help="Windows only: reuse the workbench authorization within this Windows sign-in and adapter profile.",
    )
    parser.add_argument(
        "--headless",
        action="store_true",
        help="Run in standalone headless mode without a browser or desktop GUI window (requires --workspace).",
    )
    parser.add_argument(
        "--workspace",
        default=None,
        help="Sandboxed workspace directory for --headless mode (or set $MUSICBOX_WORKSPACE).",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    configure_stderr_logging()
    args = parse_args(argv)
    if args.headless:
        if args.remember_session:
            print("[musicbox-agent-mcp] --remember-session cannot be combined with --headless.", file=sys.stderr)
            return 2
        workspace_raw = args.workspace or os.environ.get("MUSICBOX_WORKSPACE")
        if not workspace_raw or not str(workspace_raw).strip():
            print("[musicbox-agent-mcp] --headless requires --workspace <dir> (or $MUSICBOX_WORKSPACE).", file=sys.stderr)
            return 2
        try:
            from .headless import HeadlessAgentSession

            session = HeadlessAgentSession(workspace_raw)
        except Exception as exc:
            print(f"[musicbox-agent-mcp] Failed to initialize headless workspace: {exc}", file=sys.stderr)
            return 2
        mcp = build_mcp_server(session, headless=True)
        mcp.run(transport="stdio")
        return 0

    try:
        base_url = resolve_workbench_url(args.workbench_url)
    except ValueError as exc:
        print(f"[musicbox-agent-mcp] Invalid --workbench-url / MUSICBOX_WORKBENCH_URL: {exc}", file=sys.stderr)
        return 2
    try:
        client = LoopbackAgentClient(base_url, remember_session=args.remember_session)
    except ValueError as exc:
        print(f"[musicbox-agent-mcp] {exc}", file=sys.stderr)
        return 2

    mcp = build_mcp_server(client, headless=False)
    mcp.run(transport="stdio")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
