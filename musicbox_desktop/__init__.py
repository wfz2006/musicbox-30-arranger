"""Desktop shell package for the local 30-note music box workbench."""
from __future__ import annotations

APP_NAME = "MusicBoxWorkbench"
DISPLAY_TITLE = "三十音八音盒工作台"
APP_VERSION = "0.1.0-preview.2"
DESKTOP_HOST = "127.0.0.1"
DESKTOP_PORT = 41745
WEBVIEW2_MIN_VERSION = "86.0.622.0"
WEBVIEW2_DOWNLOAD_URL = "https://developer.microsoft.com/en-us/microsoft-edge/webview2/"

__all__ = [
    "APP_NAME",
    "APP_VERSION",
    "DESKTOP_HOST",
    "DESKTOP_PORT",
    "DISPLAY_TITLE",
    "WEBVIEW2_DOWNLOAD_URL",
    "WEBVIEW2_MIN_VERSION",
]
