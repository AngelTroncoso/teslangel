import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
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
const DOCS_DIR = path.join(REPO_ROOT, "docs");
const CLONE_SCRIPT = path.join(REPO_ROOT, "scripts", "clone_openpilot.sh");
const ALLOWED_WS_ROLES = new Set(["publisher", "subscriber", "auto"]);
const SKIP_CAR_DIRS = new Set(["__pycache__", "docs", "mock", "tests", ".git"]);
const PORT = Number(process.env.PORT || "3000") || 3000;

export interface TelemetryPayload {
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

export function validateTelemetryFrame(raw: unknown): { ok: true; data: TelemetryPayload } | { ok: false; error: string } {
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

export function buildDemoFrame(step: number, source: string, mode: "highway" | "city" = "highway"): TelemetryPayload {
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

export class TelemetryHub {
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

export function getIngestToken(): string {
  return (process.env.INGEST_TOKEN || "").trim();
}

export function isTokenValid(candidate: string | null | undefined, expected: string): boolean {
  if (!expected) return true;
  if (!candidate || typeof candidate !== "string") return false;
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  const a = crypto.createHash("sha256").update(trimmed).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function extractTokenFromHeaders(headers: http.IncomingHttpHeaders): string | null {
  const auth = typeof headers.authorization === "string" ? headers.authorization : "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  const custom = headers["x-ingest-token"];
  if (typeof custom === "string" && custom.trim()) {
    return custom.trim();
  }
  return null;
}

export function isOriginAllowed(origin: string | undefined): boolean {
  if (!origin) return true;
  const configured = (process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (configured.includes(origin)) return true;

  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const h = parsed.hostname.toLowerCase();
    return (
      h === "localhost" ||
      h === "127.0.0.1" ||
      h.endsWith(".vercel.app") ||
      h.endsWith(".github.io") ||
      h.endsWith(".onrender.com") ||
      h.endsWith(".hf.space") ||
      h.endsWith(".run.app")
    );
  } catch {
    return false;
  }
}

export function createHubServer() {
  const app = express();
  app.set("trust proxy", 1);
  app.use(
    cors({
      origin: (origin, callback) => {
        if (isOriginAllowed(origin)) {
          callback(null, origin || true);
        } else {
          callback(null, false);
        }
      },
      credentials: false,
      methods: ["GET", "POST", "OPTIONS"],
      allowedHeaders: ["Content-Type", "Authorization", "X-Ingest-Token"],
    })
  );
  app.use(express.json({ limit: "256kb" }));

  if (fs.existsSync(DOCS_DIR)) {
    app.use(express.static(DOCS_DIR, { index: false }));
  }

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

  function requireIngestAuth(req: Request, res: Response, next: NextFunction): void {
    const expected = getIngestToken();
    if (!expected) {
      next();
      return;
    }
    const candidate = extractTokenFromHeaders(req.headers);
    if (!isTokenValid(candidate, expected)) {
      res.status(401).json({ detail: "Unauthorized: valid Bearer INGEST_TOKEN required." });
      return;
    }
    next();
  }

  app.get("/", (_req: Request, res: Response) => {
    const portalPath = path.join(DOCS_DIR, "index.html");
    if (fs.existsSync(portalPath)) {
      res.sendFile(portalPath);
    } else {
      res
        .status(503)
        .type("html")
        .send("<!DOCTYPE html><html><body><h1>Teslangel Hub</h1><p>Portal assets (docs/index.html) not found.</p></body></html>");
    }
  });

  app.get("/portal", (_req: Request, res: Response) => {
    const portalPath = path.join(DOCS_DIR, "index.html");
    if (fs.existsSync(portalPath)) {
      res.sendFile(portalPath);
    } else {
      res.redirect("/");
    }
  });

  app.get("/api/config", (_req: Request, res: Response) => {
    const publicWsUrl = (process.env.PUBLIC_WS_URL || "").trim() || null;
    res.json({
      service: "teslangel-openpilot-hub",
      ws_path: "/ws/telemetry",
      public_ws_url: publicWsUrl,
      auth_required: Boolean(getIngestToken()),
      default_mode: "city",
      allow_runtime_clone: isRuntimeCloneAllowed(),
    });
  });

  app.get("/health", async (_req: Request, res: Response) => {
    const envInfo = await collectEnvInfo();
    const counts = hub.counts();
    const openpilot = envInfo.openpilot as Record<string, unknown>;
    res.json({
      status: "ok",
      auth_required: Boolean(getIngestToken()),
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

  app.post("/api/clone", requireIngestAuth, (req: Request, res: Response) => {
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

  app.post("/api/telemetry", requireIngestAuth, (req: Request, res: Response) => {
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

  app.post("/api/demo/start", requireIngestAuth, (req: Request, res: Response) => {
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

  app.post("/api/demo/stop", requireIngestAuth, (_req: Request, res: Response) => {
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
    const origin = typeof request.headers.origin === "string" ? request.headers.origin : undefined;
    if (!isOriginAllowed(origin)) {
      socket.destroy();
      return;
    }

    const role = (url.searchParams.get("role") || "auto").trim().toLowerCase();
    const headerToken = extractTokenFromHeaders(request.headers);

    wss.handleUpgrade(request, socket, head, (ws) => {
      if (!ALLOWED_WS_ROLES.has(role)) {
        ws.close(1008, "Invalid role; expected publisher, subscriber, or auto");
        return;
      }

      const expectedToken = getIngestToken();
      let wsPublisherAuthed = !expectedToken || isTokenValid(headerToken, expectedToken);

      hub.connect(ws, role);

      ws.on("message", (raw) => {
        let data: unknown;
        try {
          data = JSON.parse(raw.toString("utf-8"));
        } catch {
          ws.send(JSON.stringify({ type: "error", detail: "Invalid JSON payload" }));
          return;
        }

        if (data && typeof data === "object" && !Array.isArray(data)) {
          const msgObj = data as Record<string, unknown>;
          if (msgObj.type === "ping") {
            ws.send(JSON.stringify({ type: "pong", ts: nowSeconds(), clientTs: msgObj.clientTs ?? null }));
            return;
          }
          if (msgObj.type === "auth") {
            const candidate = typeof msgObj.token === "string" ? msgObj.token : "";
            wsPublisherAuthed = !expectedToken || isTokenValid(candidate, expectedToken);
            ws.send(JSON.stringify({ type: "auth", ok: wsPublisherAuthed }));
            return;
          }
        }

        if (role === "subscriber") {
          ws.send(JSON.stringify({ type: "error", detail: "Subscriber role cannot publish telemetry" }));
          return;
        }

        if (!wsPublisherAuthed) {
          ws.send(JSON.stringify({ type: "error", detail: "Unauthorized publisher: provide Bearer token or auth frame" }));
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

  const shutdown = () => {
    stopDemoLoop();
    if (cloneProc) {
      cloneProc.kill("SIGTERM");
    }
    wss.close();
  };

  return { app, server, hub, shutdown };
}

const isEntrypoint =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isEntrypoint) {
  const { server, shutdown } = createHubServer();

  process.on("SIGTERM", () => {
    shutdown();
    server.close(() => process.exit(0));
  });

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`[teslangel] Hub listening on http://0.0.0.0:${PORT}`);
  });
}
