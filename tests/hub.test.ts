import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { WebSocket } from "ws";
import {
  buildDemoFrame,
  createHubServer,
  isOriginAllowed,
  isTokenValid,
  validateTelemetryFrame,
} from "../server.js";
import {
  calcStoppingDistanceM,
  calcTtcSec,
  stepBicycleController,
  validateSessionLog,
} from "../docs/js/sim-physics.js";

describe("Telemetry & Security", () => {
  const originalToken = process.env.INGEST_TOKEN;

  afterEach(() => {
    if (originalToken === undefined) delete process.env.INGEST_TOKEN;
    else process.env.INGEST_TOKEN = originalToken;
  });

  it("validates bounds on telemetry frames", () => {
    const ok = validateTelemetryFrame({ vEgo: 14.5, aEgo: -1.2, steeringAngleDeg: 18, source: "test" });
    assert.equal(ok.ok, true);

    const badSpeed = validateTelemetryFrame({ vEgo: 999 });
    assert.equal(badSpeed.ok, false);

    const badSteer = validateTelemetryFrame({ steeringAngleDeg: -1000 });
    assert.equal(badSteer.ok, false);
  });

  it("builds city and highway demo frames", () => {
    const city = buildDemoFrame(42, "unit", "city");
    const hwy = buildDemoFrame(32, "unit", "highway");
    assert.equal(city.mode, "city");
    assert.equal(hwy.mode, "highway");
    assert.ok(Array.isArray(hwy.detections));
  });

  it("validates INGEST_TOKEN timing-safely and checks CORS allowlist", () => {
    assert.equal(isTokenValid("abc123", "abc123"), true);
    assert.equal(isTokenValid("wrong", "abc123"), false);
    assert.equal(isOriginAllowed("https://teslangel.vercel.app"), true);
    assert.equal(isOriginAllowed("https://angeltroncoso.github.io"), true);
    assert.equal(isOriginAllowed("https://evil-domain.example"), false);
  });

  it("enforces INGEST_TOKEN on /api/telemetry and WS publisher while keeping subscriber & /api/config public", async () => {
    process.env.INGEST_TOKEN = "secret-hub-token";
    const { server, shutdown } = createHubServer();

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const cfgRes = await fetch(`${base}/api/config`);
      assert.equal(cfgRes.status, 200);
      const cfg = (await cfgRes.json()) as { auth_required: boolean; ws_path: string };
      assert.equal(cfg.auth_required, true);
      assert.equal(cfg.ws_path, "/ws/telemetry");

      const unauthPost = await fetch(`${base}/api/telemetry`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ vEgo: 10, steeringAngleDeg: 2, source: "unauth" }),
      });
      assert.equal(unauthPost.status, 401);

      const authPost = await fetch(`${base}/api/telemetry`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer secret-hub-token",
        },
        body: JSON.stringify({ vEgo: 12.5, steeringAngleDeg: -4, source: "auth-ok" }),
      });
      assert.equal(authPost.status, 200);

      // Verify WebSocket subscriber receives authorized publisher frame
      const subWs = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/telemetry?role=subscriber`);
      const pubWs = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/telemetry?role=publisher`, {
        headers: { Authorization: "Bearer secret-hub-token" },
      });

      await Promise.all([
        new Promise<void>((res) => subWs.once("open", () => res())),
        new Promise<void>((res) => pubWs.once("open", () => res())),
      ]);

      const received = new Promise<Record<string, unknown>>((resolve) => {
        subWs.on("message", (raw) => {
          const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
          if (parsed.vEgo !== undefined) resolve(parsed);
        });
      });

      pubWs.send(JSON.stringify({ vEgo: 21.3, steeringAngleDeg: 6.5, source: "ws-pub" }));
      const frame = await received;
      assert.equal(frame.source, "ws-pub");
      assert.equal(frame.vEgo, 21.3);

      subWs.close();
      pubWs.close();
    } finally {
      shutdown();
      await new Promise<void>((res) => server.close(() => res()));
    }
  });
});

describe("Vehicle Physics, Weather, TTC & Replay", () => {
  it("increases stopping distance in rain compared to clear asphalt", () => {
    const clearDist = calcStoppingDistanceM(25, "clear");
    const rainDist = calcStoppingDistanceM(25, "rain");
    assert.ok(rainDist > clearDist * 1.35);
  });

  it("computes TTC for in-lane hazards", () => {
    const ttc = calcTtcSec(15, [{ kind: "pedestrian", distanceM: 18, lateralOffsetM: 0.4 }]);
    assert.equal(ttc, 1.2);
  });

  it("clamps curve speed and steering rate in kinematic bicycle controller", () => {
    const res = stepBicycleController({
      currentSpeedMs: 26,
      targetSpeedMs: 26,
      currentSteerDeg: 0,
      headingErrNearRad: 0.7,
      curveAbsRad: 0.9,
      weatherId: "rain",
      dt: 0.1,
    });
    assert.ok(res.accelCmd < 0, "should brake for sharp wet curve");
    assert.ok(res.steerDeg <= 14.5 + 0.01, "steering rate should be smoothly clamped");
    assert.ok(res.stoppingDistM > 35);
  });

  it("validates exported session JSON replay logs", () => {
    const valid = validateSessionLog({
      frames: [{ vEgo: 11.2, steeringAngleDeg: 3.4, engaged: true, mode: "city" }],
    });
    assert.equal(valid.ok, true);

    const invalid = validateSessionLog({ frames: [] });
    assert.equal(invalid.ok, false);
  });
});
