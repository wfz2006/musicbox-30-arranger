"""Frozen console entrypoint for MusicBoxAgent.exe (local loopback MCP stdio adapter)."""
from __future__ import annotations

from musicbox_agent_mcp.__main__ import main

if __name__ == "__main__":
    raise SystemExit(main())
