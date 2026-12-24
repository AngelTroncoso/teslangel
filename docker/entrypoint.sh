#!/usr/bin/env bash
set -euo pipefail

PORT="${PORT:-7860}"
OPENPILOT_DIR="${OPENPILOT_DIR:-/opt/openpilot}"
OPENPILOT_CLONE_MODE="${OPENPILOT_CLONE_MODE:-light}"
AUTO_CLONE_ON_START="${AUTO_CLONE_ON_START:-1}"
ENABLE_NOVNC="${ENABLE_NOVNC:-0}"
DISPLAY="${DISPLAY:-:99}"
XVFB_RESOLUTION="${XVFB_RESOLUTION:-1280x800x24}"
VNC_PORT="${VNC_PORT:-5900}"
NOVNC_PORT="${NOVNC_PORT:-6080}"

export OPENPILOT_DIR OPENPILOT_CLONE_MODE DISPLAY
export LIBGL_ALWAYS_SOFTWARE="${LIBGL_ALWAYS_SOFTWARE:-1}"

if [[ "${ENABLE_NOVNC}" == "1" ]]; then
  echo "[entrypoint] Starting Xvfb (${DISPLAY}, ${XVFB_RESOLUTION}) and noVNC on port ${NOVNC_PORT}..."
  if command -v Xvfb >/dev/null 2>&1; then
    Xvfb "${DISPLAY}" -screen 0 "${XVFB_RESOLUTION}" -ac +extension GLX +render -noreset -nolisten tcp >/tmp/xvfb.log 2>&1 &
    sleep 1
  else
    echo "[entrypoint] WARNING: Xvfb not installed; skipping virtual display." >&2
  fi

  if command -v x11vnc >/dev/null 2>&1; then
    x11vnc -display "${DISPLAY}" -rfbport "${VNC_PORT}" -nopw -forever -shared >/tmp/x11vnc.log 2>&1 &
  fi

  if command -v websockify >/dev/null 2>&1 && [[ -d /usr/share/novnc ]]; then
    websockify --web=/usr/share/novnc/ "${NOVNC_PORT}" "127.0.0.1:${VNC_PORT}" >/tmp/novnc.log 2>&1 &
  fi
fi

if [[ "${AUTO_CLONE_ON_START}" == "1" ]] && [[ ! -d "${OPENPILOT_DIR}/.git" ]]; then
  echo "[entrypoint] OpenPilot repository not present at ${OPENPILOT_DIR}; cloning (mode=${OPENPILOT_CLONE_MODE})..."
  if ! /app/scripts/clone_openpilot.sh --mode "${OPENPILOT_CLONE_MODE}" --target "${OPENPILOT_DIR}"; then
    echo "[entrypoint] WARNING: Initial OpenPilot clone failed; web server will still start." >&2
  fi
fi

cd /app
if [[ -x /opt/venv/bin/uvicorn ]]; then
  UVICORN_BIN="/opt/venv/bin/uvicorn"
else
  UVICORN_BIN="uvicorn"
fi

echo "[entrypoint] Launching FastAPI server on 0.0.0.0:${PORT}..."
exec "${UVICORN_BIN}" app.server:app --host 0.0.0.0 --port "${PORT}"
