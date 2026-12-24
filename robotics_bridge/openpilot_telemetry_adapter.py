"""OpenPilot telemetry parsing, kinematic normalization, and non-blocking receivers.

Converts OpenPilot telemetry JSON (`vEgo`, `aEgo`, `steeringAngleDeg`,
`laneCurvature`, `engaged`, `timestamp`) into bounded physical vehicle targets
for the MuJoCo Studio vehicle simulation without blocking the physics thread.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable, Mapping
import dataclasses
import json
import logging
import math
import socket
import threading
import time
from typing import Any

import websockets

logger = logging.getLogger(__name__)

DEFAULT_UDP_HOST = "127.0.0.1"
DEFAULT_UDP_PORT = 9877
DEFAULT_WS_URL = "ws://127.0.0.1:7860/ws/telemetry?role=subscriber"


def _finite_float(value: Any, default: float = 0.0) -> float:
    """Coerces `value` to a finite float or returns `default`."""
    try:
        out = float(value)
    except (TypeError, ValueError):
        return default
    return out if math.isfinite(out) else default


def _clamp(value: float, low: float, high: float) -> float:
    """Clamps `value` to `[low, high]`."""
    return max(low, min(high, value))


@dataclasses.dataclass(frozen=True)
class VehicleParams:
    """Physical vehicle limits used to normalize OpenPilot commands."""

    wheelbase_m: float = 2.85
    wheel_radius_m: float = 0.34
    steering_ratio: float = 15.0
    max_steer_rad: float = 0.55
    max_speed_mps: float = 45.0
    max_lateral_offset_m: float = 1.8
    accel_preview_s: float = 0.1


@dataclasses.dataclass(frozen=True)
class OpenPilotTelemetry:
    """Raw parsed OpenPilot telemetry sample."""

    v_ego: float = 0.0
    a_ego: float = 0.0
    steering_angle_deg: float = 0.0
    lane_curvature: float = 0.0
    engaged: bool = False
    timestamp: float = 0.0
    lead_distance_m: float = 35.0
    source: str = "unknown"


@dataclasses.dataclass(frozen=True)
class VehicleControlTargets:
    """Normalized physical control targets for the MuJoCo ego vehicle."""

    steer_rad: float = 0.0
    target_speed_mps: float = 0.0
    wheel_angular_vel: float = 0.0
    lateral_offset_m: float = 0.0
    a_ego: float = 0.0
    engaged: bool = False
    lead_distance_m: float = 35.0
    timestamp: float = 0.0
    source: str = "unknown"


def parse_openpilot_payload(
    payload: str | bytes | Mapping[str, Any],
) -> OpenPilotTelemetry:
    """Parses a flat or nested OpenPilot telemetry JSON payload safely."""
    if isinstance(payload, bytes):
        data = json.loads(payload.decode("utf-8"))
    elif isinstance(payload, str):
        data = json.loads(payload)
    elif isinstance(payload, Mapping):
        data = dict(payload)
    else:
        raise TypeError(f"Unsupported payload type: {type(payload)!r}")

    if not isinstance(data, Mapping):
        raise ValueError("Telemetry payload must decode to a JSON object.")

    car_state = data.get("carState")
    car_map = car_state if isinstance(car_state, Mapping) else {}
    controls = data.get("controlsState")
    ctrl_map = controls if isinstance(controls, Mapping) else {}
    lateral = data.get("lateralPlan")
    lat_map = lateral if isinstance(lateral, Mapping) else {}

    def _pick(*keys: str, default: Any = 0.0) -> Any:
        for mapping in (data, car_map, ctrl_map, lat_map):
            for key in keys:
                if key in mapping and mapping[key] is not None:
                    return mapping[key]
        return default

    curvatures = lat_map.get("curvatures")
    default_curv = (
        curvatures[0]
        if isinstance(curvatures, (list, tuple)) and curvatures
        else 0.0
    )

    v_ego = _finite_float(_pick("vEgo", "v_ego", default=0.0))
    a_ego = _finite_float(_pick("aEgo", "a_ego", default=0.0))
    steering_deg = _finite_float(
        _pick("steeringAngleDeg", "steering_angle_deg", default=0.0)
    )
    curvature = _finite_float(
        _pick("laneCurvature", "lane_curvature", default=default_curv)
    )
    engaged_raw = _pick("engaged", "enabled", default=False)
    engaged = (
        engaged_raw.strip().lower() in ("1", "true", "yes", "on")
        if isinstance(engaged_raw, str)
        else bool(engaged_raw)
    )
    timestamp = _finite_float(
        _pick("timestamp", "t", default=time.time()), default=time.time()
    )
    lead_distance = _finite_float(
        _pick("leadDistance", "lead_distance_m", "dRel", default=35.0),
        default=35.0,
    )
    source = str(_pick("source", default="openpilot") or "openpilot")

    return OpenPilotTelemetry(
        v_ego=v_ego,
        a_ego=a_ego,
        steering_angle_deg=steering_deg,
        lane_curvature=curvature,
        engaged=engaged,
        timestamp=timestamp,
        lead_distance_m=_clamp(lead_distance, 4.0, 120.0),
        source=source,
    )


def normalize_telemetry(
    sample: OpenPilotTelemetry,
    params: VehicleParams | None = None,
) -> VehicleControlTargets:
    """Normalizes raw OpenPilot telemetry into bounded physical vehicle targets."""
    cfg = params or VehicleParams()
    safe_ratio = max(1.0, cfg.steering_ratio)
    safe_radius = max(0.05, cfg.wheel_radius_m)

    steer_from_wheel = math.radians(sample.steering_angle_deg) / safe_ratio
    curvature_steer = math.atan(cfg.wheelbase_m * sample.lane_curvature)

    if abs(sample.steering_angle_deg) > 1e-6:
        raw_steer = steer_from_wheel
    else:
        raw_steer = curvature_steer

    steer_rad = _clamp(raw_steer, -cfg.max_steer_rad, cfg.max_steer_rad)
    projected_speed = sample.v_ego + sample.a_ego * cfg.accel_preview_s
    target_speed_mps = _clamp(projected_speed, 0.0, cfg.max_speed_mps)
    wheel_angular_vel = target_speed_mps / safe_radius

    # Smooth lateral displacement cue derived from lane curvature & steering.
    raw_lateral = (
        18.0 * sample.lane_curvature
        + 0.35 * (steer_rad / max(0.05, cfg.max_steer_rad))
    )
    lateral_offset_m = _clamp(
        raw_lateral, -cfg.max_lateral_offset_m, cfg.max_lateral_offset_m
    )

    return VehicleControlTargets(
        steer_rad=steer_rad,
        target_speed_mps=target_speed_mps,
        wheel_angular_vel=wheel_angular_vel,
        lateral_offset_m=lateral_offset_m,
        a_ego=_clamp(sample.a_ego, -8.0, 6.0),
        engaged=sample.engaged,
        lead_distance_m=_clamp(sample.lead_distance_m, 4.0, 120.0),
        timestamp=sample.timestamp,
        source=sample.source,
    )


class SyntheticHighwayGenerator:
    """Deterministic OpenPilot S-curve & highway cruise telemetry generator."""

    def __init__(self, params: VehicleParams | None = None) -> None:
        self._params = params or VehicleParams()

    def sample(self, sim_time_s: float) -> OpenPilotTelemetry:
        """Generates a deterministic OpenPilot telemetry frame at `sim_time_s`."""
        t = max(0.0, float(sim_time_s))
        # Smooth S-curve curvature oscillation bounded for highway speeds.
        lane_curvature = 0.0085 * math.sin(0.45 * t) + 0.0035 * math.sin(0.9 * t)
        ackermann_rad = math.atan(self._params.wheelbase_m * lane_curvature)
        steering_angle_deg = math.degrees(
            ackermann_rad * self._params.steering_ratio
        )

        # Highway cruise between ~20 and ~28 m/s with smooth longitudinal accel.
        v_ego = 24.0 + 3.5 * math.sin(0.22 * t)
        a_ego = 3.5 * 0.22 * math.cos(0.22 * t)
        lead_distance_m = 28.0 + 8.0 * math.cos(0.18 * t)

        return OpenPilotTelemetry(
            v_ego=v_ego,
            a_ego=a_ego,
            steering_angle_deg=steering_angle_deg,
            lane_curvature=lane_curvature,
            engaged=True,
            timestamp=t,
            lead_distance_m=lead_distance_m,
            source="demo_highway",
        )

    def targets(self, sim_time_s: float) -> VehicleControlTargets:
        """Returns normalized vehicle targets for `sim_time_s`."""
        return normalize_telemetry(self.sample(sim_time_s), self._params)


class _LatestSampleBuffer:
    """Thread-safe latest-wins buffer for non-blocking physics consumption."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._latest_raw: OpenPilotTelemetry | None = None
        self._latest_targets: VehicleControlTargets | None = None
        self._received_mono: float = 0.0
        self._packet_count: int = 0
        self._last_error: str | None = None

    def put(
        self, raw: OpenPilotTelemetry, targets: VehicleControlTargets
    ) -> None:
        with self._lock:
            self._latest_raw = raw
            self._latest_targets = targets
            self._received_mono = time.monotonic()
            self._packet_count += 1
            self._last_error = None

    def set_error(self, err: str | None) -> None:
        with self._lock:
            self._last_error = err

    def get_latest(
        self, *, max_age_s: float | None = None
    ) -> tuple[OpenPilotTelemetry | None, VehicleControlTargets | None]:
        with self._lock:
            if self._latest_targets is None:
                return None, None
            if (
                max_age_s is not None
                and (time.monotonic() - self._received_mono) > max_age_s
            ):
                return None, None
            return self._latest_raw, self._latest_targets

    def stats(self) -> dict[str, Any]:
        with self._lock:
            age = (
                time.monotonic() - self._received_mono
                if self._received_mono > 0.0
                else None
            )
            return {
                "packet_count": self._packet_count,
                "age_sec": age,
                "last_error": self._last_error,
            }


def send_udp_telemetry(
    payload: Mapping[str, Any] | str | bytes,
    host: str = DEFAULT_UDP_HOST,
    port: int = DEFAULT_UDP_PORT,
) -> None:
    """Sends a JSON telemetry datagram to the local UDP bridge."""
    if isinstance(payload, bytes):
        data = payload
    elif isinstance(payload, str):
        data = payload.encode("utf-8")
    else:
        data = json.dumps(dict(payload)).encode("utf-8")
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.sendto(data, (host, port))


class UDPTelemetryReceiver:
    """Background UDP/JSON receiver pushing latest OpenPilot targets."""

    def __init__(
        self,
        host: str = DEFAULT_UDP_HOST,
        port: int = DEFAULT_UDP_PORT,
        params: VehicleParams | None = None,
    ) -> None:
        self._host = host
        self._port = int(port)
        self._params = params or VehicleParams()
        self._buffer = _LatestSampleBuffer()
        self._stop_event = threading.Event()
        self._sock: socket.socket | None = None
        self._thread: threading.Thread | None = None
        self._bound_port: int = 0

    @property
    def port(self) -> int:
        return self._bound_port

    def start(self) -> int:
        """Starts the UDP listener thread and returns the bound port."""
        if self._thread is not None and self._thread.is_alive():
            return self._bound_port
        self._stop_event.clear()
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.bind((self._host, self._port))
        sock.settimeout(0.2)
        self._sock = sock
        self._bound_port = int(sock.getsockname()[1])
        self._thread = threading.Thread(
            target=self._run, name="openpilot-udp-rx", daemon=True
        )
        self._thread.start()
        return self._bound_port

    def stop(self) -> None:
        """Stops the UDP listener thread and closes its socket."""
        self._stop_event.set()
        sock = self._sock
        self._sock = None
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass
        if self._thread is not None:
            self._thread.join(timeout=1.0)
            self._thread = None

    def get_latest(
        self, *, max_age_s: float | None = None
    ) -> tuple[OpenPilotTelemetry | None, VehicleControlTargets | None]:
        return self._buffer.get_latest(max_age_s=max_age_s)

    def stats(self) -> dict[str, Any]:
        return self._buffer.stats()

    def _run(self) -> None:
        while not self._stop_event.is_set():
            sock = self._sock
            if sock is None:
                break
            try:
                raw_bytes, _ = sock.recvfrom(65536)
            except TimeoutError:
                continue
            except OSError:
                if self._stop_event.is_set():
                    break
                continue
            try:
                telemetry = parse_openpilot_payload(raw_bytes)
                targets = normalize_telemetry(telemetry, self._params)
                self._buffer.put(telemetry, targets)
            except Exception as exc:  # pylint: disable=broad-exception-caught
                self._buffer.set_error(f"UDP parse error: {exc}")


async def subscribe_websocket_telemetry(
    ws_url: str,
    on_sample: Callable[[OpenPilotTelemetry, VehicleControlTargets], None],
    *,
    params: VehicleParams | None = None,
    stop_event: asyncio.Event | None = None,
    reconnect_delay_s: float = 1.0,
    max_reconnects: int | None = None,
    on_error: Callable[[str], None] | None = None,
) -> None:
    """Async WebSocket client receiving OpenPilot telemetry frames."""
    cfg = params or VehicleParams()
    attempts = 0
    while stop_event is None or not stop_event.is_set():
        try:
            async with websockets.connect(
                ws_url,
                open_timeout=5.0,
                ping_interval=15.0,
                ping_timeout=10.0,
            ) as ws:
                attempts = 0
                while stop_event is None or not stop_event.is_set():
                    try:
                        msg = await asyncio.wait_for(ws.recv(), timeout=0.5)
                    except TimeoutError:
                        continue
                    try:
                        telemetry = parse_openpilot_payload(msg)
                        targets = normalize_telemetry(telemetry, cfg)
                        on_sample(telemetry, targets)
                    except Exception as exc:  # pylint: disable=broad-exception-caught
                        if on_error is not None:
                            on_error(f"WebSocket payload error: {exc}")
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # pylint: disable=broad-exception-caught
            if on_error is not None:
                on_error(f"WebSocket connection error: {exc}")
            attempts += 1
            if max_reconnects is not None and attempts > max_reconnects:
                return
            if stop_event is not None and stop_event.is_set():
                return
            await asyncio.sleep(reconnect_delay_s)


class WebSocketTelemetryReceiver:
    """Background daemon-thread asyncio WebSocket telemetry subscriber."""

    def __init__(
        self,
        ws_url: str = DEFAULT_WS_URL,
        params: VehicleParams | None = None,
        reconnect_delay_s: float = 1.5,
    ) -> None:
        self._ws_url = ws_url
        self._params = params or VehicleParams()
        self._reconnect_delay_s = reconnect_delay_s
        self._buffer = _LatestSampleBuffer()
        self._thread: threading.Thread | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._stop_async: asyncio.Event | None = None
        self._started = threading.Event()

    @property
    def ws_url(self) -> str:
        return self._ws_url

    def start(self, ws_url: str | None = None) -> None:
        """Starts or restarts the background WebSocket subscriber thread."""
        if ws_url is not None and ws_url.strip():
            target_url = ws_url.strip()
            if self._thread is not None and self._thread.is_alive():
                if target_url == self._ws_url:
                    return
                self.stop()
            self._ws_url = target_url
        elif self._thread is not None and self._thread.is_alive():
            return

        self._started.clear()
        self._thread = threading.Thread(
            target=self._run_loop, name="openpilot-ws-rx", daemon=True
        )
        self._thread.start()
        self._started.wait(timeout=1.0)

    def stop(self) -> None:
        """Signals the background asyncio loop to stop cleanly."""
        loop = self._loop
        stop_ev = self._stop_async
        if loop is not None and stop_ev is not None and not loop.is_closed():
            loop.call_soon_threadsafe(stop_ev.set)
        if self._thread is not None:
            self._thread.join(timeout=1.5)
            self._thread = None
        self._loop = None
        self._stop_async = None

    def get_latest(
        self, *, max_age_s: float | None = None
    ) -> tuple[OpenPilotTelemetry | None, VehicleControlTargets | None]:
        return self._buffer.get_latest(max_age_s=max_age_s)

    def stats(self) -> dict[str, Any]:
        return self._buffer.stats()

    def _run_loop(self) -> None:
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        stop_ev = asyncio.Event()
        self._loop = loop
        self._stop_async = stop_ev
        self._started.set()
        try:
            loop.run_until_complete(
                subscribe_websocket_telemetry(
                    self._ws_url,
                    self._buffer.put,
                    params=self._params,
                    stop_event=stop_ev,
                    reconnect_delay_s=self._reconnect_delay_s,
                    on_error=self._buffer.set_error,
                )
            )
        finally:
            pending = asyncio.all_tasks(loop)
            for task in pending:
                task.cancel()
            if pending:
                loop.run_until_complete(
                    asyncio.gather(*pending, return_exceptions=True)
                )
            loop.close()


class TelemetryBridgeHub:
    """Combines UDP and WebSocket non-blocking telemetry streams for MuJoCo."""

    def __init__(
        self,
        *,
        udp_host: str = DEFAULT_UDP_HOST,
        udp_port: int = DEFAULT_UDP_PORT,
        ws_url: str = DEFAULT_WS_URL,
        params: VehicleParams | None = None,
    ) -> None:
        self._params = params or VehicleParams()
        self.udp = UDPTelemetryReceiver(
            host=udp_host, port=udp_port, params=self._params
        )
        self.ws = WebSocketTelemetryReceiver(
            ws_url=ws_url, params=self._params
        )
        self._udp_enabled = False
        self._ws_enabled = False

    def start(
        self,
        *,
        enable_udp: bool = True,
        enable_ws: bool = False,
        ws_url: str | None = None,
    ) -> None:
        """Starts the enabled background receivers without blocking."""
        if enable_udp and not self._udp_enabled:
            self.udp.start()
            self._udp_enabled = True
        if enable_ws:
            self.ws.start(ws_url=ws_url)
            self._ws_enabled = True
        elif self._ws_enabled:
            self.ws.stop()
            self._ws_enabled = False

    def stop(self) -> None:
        """Stops all background receivers."""
        if self._udp_enabled:
            self.udp.stop()
            self._udp_enabled = False
        if self._ws_enabled:
            self.ws.stop()
            self._ws_enabled = False

    def get_latest(
        self, *, max_age_s: float | None = 2.0
    ) -> tuple[OpenPilotTelemetry | None, VehicleControlTargets | None]:
        """Returns the newest fresh sample across WebSocket and UDP."""
        ws_raw, ws_tgt = (
            self.ws.get_latest(max_age_s=max_age_s)
            if self._ws_enabled
            else (None, None)
        )
        udp_raw, udp_tgt = (
            self.udp.get_latest(max_age_s=max_age_s)
            if self._udp_enabled
            else (None, None)
        )
        if ws_tgt is not None and udp_tgt is not None:
            ws_stats = self.ws.stats()
            udp_stats = self.udp.stats()
            ws_age = ws_stats["age_sec"] if ws_stats["age_sec"] is not None else 999.0
            udp_age = udp_stats["age_sec"] if udp_stats["age_sec"] is not None else 999.0
            return (ws_raw, ws_tgt) if ws_age <= udp_age else (udp_raw, udp_tgt)
        if ws_tgt is not None:
            return ws_raw, ws_tgt
        return udp_raw, udp_tgt

    def status_summary(self) -> dict[str, Any]:
        """Returns receiver packet counts and error metadata for UI display."""
        return {
            "udp_enabled": self._udp_enabled,
            "udp_port": self.udp.port,
            "udp": self.udp.stats(),
            "ws_enabled": self._ws_enabled,
            "ws_url": self.ws.ws_url,
            "ws": self.ws.stats(),
        }


def _parse_host_port(spec: str, default_host: str, default_port: int) -> tuple[str, int]:
    """Parses a 'host:port' string into (host, port)."""
    raw = spec.strip()
    if ":" not in raw:
        return (raw or default_host), default_port
    host_part, port_part = raw.rsplit(":", 1)
    return (host_part or default_host), int(port_part)


def main(argv: list[str] | None = None) -> int:
    """CLI bridge relaying WebSocket or demo OpenPilot telemetry to local UDP."""
    import argparse

    parser = argparse.ArgumentParser(
        description="Bridge OpenPilot WebSocket telemetry to local MuJoCo Studio UDP."
    )
    parser.add_argument(
        "--ws",
        default=DEFAULT_WS_URL,
        help=f"WebSocket subscriber URL (default: {DEFAULT_WS_URL})",
    )
    parser.add_argument(
        "--udp",
        default=f"{DEFAULT_UDP_HOST}:{DEFAULT_UDP_PORT}",
        help=f"Target UDP host:port (default: {DEFAULT_UDP_HOST}:{DEFAULT_UDP_PORT})",
    )
    parser.add_argument(
        "--demo",
        action="store_true",
        help="Generate synthetic highway telemetry locally instead of subscribing to --ws.",
    )
    parser.add_argument(
        "--hz",
        type=float,
        default=20.0,
        help="Forwarding / demo publish rate in Hz (default: 20.0).",
    )
    args = parser.parse_args(argv)

    udp_host, udp_port = _parse_host_port(args.udp, DEFAULT_UDP_HOST, DEFAULT_UDP_PORT)
    period_s = 1.0 / max(1.0, float(args.hz))

    if args.demo:
        gen = SyntheticHighwayGenerator()
        t0 = time.monotonic()
        print(f"[robotics_bridge] Streaming synthetic highway telemetry -> udp://{udp_host}:{udp_port}")
        try:
            while True:
                sample = gen.sample(time.monotonic() - t0)
                send_udp_telemetry(
                    {
                        "vEgo": sample.v_ego,
                        "aEgo": sample.a_ego,
                        "steeringAngleDeg": sample.steering_angle_deg,
                        "laneCurvature": sample.lane_curvature,
                        "engaged": sample.engaged,
                        "leadDistance": sample.lead_distance_m,
                        "source": sample.source,
                        "timestamp": time.time(),
                    },
                    host=udp_host,
                    port=udp_port,
                )
                time.sleep(period_s)
        except KeyboardInterrupt:
            return 0

    receiver = WebSocketTelemetryReceiver(ws_url=args.ws)
    receiver.start()
    print(f"[robotics_bridge] Relaying {args.ws} -> udp://{udp_host}:{udp_port}")
    last_ts = -1.0
    try:
        while True:
            raw, _targets = receiver.get_latest(max_age_s=2.0)
            if raw is not None and raw.timestamp != last_ts:
                last_ts = raw.timestamp
                send_udp_telemetry(
                    {
                        "vEgo": raw.v_ego,
                        "aEgo": raw.a_ego,
                        "steeringAngleDeg": raw.steering_angle_deg,
                        "laneCurvature": raw.lane_curvature,
                        "engaged": raw.engaged,
                        "leadDistance": raw.lead_distance_m,
                        "source": raw.source,
                        "timestamp": raw.timestamp,
                    },
                    host=udp_host,
                    port=udp_port,
                )
            time.sleep(period_s)
    except KeyboardInterrupt:
        return 0
    finally:
        receiver.stop()


if __name__ == "__main__":
    raise SystemExit(main())
