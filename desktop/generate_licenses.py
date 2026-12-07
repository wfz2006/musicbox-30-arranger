"""Generate THIRD-PARTY-LICENSES.txt from actual bundled Python & Web dependencies."""
from __future__ import annotations

import argparse
from collections import deque
import importlib.metadata as meta
import json
from pathlib import Path
import re


PYTHON_ROOT_PACKAGES = (
    "fastapi",
    "uvicorn",
    "python-multipart",
    "pydantic",
    "mido",
    "music21",
    "pywebview",
    "pythonnet",
    "clr_loader",
    "bottle",
    "mcp",
    "httpx",
    "pywin32-ctypes",
)


def _norm_pkg(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name).lower()


def _parse_req(req_line: str, active_extras: frozenset[str] = frozenset()) -> tuple[str, frozenset[str]] | None:
    try:
        from packaging.requirements import Requirement

        req = Requirement(req_line)
        if req.marker is not None:
            if not active_extras:
                if not req.marker.evaluate({"extra": ""}):
                    return None
            else:
                if not any(req.marker.evaluate({"extra": ex}) for ex in ("", *active_extras)):
                    return None
        return req.name, frozenset(ex.lower() for ex in req.extras)
    except Exception:
        if ";" in req_line:
            base, marker = req_line.split(";", 1)
            if "extra ==" in marker and not any(
                re.search(rf"extra\s*==\s*['\"]{re.escape(ex)}['\"]", marker, re.IGNORECASE)
                for ex in active_extras
            ):
                return None
        else:
            base = req_line
        m = re.match(r"^\s*([A-Za-z0-9_.\-]+)(?:\[([^\]]+)\])?", base)
        if not m:
            return None
        extras = (
            frozenset(part.strip().lower() for part in m.group(2).split(",") if part.strip())
            if m.group(2)
            else frozenset()
        )
        return m.group(1), extras


def _collect_python_runtime_dists() -> list[meta.Distribution]:
    dist_map = {_norm_pkg(d.metadata["Name"]): d for d in meta.distributions() if d.metadata.get("Name")}
    seen_extras: dict[str, set[str]] = {}
    queue: deque[tuple[str, frozenset[str]]] = deque((_norm_pkg(p), frozenset()) for p in PYTHON_ROOT_PACKAGES)
    collected: dict[str, meta.Distribution] = {}
    while queue:
        key, extras = queue.popleft()
        if key not in dist_map:
            continue
        prev = seen_extras.get(key)
        if prev is not None and extras.issubset(prev):
            continue
        merged_extras = (prev or set()) | set(extras)
        seen_extras[key] = merged_extras
        dist = dist_map[key]
        collected[key] = dist
        for req in dist.requires or []:
            parsed = _parse_req(req, frozenset(merged_extras))
            if parsed:
                dep_name, dep_extras = parsed
                dep_norm = _norm_pkg(dep_name)
                if dep_norm in dist_map:
                    prev_dep = seen_extras.get(dep_norm)
                    if prev_dep is None or not dep_extras.issubset(prev_dep):
                        queue.append((dep_norm, dep_extras))
    return sorted(collected.values(), key=lambda d: (d.metadata["Name"] or "").lower())


def _extract_python_license(dist: meta.Distribution) -> str:
    spdx = (dist.metadata.get("License-Expression") or "").strip()
    lic = (dist.metadata.get("License") or "").strip()
    classifiers = [
        c.split("::")[-1].strip()
        for c in (dist.metadata.get_all("Classifier") or [])
        if c.startswith("License ::")
    ]
    files = []
    for f in dist.files or []:
        name_u = f.name.upper()
        if any(tok in name_u for tok in ("LICENSE", "COPYING", "NOTICE")):
            try:
                text = f.read_text(encoding="utf-8", errors="replace").strip()
                if text:
                    files.append((str(f), text))
            except Exception:
                pass
    header = spdx or (lic.splitlines()[0] if lic else "") or "; ".join(classifiers) or "See bundled metadata"
    parts = [f"License: {header}"]
    if files:
        for fname, text in files[:2]:
            parts.append(f"--- {fname} ---\n{text}")
    elif lic and len(lic.splitlines()) > 1:
        parts.append(lic)
    return "\n".join(parts)


def _collect_web_runtime_packages(web_dir: Path) -> list[tuple[str, str, str, str]]:
    pkg_json = json.loads((web_dir / "package.json").read_text(encoding="utf-8"))
    lock_json = json.loads((web_dir / "package-lock.json").read_text(encoding="utf-8"))
    packages_table: dict[str, dict] = lock_json.get("packages", {})

    queue = deque(sorted(pkg_json.get("dependencies", {}).keys()))
    visited: set[str] = set()
    rows: list[tuple[str, str, str, str]] = []

    while queue:
        pkg_name = queue.popleft()
        if pkg_name in visited:
            continue
        visited.add(pkg_name)
        mod_path = f"node_modules/{pkg_name}"
        meta_entry = packages_table.get(mod_path)
        pkg_dir = web_dir / "node_modules" / Path(pkg_name)
        local_meta = {}
        if (pkg_dir / "package.json").is_file():
            local_meta = json.loads((pkg_dir / "package.json").read_text(encoding="utf-8"))
        version = str(local_meta.get("version") or (meta_entry or {}).get("version") or "unknown")
        lic = local_meta.get("license") or (meta_entry or {}).get("license") or "See package"
        if isinstance(lic, dict):
            lic = str(lic.get("type") or lic)
        lic_texts: list[str] = []
        if pkg_dir.is_dir():
            for p in sorted(pkg_dir.iterdir()):
                if p.is_file() and any(tok in p.name.upper() for tok in ("LICENSE", "NOTICE", "COPYING")):
                    try:
                        lic_texts.append(f"--- {p.name} ---\n{p.read_text(encoding='utf-8', errors='replace').strip()}")
                    except Exception:
                        pass
        deps = local_meta.get("dependencies") or (meta_entry or {}).get("dependencies") or {}
        for dep_name in deps:
            if dep_name not in visited:
                queue.append(dep_name)
        rows.append((pkg_name, version, str(lic), "\n\n".join(lic_texts)))

    return sorted(rows, key=lambda r: r[0].lower())


def generate_notices(repo_root: Path, out_path: Path) -> None:
    py_dists = _collect_python_runtime_dists()
    web_pkgs = _collect_web_runtime_packages(repo_root / "web")

    lines: list[str] = [
        "MusicBoxWorkbench (三十音八音盒工作台) — Third-Party Software Notices",
        "====================================================================",
        "",
        "This desktop trial bundle packages Python backend dependencies, built",
        "JavaScript frontend bundles, and uses the system Microsoft Edge WebView2",
        "Runtime at execution time.",
        "",
        "--------------------------------------------------------------------",
        "1. System Runtime Dependency (Not Redistributed Inside App)",
        "--------------------------------------------------------------------",
        "Microsoft Edge WebView2 Runtime",
        "Required on Windows 11 x64 host; loaded dynamically via WebView2Loader.dll.",
        "Official notice & download: https://developer.microsoft.com/en-us/microsoft-edge/webview2/",
        "Redistributable SDK bindings (Microsoft.Web.WebView2) are bundled via pywebview.",
        "",
        "--------------------------------------------------------------------",
        "2. Bundled Frontend Runtime Dependencies (web/package.json + node_modules)",
        "--------------------------------------------------------------------",
    ]
    for name, version, lic, text in web_pkgs:
        lines.append(f"\n[{name} @ {version}] (License: {lic})")
        if text:
            lines.append(text)

    lines.extend(
        [
            "",
            "--------------------------------------------------------------------",
            "3. Bundled Python Runtime Dependencies (musicbox_desktop + musicbox_web + musicbox_core)",
            "--------------------------------------------------------------------",
        ]
    )
    for dist in py_dists:
        name = dist.metadata["Name"]
        version = dist.version
        lines.append(f"\n[{name} == {version}]")
        lines.append(_extract_python_license(dist))

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text("\n".join(lines).rstrip() + "\n", encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo-root", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    generate_notices(args.repo_root.resolve(), args.out.resolve())
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
