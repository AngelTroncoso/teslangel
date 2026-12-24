#!/usr/bin/env python3
"""Inspect host OS, architecture, disk, RAM, GPU, and OpenPilot directory status."""

from __future__ import annotations

import argparse
import ctypes
import json
import os
import platform
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any


def normalize_arch(raw_arch: str) -> str:
    """Normalize machine architecture into x86_64, aarch64, or lowercase raw value."""
    lower = raw_arch.strip().lower()
    if lower in {"x86_64", "amd64", "x64"}:
        return "x86_64"
    if lower in {"aarch64", "arm64"}:
        return "aarch64"
    return lower or "unknown"


def resolve_openpilot_dir(explicit_dir: str | None = None) -> Path:
    """Resolve OPENPILOT_DIR from argument, env var, /opt/openpilot, or ./openpilot."""
    if explicit_dir:
        return Path(explicit_dir).expanduser()
    env_dir = os.environ.get("OPENPILOT_DIR", "").strip()
    if env_dir:
        return Path(env_dir).expanduser()
    opt_dir = Path("/opt/openpilot")
    if opt_dir.exists():
        return opt_dir
    return Path.cwd() / "openpilot"


def _detect_linux_distro() -> str | None:
    os_release = Path("/etc/os-release")
    if not os_release.is_file():
        return None
    try:
        for line in os_release.read_text(encoding="utf-8", errors="replace").splitlines():
            if line.startswith("PRETTY_NAME="):
                return line.split("=", 1)[1].strip().strip('"').strip("'")
    except OSError:
        return None
    return None


def _get_ram_info_gb() -> tuple[float, float | None]:
    system = platform.system()
    if system == "Linux":
        meminfo = Path("/proc/meminfo")
        if meminfo.is_file():
            total_kb: int | None = None
            avail_kb: int | None = None
            try:
                for line in meminfo.read_text(encoding="utf-8", errors="replace").splitlines():
                    if line.startswith("MemTotal:"):
                        total_kb = int(line.split()[1])
                    elif line.startswith("MemAvailable:"):
                        avail_kb = int(line.split()[1])
                if total_kb is not None:
                    total_gb = round(total_kb / (1024 * 1024), 2)
                    avail_gb = round(avail_kb / (1024 * 1024), 2) if avail_kb is not None else None
                    return total_gb, avail_gb
            except (OSError, ValueError, IndexError):
                pass
        if hasattr(os, "sysconf"):
            try:
                page_size = os.sysconf("SC_PAGE_SIZE")
                phys_pages = os.sysconf("SC_PHYS_PAGES")
                if page_size > 0 and phys_pages > 0:
                    return round((page_size * phys_pages) / (1024**3), 2), None
            except (OSError, ValueError):
                pass

    if system == "Windows":
        class _MemoryStatusEx(ctypes.Structure):
            _fields_ = [
                ("dwLength", ctypes.c_ulong),
                ("dwMemoryLoad", ctypes.c_ulong),
                ("ullTotalPhys", ctypes.c_ulonglong),
                ("ullAvailPhys", ctypes.c_ulonglong),
                ("ullTotalPageFile", ctypes.c_ulonglong),
                ("ullAvailPageFile", ctypes.c_ulonglong),
                ("ullTotalVirtual", ctypes.c_ulonglong),
                ("ullAvailVirtual", ctypes.c_ulonglong),
                ("sullAvailExtendedVirtual", ctypes.c_ulonglong),
            ]

        status = _MemoryStatusEx()
        status.dwLength = ctypes.sizeof(_MemoryStatusEx)
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):  # type: ignore[attr-defined]
            return (
                round(status.ullTotalPhys / (1024**3), 2),
                round(status.ullAvailPhys / (1024**3), 2),
            )

    if system == "Darwin":
        try:
            out = subprocess.check_output(["sysctl", "-n", "hw.memsize"], text=True, timeout=3).strip()
            return round(int(out) / (1024**3), 2), None
        except (OSError, ValueError, subprocess.SubprocessError):
            pass

    return 0.0, None


def _get_disk_info_gb(target_path: Path) -> tuple[float, float, float, str]:
    probe = target_path
    while not probe.exists():
        parent = probe.parent
        if parent == probe:
            probe = Path.cwd()
            break
        probe = parent
    usage = shutil.disk_usage(probe)
    gib = 1024**3
    return (
        round(usage.free / gib, 2),
        round(usage.total / gib, 2),
        round(usage.used / gib, 2),
        str(probe),
    )


def _detect_gpus() -> dict[str, Any]:
    nvidia_smi = shutil.which("nvidia-smi")
    if not nvidia_smi:
        return {"available": False, "gpus": [], "error": None}
    try:
        proc = subprocess.run(
            [
                nvidia_smi,
                "--query-gpu=name,memory.total,driver_version",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        if proc.returncode != 0:
            err = (proc.stderr or proc.stdout or f"exit code {proc.returncode}").strip()
            return {"available": False, "gpus": [], "error": err}
        gpus = []
        for raw_line in proc.stdout.splitlines():
            line = raw_line.strip()
            if not line:
                continue
            parts = [part.strip() for part in line.split(",")]
            name = parts[0] if len(parts) > 0 else "Unknown GPU"
            mem_mb: int | None = None
            if len(parts) > 1:
                try:
                    mem_mb = int(float(parts[1]))
                except ValueError:
                    mem_mb = None
            driver = parts[2] if len(parts) > 2 else None
            gpus.append({"name": name, "memory_mb": mem_mb, "driver_version": driver})
        return {"available": len(gpus) > 0, "gpus": gpus, "error": None}
    except (OSError, subprocess.SubprocessError) as exc:
        return {"available": False, "gpus": [], "error": str(exc)}


def _run_git_query(repo_dir: Path, args: list[str]) -> str | None:
    if not shutil.which("git"):
        return None
    try:
        proc = subprocess.run(
            ["git", "-C", str(repo_dir), *args],
            capture_output=True,
            text=True,
            timeout=4,
            check=False,
        )
        if proc.returncode == 0:
            return proc.stdout.strip() or None
    except (OSError, subprocess.SubprocessError):
        return None
    return None


def inspect_openpilot_dir(openpilot_dir: Path) -> dict[str, Any]:
    """Inspect presence and git/build status of OPENPILOT_DIR."""
    exists = openpilot_dir.is_dir()
    is_git_repo = (openpilot_dir / ".git").exists() if exists else False
    has_opendbc = any(
        candidate.is_dir() and any(candidate.iterdir())
        for candidate in (
            openpilot_dir / "opendbc" / "car",
            openpilot_dir / "opendbc_repo" / "opendbc" / "car",
            openpilot_dir / "opendbc",
        )
        if exists and candidate.is_dir()
    )
    has_venv = (openpilot_dir / ".venv").is_dir() if exists else False
    has_scons_build = (openpilot_dir / ".sconsign.dblite").exists() if exists else False
    present = bool(exists and (is_git_repo or has_opendbc or (openpilot_dir / "tools").is_dir()))

    git_branch = _run_git_query(openpilot_dir, ["rev-parse", "--abbrev-ref", "HEAD"]) if is_git_repo else None
    git_commit = _run_git_query(openpilot_dir, ["rev-parse", "--short", "HEAD"]) if is_git_repo else None

    return {
        "dir": str(openpilot_dir),
        "present": present,
        "exists": exists,
        "is_git_repo": is_git_repo,
        "git_branch": git_branch,
        "git_commit": git_commit,
        "has_opendbc": has_opendbc,
        "has_venv": has_venv,
        "has_scons_build": has_scons_build,
    }


def collect_env_info(openpilot_dir: str | Path | None = None) -> dict[str, Any]:
    """Collect full runtime environment details as a JSON-serializable dict."""
    resolved_dir = resolve_openpilot_dir(str(openpilot_dir) if openpilot_dir else None)
    system = platform.system() or "Unknown"
    raw_arch = platform.machine() or "unknown"
    arch = normalize_arch(raw_arch)
    free_gb, total_gb, used_gb, disk_probe = _get_disk_info_gb(resolved_dir)
    ram_total_gb, ram_avail_gb = _get_ram_info_gb()
    gpu_info = _detect_gpus()
    op_info = inspect_openpilot_dir(resolved_dir)

    setup_supported = system == "Linux" and arch == "x86_64" and free_gb >= 10.0
    if gpu_info["available"] and free_gb >= 20.0:
        recommended_mode = "sim"
    elif free_gb >= 8.0 and setup_supported:
        recommended_mode = "sim"
    else:
        recommended_mode = "light"

    return {
        "os": system,
        "os_release": platform.release(),
        "distro": _detect_linux_distro() if system == "Linux" else platform.platform(),
        "arch": arch,
        "raw_arch": raw_arch,
        "python_version": platform.python_version(),
        "cpu_count": os.cpu_count() or 1,
        "free_disk_gb": free_gb,
        "total_disk_gb": total_gb,
        "used_disk_gb": used_gb,
        "disk_mount_probe": disk_probe,
        "ram_gb": ram_total_gb,
        "available_ram_gb": ram_avail_gb,
        "gpu": gpu_info,
        "openpilot": op_info,
        "setup_supported": setup_supported,
        "recommended_clone_mode": recommended_mode,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Check OpenPilot runtime environment as JSON.")
    parser.add_argument("--openpilot-dir", default=None, help="Explicit OPENPILOT_DIR path to inspect.")
    parser.add_argument("--pretty", action="store_true", help="Pretty-print JSON with indentation.")
    args = parser.parse_args(argv)

    payload = collect_env_info(args.openpilot_dir)
    json.dump(payload, sys.stdout, indent=2 if args.pretty else None, ensure_ascii=False)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
