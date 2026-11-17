"""Standalone local MCP stdio adapter for the Thirty-Note Music Box Workbench (W8C)."""
from __future__ import annotations

import logging
import sys

from .client import (
    DEFAULT_WORKBENCH_URL,
    LoopbackAgentClient,
    validate_loopback_workbench_url,
)
from .server import build_mcp_server

__all__ = [
    "DEFAULT_WORKBENCH_URL",
    "LoopbackAgentClient",
    "build_mcp_server",
    "configure_stderr_logging",
    "validate_loopback_workbench_url",
]


def configure_stderr_logging(level: int = logging.WARNING) -> None:
    """Route all Python logging strictly to stderr so stdout remains pure MCP stdio."""
    stderr_handler = logging.StreamHandler(sys.stderr)
    stderr_handler.setFormatter(logging.Formatter("[musicbox-agent-mcp] %(levelname)s %(name)s: %(message)s"))
    root = logging.getLogger()
    root.handlers.clear()
    root.addHandler(stderr_handler)
    root.setLevel(level)
    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("httpcore").setLevel(logging.WARNING)
