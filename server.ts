import cors from "cors";
import express, { type Request, type Response } from "express";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { WebSocket, WebSocketServer } from "ws";

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = __dirname;
const CLONE_SCRIPT = path.join(REPO_ROOT, "scripts", "clone_openpilot.sh");
const ALLOWED_WS_ROLES = new Set(["publisher", "subscriber", "auto"]);
const SKIP_CAR_DIRS = new Set(["__pycache__", "docs", "mock", "tests", ".git"]);
const PORT = Number(process.env.PORT || "3000") || 3000;

interface TelemetryPayload {
  vEgo: number;
  aEgo: number;
  steeringAngleDeg: number;
  laneCurvature: number;
  engaged: boolean;
  source: string;
  timestamp: number;
  [key: string]: unknown;
}

interface CloneState {
  running: boolean;
  mode: string | null;
  started_at: number | null;
  finished_at: number | null;
  returncode: number | null;
  last_status: string | null;
  output_tail: string[];
}

function nowSeconds(): number {
  return Date.now() / 1000;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function isRuntimeCloneAllowed(): boolean {
  const raw = (process.env.ALLOW_RUNTIME_CLONE || "").trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(raw)) return true;
  if (["0", "false", "no", "off"].includes(raw)) return false;
  return fs.existsSync("/.dockerenv") || Boolean(process.env.SPACE_ID);
}

function normalizeArch(rawArch: string): string {
  const lower = rawArch.trim().toLowerCase();
  if (["x86_64", "amd64", "x64"].includes(lower)) return "x86_64";
  if (["aarch64", "arm64"].includes(lower)) return "aarch64";
  return lower || "unknown";
}

function normalizeSystem(): string {
  const p = os.platform();
  if (p === "linux") return "Linux";
  if (p === "darwin") return "Darwin";
  if (p === "win32") return "Windows";
  return p || "Unknown";
}

function resolveOpenpilotDir(explicitDir?: string | null): string {
  if (explicitDir && explicitDir.trim()) {
    return path.resolve(explicitDir.trim());
  }
  const envDir = (process.env.OPENPILOT_DIR || "").trim();
  if (envDir) {
    return path.resolve(envDir);
  }
  if (fs.existsSync("/opt/openpilot")) {
    return "/opt/openpilot";
  }
  return path.join(process.cwd(), "openpilot");
}

function getRamInfoGb(): { total_gb: number; available_gb: number | null } {
  const totalBytes = os.totalmem();
  let availBytes: number | null = os.freemem();

  if (os.platform() === "linux" && fs.existsSync("/proc/meminfo")) {
    try {
      const meminfo = fs.readFileSync("/proc/meminfo", "utf-8");
      for (const line of meminfo.split("\n")) {
        if (line.startsWith("MemAvailable:")) {
          const kb = Number(line.split(/\s+/)[1]);
          if (Number.isFinite(kb)) {
            availBytes = kb * 1024;
          }
          break;
        }
      }
    } catch {
      // Fallback to os.freemem()
    }
  }

  const gib = 1024 ** 3;
  return {
    total_gb: round2(totalBytes / gib),
    available_gb: availBytes !== null ? round2(availBytes / gib) : null,
  };
}

function getDiskInfoGb(targetPath: string): {
  free_gb: number;
  total_gb: number;
  used_gb: number;
  probe: string;
} {
  let probe = targetPath;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) {
      probe = process.cwd();
      break;
    }
    probe = parent;
  }

  try {
    const stats = fs.statfsSync(probe);
    const gib = 1024 ** 3;
    const total = Number(stats.blocks) * Number(stats.bsize);
    const free = Number(stats.bavail) * Number(stats.bsize);
    const used = Math.max(0, total - Number(stats.bfree) * Number(stats.bsize));
    return {
      free_gb: round2(free / gib),
      total_gb: round2(total / gib),
      used_gb: round2(used / gib),
      probe,
    };
  } catch {
    return { free_gb: 0, total_gb: 0, used_gb: 0, probe };
  }
}

async function detectGpus(): Promise<{
  available: boolean;
  gpus: Array<{ name: string; memory_mb: number | null; driver_version: string | null }>;
  error: string | null;
}> {
  try {
    const { stdout } = await execFileAsync(
      "nvidia-smi",
      ["--query-gpu=name,memory.total,driver_version", "--format=csv,noheader,nounits"],
      { timeout: 3000 }
    );
    const gpus: Array<{ name: string; memory_mb: number | null; driver_version: string | null }> = [];
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split(",").map((p) => p.trim());
      const name = parts[0] || "Unknown GPU";
      const memParsed = parts[1] ? Number(parts[1]) : NaN;
      const memory_mb = Number.isFinite(memParsed) ? Math.trunc(memParsed) : null;
      const driver_version = parts[2] || null;
      gpus.push({ name, memory_mb, driver_version });
    }
    return { available: gpus.length > 0, gpus, error: null };
  } catch {
    return { available: false, gpus: [], error: null };
  }
}

function isDirNonEmpty(dirPath: string): boolean {
  try {
    const stat = fs.statSync(dirPath);
    if (!stat.isDirectory()) return false;
    return fs.readdirSync(dirPath).length > 0;
  } catch {
    return false;
  }
}

function inspectOpenpilotDir(openpilotDir: string): Record<string, unknown> {
  const exists = (() => {
    try {
      return fs.statSync(openpilotDir).isDirectory();
    } catch {
      return false;
    }
  })();

  const isGitRepo = exists && fs.existsSync(path.join(openpilotDir, ".git"));
  const hasOpendbc =
    exists &&
    [
      path.join(openpilotDir, "opendbc", "car"),
      path.join(openpilotDir, "opendbc_repo", "opendbc", "car"),
      path.join(openpilotDir, "opendbc"),
    ].some((candidate) => isDirNonEmpty(candidate));

  const hasVenv = exists && fs.existsSync(path.join(openpilotDir, ".venv"));
  const hasSconsBuild = exists && fs.existsSync(path.join(openpilotDir, ".sconsign.dblite"));
  const hasTools = exists && fs.existsSync(path.join(openpilotDir, "tools"));
  const present = Boolean(exists && (isGitRepo || hasOpendbc || hasTools));

  return {
    dir: openpilotDir,
    present,
    exists,
    is_git_repo: isGitRepo,
    git_branch: null,
    git_commit: null,
    has_opendbc: hasOpendbc,
    has_venv: hasVenv,
    has_scons_build: hasSconsBuild,
  };
}

async function collectEnvInfo(): Promise<Record<string, unknown>> {
  const resolvedDir = resolveOpenpilotDir();
  const system = normalizeSystem();
  const rawArch = os.arch();
  const arch = normalizeArch(rawArch);
  const disk = getDiskInfoGb(resolvedDir);
  const ram = getRamInfoGb();
  const gpu = await detectGpus();
  const openpilot = inspectOpenpilotDir(resolvedDir);

  return {
    os: system,
    os_release: os.release(),
    arch,
    raw_arch: rawArch,
    cpu_count: os.cpus().length || 1,
    free_disk_gb: disk.free_gb,
    total_disk_gb: disk.total_gb,
    used_disk_gb: disk.used_gb,
    ram_gb: ram.total_gb,
    available_ram_gb: ram.available_gb,
    gpu,
    openpilot,
  };
}

function validateTelemetryFrame(raw: unknown): { ok: true; data: TelemetryPayload } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Telemetry payload must be a JSON object" };
  }
  const obj = raw as Record<string, unknown>;

  const numField = (key: string, def: number, min: number, max: number): number | string => {
    const val = obj[key] === undefined ? def : Number(obj[key]);
    if (!Number.isFinite(val)) return `${key} must be a finite number`;
    if (val < min || val > max) return `${key} must be between ${min} and ${max}`;
    return val;
  };

  const vEgo = numField("vEgo", 0.0, -50.0, 120.0);
  if (typeof vEgo === "string") return { ok: false, error: vEgo };

  const aEgo = numField("aEgo", 0.0, -30.0, 30.0);
  if (typeof aEgo === "string") return { ok: false, error: aEgo };

  const steeringAngleDeg = numField("steeringAngleDeg", 0.0, -720.0, 720.0);
  if (typeof steeringAngleDeg === "string") return { ok: false, error: steeringAngleDeg };

  const laneCurvature = numField("laneCurvature", 0.0, -1.0, 1.0);
  if (typeof laneCurvature === "string") return { ok: false, error: laneCurvature };

  const tsRaw = obj.timestamp === undefined ? nowSeconds() : Number(obj.timestamp);
  if (!Number.isFinite(tsRaw)) return { ok: false, error: "timestamp must be a finite number" };

  let engaged = true;
  if (obj.engaged !== undefined) {
    if (typeof obj.engaged === "boolean") {
      engaged = obj.engaged;
    } else if (typeof obj.engaged === "string") {
      engaged = ["1", "true", "yes", "on"].includes(obj.engaged.trim().toLowerCase());
    } else {
      engaged = Boolean(obj.engaged);
    }
  }

  const sourceRaw = obj.source === undefined ? "unknown" : String(obj.source);
  if (sourceRaw.length < 1 || sourceRaw.length > 64) {
    return { ok: false, error: "source must be between 1 and 64 characters" };
  }

  return {
    ok: true,
    data: {
      ...obj,
      vEgo,
      aEgo,
      steeringAngleDeg,
      laneCurvature,
      engaged,
      source: sourceRaw,
      timestamp: tsRaw,
    },
  };
}

function buildDemoFrame(step: number, source: string, mode: "highway" | "city" = "highway"): TelemetryPayload {
  const phase = step * 0.25;
  const cycle = step % 80;

  if (mode === "city") {
    const turnActive = cycle >= 18 && cycle <= 32;
    const pedActive = cycle >= 38 && cycle <= 52;
    const cyclistActive = cycle >= 56 && cycle <= 70;
    const sidePassActive = cycle >= 6 && cycle <= 16;

    let vEgo = 11.5 + 1.4 * Math.sin(phase * 0.4); // ~41 km/h urban cruise
    let aEgo = 0.35 * Math.cos(phase * 0.4);
    let steerDeg = 8.0 * Math.sin(phase * 0.7);

    if (turnActive) {
      const p = (cycle - 18) / 14;
      vEgo = 5.4 + 3.5 * Math.abs(Math.cos(p * Math.PI));
      aEgo = p < 0.5 ? -2.2 : 1.5;
      steerDeg = 42.0 * Math.sin(p * Math.PI);
    }

    if (pedActive) {
      const p = (cycle - 38) / 14;
      vEgo = Math.max(0.8, 10.5 - 9.7 * Math.sin(p * Math.PI));
      aEgo = p < 0.5 ? -3.8 : 2.1;
    }

    const curvature = Math.round((steerDeg * 0.00055) * 1e6) / 1e6;
    const leadDist = round2(22.0 + 5.0 * Math.cos(phase * 0.45));

    const detections: Array<Record<string, unknown>> = [
      {
        id: "city-lead-1",
        kind: "sedan",
        distanceM: leadDist,
        lateralOffsetM: round2(0.25 * Math.sin(phase)),
        alert: leadDist < 14,
      },
    ];

    if (pedActive) {
      const p = (cycle - 38) / 14;
      detections.push({
        id: "city-ped-1",
        kind: "pedestrian",
        distanceM: round2(13.0 - 3.5 * Math.sin(p * Math.PI)),
        lateralOffsetM: round2(-3.0 + 6.0 * p),
        alert: true,
      });
    }

    if (cyclistActive) {
      const p = (cycle - 56) / 14;
      detections.push({
        id: "city-cyc-1",
        kind: "cyclist",
        distanceM: round2(15.0 + 8.0 * p),
        lateralOffsetM: 2.1,
        alert: p < 0.4,
      });
    }

    if (sidePassActive) {
      const p = (cycle - 6) / 10;
      detections.push({
        id: "city-side-1",
        kind: "suv",
        distanceM: round2(7.0 + 14.0 * p),
        lateralOffsetM: -3.3,
        alert: p < 0.5,
      });
    }

    const trafficSigns: Array<Record<string, unknown>> = [];
    let speedLimitKmh = 50;
    let turnSignal: "left" | "right" | "none" = "none";

    if (turnActive) {
      turnSignal = steerDeg >= 0 ? "right" : "left";
      trafficSigns.push({
        id: "sign-turn",
        kind: steerDeg >= 0 ? "turn_right" : "turn_left",
        distanceM: round2(Math.max(6, 26 - (cycle - 18) * 1.4)),
        label: steerDeg >= 0 ? "DOBLAR DER" : "DOBLAR IZQ",
      });
    }
    if (pedActive) {
      speedLimitKmh = 30;
      trafficSigns.push({
        id: "sign-ped",
        kind: "pedestrian_crossing",
        distanceM: round2(Math.max(5, 22 - (cycle - 38) * 1.1)),
        label: "CRUCE PEATONAL",
      });
    }
    if (cycle >= 70 && cycle <= 79) {
      vEgo = Math.max(0, (75 - cycle) * 1.6);
      aEgo = cycle < 75 ? -3.1 : 0;
      trafficSigns.push({
        id: "sign-stop",
        kind: "stop",
        distanceM: round2(Math.max(3, 18 - (cycle - 70) * 1.8)),
        label: "PARE",
      });
    }

    return {
      vEgo: round3(vEgo),
      aEgo: round3(aEgo),
      steeringAngleDeg: round3(steerDeg),
      laneCurvature: curvature,
      engaged: true,
      source,
      mode: "city",
      speedLimitKmh,
      turnSignal,
      timestamp: nowSeconds(),
      leadDistance: leadDist,
      leadDistanceM: leadDist,
      leftBlindspot: sidePassActive && cycle <= 11,
      rightBlindspot: cyclistActive && cycle <= 62,
      detections,
      trafficSigns,
    };
  }

  // Highway mode
  const animalActive = cycle >= 28 && cycle <= 42;
  const leftPassActive = cycle >= 8 && cycle <= 22;
  const rightPassActive = cycle >= 50 && cycle <= 66;

  let vEgo = 26.5 + 2.5 * Math.sin(phase * 0.5); // ~95 km/h
  let aEgo = 0.65 * Math.cos(phase * 0.5);
  let steerDeg = 12.0 * Math.sin(phase);

  if (animalActive) {
    const p = (cycle - 28) / 14;
    vEgo = Math.max(10.5, 26.0 - 15.5 * Math.sin(p * Math.PI));
    aEgo = p < 0.5 ? -4.1 : 2.3;
    steerDeg += 7.5 * Math.sin(p * Math.PI);
  }

  const curvature = Math.round((0.0022 * Math.sin(phase) + (steerDeg - 12.0 * Math.sin(phase)) * 0.00012) * 1e6) / 1e6;
  const leadDist = round2(42.0 + 8.0 * Math.cos(phase * 0.4));

  const detections: Array<Record<string, unknown>> = [
    {
      id: "hwy-lead-1",
      kind: "suv",
      distanceM: leadDist,
      lateralOffsetM: round2(0.35 * Math.sin(phase)),
      alert: leadDist < 24,
    },
  ];

  const trafficSigns: Array<Record<string, unknown>> = [];
  if (animalActive) {
    const p = (cycle - 28) / 14;
    detections.push({
      id: "hwy-deer-1",
      kind: "animal",
      distanceM: round2(26.0 - 5.0 * Math.sin(p * Math.PI)),
      lateralOffsetM: round2(-3.8 + 7.6 * p),
      alert: true,
    });
    trafficSigns.push({
      id: "sign-deer",
      kind: "animal_crossing",
      distanceM: round2(Math.max(8, 40 - (cycle - 28) * 2.1)),
      label: "FAUNA SILVESTRE",
    });
  }

  if (leftPassActive) {
    const p = (cycle - 8) / 14;
    detections.push({
      id: "hwy-side-left-1",
      kind: "truck",
      distanceM: round2(8.0 + 32.0 * p),
      lateralOffsetM: -3.6,
      alert: p < 0.45,
    });
  }

  if (rightPassActive) {
    const p = (cycle - 50) / 16;
    detections.push({
      id: "hwy-side-right-1",
      kind: "sedan",
      distanceM: round2(34.0 - 24.0 * p),
      lateralOffsetM: 3.6,
      alert: p > 0.55,
    });
  }

  return {
    vEgo: round3(vEgo),
    aEgo: round3(aEgo),
    steeringAngleDeg: round3(steerDeg),
    laneCurvature: curvature,
    engaged: true,
    source,
    mode: "highway",
    speedLimitKmh: 110,
    turnSignal: Math.abs(steerDeg) > 10 ? (steerDeg > 0 ? "right" : "left") : "none",
    timestamp: nowSeconds(),
    leadDistance: leadDist,
    leadDistanceM: leadDist,
    leftBlindspot: leftPassActive && cycle <= 15,
    rightBlindspot: rightPassActive && cycle >= 58,
    detections,
    trafficSigns,
  };
}

function extractCarModelsFromValuesPy(valuesFile: string): string[] {
  let source = "";
  try {
    source = fs.readFileSync(valuesFile, "utf-8");
  } catch {
    return [];
  }

  const models: string[] = [];
  const seen = new Set<string>();
  const add = (label: string) => {
    const cleaned = label.trim().replace(/\s+/g, " ");
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      models.push(cleaned);
    }
  };

  const lines = source.split(/\r?\n/);
  let inCarClass = false;
  let carIndent = 0;

  for (const line of lines) {
    const classMatch = line.match(/^(\s*)class\s+CAR\b/);
    if (classMatch) {
      inCarClass = true;
      carIndent = classMatch[1].length;
      continue;
    }
    if (!inCarClass) continue;

    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const indent = line.length - line.trimStart().length;
    if (indent <= carIndent && !trimmed.startsWith("@")) {
      inCarClass = false;
      continue;
    }

    const assignMatch = trimmed.match(/^([A-Za-z0-9_]+)\s*(?::[^=]+)?=\s*(.+)$/);
    if (!assignMatch) continue;
    const targetName = assignMatch[1];
    const rhs = assignMatch[2].trim();
    if (targetName.startsWith("_")) continue;

    const docMatches = [...rhs.matchAll(/(?:CarDocs|CarInfo)\(\s*(?:name\s*=\s*)?["']([^"']+)["']/g)];
    if (docMatches.length > 0) {
      for (const m of docMatches) add(m[1]);
    } else {
      const strMatch = rhs.match(/^["']([^"']+)["']$/);
      if (strMatch) {
        add(strMatch[1]);
      } else {
        add(targetName);
      }
    }
  }

  return models;
}

function scanDbcFiles(dbcDirs: string[]): Record<string, string[]> {
  const byBrand: Record<string, string[]> = {};
  for (const dbcDir of dbcDirs) {
    try {
      if (!fs.statSync(dbcDir).isDirectory()) continue;
      const entries = fs.readdirSync(dbcDir).filter((f) => f.endsWith(".dbc")).sort();
      for (const file of entries) {
        const stem = file.slice(0, -4);
        if (!stem || stem.startsWith("_")) continue;
        const brand = stem.split("_", 1)[0].toLowerCase();
        const label = stem.replace(/_generated$/, "").replace(/_/g, " ").trim();
        if (!byBrand[brand]) byBrand[brand] = [];
        if (!byBrand[brand].includes(label)) {
          byBrand[brand].push(label);
        }
      }
    } catch {
      continue;
    }
  }
  return byBrand;
}

function scanOpendbcCars(
  openpilotDir: string,
  brandFilter?: string | null,
  query?: string | null,
  limit = 1000
): Record<string, unknown> {
  const opStatus = inspectOpenpilotDir(openpilotDir);
  if (!opStatus.present) {
    return {
      cloned: false,
      opendbc_present: false,
      openpilot_dir: openpilotDir,
      source_path: null,
      brands_count: 0,
      models_count: 0,
      total_brands: 0,
      total_models: 0,
      brands: {},
      message: "OpenPilot is not cloned yet. Run scripts/clone_openpilot.sh or trigger POST /api/clone.",
    };
  }

  const carDirCandidates = [
    path.join(openpilotDir, "opendbc", "car"),
    path.join(openpilotDir, "opendbc_repo", "opendbc", "car"),
    path.join(openpilotDir, "selfdrive", "car"),
  ];
  const dbcDirCandidates = [
    path.join(openpilotDir, "opendbc", "dbc"),
    path.join(openpilotDir, "opendbc_repo", "opendbc", "dbc"),
    path.join(openpilotDir, "opendbc"),
  ];

  const allBrands: Record<string, string[]> = {};
  let sourcePath: string | null = null;

  for (const carRoot of carDirCandidates) {
    try {
      if (!fs.statSync(carRoot).isDirectory()) continue;
      const entries = fs.readdirSync(carRoot).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
      for (const name of entries) {
        if (SKIP_CAR_DIRS.has(name) || name.startsWith(".")) continue;
        const entryPath = path.join(carRoot, name);
        if (!fs.statSync(entryPath).isDirectory()) continue;
        const valuesPy = path.join(entryPath, "values.py");
        if (fs.existsSync(valuesPy)) {
          const models = extractCarModelsFromValuesPy(valuesPy);
          if (models.length > 0) {
            allBrands[name.toLowerCase()] = models;
          }
        }
      }
      if (Object.keys(allBrands).length > 0) {
        sourcePath = carRoot;
        break;
      }
    } catch {
      continue;
    }
  }

  const dbcBrands = scanDbcFiles(dbcDirCandidates);
  for (const [brand, models] of Object.entries(dbcBrands)) {
    if (!allBrands[brand]) {
      allBrands[brand] = models;
      if (sourcePath === null) {
        sourcePath = dbcDirCandidates.find((d) => fs.existsSync(d)) || openpilotDir;
      }
    }
  }

  if (Object.keys(allBrands).length === 0) {
    return {
      cloned: true,
      opendbc_present: false,
      openpilot_dir: openpilotDir,
      source_path: sourcePath,
      brands_count: 0,
      models_count: 0,
      total_brands: 0,
      total_models: 0,
      brands: {},
      message:
        "OpenPilot repository exists, but opendbc car definitions were not populated " +
        "(e.g., light clone without submodule). Use 'sim' mode or init opendbc.",
    };
  }

  const totalBrands = Object.keys(allBrands).length;
  const totalModels = Object.values(allBrands).reduce((acc, arr) => acc + arr.length, 0);

  const brandQ = brandFilter ? brandFilter.trim().toLowerCase() : null;
  const textQ = query ? query.trim().toLowerCase() : null;

  const filtered: Record<string, string[]> = {};
  let remaining = Math.max(limit, 1);

  for (const brand of Object.keys(allBrands).sort()) {
    if (brandQ && brand !== brandQ) continue;
    const models = allBrands[brand];
    const matched = textQ
      ? brand.includes(textQ)
        ? models
        : models.filter((m) => m.toLowerCase().includes(textQ))
      : models;

    if (matched.length === 0) continue;
    if (remaining <= 0) break;
    const sliced = matched.slice(0, remaining);
    filtered[brand] = sliced;
    remaining -= sliced.length;
  }

  const filteredModels = Object.values(filtered).reduce((acc, arr) => acc + arr.length, 0);
  return {
    cloned: true,
    opendbc_present: true,
    openpilot_dir: openpilotDir,
    source_path: sourcePath,
    brands_count: Object.keys(filtered).length,
    models_count: filteredModels,
    total_brands: totalBrands,
    total_models: totalModels,
    brands: filtered,
    message: `Loaded ${totalModels} models across ${totalBrands} brands from opendbc.`,
  };
}

class TelemetryHub {
  clients = new Map<WebSocket, string>();
  latestFrame: TelemetryPayload | null = null;
  history: TelemetryPayload[] = [];
  totalIngested = 0;

  counts(): { total: number; publishers: number; subscribers: number; auto: number } {
    let publishers = 0;
    let subscribers = 0;
    let auto = 0;
    for (const role of this.clients.values()) {
      if (role === "publisher") publishers += 1;
      else if (role === "subscriber") subscribers += 1;
      else auto += 1;
    }
    return {
      total: this.clients.size,
      publishers,
      subscribers,
      auto,
    };
  }

  connect(ws: WebSocket, role: string): void {
    this.clients.set(ws, role);
  }

  disconnect(ws: WebSocket): void {
    this.clients.delete(ws);
  }

  publishFrame(frame: TelemetryPayload, exclude: WebSocket | null = null): TelemetryPayload {
    this.latestFrame = frame;
    this.history.push(frame);
    if (this.history.length > 120) {
      this.history.shift();
    }
    this.totalIngested += 1;
    this.broadcast(frame, exclude);
    return frame;
  }

  broadcast(payload: TelemetryPayload, exclude: WebSocket | null = null): number {
    let delivered = 0;
    const encoded = JSON.stringify(payload);
    for (const [client, role] of Array.from(this.clients.entries())) {
      if (client === exclude) continue;
      if (role === "publisher") continue;
      if (client.readyState !== WebSocket.OPEN) {
        this.disconnect(client);
        continue;
      }
      try {
        client.send(encoded);
        delivered += 1;
      } catch {
        this.disconnect(client);
      }
    }
    return delivered;
  }
}

const DASHBOARD_HTML = `<!DOCTYPE html>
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
          cars_placeholder: "Pulsa \\"Escanear opendbc\\" para listar marcas y modelos soportados.",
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
          cars_placeholder: "Click \\"Scan opendbc\\" to list supported car brands and models.",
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
          document.getElementById("health-pill").textContent = "OK · " + (window.location.port || (window.location.protocol === "https:" ? "443" : "3000"));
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
`;

const app = express();
app.use(cors({ origin: "*", credentials: false }));
app.use(express.json());

const hub = new TelemetryHub();
const cloneState: CloneState = {
  running: false,
  mode: null,
  started_at: null,
  finished_at: null,
  returncode: null,
  last_status: null,
  output_tail: [],
};

let demoTimer: NodeJS.Timeout | null = null;
let cloneProc: ChildProcess | null = null;

function stopDemoLoop(): boolean {
  if (demoTimer !== null) {
    clearInterval(demoTimer);
    demoTimer = null;
    return true;
  }
  return false;
}

app.get("/", (_req: Request, res: Response) => {
  const portalPath = path.join(REPO_ROOT, "docs", "index.html");
  if (fs.existsSync(portalPath)) {
    res.sendFile(portalPath);
  } else {
    res.type("html").send(DASHBOARD_HTML);
  }
});

app.get("/portal", (_req: Request, res: Response) => {
  const portalPath = path.join(REPO_ROOT, "docs", "index.html");
  if (fs.existsSync(portalPath)) {
    res.sendFile(portalPath);
  } else {
    res.redirect("/");
  }
});

app.get("/health", async (_req: Request, res: Response) => {
  const envInfo = await collectEnvInfo();
  const counts = hub.counts();
  const openpilot = envInfo.openpilot as Record<string, unknown>;
  res.json({
    status: "ok",
    openpilot_present: openpilot.present,
    openpilot_dir: openpilot.dir,
    openpilot,
    os: envInfo.os,
    arch: envInfo.arch,
    disk: {
      free_gb: envInfo.free_disk_gb,
      total_gb: envInfo.total_disk_gb,
      used_gb: envInfo.used_disk_gb,
    },
    ram: {
      total_gb: envInfo.ram_gb,
      available_gb: envInfo.available_ram_gb,
    },
    gpu: envInfo.gpu,
    websocket_clients: counts.total,
    publishers_count: counts.publishers,
    subscribers_count: counts.subscribers,
    total_telemetry_frames: hub.totalIngested,
    last_telemetry_at: hub.latestFrame ? hub.latestFrame.timestamp : null,
    clone_state: {
      ...cloneState,
      allow_runtime_clone: isRuntimeCloneAllowed(),
    },
  });
});

app.get("/api/cars", (req: Request, res: Response) => {
  const brand = typeof req.query.brand === "string" ? req.query.brand.slice(0, 64) : null;
  const q = typeof req.query.q === "string" ? req.query.q.slice(0, 64) : null;
  const limitRaw = typeof req.query.limit === "string" ? Number(req.query.limit) : 1000;
  const limit = Number.isFinite(limitRaw) ? Math.min(5000, Math.max(1, Math.trunc(limitRaw))) : 1000;

  const openpilotDir = resolveOpenpilotDir();
  res.json(scanOpendbcCars(openpilotDir, brand, q, limit));
});

app.get("/api/clone", (_req: Request, res: Response) => {
  res.json({
    ...cloneState,
    allow_runtime_clone: isRuntimeCloneAllowed(),
    openpilot_dir: resolveOpenpilotDir(),
  });
});

app.post("/api/clone", (req: Request, res: Response) => {
  if (!isRuntimeCloneAllowed()) {
    res.status(403).json({
      detail: "Runtime cloning is disabled. Set ALLOW_RUNTIME_CLONE=1 to enable.",
    });
    return;
  }
  if (cloneState.running) {
    res.status(409).json({ detail: "A clone operation is already running." });
    return;
  }

  const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
  const mode = body.mode === undefined ? "light" : String(body.mode);
  const noPull = Boolean(body.no_pull);

  if (mode !== "light" && mode !== "sim") {
    res.status(422).json({ detail: "Invalid mode; expected 'light' or 'sim'." });
    return;
  }

  if (!fs.existsSync(CLONE_SCRIPT)) {
    res.status(500).json({ detail: `Missing clone script: ${CLONE_SCRIPT}` });
    return;
  }

  const targetDir = resolveOpenpilotDir();
  const args = [CLONE_SCRIPT, "--mode", mode, "--target", targetDir];
  if (noPull) args.push("--no-pull");

  cloneState.running = true;
  cloneState.mode = mode;
  cloneState.started_at = nowSeconds();
  cloneState.finished_at = null;
  cloneState.returncode = null;
  cloneState.last_status = "running";
  cloneState.output_tail = [];

  const tail: string[] = [];
  const pushLine = (line: string) => {
    tail.push(line);
    if (tail.length > 50) tail.shift();
  };

  try {
    cloneProc = spawn("bash", args, { stdio: ["ignore", "pipe", "pipe"] });
    const handleChunk = (chunk: Buffer) => {
      for (const line of chunk.toString("utf-8").split(/\r?\n/)) {
        if (line.trim()) pushLine(line);
      }
    };
    cloneProc.stdout?.on("data", handleChunk);
    cloneProc.stderr?.on("data", handleChunk);
    cloneProc.on("error", (err) => {
      cloneState.last_status = `error: ${err.message}`;
      cloneState.running = false;
      cloneState.finished_at = nowSeconds();
      cloneState.output_tail = tail;
      cloneProc = null;
    });
    cloneProc.on("close", (code) => {
      cloneState.returncode = code;
      cloneState.last_status = code === 0 ? "completed" : `failed (exit ${code ?? -1})`;
      cloneState.running = false;
      cloneState.finished_at = nowSeconds();
      cloneState.output_tail = tail;
      cloneProc = null;
    });
  } catch (err) {
    cloneState.running = false;
    cloneState.finished_at = nowSeconds();
    cloneState.last_status = `error: ${err instanceof Error ? err.message : String(err)}`;
  }

  res.status(202).json({
    accepted: true,
    mode,
    target_dir: targetDir,
    clone_state: cloneState,
  });
});

app.get("/api/telemetry/latest", (_req: Request, res: Response) => {
  res.json({
    latest: hub.latestFrame,
    total_ingested: hub.totalIngested,
    history_size: hub.history.length,
  });
});

app.post("/api/telemetry", (req: Request, res: Response) => {
  const validated = validateTelemetryFrame(req.body);
  if (!validated.ok) {
    res.status(422).json({ detail: validated.error });
    return;
  }
  const payload = hub.publishFrame(validated.data);
  res.json({
    ok: true,
    subscribers: hub.counts().total,
    telemetry: payload,
  });
});

app.post("/api/demo/start", (req: Request, res: Response) => {
  const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
  const stepsRaw = body.steps === undefined ? 60 : Number(body.steps);
  const intervalRaw = body.interval_ms === undefined ? 150 : Number(body.interval_ms);
  const source = body.source === undefined ? "demo-replay" : String(body.source);
  const mode: "highway" | "city" = body.mode === "city" ? "city" : "highway";

  if (!Number.isFinite(stepsRaw) || stepsRaw < 1 || stepsRaw > 600) {
    res.status(422).json({ detail: "steps must be between 1 and 600" });
    return;
  }
  if (!Number.isFinite(intervalRaw) || intervalRaw < 20 || intervalRaw > 2000) {
    res.status(422).json({ detail: "interval_ms must be between 20 and 2000" });
    return;
  }
  if (source.length < 1 || source.length > 64) {
    res.status(422).json({ detail: "source must be between 1 and 64 characters" });
    return;
  }

  const steps = Math.trunc(stepsRaw);
  const intervalMs = Math.trunc(intervalRaw);

  stopDemoLoop();

  const firstFrame = buildDemoFrame(0, source, mode);
  hub.publishFrame(firstFrame);

  if (steps > 1) {
    let step = 1;
    demoTimer = setInterval(() => {
      if (step >= steps) {
        stopDemoLoop();
        return;
      }
      hub.publishFrame(buildDemoFrame(step, source, mode));
      step += 1;
    }, intervalMs);
  }

  res.status(202).json({
    started: true,
    steps,
    interval_ms: intervalMs,
    mode,
    first_frame: firstFrame,
  });
});

app.post("/api/demo/stop", (_req: Request, res: Response) => {
  const stopped = stopDemoLoop();
  res.json({ stopped });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

server.on("upgrade", (request, socket, head) => {
  const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
  if (url.pathname !== "/ws/telemetry") {
    socket.destroy();
    return;
  }
  const role = (url.searchParams.get("role") || "auto").trim().toLowerCase();
  wss.handleUpgrade(request, socket, head, (ws) => {
    if (!ALLOWED_WS_ROLES.has(role)) {
      ws.close(1008, "Invalid role; expected publisher, subscriber, or auto");
      return;
    }

    hub.connect(ws, role);

    ws.on("message", (raw) => {
      let data: unknown;
      try {
        data = JSON.parse(raw.toString("utf-8"));
      } catch {
        ws.send(JSON.stringify({ type: "error", detail: "Invalid JSON payload" }));
        return;
      }

      if (data && typeof data === "object" && !Array.isArray(data) && (data as Record<string, unknown>).type === "ping") {
        ws.send(JSON.stringify({ type: "pong", ts: nowSeconds() }));
        return;
      }

      if (role === "subscriber") {
        ws.send(JSON.stringify({ type: "error", detail: "Subscriber role cannot publish telemetry" }));
        return;
      }

      const validated = validateTelemetryFrame(data);
      if (!validated.ok) {
        ws.send(JSON.stringify({ type: "error", detail: `Invalid telemetry frame: ${validated.error}` }));
        return;
      }

      hub.publishFrame(validated.data, ws);
    });

    ws.on("close", () => {
      hub.disconnect(ws);
    });

    ws.on("error", () => {
      hub.disconnect(ws);
    });
  });
});

process.on("SIGTERM", () => {
  stopDemoLoop();
  if (cloneProc) {
    cloneProc.kill("SIGTERM");
  }
  server.close(() => process.exit(0));
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[teslangel] Hub listening on http://0.0.0.0:${PORT}`);
});
