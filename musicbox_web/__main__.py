"""CLI entry point for launching the local 30-note music box workbench server."""
from __future__ import annotations

import argparse
import socket
import sys

import uvicorn

from musicbox_web.app import create_app

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 41735


def _ensure_port_available(host: str, port: int) -> None:
    """Fail immediately with a clear diagnostic if host:port is already occupied."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        sock.bind((host, port))
    except OSError as exc:
        raise RuntimeError(
            f"Port {port} on {host} is already in use ({exc}). "
            "Stop the existing server or inspect processes holding this port before launching musicbox_web."
        ) from exc
    finally:
        sock.close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run local 30-note music box workbench server.")
    parser.add_argument("--host", default=DEFAULT_HOST, help=f"Bind host (default: {DEFAULT_HOST})")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help=f"Bind port (default: {DEFAULT_PORT})")
    args = parser.parse_args(argv)

    try:
        _ensure_port_available(args.host, args.port)
    except RuntimeError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2

    print(f"Starting Music Box Workbench at http://{args.host}:{args.port}/", flush=True)
    app = create_app()
    uvicorn.run(app, host=args.host, port=args.port, log_level="info")
    return 0


if __name__ == "__main__":
    sys.exit(main())
