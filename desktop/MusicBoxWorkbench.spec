# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller spec for MusicBoxWorkbench (--onedir --windowed)."""

from pathlib import Path
from PyInstaller.utils.hooks import collect_all, collect_data_files, collect_dynamic_libs

REPO_ROOT = Path(SPECPATH).resolve().parent
ENTRY_SCRIPT = REPO_ROOT / "musicbox_desktop" / "__main__.py"
AGENT_ENTRY_SCRIPT = REPO_ROOT / "musicbox_desktop" / "agent_cli.py"
WEB_DIST = REPO_ROOT / "web" / "dist"
TOOLS_DIR = REPO_ROOT / "tools"

if not (WEB_DIST / "index.html").is_file():
    raise FileNotFoundError(f"Missing built frontend: {WEB_DIST / 'index.html'}")
for tool_name in ("audit_musicxml.py", "inspect_notation_midi.py"):
    if not (TOOLS_DIR / tool_name).is_file():
        raise FileNotFoundError(f"Missing required backend helper: {TOOLS_DIR / tool_name}")

datas = [
    (str(WEB_DIST), "web/dist"),
    (str(TOOLS_DIR / "audit_musicxml.py"), "tools"),
    (str(TOOLS_DIR / "inspect_notation_midi.py"), "tools"),
]
binaries = []
hiddenimports = [
    "uvicorn.logging",
    "uvicorn.loops",
    "uvicorn.loops.auto",
    "uvicorn.loops.asyncio",
    "uvicorn.protocols",
    "uvicorn.protocols.http",
    "uvicorn.protocols.http.auto",
    "uvicorn.protocols.http.h11_impl",
    "uvicorn.protocols.websockets",
    "uvicorn.protocols.websockets.auto",
    "uvicorn.lifespan",
    "uvicorn.lifespan.on",
    "multipart",
    "python_multipart",
    "webview",
    "webview.platforms.winforms",
    "webview.platforms.edgechromium",
    "clr",
    "pythonnet",
    "clr_loader",
    "clr_loader.netfx",
    "bottle",
    "musicbox_core",
    "musicbox_core.agent_ops",
    "musicbox_core.analysis",
    "musicbox_core.audio_render",
    "musicbox_core.arrange",
    "musicbox_core.exporter",
    "musicbox_core.importer",
    "musicbox_core.midi_import",
    "musicbox_core.model",
    "musicbox_core.project_io",
    "musicbox_core.validation",
    "musicbox_web",
    "musicbox_web.agent_bridge",
    "musicbox_web.app",
    "musicbox_web.contracts",
    "musicbox_web.service",
    "musicbox_desktop",
    "musicbox_desktop.bridge",
    "musicbox_desktop.runtime",
    "mido",
    "mido.backends",
    "music21",
    "music21.chord",
    "music21.clef",
    "music21.converter",
    "music21.converter.subConverters",
    "music21.duration",
    "music21.key",
    "music21.meter",
    "music21.midi",
    "music21.midi.translate",
    "music21.musicxml",
    "music21.musicxml.m21ToXml",
    "music21.musicxml.xmlToM21",
    "music21.note",
    "music21.pitch",
    "music21.stream",
    "music21.tempo",
    "music21.tie",
]

datas += collect_data_files("webview", subdir="js")
datas += collect_data_files("webview", subdir="lib")
binaries += collect_dynamic_libs("webview")

for pkg_name in ("clr_loader", "pythonnet"):
    p_datas, p_bins, p_hidden = collect_all(pkg_name)
    datas += p_datas
    binaries += p_bins
    hiddenimports += p_hidden

datas += collect_data_files("certifi")
datas += collect_data_files("music21")

# Strip bulky unused sample corpus/test datasets from music21 while retaining core schemas & code,
# and strip non-desktop Android jar from pywebview/lib.
_SKIP_DATA_FRAGMENTS = (
    "music21/corpus/",
    "music21\\corpus\\",
    "music21/musicxml/lilypondTestSuite/",
    "music21\\musicxml\\lilypondTestSuite\\",
    "music21/musicxml/test",
    "music21\\musicxml\\test",
    "music21/capella/",
    "music21\\capella\\",
    "music21/figuredBass/demo.xml",
    "music21\\figuredBass\\demo.xml",
    "music21/humdrum/",
    "music21\\humdrum\\",
    "music21/noteworthy/",
    "music21\\noteworthy\\",
    "music21/romanText/",
    "music21\\romanText\\",
    "music21/stream/tripletOffsetBugtest.xml",
    "music21\\stream\\tripletOffsetBugtest.xml",
    "music21/omr/",
    "music21\\omr\\",
    "music21/audioSearch/",
    "music21\\audioSearch\\",
    "music21/braille/",
    "music21\\braille\\",
    "music21/languageExcerpts/",
    "music21\\languageExcerpts\\",
    "music21/mei/test/",
    "music21\\mei\\test\\",
    "music21/midi/testPrimitive/",
    "music21\\midi\\testPrimitive\\",
    "music21/musedata/testPrimitive/",
    "music21\\musedata\\testPrimitive\\",
    "pywebview-android.jar",
)

a = Analysis(
    [str(ENTRY_SCRIPT)],
    pathex=[str(REPO_ROOT), str(TOOLS_DIR)],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[
        "playwright",
        "pytest",
        "PyQt5",
        "PyQt6",
        "PySide2",
        "PySide6",
        "tkinter",
        "_tkinter",
        "matplotlib",
        "IPython",
    ],
    noarchive=False,
    optimize=0,
)

def _keep_toc_entry(entry: tuple) -> bool:
    dest_name = str(entry[0]).replace("/", "\\").lower()
    for frag in _SKIP_DATA_FRAGMENTS:
        if frag.replace("/", "\\").lower() in dest_name:
            return False
    return True

a.datas = [entry for entry in a.datas if _keep_toc_entry(entry)]
a.binaries = [entry for entry in a.binaries if _keep_toc_entry(entry)]

a_agent = Analysis(
    [str(AGENT_ENTRY_SCRIPT)],
    pathex=[str(REPO_ROOT)],
    binaries=[],
    datas=[],
    hiddenimports=[
        "musicbox_agent_mcp",
        "musicbox_agent_mcp.__main__",
        "musicbox_agent_mcp.client",
        "musicbox_agent_mcp.headless",
        "musicbox_agent_mcp.server",
        "musicbox_core",
        "musicbox_core.agent_ops",
        "musicbox_core.analysis",
        "musicbox_core.arrange",
        "musicbox_core.exporter",
        "musicbox_core.importer",
        "musicbox_core.midi_import",
        "musicbox_core.model",
        "musicbox_core.musicxml_writer",
        "musicbox_core.project_io",
        "musicbox_core.repeats",
        "musicbox_core.validation",
        "musicbox_core.voice_roles",
        "musicbox_web.contracts",
        "musicbox_web.import_diagnostics",
        "musicbox_web.service",
        "mido",
        "mido.backends",
        "mcp",
        "mcp.server",
        "mcp.types",
        "httpx",
        "httpcore",
        "h11",
        "anyio",
        "pydantic",
    ],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[
        "playwright",
        "pytest",
        "PyQt5",
        "PyQt6",
        "PySide2",
        "PySide6",
        "tkinter",
        "_tkinter",
        "matplotlib",
        "IPython",
        "webview",
        "pythonnet",
        "clr_loader",
        "fastapi",
        "uvicorn",
        "PIL",
    ],
    noarchive=False,
    optimize=0,
)
a_agent.datas = [entry for entry in a_agent.datas if _keep_toc_entry(entry)]
a_agent.binaries = [entry for entry in a_agent.binaries if _keep_toc_entry(entry)]

pyz = PYZ(a.pure)
pyz_agent = PYZ(a_agent.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="MusicBoxWorkbench",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)

exe_agent = EXE(
    pyz_agent,
    a_agent.scripts,
    [],
    exclude_binaries=True,
    name="MusicBoxAgent",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=True,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    exe_agent,
    a_agent.binaries,
    a_agent.datas,
    strip=False,
    upx=False,
    upx_exclude=[],
    name="MusicBoxWorkbench",
)
