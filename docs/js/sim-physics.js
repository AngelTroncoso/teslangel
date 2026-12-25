// Zero-dependency simulation physics, weather friction, TTC & session replay module
// Compatible with both native browser ES modules and Node.js test runners.

export const WEATHER_PRESETS = {
  clear: {
    id: "clear",
    labelEs: "Despejado",
    labelEn: "Clear",
    mu: 0.88,
    sensorRangeFactor: 1.0,
    maxDecel: 7.4,
    asphaltGlow: 0,
  },
  rain: {
    id: "rain",
    labelEs: "Lluvia",
    labelEn: "Rain",
    mu: 0.54,
    sensorRangeFactor: 0.82,
    maxDecel: 4.9,
    asphaltGlow: 0.25,
  },
  fog: {
    id: "fog",
    labelEs: "Niebla",
    labelEn: "Fog",
    mu: 0.68,
    sensorRangeFactor: 0.65,
    maxDecel: 5.8,
    asphaltGlow: 0.1,
  },
  night: {
    id: "night",
    labelEs: "Noche",
    labelEn: "Night",
    mu: 0.82,
    sensorRangeFactor: 0.78,
    maxDecel: 6.9,
    asphaltGlow: 0.12,
  },
};

export function getWeatherPreset(weatherId) {
  return WEATHER_PRESETS[weatherId] || WEATHER_PRESETS.clear;
}

/**
 * Physical stopping distance in meters: d = v*t_react + v^2 / (2 * mu * g)
 */
export function calcStoppingDistanceM(speedMs, weatherId = "clear", reactionSec = 0.22) {
  const v = Math.max(0, Number(speedMs) || 0);
  const preset = getWeatherPreset(weatherId);
  const decel = Math.max(2.0, preset.mu * 9.81 * 0.85);
  return Number((v * reactionSec + (v * v) / (2 * decel)).toFixed(1));
}

/**
 * Time-to-Collision (seconds) for closest in-lane hazard or active stop/red-light line.
 */
export function calcTtcSec(speedMs, detections = [], redLight = false, trafficSigns = []) {
  const v = Math.max(0, Number(speedMs) || 0);
  if (v < 0.4) return null;

  let minDist = Infinity;

  if (Array.isArray(detections)) {
    for (const d of detections) {
      if (!d) continue;
      const dist = Number(d.distanceM);
      const lat = Math.abs(Number(d.lateralOffsetM || 0));
      const inPath = lat <= 1.85 || d.kind === "pedestrian" || d.kind === "animal";
      if (Number.isFinite(dist) && dist > 0 && inPath && dist < minDist) {
        minDist = dist;
      }
    }
  }

  if (redLight) {
    minDist = Math.min(minDist, 16);
  }

  if (Array.isArray(trafficSigns)) {
    for (const s of trafficSigns) {
      if (s && s.kind === "stop") {
        const sd = Number(s.distanceM);
        if (Number.isFinite(sd) && sd > 0) {
          minDist = Math.min(minDist, sd);
        }
      }
    }
  }

  if (!Number.isFinite(minDist)) return null;
  const ttc = minDist / v;
  return ttc <= 12 ? Number(ttc.toFixed(1)) : null;
}

/**
 * Kinematic bicycle controller + curve comfort speed cap + weather-scaled braking.
 */
export function stepBicycleController({
  currentSpeedMs,
  targetSpeedMs,
  currentSteerDeg,
  headingErrNearRad,
  curveAbsRad,
  weatherId = "clear",
  dt = 0.1,
  wheelbaseM = 2.75,
}) {
  const preset = getWeatherPreset(weatherId);
  const v = Math.max(0, Number(currentSpeedMs) || 0);

  // Lateral comfort limit in curves scaled by road grip mu
  const maxLatAccel = 3.2 * preset.mu;
  const estCurvature = Math.max(0.0001, (Math.abs(Number(curveAbsRad) || 0)) / 14);
  const curveCapSpeed = estCurvature > 0.003 ? Math.sqrt(maxLatAccel / estCurvature) : 99;
  const effectiveTarget = Math.min(Math.max(0, Number(targetSpeedMs) || 0), curveCapSpeed);

  const rawAccel = (effectiveTarget - v) * 1.45;
  const maxAccel = 2.5 * Math.min(1, preset.mu + 0.15);
  const minDecel = -preset.maxDecel;
  const accelCmd = Math.max(minDecel, Math.min(maxAccel, rawAccel));
  const nextSpeed = Math.max(0, v + accelCmd * dt);

  // Kinematic steering rate clamp (deg/s) for smooth wheel motion
  const desiredSteerDeg = Math.max(-48, Math.min(48, ((Number(headingErrNearRad) || 0) * 180 / Math.PI) * 1.25));
  const maxSteerStep = 145 * dt;
  const steerDelta = Math.max(-maxSteerStep, Math.min(maxSteerStep, desiredSteerDeg - (Number(currentSteerDeg) || 0)));
  const nextSteerDeg = Number(((Number(currentSteerDeg) || 0) + steerDelta).toFixed(2));

  // Kinematic bicycle curvature: kappa = tan(wheel_angle) / wheelbase
  const wheelAngleRad = ((nextSteerDeg / 14.5) * Math.PI) / 180;
  const laneCurvature = Number((Math.tan(wheelAngleRad) / wheelbaseM).toFixed(6));

  return {
    nextSpeed: Number(nextSpeed.toFixed(3)),
    accelCmd: Number(accelCmd.toFixed(3)),
    steerDeg: nextSteerDeg,
    laneCurvature,
    stoppingDistM: calcStoppingDistanceM(nextSpeed, weatherId),
    mu: preset.mu,
  };
}

/**
 * Deterministic in-memory session recorder & replay validator (zero backend DB cost).
 */
export function createSessionRecorder(maxFrames = 600) {
  let frames = [];
  let recording = true;

  return {
    setRecording(enabled) {
      recording = Boolean(enabled);
    },
    isRecording() {
      return recording;
    },
    push(frame) {
      if (!recording || !frame || typeof frame !== "object") return;
      frames.push({
        t: Date.now(),
        vEgo: Number(frame.vEgo || 0),
        aEgo: Number(frame.aEgo || 0),
        steeringAngleDeg: Number(frame.steeringAngleDeg || 0),
        laneCurvature: Number(frame.laneCurvature || 0),
        curveNear: Number(frame.curveNear || 0),
        curveFar: Number(frame.curveFar || 0),
        engaged: Boolean(frame.engaged),
        mode: frame.mode === "highway" ? "highway" : "city",
        weather: typeof frame.weather === "string" ? frame.weather : "clear",
        speedLimitKmh: Number(frame.speedLimitKmh || 50),
        turnSignal: frame.turnSignal || "none",
        streetName: String(frame.streetName || ""),
        nextIntersectionDistM: Number(frame.nextIntersectionDistM ?? 99),
        leadDistance: frame.leadDistance != null ? Number(frame.leadDistance) : null,
        leftBlindspot: Boolean(frame.leftBlindspot),
        rightBlindspot: Boolean(frame.rightBlindspot),
        redLight: Boolean(frame.redLight),
        slowingReason: String(frame.slowingReason || ""),
        detections: Array.isArray(frame.detections) ? frame.detections.slice(0, 12) : [],
        trafficSigns: Array.isArray(frame.trafficSigns) ? frame.trafficSigns.slice(0, 6) : [],
        source: String(frame.source || "session"),
      });
      if (frames.length > maxFrames) {
        frames.shift();
      }
    },
    getFrames() {
      return frames;
    },
    size() {
      return frames.length;
    },
    clear() {
      frames = [];
    },
    load(importedFrames) {
      const checked = validateSessionLog(importedFrames);
      if (!checked.ok) return checked;
      frames = checked.frames.slice(-maxFrames);
      return { ok: true, count: frames.length };
    },
    exportPayload() {
      return {
        format: "teslangel-session-v1",
        exportedAt: new Date().toISOString(),
        frameCount: frames.length,
        frames,
      };
    },
  };
}

export function validateSessionLog(raw) {
  const list = Array.isArray(raw) ? raw : raw && Array.isArray(raw.frames) ? raw.frames : null;
  if (!list || list.length === 0) {
    return { ok: false, error: "El archivo no contiene frames válidos de telemetría." };
  }
  const clean = [];
  for (const item of list.slice(0, 2000)) {
    if (!item || typeof item !== "object") continue;
    const vEgo = Number(item.vEgo);
    const steeringAngleDeg = Number(item.steeringAngleDeg);
    if (!Number.isFinite(vEgo) || !Number.isFinite(steeringAngleDeg)) continue;
    clean.push({
      ...item,
      vEgo: Math.max(-50, Math.min(120, vEgo)),
      aEgo: Number.isFinite(Number(item.aEgo)) ? Number(item.aEgo) : 0,
      steeringAngleDeg: Math.max(-720, Math.min(720, steeringAngleDeg)),
      laneCurvature: Number.isFinite(Number(item.laneCurvature)) ? Number(item.laneCurvature) : 0,
      engaged: Boolean(item.engaged),
      mode: item.mode === "highway" ? "highway" : "city",
      weather: typeof item.weather === "string" ? item.weather : "clear",
      detections: Array.isArray(item.detections) ? item.detections.slice(0, 12) : [],
      trafficSigns: Array.isArray(item.trafficSigns) ? item.trafficSigns.slice(0, 6) : [],
    });
  }
  if (clean.length === 0) {
    return { ok: false, error: "No se encontraron frames válidos en el replay." };
  }
  return { ok: true, frames: clean };
}
