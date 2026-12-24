"""FastAPI cloud hub & WebSocket telemetry server for Teslangel OpenPilot (port 7860)."""

from __future__ import annotations

import ast
import asyncio
from collections import deque
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
import json
import math
import os
from pathlib import Path
import re
import shutil
import sys
import time
from typing import Any, Literal, Optional

from fastapi import FastAPI, HTTPException, Query, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse, JSONResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from scripts.check_openpilot_env import collect_env_info, inspect_openpilot_dir, resolve_openpilot_dir  # noqa: E402

CLONE_SCRIPT = REPO_ROOT / "scripts" / "clone_openpilot.sh"
ALLOWED_WS_ROLES = {"publisher", "subscriber", "auto"}
SKIP_CAR_DIRS = {"__pycache__", "docs", "mock", "tests", ".git"}


def is_runtime_clone_allowed() -> bool:
    """Determine whether POST /api/clone is permitted in the current runtime."""
    raw = os.environ.get("ALLOW_RUNTIME_CLONE", "").strip().lower()
    if raw in {"1", "true", "yes", "on"}:
        return True
    if raw in {"0", "false", "no", "off"}:
        return False
    return Path("/.dockerenv").exists() or bool(os.environ.get("SPACE_ID"))


def find_bash_executable() -> str | None:
    """Locate bash across Linux/macOS and Windows Git Bash."""
    found = shutil.which("bash")
    if found:
        return found
    for candidate in (
        Path(r"C:\Program Files\Git\bin\bash.exe"),
        Path(r"C:\Program Files\Git\usr\bin\bash.exe"),
    ):
        if candidate.is_file():
            return str(candidate)
    return None


class TelemetryFrame(BaseModel):
    """Validated OpenPilot telemetry payload streamed across Colab/Kaggle, HF Space, and MuJoCo."""

    model_config = ConfigDict(extra="allow")

    vEgo: float = Field(default=0.0, ge=-50.0, le=120.0, description="Ego vehicle speed (m/s)")
    aEgo: float = Field(default=0.0, ge=-30.0, le=30.0, description="Ego vehicle acceleration (m/s^2)")
    steeringAngleDeg: float = Field(default=0.0, ge=-720.0, le=720.0, description="Steering angle (deg)")
    laneCurvature: float = Field(default=0.0, ge=-1.0, le=1.0, description="Lane curvature (1/m)")
    engaged: bool = Field(default=True, description="Whether OpenPilot lateral/longitudinal control is engaged")
    source: str = Field(default="unknown", min_length=1, max_length=64, description="Telemetry origin")
    timestamp: float = Field(default_factory=time.time, description="Unix timestamp (seconds)")

    @field_validator("vEgo", "aEgo", "steeringAngleDeg", "laneCurvature", "timestamp")
    @classmethod
    def _ensure_finite(cls, value: float) -> float:
        if not math.isfinite(value):
            raise ValueError("Numeric telemetry values must be finite")
        return float(value)


class CloneRequest(BaseModel):
    """Request body for triggering safe dynamic OpenPilot cloning."""

    mode: Literal["light", "sim"] = "light"
    no_pull: bool = False


class DemoRequest(BaseModel):
    """Request body for built-in synthetic S-curve telemetry replay."""

    steps: int = Field(default=60, ge=1, le=600)
    interval_ms: int = Field(default=150, ge=20, le=2000)
    source: str = Field(default="demo-replay", min_length=1, max_length=64)


@dataclass
class TelemetryHub:
    """In-memory pub/sub telemetry hub coordinating WebSocket publishers and subscribers."""

    clients: dict[WebSocket, str] = field(default_factory=dict)
    latest_frame: dict[str, Any] | None = None
    history: deque[dict[str, Any]] = field(default_factory=lambda: deque(maxlen=120))
    total_ingested: int = 0

    def counts(self) -> dict[str, int]:
        publishers = sum(1 for role in self.clients.values() if role == "publisher")
        subscribers = sum(1 for role in self.clients.values() if role == "subscriber")
        auto = sum(1 for role in self.clients.values() if role == "auto")
        return {
            "total": len(self.clients),
            "publishers": publishers,
            "subscribers": subscribers,
            "auto": auto,
        }

    async def connect(self, websocket: WebSocket, role: str) -> None:
        await websocket.accept()
        self.clients[websocket] = role

    def disconnect(self, websocket: WebSocket) -> None:
        self.clients.pop(websocket, None)

    async def publish_frame(self, frame: TelemetryFrame, exclude: WebSocket | None = None) -> dict[str, Any]:
        payload = frame.model_dump()
        self.latest_frame = payload
        self.history.append(payload)
        self.total_ingested += 1
        await self.broadcast(payload, exclude=exclude)
        return payload

    async def broadcast(self, payload: dict[str, Any], exclude: WebSocket | None = None) -> int:
        delivered = 0
        stale: list[WebSocket] = []
        for client, role in list(self.clients.items()):
            if client is exclude:
                continue
            if role == "publisher":
                continue
            try:
                await client.send_json(payload)
                delivered += 1
            except Exception:
                stale.append(client)
        for client in stale:
            self.disconnect(client)
        return delivered


def _extract_car_models_from_values_py(values_file: Path) -> list[str]:
    """Safely parse CAR enum/platform definitions from opendbc values.py using AST only."""
    try:
        source = values_file.read_text(encoding="utf-8", errors="replace")
        tree = ast.parse(source, filename=str(values_file))
    except (OSError, SyntaxError):
        return []

    models: list[str] = []
    seen: set[str] = set()

    def _add(label: str) -> None:
        cleaned = " ".join(label.strip().split())
        if cleaned and cleaned not in seen:
            seen.add(cleaned)
            models.append(cleaned)

    def _extract_cardocs_strings(node: ast.AST) -> list[str]:
        found: list[str] = []
        for child in ast.walk(node):
            if isinstance(child, ast.Call):
                func_name = ""
                if isinstance(child.func, ast.Name):
                    func_name = child.func.id
                elif isinstance(child.func, ast.Attribute):
                    func_name = child.func.attr
                if func_name in {"CarDocs", "CarInfo"}:
                    if child.args and isinstance(child.args[0], ast.Constant) and isinstance(child.args[0].value, str):
                        found.append(child.args[0].value)
                    for kw in child.keywords:
                        if kw.arg == "name" and isinstance(kw.value, ast.Constant) and isinstance(kw.value.value, str):
                            found.append(kw.value.value)
        return found

    for node in tree.body:
        if isinstance(node, ast.ClassDef) and node.name == "CAR":
            for stmt in node.body:
                target_name: str | None = None
                value_node: ast.AST | None = None
                if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name):
                    target_name = stmt.targets[0].id
                    value_node = stmt.value
                elif isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name):
                    target_name = stmt.target.id
                    value_node = stmt.value

                if not target_name or target_name.startswith("_") or value_node is None:
                    continue

                doc_names = _extract_cardocs_strings(value_node)
                if doc_names:
                    for doc_name in doc_names:
                        _add(doc_name)
                elif isinstance(value_node, ast.Constant) and isinstance(value_node.value, str):
                    _add(value_node.value)
                else:
                    _add(target_name)
    return models


def _scan_dbc_files(dbc_dirs: list[Path]) -> dict[str, list[str]]:
    """Extract brand -> model hints from *.dbc filenames when car/values.py is absent."""
    by_brand: dict[str, list[str]] = {}
    for dbc_dir in dbc_dirs:
        if not dbc_dir.is_dir():
            continue
        for dbc_path in sorted(dbc_dir.glob("*.dbc")):
            stem = dbc_path.stem
            if not stem or stem.startswith("_"):
                continue
            parts = stem.split("_", 1)
            brand = parts[0].lower()
            label = re.sub(r"_generated$", "", stem).replace("_", " ").strip()
            by_brand.setdefault(brand, [])
            if label not in by_brand[brand]:
                by_brand[brand].append(label)
    return by_brand


def scan_opendbc_cars(
    openpilot_dir: Path,
    brand_filter: str | None = None,
    query: str | None = None,
    limit: int = 1000,
) -> dict[str, Any]:
    """Scan OPENPILOT_DIR for opendbc car brands and models safely."""
    op_status = inspect_openpilot_dir(openpilot_dir)
    if not op_status["present"]:
        return {
            "cloned": False,
            "opendbc_present": False,
            "openpilot_dir": str(openpilot_dir),
            "source_path": None,
            "brands_count": 0,
            "models_count": 0,
            "total_brands": 0,
            "total_models": 0,
            "brands": {},
            "message": "OpenPilot is not cloned yet. Run scripts/clone_openpilot.sh or trigger POST /api/clone.",
        }

    car_dir_candidates = [
        openpilot_dir / "opendbc" / "car",
        openpilot_dir / "opendbc_repo" / "opendbc" / "car",
        openpilot_dir / "selfdrive" / "car",
    ]
    dbc_dir_candidates = [
        openpilot_dir / "opendbc" / "dbc",
        openpilot_dir / "opendbc_repo" / "opendbc" / "dbc",
        openpilot_dir / "opendbc",
    ]

    all_brands: dict[str, list[str]] = {}
    source_path: str | None = None

    for car_root in car_dir_candidates:
        if car_root.is_dir():
            for entry in sorted(car_root.iterdir(), key=lambda p: p.name.lower()):
                if not entry.is_dir() or entry.name in SKIP_CAR_DIRS or entry.name.startswith("."):
                    continue
                values_py = entry / "values.py"
                if values_py.is_file():
                    models = _extract_car_models_from_values_py(values_py)
                    if models:
                        all_brands[entry.name.lower()] = models
            if all_brands:
                source_path = str(car_root)
                break

    dbc_brands = _scan_dbc_files(dbc_dir_candidates)
    for brand, models in dbc_brands.items():
        if brand not in all_brands:
            all_brands[brand] = models
            if source_path is None:
                source_path = str(next((d for d in dbc_dir_candidates if d.is_dir()), openpilot_dir))

    if not all_brands:
        return {
            "cloned": True,
            "opendbc_present": False,
            "openpilot_dir": str(openpilot_dir),
            "source_path": source_path,
            "brands_count": 0,
            "models_count": 0,
            "total_brands": 0,
            "total_models": 0,
            "brands": {},
            "message": (
                "OpenPilot repository exists, but opendbc car definitions were not populated "
                "(e.g., light clone without submodule). Use 'sim' mode or init opendbc."
            ),
        }

    total_brands = len(all_brands)
    total_models = sum(len(v) for v in all_brands.values())

    brand_q = brand_filter.strip().lower() if brand_filter else None
    text_q = query.strip().lower() if query else None

    filtered: dict[str, list[str]] = {}
    remaining = max(limit, 1)
    for brand in sorted(all_brands):
        if brand_q and brand != brand_q:
            continue
        models = all_brands[brand]
        if text_q:
            if text_q in brand:
                matched = models
            else:
                matched = [m for m in models if text_q in m.lower()]
        else:
            matched = models
        if not matched:
            continue
        if remaining <= 0:
            break
        sliced = matched[:remaining]
        filtered[brand] = sliced
        remaining -= len(sliced)

    filtered_models = sum(len(v) for v in filtered.values())
    return {
        "cloned": True,
        "opendbc_present": True,
        "openpilot_dir": str(openpilot_dir),
        "source_path": source_path,
        "brands_count": len(filtered),
        "models_count": filtered_models,
        "total_brands": total_brands,
        "total_models": total_models,
        "brands": filtered,
        "message": f"Loaded {total_models} models across {total_brands} brands from opendbc.",
    }


def _build_demo_frame(step: int, source: str) -> TelemetryFrame:
    phase = step * 0.25
    v_ego = 24.5 + 2.5 * math.sin(phase * 0.5)
    a_ego = 0.65 * math.cos(phase * 0.5)
    steer_deg = 14.0 * math.sin(phase)
    curvature = round(0.0022 * math.sin(phase), 6)
    lead_dist = round(38.0 + 6.0 * math.cos(phase * 0.4), 2)
    return TelemetryFrame(
        vEgo=round(v_ego, 3),
        aEgo=round(a_ego, 3),
        steeringAngleDeg=round(steer_deg, 3),
        laneCurvature=curvature,
        engaged=True,
        source=source,
        timestamp=time.time(),
        leadDistance=lead_dist,
        leadDistanceM=lead_dist,
    )


DASHBOARD_HTML = """<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Teslangel OpenPilot Cloud Hub &amp; MuJoCo Bridge</title>
  <style>
    :root {
      --bg: #090d16;
      --card: #121a29;
      --card-alt: #172236;
      --border: #25344d;
      --text: #e2e8f0;
      --muted: #94a3b8;
      --accent: #38bdf8;
      --green: #22c55e;
      --amber: #f59e0b;
      --red: #ef4444;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 0;
      background: radial-gradient(circle at top right, #11223b 0%, var(--bg) 52%);
      color: var(--text);
      font-family: var(--sans);
      line-height: 1.5;
    }
    .container {
      max-width: 1220px;
      margin: 0 auto;
      padding: 20px 16px 40px;
    }
    header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      padding-bottom: 16px;
      border-bottom: 1px solid var(--border);
      margin-bottom: 20px;
    }
    h1 {
      margin: 0;
      font-size: 1.45rem;
      letter-spacing: -0.02em;
    }
    .subtitle {
      margin: 4px 0 0;
      color: var(--muted);
      font-size: 0.9rem;
    }
    .header-actions {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 0.78rem;
      font-weight: 600;
      border: 1px solid var(--border);
      background: var(--card);
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--amber);
    }
    .dot.ok { background: var(--green); }
    .dot.err { background: var(--red); }
    button, select, input {
      font-family: inherit;
      font-size: 0.88rem;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--card-alt);
      color: var(--text);
      padding: 8px 12px;
    }
    button {
      cursor: pointer;
      font-weight: 600;
      transition: background 0.15s ease, border-color 0.15s ease;
    }
    button:hover:not(:disabled) {
      border-color: var(--accent);
      background: #1d2c46;
    }
    button:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
    button.primary {
      background: #0284c7;
      border-color: #38bdf8;
      color: #ffffff;
    }
    button.primary:hover:not(:disabled) {
      background: #0369a1;
    }
    button.success {
      background: #15803d;
      border-color: #22c55e;
      color: #ffffff;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
      gap: 16px;
      margin-bottom: 16px;
    }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 16px;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.25);
    }
    .card h2 {
      margin: 0 0 12px;
      font-size: 1.05rem;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
    }
    .kv-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px;
    }
    .metric {
      background: var(--card-alt);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px;
    }
    .metric-label {
      font-size: 0.75rem;
      color: var(--muted);
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .metric-value {
      font-size: 1.25rem;
      font-weight: 700;
      font-family: var(--mono);
      margin-top: 2px;
    }
    .telemetry-layout {
      display: grid;
      grid-template-columns: 1.4fr 1fr;
      gap: 16px;
    }
    @media (max-width: 860px) {
      .telemetry-layout { grid-template-columns: 1fr; }
    }
    .telemetry-metrics {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 10px;
      margin-bottom: 12px;
    }
    @media (max-width: 640px) {
      .telemetry-metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
    .viz-box {
      background: var(--card-alt);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 10px;
    }
    .btn-row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
      margin-top: 10px;
    }
    code, pre {
      font-family: var(--mono);
      font-size: 0.8rem;
      background: #0b111d;
      border: 1px solid var(--border);
      border-radius: 6px;
    }
    code { padding: 2px 6px; }
    pre {
      padding: 10px;
      overflow-x: auto;
      margin: 8px 0 0;
      color: #cbd5e1;
      max-height: 180px;
    }
    .cars-list {
      margin-top: 10px;
      max-height: 240px;
      overflow-y: auto;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: #0b111d;
      padding: 10px;
      font-size: 0.85rem;
    }
    .brand-group {
      margin-bottom: 8px;
    }
    .brand-title {
      color: var(--accent);
      font-weight: 700;
      text-transform: uppercase;
      font-size: 0.78rem;
    }
    .muted { color: var(--muted); font-size: 0.86rem; }
    .status-banner {
      margin-top: 8px;
      padding: 8px 10px;
      border-radius: 8px;
      background: #0b111d;
      border: 1px solid var(--border);
      font-size: 0.84rem;
    }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <div>
        <h1 data-i18n="title">Teslangel OpenPilot Cloud Hub &amp; Puente MuJoCo</h1>
        <p class="subtitle" data-i18n="subtitle">
          Arquitectura gratuita en la nube: GitHub + GHCR + Hugging Face Spaces (7860) + Colab/Kaggle GPU + MuJoCo Studio local
        </p>
      </div>
      <div class="header-actions">
        <span class="pill" id="ws-pill">
          <span class="dot" id="ws-dot"></span>
          <span id="ws-status-text">WS: Connecting...</span>
        </span>
        <button id="lang-toggle" type="button">EN / ES</button>
      </div>
    </header>

    <div class="grid">
      <section class="card">
        <h2>
          <span data-i18n="arch_title">Arquitectura Cloud Compartida</span>
          <span class="pill" id="health-pill">Checking...</span>
        </h2>
        <div class="kv-grid">
          <div class="metric">
            <div class="metric-label" data-i18n="lbl_runtime">Entorno / OS</div>
            <div class="metric-value" id="m-os">--</div>
          </div>
          <div class="metric">
            <div class="metric-label" data-i18n="lbl_resources">Disco Libre / RAM</div>
            <div class="metric-value" id="m-disk-ram">--</div>
          </div>
          <div class="metric">
            <div class="metric-label" data-i18n="lbl_gpu">GPU / HF Quota</div>
            <div class="metric-value" id="m-gpu">--</div>
          </div>
          <div class="metric">
            <div class="metric-label" data-i18n="lbl_ws_clients">Clientes WebSocket</div>
            <div class="metric-value" id="m-ws-clients">0</div>
          </div>
        </div>
        <div class="status-banner">
          <div><strong data-i18n="lbl_ghcr">Imagen GHCR:</strong> <code>ghcr.io/angeltroncoso/teslangel-openpilot:latest</code></div>
          <div style="margin-top:4px;"><strong data-i18n="lbl_colab_ws">Colab / Kaggle Publish WS:</strong> <code id="ws-pub-url">--</code></div>
          <div style="margin-top:4px;"><strong data-i18n="lbl_mujoco_ws">MuJoCo Local Subscribe WS:</strong> <code id="ws-sub-url">--</code></div>
          <div class="btn-row" style="margin-top:8px;">
            <a class="pill" style="text-decoration:none;color:var(--accent);" href="https://colab.research.google.com/github/AngelTroncoso/teslangel/blob/main/notebooks/openpilot_colab_gpu.ipynb" target="_blank" rel="noopener">Colab T4</a>
            <a class="pill" style="text-decoration:none;color:var(--accent);" href="https://www.kaggle.com/code/angeltroncoso/teslangel-openpilot-metadrive-gpu" target="_blank" rel="noopener">Kaggle GPU</a>
            <a class="pill" style="text-decoration:none;color:var(--accent);" href="https://huggingface.co/spaces/AngelGabrielTroncoso/teslangel-openpilot" target="_blank" rel="noopener">HF Space</a>
            <a class="pill" style="text-decoration:none;color:var(--accent);" href="https://angeltroncoso.github.io/teslangel/" target="_blank" rel="noopener">GitHub Pages</a>
            <a class="pill" style="text-decoration:none;color:var(--accent);" href="https://render.com/deploy?repo=https://github.com/AngelTroncoso/teslangel" target="_blank" rel="noopener">Render Free</a>
          </div>
        </div>
        <pre id="mujoco-cmd">python -m robotics_bridge.openpilot_telemetry_adapter --ws ws://127.0.0.1:7860/ws/telemetry?role=subscriber --udp 127.0.0.1:9877</pre>
      </section>

      <section class="card">
        <h2>
          <span data-i18n="clone_title">OpenPilot Dinámico &amp; Vehículos opendbc</span>
          <span class="pill" id="op-pill">--</span>
        </h2>
        <div class="muted" id="op-dir-text">OPENPILOT_DIR: --</div>
        <div class="btn-row">
          <select id="clone-mode" aria-label="Clone mode">
            <option value="light">light (~150-300 MB)</option>
            <option value="sim">sim (submodules filtered)</option>
          </select>
          <button id="btn-clone" class="primary" type="button" data-i18n="btn_clone">Clonar OpenPilot (light)</button>
          <button id="btn-cars" type="button" data-i18n="btn_cars">Escanear opendbc (300+ autos)</button>
        </div>
        <div class="status-banner" id="clone-status-msg" data-i18n="clone_idle">
          Estado de clonado listo. Usa ALLOW_RUNTIME_CLONE=1 o Dockerfile ARG CLONE_ON_BUILD=light.
        </div>
        <div class="btn-row">
          <input id="car-search" type="search" placeholder="Filtrar marca o modelo (ej. tesla, corolla)..." style="flex:1; min-width:180px;" />
        </div>
        <div class="cars-list" id="cars-container">
          <span class="muted" data-i18n="cars_placeholder">Pulsa "Escanear opendbc" para listar marcas y modelos soportados.</span>
        </div>
      </section>
    </div>

    <section class="card">
      <h2>
        <span data-i18n="telemetry_title">Telemetría en Vivo (Colab / Kaggle / Demo Replay -&gt; HF Space -&gt; MuJoCo)</span>
        <span class="pill" id="engaged-pill">DISENGAGED</span>
      </h2>
      <div class="telemetry-layout">
        <div>
          <div class="telemetry-metrics">
            <div class="metric">
              <div class="metric-label">vEgo</div>
              <div class="metric-value" id="t-vego">0.00 m/s</div>
            </div>
            <div class="metric">
              <div class="metric-label">aEgo</div>
              <div class="metric-value" id="t-aego">0.00 m/s²</div>
            </div>
            <div class="metric">
              <div class="metric-label">steeringAngleDeg</div>
              <div class="metric-value" id="t-steer">0.00°</div>
            </div>
            <div class="metric">
              <div class="metric-label">laneCurvature</div>
              <div class="metric-value" id="t-curv">0.0000</div>
            </div>
            <div class="metric">
              <div class="metric-label">engaged</div>
              <div class="metric-value" id="t-engaged">false</div>
            </div>
            <div class="metric">
              <div class="metric-label">source</div>
              <div class="metric-value" id="t-source" style="font-size:0.95rem;">--</div>
            </div>
          </div>
          <div class="btn-row">
            <button id="btn-demo-start" class="success" type="button" data-i18n="btn_demo">Simulate Demo Telemetry / Simular Telemetría Demo</button>
            <button id="btn-demo-stop" type="button" data-i18n="btn_stop">Detener Demo</button>
          </div>
        </div>
        <div class="viz-box">
          <svg id="steer-svg" width="130" height="130" viewBox="0 0 120 120" aria-label="Steering indicator">
            <circle cx="60" cy="60" r="50" fill="none" stroke="#334155" stroke-width="8" />
            <g id="steer-wheel" transform="rotate(0 60 60)">
              <circle cx="60" cy="60" r="44" fill="none" stroke="#38bdf8" stroke-width="4" />
              <line x1="16" y1="60" x2="104" y2="60" stroke="#38bdf8" stroke-width="5" stroke-linecap="round" />
              <line x1="60" y1="60" x2="60" y2="104" stroke="#38bdf8" stroke-width="5" stroke-linecap="round" />
              <circle cx="60" cy="18" r="4" fill="#22c55e" />
            </g>
          </svg>
          <svg id="spark-svg" width="100%" height="70" viewBox="0 0 300 70" preserveAspectRatio="none" aria-label="Velocity sparkline">
            <polyline id="spark-line" fill="none" stroke="#38bdf8" stroke-width="2.5" points="0,35 300,35" />
          </svg>
        </div>
      </div>
    </section>
  </div>

  <script>
    (function () {
      const i18n = {
        es: {
          title: "Teslangel OpenPilot Cloud Hub & Puente MuJoCo",
          subtitle: "Arquitectura gratuita en la nube: GitHub + GHCR + Hugging Face Spaces (7860) + Colab/Kaggle GPU + MuJoCo Studio local",
          arch_title: "Arquitectura Cloud Compartida",
          lbl_runtime: "Entorno / OS",
          lbl_resources: "Disco Libre / RAM",
          lbl_gpu: "GPU / HF Space",
          lbl_ws_clients: "Clientes WebSocket",
          lbl_ghcr: "Imagen GHCR:",
          lbl_colab_ws: "Colab / Kaggle Publish WS:",
          lbl_mujoco_ws: "MuJoCo Local Subscribe WS:",
          clone_title: "OpenPilot Dinámico & Vehículos opendbc",
          btn_clone: "Clonar OpenPilot (light)",
          btn_cars: "Escanear opendbc (300+ autos)",
          clone_idle: "Estado de clonado listo. Usa ALLOW_RUNTIME_CLONE=1 o Dockerfile ARG CLONE_ON_BUILD=light.",
          cars_placeholder: "Pulsa \"Escanear opendbc\" para listar marcas y modelos soportados.",
          telemetry_title: "Telemetría en Vivo (Colab / Kaggle / Demo Replay -> HF Space -> MuJoCo)",
          btn_demo: "Simular Telemetría Demo / Simulate Demo Telemetry",
          btn_stop: "Detener Demo"
        },
        en: {
          title: "Teslangel OpenPilot Cloud Hub & MuJoCo Bridge",
          subtitle: "Zero-cost shared cloud architecture: GitHub + GHCR + Hugging Face Spaces (7860) + Colab/Kaggle GPU + Local MuJoCo Studio",
          arch_title: "Shared Cloud Architecture",
          lbl_runtime: "Runtime / OS",
          lbl_resources: "Free Disk / RAM",
          lbl_gpu: "GPU / HF Space",
          lbl_ws_clients: "WebSocket Clients",
          lbl_ghcr: "GHCR Image:",
          lbl_colab_ws: "Colab / Kaggle Publish WS:",
          lbl_mujoco_ws: "MuJoCo Local Subscribe WS:",
          clone_title: "Dynamic OpenPilot & opendbc Supported Cars",
          btn_clone: "Trigger Dynamic Clone",
          btn_cars: "Scan opendbc (300+ cars)",
          clone_idle: "Clone controller ready. Requires ALLOW_RUNTIME_CLONE=1 or container default.",
          cars_placeholder: "Click \"Scan opendbc\" to list supported car brands and models.",
          telemetry_title: "Live Telemetry Stream (Colab / Kaggle / Demo Replay -> HF Space -> MuJoCo)",
          btn_demo: "Simulate Demo Telemetry",
          btn_stop: "Stop Demo"
        }
      };

      let lang = "es";
      const speedHistory = [];
      let allCarsData = null;

      function applyLang() {
        const dict = i18n[lang];
        document.querySelectorAll("[data-i18n]").forEach((el) => {
          const key = el.getAttribute("data-i18n");
          if (dict[key]) el.textContent = dict[key];
        });
      }

      document.getElementById("lang-toggle").addEventListener("click", () => {
        lang = lang === "es" ? "en" : "es";
        applyLang();
      });

      const wsScheme = window.location.protocol === "https:" ? "wss:" : "ws:";
      const baseWs = wsScheme + "//" + window.location.host + "/ws/telemetry";
      document.getElementById("ws-pub-url").textContent = baseWs + "?role=publisher";
      document.getElementById("ws-sub-url").textContent = baseWs + "?role=subscriber";
      document.getElementById("mujoco-cmd").textContent =
        "python -m robotics_bridge.openpilot_telemetry_adapter --ws " + baseWs + "?role=subscriber --udp 127.0.0.1:9877";

      function updateTelemetryUI(frame) {
        if (!frame) return;
        const vEgo = Number(frame.vEgo || 0);
        const aEgo = Number(frame.aEgo || 0);
        const steer = Number(frame.steeringAngleDeg || 0);
        const curv = Number(frame.laneCurvature || 0);
        const engaged = Boolean(frame.engaged);
        const source = String(frame.source || "unknown");

        document.getElementById("t-vego").textContent = vEgo.toFixed(2) + " m/s (" + (vEgo * 3.6).toFixed(0) + " km/h)";
        document.getElementById("t-aego").textContent = aEgo.toFixed(2) + " m/s²";
        document.getElementById("t-steer").textContent = steer.toFixed(2) + "°";
        document.getElementById("t-curv").textContent = curv.toFixed(5);
        document.getElementById("t-engaged").textContent = String(engaged);
        document.getElementById("t-source").textContent = source;

        const pill = document.getElementById("engaged-pill");
        pill.textContent = engaged ? "ENGAGED" : "DISENGAGED";
        pill.style.borderColor = engaged ? "#22c55e" : "#f59e0b";
        pill.style.color = engaged ? "#86efac" : "#fcd34d";

        const wheel = document.getElementById("steer-wheel");
        wheel.setAttribute("transform", "rotate(" + steer.toFixed(1) + " 60 60)");

        speedHistory.push(vEgo);
        if (speedHistory.length > 50) speedHistory.shift();
        if (speedHistory.length >= 2) {
          const maxV = Math.max(35, ...speedHistory);
          const pts = speedHistory.map((v, idx) => {
            const x = (idx / (speedHistory.length - 1)) * 300;
            const y = 65 - (Math.max(0, v) / maxV) * 58;
            return x.toFixed(1) + "," + y.toFixed(1);
          }).join(" ");
          document.getElementById("spark-line").setAttribute("points", pts);
        }
      }

      async function refreshHealth() {
        try {
          const res = await fetch("/health");
          const data = await res.json();
          document.getElementById("health-pill").textContent = "OK · 7860";
          document.getElementById("m-os").textContent = (data.os || "?") + " / " + (data.arch || "?");
          document.getElementById("m-disk-ram").textContent =
            (data.disk?.free_gb ?? "?") + " GB / " + (data.ram?.total_gb ?? "?") + " GB";
          const gpuCount = data.gpu?.gpus?.length || 0;
          document.getElementById("m-gpu").textContent =
            gpuCount > 0 ? data.gpu.gpus[0].name : "CPU (HF 16GB/50GB)";
          document.getElementById("m-ws-clients").textContent = String(data.websocket_clients ?? 0);
          document.getElementById("op-dir-text").textContent = "OPENPILOT_DIR: " + (data.openpilot_dir || "--");
          const opPill = document.getElementById("op-pill");
          opPill.textContent = data.openpilot_present ? "Cloned" : "Not Cloned";
          opPill.style.color = data.openpilot_present ? "#86efac" : "#fcd34d";

          if (data.clone_state && data.clone_state.last_status) {
            document.getElementById("clone-status-msg").textContent =
              "Clone [" + (data.clone_state.mode || "-") + "]: " + data.clone_state.last_status;
          }
          document.getElementById("btn-clone").disabled = !data.clone_state?.allow_runtime_clone;
        } catch (err) {
          document.getElementById("health-pill").textContent = "Error";
        }
      }

      function renderCars() {
        const container = document.getElementById("cars-container");
        container.textContent = "";
        if (!allCarsData) return;

        if (!allCarsData.cloned || !allCarsData.opendbc_present) {
          const p = document.createElement("div");
          p.className = "muted";
          p.textContent = allCarsData.message || "OpenPilot opendbc is not cloned yet.";
          container.appendChild(p);
          return;
        }

        const q = document.getElementById("car-search").value.trim().toLowerCase();
        const brands = Object.keys(allCarsData.brands || {}).sort();
        let shown = 0;

        for (const brand of brands) {
          const models = allCarsData.brands[brand] || [];
          const filtered = q
            ? (brand.includes(q) ? models : models.filter((m) => m.toLowerCase().includes(q)))
            : models;
          if (!filtered.length) continue;
          shown += filtered.length;

          const grp = document.createElement("div");
          grp.className = "brand-group";
          const title = document.createElement("div");
          title.className = "brand-title";
          title.textContent = brand + " (" + filtered.length + ")";
          const list = document.createElement("div");
          list.textContent = filtered.slice(0, 30).join(" · ") + (filtered.length > 30 ? " ..." : "");
          grp.appendChild(title);
          grp.appendChild(list);
          container.appendChild(grp);
        }

        if (shown === 0) {
          const empty = document.createElement("div");
          empty.className = "muted";
          empty.textContent = "No matching vehicles found.";
          container.appendChild(empty);
        }
      }

      async function loadCars() {
        try {
          const res = await fetch("/api/cars");
          allCarsData = await res.json();
          renderCars();
        } catch (err) {
          document.getElementById("cars-container").textContent = "Error loading /api/cars";
        }
      }

      document.getElementById("car-search").addEventListener("input", renderCars);
      document.getElementById("btn-cars").addEventListener("click", loadCars);

      document.getElementById("btn-clone").addEventListener("click", async () => {
        const mode = document.getElementById("clone-mode").value;
        const msgEl = document.getElementById("clone-status-msg");
        msgEl.textContent = "Triggering clone (" + mode + ")...";
        try {
          const res = await fetch("/api/clone", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ mode })
          });
          const data = await res.json();
          msgEl.textContent = res.ok ? ("Clone started: " + data.mode) : (data.detail || "Clone rejected");
          setTimeout(refreshHealth, 1200);
        } catch (err) {
          msgEl.textContent = "Clone request error";
        }
      });

      document.getElementById("btn-demo-start").addEventListener("click", async () => {
        await fetch("/api/demo/start", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ steps: 60, interval_ms: 150, source: "demo-replay" })
        });
      });

      document.getElementById("btn-demo-stop").addEventListener("click", async () => {
        await fetch("/api/demo/stop", { method: "POST" });
      });

      function connectWebSocket() {
        const dot = document.getElementById("ws-dot");
        const statusText = document.getElementById("ws-status-text");
        const ws = new WebSocket(baseWs + "?role=subscriber");
        ws.onopen = () => {
          dot.className = "dot ok";
          statusText.textContent = "WS: Live";
          refreshHealth();
        };
        ws.onmessage = (ev) => {
          try {
            const payload = JSON.parse(ev.data);
            if (payload && payload.vEgo !== undefined) {
              updateTelemetryUI(payload);
            }
          } catch (_) {}
        };
        ws.onclose = () => {
          dot.className = "dot err";
          statusText.textContent = "WS: Reconnecting...";
          setTimeout(connectWebSocket, 2500);
        };
      }

      refreshHealth();
      loadCars();
      connectWebSocket();
      setInterval(refreshHealth, 10000);
    })();
  </script>
</body>
</html>
"""


def create_app() -> FastAPI:
    """Create and configure the FastAPI application instance."""
    hub = TelemetryHub()
    clone_state: dict[str, Any] = {
        "running": False,
        "mode": None,
        "started_at": None,
        "finished_at": None,
        "returncode": None,
        "last_status": None,
        "output_tail": [],
    }
    background_tasks: dict[str, asyncio.Task[Any] | None] = {
        "clone": None,
        "demo": None,
    }

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        yield
        for task_key in ("demo", "clone"):
            task = background_tasks.get(task_key)
            if task and not task.done():
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    pass

    application = FastAPI(
        title="Teslangel OpenPilot Cloud Hub",
        version="0.1.0",
        description="Dynamic OpenPilot cloning, opendbc catalog, and WebSocket telemetry bridge for HF Spaces & MuJoCo.",
        lifespan=lifespan,
    )
    application.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
    )
    application.state.hub = hub
    application.state.clone_state = clone_state

    @application.get("/", response_class=HTMLResponse)
    async def index() -> HTMLResponse:
        return HTMLResponse(content=DASHBOARD_HTML)

    @application.get("/health")
    async def health() -> JSONResponse:
        env_info = collect_env_info()
        counts = hub.counts()
        return JSONResponse(
            {
                "status": "ok",
                "openpilot_present": env_info["openpilot"]["present"],
                "openpilot_dir": env_info["openpilot"]["dir"],
                "openpilot": env_info["openpilot"],
                "os": env_info["os"],
                "arch": env_info["arch"],
                "disk": {
                    "free_gb": env_info["free_disk_gb"],
                    "total_gb": env_info["total_disk_gb"],
                    "used_gb": env_info["used_disk_gb"],
                },
                "ram": {
                    "total_gb": env_info["ram_gb"],
                    "available_gb": env_info["available_ram_gb"],
                },
                "gpu": env_info["gpu"],
                "websocket_clients": counts["total"],
                "publishers_count": counts["publishers"],
                "subscribers_count": counts["subscribers"],
                "total_telemetry_frames": hub.total_ingested,
                "last_telemetry_at": hub.latest_frame.get("timestamp") if hub.latest_frame else None,
                "clone_state": {
                    **clone_state,
                    "allow_runtime_clone": is_runtime_clone_allowed(),
                },
            }
        )

    @application.get("/api/cars")
    async def api_cars(
        brand: Optional[str] = Query(default=None, max_length=64),
        q: Optional[str] = Query(default=None, max_length=64),
        limit: int = Query(default=1000, ge=1, le=5000),
    ) -> JSONResponse:
        openpilot_dir = resolve_openpilot_dir()
        result = scan_opendbc_cars(openpilot_dir, brand_filter=brand, query=q, limit=limit)
        return JSONResponse(result)

    @application.get("/api/clone")
    async def get_clone_status() -> JSONResponse:
        return JSONResponse(
            {
                **clone_state,
                "allow_runtime_clone": is_runtime_clone_allowed(),
                "openpilot_dir": str(resolve_openpilot_dir()),
            }
        )

    @application.post("/api/clone", status_code=202)
    async def trigger_clone(req: CloneRequest) -> JSONResponse:
        if not is_runtime_clone_allowed():
            raise HTTPException(
                status_code=403,
                detail="Runtime cloning is disabled. Set ALLOW_RUNTIME_CLONE=1 to enable.",
            )
        if clone_state["running"]:
            raise HTTPException(status_code=409, detail="A clone operation is already running.")
        if not CLONE_SCRIPT.is_file():
            raise HTTPException(status_code=500, detail=f"Missing clone script: {CLONE_SCRIPT}")
        bash_bin = find_bash_executable()
        if not bash_bin:
            raise HTTPException(status_code=500, detail="bash executable not found on host.")

        target_dir = resolve_openpilot_dir()
        cmd = [bash_bin, str(CLONE_SCRIPT), "--mode", req.mode, "--target", str(target_dir)]
        if req.no_pull:
            cmd.append("--no-pull")

        clone_state.update(
            {
                "running": True,
                "mode": req.mode,
                "started_at": time.time(),
                "finished_at": None,
                "returncode": None,
                "last_status": "running",
                "output_tail": [],
            }
        )

        async def _run_clone() -> None:
            proc: asyncio.subprocess.Process | None = None
            tail: deque[str] = deque(maxlen=50)
            try:
                proc = await asyncio.create_subprocess_exec(
                    *cmd,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.STDOUT,
                )
                assert proc.stdout is not None
                while True:
                    line = await proc.stdout.readline()
                    if not line:
                        break
                    tail.append(line.decode("utf-8", errors="replace").rstrip())
                rc = await proc.wait()
                clone_state["returncode"] = rc
                clone_state["last_status"] = "completed" if rc == 0 else f"failed (exit {rc})"
            except asyncio.CancelledError:
                if proc and proc.returncode is None:
                    proc.terminate()
                clone_state["last_status"] = "cancelled"
                raise
            except Exception as exc:
                clone_state["last_status"] = f"error: {exc}"
            finally:
                clone_state["running"] = False
                clone_state["finished_at"] = time.time()
                clone_state["output_tail"] = list(tail)

        background_tasks["clone"] = asyncio.create_task(_run_clone())
        return JSONResponse(
            status_code=202,
            content={
                "accepted": True,
                "mode": req.mode,
                "target_dir": str(target_dir),
                "clone_state": clone_state,
            },
        )

    @application.get("/api/telemetry/latest")
    async def telemetry_latest() -> JSONResponse:
        return JSONResponse(
            {
                "latest": hub.latest_frame,
                "total_ingested": hub.total_ingested,
                "history_size": len(hub.history),
            }
        )

    @application.post("/api/telemetry")
    async def ingest_telemetry(frame: TelemetryFrame) -> JSONResponse:
        payload = await hub.publish_frame(frame)
        return JSONResponse({"ok": True, "subscribers": hub.counts()["total"], "telemetry": payload})

    @application.post("/api/demo/start", status_code=202)
    async def start_demo_telemetry(req: Optional[DemoRequest] = None) -> JSONResponse:
        cfg = req or DemoRequest()
        prev_task = background_tasks.get("demo")
        if prev_task and not prev_task.done():
            prev_task.cancel()
            try:
                await prev_task
            except asyncio.CancelledError:
                pass

        first_frame = _build_demo_frame(0, cfg.source)
        await hub.publish_frame(first_frame)

        async def _demo_loop() -> None:
            for step in range(1, cfg.steps):
                await asyncio.sleep(cfg.interval_ms / 1000.0)
                await hub.publish_frame(_build_demo_frame(step, cfg.source))

        if cfg.steps > 1:
            background_tasks["demo"] = asyncio.create_task(_demo_loop())

        return JSONResponse(
            status_code=202,
            content={"started": True, "steps": cfg.steps, "interval_ms": cfg.interval_ms, "first_frame": first_frame.model_dump()},
        )

    @application.post("/api/demo/stop")
    async def stop_demo_telemetry() -> JSONResponse:
        task = background_tasks.get("demo")
        stopped = False
        if task and not task.done():
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass
            stopped = True
        return JSONResponse({"stopped": stopped})

    @application.websocket("/ws/telemetry")
    async def ws_telemetry(
        websocket: WebSocket,
        role: str = Query(default="auto"),
    ) -> None:
        normalized_role = role.strip().lower()
        if normalized_role not in ALLOWED_WS_ROLES:
            await websocket.close(code=1008, reason="Invalid role; expected publisher, subscriber, or auto")
            return

        await hub.connect(websocket, normalized_role)
        try:
            while True:
                raw_text = await websocket.receive_text()
                try:
                    data = json.loads(raw_text)
                except json.JSONDecodeError:
                    await websocket.send_json({"type": "error", "detail": "Invalid JSON payload"})
                    continue

                if isinstance(data, dict) and data.get("type") == "ping":
                    await websocket.send_json({"type": "pong", "ts": time.time()})
                    continue

                if normalized_role == "subscriber":
                    await websocket.send_json({"type": "error", "detail": "Subscriber role cannot publish telemetry"})
                    continue

                if not isinstance(data, dict):
                    await websocket.send_json({"type": "error", "detail": "Telemetry payload must be a JSON object"})
                    continue

                try:
                    frame = TelemetryFrame(**data)
                except Exception as exc:
                    await websocket.send_json({"type": "error", "detail": f"Invalid telemetry frame: {exc}"})
                    continue

                await hub.publish_frame(frame, exclude=websocket)
        except WebSocketDisconnect:
            pass
        finally:
            hub.disconnect(websocket)

    return application


app = create_app()


if __name__ == "__main__":
    import uvicorn

    port = int(os.environ.get("PORT", "7860"))
    uvicorn.run("app.server:app", host="0.0.0.0", port=port, reload=False)
