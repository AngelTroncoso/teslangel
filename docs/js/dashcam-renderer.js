// Zero-dependency optical dashcam & OpenPilot perception renderer (60 FPS Canvas 2D)
// Produces photographic natural lighting, 3D extruded urban/highway architecture,
// textured asphalt/curbs, realistic vehicles/pedestrians, and ego windshield framing.

function roundRectPath(c, x, y, w, h, r) {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  c.beginPath();
  c.moveTo(x + rad, y);
  c.lineTo(x + w - rad, y);
  c.quadraticCurveTo(x + w, y, x + w, y + rad);
  c.lineTo(x + w, y + h - rad);
  c.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  c.lineTo(x + rad, y + h);
  c.quadraticCurveTo(x, y + h, x, y + h - rad);
  c.lineTo(x, y + rad);
  c.quadraticCurveTo(x, y, x + rad, y);
  c.closePath();
}

function slotHash(slot, salt) {
  const s = Math.sin((slot + 1) * 12.9898 + salt * 78.233) * 43758.5453;
  return s - Math.floor(s);
}

function hexToRgb(hex) {
  const clean = hex.replace("#", "");
  const n = parseInt(clean, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function mixColor(hexA, hexB, t) {
  const clamped = Math.max(0, Math.min(1, t));
  const [r1, g1, b1] = hexToRgb(hexA);
  const [r2, g2, b2] = hexToRgb(hexB);
  const r = Math.round(r1 + (r2 - r1) * clamped);
  const g = Math.round(g1 + (g2 - g1) * clamped);
  const b = Math.round(b1 + (b2 - b1) * clamped);
  return `rgb(${r},${g},${b})`;
}

function rgbaStr(hex, alpha) {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r},${g},${b},${alpha})`;
}

function buildTextures(ctx) {
  // Subtle mineral asphalt aggregate grain pattern
  const asp = document.createElement("canvas");
  asp.width = 128;
  asp.height = 128;
  const ac = asp.getContext("2d");
  const img = ac.createImageData(128, 128);
  for (let i = 0; i < img.data.length; i += 4) {
    const px = i / 4;
    const n = slotHash(px, 91.7);
    const v = n > 0.72 ? 64 : n < 0.28 ? 22 : 42;
    img.data[i] = v;
    img.data[i + 1] = v + 2;
    img.data[i + 2] = v + 5;
    img.data[i + 3] = n > 0.85 || n < 0.15 ? 26 : 10;
  }
  ac.putImageData(img, 0, 0);

  // Brushed sidewalk concrete grain
  const sw = document.createElement("canvas");
  sw.width = 96;
  sw.height = 96;
  const sc = sw.getContext("2d");
  const simg = sc.createImageData(96, 96);
  for (let i = 0; i < simg.data.length; i += 4) {
    const px = i / 4;
    const n = slotHash(px, 43.3);
    const v = n > 0.5 ? 148 : 112;
    simg.data[i] = v;
    simg.data[i + 1] = v + 1;
    simg.data[i + 2] = v;
    simg.data[i + 3] = 18;
  }
  sc.putImageData(simg, 0, 0);

  return {
    asphaltPattern: ctx.createPattern(asp, "repeat"),
    sidewalkPattern: ctx.createPattern(sw, "repeat"),
  };
}

function getLightingEnv(weather) {
  if (weather === "night") {
    return {
      isNight: true,
      isRain: false,
      isFog: false,
      skyTop: "#050914",
      skyMid: "#0d1628",
      skyHor: "#1b273d",
      hazeHex: "#192438",
      groundTop: "#13181e",
      groundBot: "#0c1015",
      asphaltTop: "#161920",
      asphaltBot: "#20242c",
      sidewalkHex: "#31363f",
      curbHex: "#444b57",
      glassDark: "#0b111c",
      glassLight: "#1b2a3f",
      windowLitAlpha: 0.72,
      sunDir: 1,
    };
  }
  if (weather === "rain") {
    return {
      isNight: false,
      isRain: true,
      isFog: false,
      skyTop: "#44505c",
      skyMid: "#62707d",
      skyHor: "#88949f",
      hazeHex: "#7c8995",
      groundTop: "#333c32",
      groundBot: "#242b23",
      asphaltTop: "#262b32",
      asphaltBot: "#323841",
      sidewalkHex: "#626970",
      curbHex: "#767d85",
      glassDark: "#24303c",
      glassLight: "#4c5c6b",
      windowLitAlpha: 0.34,
      sunDir: 1,
    };
  }
  if (weather === "fog") {
    return {
      isNight: false,
      isRain: false,
      isFog: true,
      skyTop: "#7e8a96",
      skyMid: "#99a4ae",
      skyHor: "#bcc5cd",
      hazeHex: "#b2bcc5",
      groundTop: "#485146",
      groundBot: "#323a31",
      asphaltTop: "#3d4249",
      asphaltBot: "#2f343a",
      sidewalkHex: "#767d84",
      curbHex: "#899097",
      glassDark: "#38444f",
      glassLight: "#697784",
      windowLitAlpha: 0.18,
      sunDir: 1,
    };
  }
  // Natural crisp daylight with atmospheric scatter
  return {
    isNight: false,
    isRain: false,
    isFog: false,
    skyTop: "#376391",
    skyMid: "#6998c2",
    skyHor: "#c2d4e3",
    hazeHex: "#adc1d4",
    groundTop: "#4b593c",
    groundBot: "#313b27",
    asphaltTop: "#353940",
    asphaltBot: "#2a2e35",
    sidewalkHex: "#8c8f92",
    curbHex: "#a7aaad",
    glassDark: "#1d2d3e",
    glassLight: "#537594",
    windowLitAlpha: 0.06,
    sunDir: 1,
  };
}

function drawPrecisionTicks(c, x, y, w, h, color) {
  const len = Math.max(5, Math.min(13, Math.min(w, h) * 0.18));
  c.strokeStyle = color;
  c.lineWidth = 1.4;
  c.beginPath();
  c.moveTo(x, y + len); c.lineTo(x, y); c.lineTo(x + len, y);
  c.moveTo(x + w - len, y); c.lineTo(x + w, y); c.lineTo(x + w, y + len);
  c.moveTo(x, y + h - len); c.lineTo(x, y + h); c.lineTo(x + len, y + h);
  c.moveTo(x + w - len, y + h); c.lineTo(x + w, y + h); c.lineTo(x + w, y + h - len);
  c.stroke();
}

const CAR_PAINTS = [
  { top: "#d0d5db", mid: "#9aa2ac", dark: "#58606a" }, // Metallic Silver
  { top: "#eceff2", mid: "#c7cdd4", dark: "#7c848e" }, // Pearl White
  { top: "#5b626b", mid: "#3d434b", dark: "#22262c" }, // Graphite Grey
  { top: "#374d68", mid: "#24364b", dark: "#131e2c" }, // Deep Navy
  { top: "#6f3339", mid: "#4f2227", dark: "#2d1215" }, // Burgundy
  { top: "#485651", mid: "#313c38", dark: "#1b221f" }, // Slate Olive
];

function drawRealisticVehicle(c, x, y, scale, kind, dist, isAlert, isBraking, lateralMeters, objId, env) {
  const isTruck = kind === "truck";
  const isSuv = kind === "suv";
  const carW = (isTruck ? 136 : isSuv ? 118 : 110) * scale + 16;
  const carH = (isTruck ? 118 : isSuv ? 76 : 60) * scale + 10;
  const cx = x - carW / 2;
  const cy = y - carH;

  const paintIdx = Math.floor(slotHash(String(objId || dist).length + Math.round(lateralMeters * 10), 19.3) * CAR_PAINTS.length);
  const paint = CAR_PAINTS[paintIdx] || CAR_PAINTS[0];
  const haze = Math.max(0, Math.min(0.45, (dist - 25) / 150));

  // Directional ground shadow + dark underbody ambient occlusion
  c.fillStyle = env.isNight ? "rgba(0,0,0,0.68)" : "rgba(12,16,22,0.48)";
  c.beginPath();
  c.ellipse(x + 4 * scale, y + 2, carW * 0.56, Math.max(3, 8 * scale), 0, 0, Math.PI * 2);
  c.fill();
  c.fillStyle = "rgba(8,10,14,0.82)";
  c.fillRect(cx + carW * 0.08, y - Math.max(3, carH * 0.1), carW * 0.84, Math.max(3, carH * 0.11));

  // Rear tires with dark rubber profile
  const wheelW = Math.max(5, carW * 0.16);
  const wheelH = Math.max(4, carH * 0.2);
  c.fillStyle = "#121417";
  roundRectPath(c, cx + carW * 0.05, y - wheelH * 0.82, wheelW, wheelH, 2.5);
  c.fill();
  roundRectPath(c, cx + carW - wheelW - carW * 0.05, y - wheelH * 0.82, wheelW, wheelH, 2.5);
  c.fill();

  const braking = isAlert || isBraking;

  if (isTruck) {
    // Semi trailer with corrugated panel shading & roof wind fairing
    const cargoGrad = c.createLinearGradient(cx, cy, cx + carW, cy);
    cargoGrad.addColorStop(0, mixColor("#d7dde2", env.hazeHex, haze));
    cargoGrad.addColorStop(0.6, mixColor("#b5bdc6", env.hazeHex, haze));
    cargoGrad.addColorStop(1, mixColor("#848d97", env.hazeHex, haze));
    c.fillStyle = cargoGrad;
    roundRectPath(c, cx + carW * 0.04, cy, carW * 0.92, carH * 0.78, 3);
    c.fill();

    // Recessed door frame & vertical ribs
    c.strokeStyle = "rgba(38, 46, 56, 0.55)";
    c.lineWidth = Math.max(1, 1.4 * scale);
    c.strokeRect(cx + carW * 0.08, cy + carH * 0.06, carW * 0.84, carH * 0.66);
    c.beginPath();
    c.moveTo(x, cy + carH * 0.06);
    c.lineTo(x, cy + carH * 0.72);
    c.stroke();

    // Red/white reflective DOT conspicuity tape
    c.fillStyle = "#b91c1c";
    c.fillRect(cx + carW * 0.08, cy + carH * 0.73, carW * 0.84, Math.max(2, carH * 0.03));

    // Steel underride guard
    c.fillStyle = "#1c2026";
    c.fillRect(cx + carW * 0.06, cy + carH * 0.78, carW * 0.88, carH * 0.14);
  } else {
    // Side wing mirrors
    const mirrorCol = mixColor(paint.dark, env.hazeHex, haze);
    c.fillStyle = mirrorCol;
    roundRectPath(c, cx - carW * 0.055, cy + carH * 0.35, carW * 0.09, Math.max(3, carH * 0.09), 2);
    c.fill();
    roundRectPath(c, cx + carW * 0.965, cy + carH * 0.35, carW * 0.09, Math.max(3, carH * 0.09), 2);
    c.fill();

    // Greenhouse / cabin trapezoid
    const roofInset = isSuv ? 0.13 : 0.17;
    c.beginPath();
    c.moveTo(cx + carW * roofInset, cy + carH * 0.05);
    c.lineTo(cx + carW * (1 - roofInset), cy + carH * 0.05);
    c.lineTo(cx + carW * 0.93, cy + carH * 0.43);
    c.lineTo(cx + carW * 0.07, cy + carH * 0.43);
    c.closePath();
    const cabinGrad = c.createLinearGradient(cx, cy, cx + carW, cy + carH * 0.4);
    cabinGrad.addColorStop(0, mixColor(paint.top, env.hazeHex, haze));
    cabinGrad.addColorStop(0.55, mixColor(paint.mid, env.hazeHex, haze));
    cabinGrad.addColorStop(1, mixColor(paint.dark, env.hazeHex, haze));
    c.fillStyle = cabinGrad;
    c.fill();

    // Sloped tinted rear glass reflecting sky + subtle headrest silhouettes
    c.beginPath();
    c.moveTo(cx + carW * (roofInset + 0.045), cy + carH * 0.1);
    c.lineTo(cx + carW * (1 - roofInset - 0.045), cy + carH * 0.1);
    c.lineTo(cx + carW * 0.87, cy + carH * 0.39);
    c.lineTo(cx + carW * 0.13, cy + carH * 0.39);
    c.closePath();
    const glassGrad = c.createLinearGradient(cx, cy + carH * 0.1, cx, cy + carH * 0.4);
    glassGrad.addColorStop(0, env.glassLight);
    glassGrad.addColorStop(0.55, env.glassDark);
    glassGrad.addColorStop(1, "#0b1017");
    c.fillStyle = glassGrad;
    c.fill();

    // Subtle interior headrest silhouettes
    if (scale > 0.28) {
      c.fillStyle = "rgba(8, 12, 18, 0.72)";
      c.fillRect(cx + carW * 0.31, cy + carH * 0.23, carW * 0.09, carH * 0.11);
      c.fillRect(cx + carW * 0.60, cy + carH * 0.23, carW * 0.09, carH * 0.11);
    }

    // Lower trunk / hatch body with metallic specular highlight band
    const bodyGrad = c.createLinearGradient(cx, cy + carH * 0.38, cx, cy + carH * 0.84);
    bodyGrad.addColorStop(0, mixColor(paint.top, env.hazeHex, haze));
    bodyGrad.addColorStop(0.28, mixColor(paint.mid, env.hazeHex, haze));
    bodyGrad.addColorStop(0.85, mixColor(paint.dark, env.hazeHex, haze));
    bodyGrad.addColorStop(1, "#161a20");
    c.fillStyle = bodyGrad;
    roundRectPath(c, cx + carW * 0.03, cy + carH * 0.38, carW * 0.94, carH * 0.46, 5);
    c.fill();

    // Subtle clearcoat horizon line on rear deck
    c.fillStyle = "rgba(255,255,255,0.16)";
    c.fillRect(cx + carW * 0.08, cy + carH * 0.41, carW * 0.84, Math.max(1, carH * 0.035));

    // Matte lower bumper diffuser & dual exhaust tips
    c.fillStyle = "#171a20";
    roundRectPath(c, cx + carW * 0.05, cy + carH * 0.71, carW * 0.9, carH * 0.16, 3);
    c.fill();
    if (scale > 0.25) {
      c.fillStyle = "#646d78";
      c.beginPath(); c.arc(cx + carW * 0.2, cy + carH * 0.81, Math.max(1.5, 3 * scale), 0, Math.PI * 2); c.fill();
      c.beginPath(); c.arc(cx + carW * 0.8, cy + carH * 0.81, Math.max(1.5, 3 * scale), 0, Math.PI * 2); c.fill();
    }

    // Crisp license plate recess
    c.fillStyle = "#e6e9ed";
    c.fillRect(x - carW * 0.11, cy + carH * 0.56, carW * 0.22, Math.max(3, carH * 0.11));
    c.fillStyle = "#1d4ed8";
    c.fillRect(x - carW * 0.11, cy + carH * 0.56, Math.max(2, carW * 0.03), Math.max(3, carH * 0.11));
  }

  // LED Tail lights + realistic brake bloom & wet asphalt reflection
  const lightW = Math.max(5, carW * 0.18);
  const lightH = Math.max(3, carH * 0.10);
  const lightY = isTruck ? cy + carH * 0.81 : cy + carH * 0.45;

  if (braking || env.isNight) {
    c.save();
    c.shadowColor = braking ? "#ff2a2a" : "#dc2626";
    c.shadowBlur = braking ? 18 : 8;
    c.fillStyle = braking ? "#ff3b3b" : "#c81e1e";
    roundRectPath(c, cx + carW * 0.06, lightY, lightW, lightH, 2);
    c.fill();
    roundRectPath(c, cx + carW * 0.94 - lightW, lightY, lightW, lightH, 2);
    c.fill();
    if (braking && !isTruck) {
      // High-mount 3rd brake light
      c.fillRect(x - carW * 0.13, cy + carH * 0.09, carW * 0.26, Math.max(2, carH * 0.04));
    }
    c.restore();

    // Subtle red reflection cast onto asphalt behind braking/night car
    if (braking || env.isRain || env.isNight) {
      const reflGrad = c.createRadialGradient(x, y + 6 * scale, 2, x, y + 12 * scale, carW * 0.58);
      reflGrad.addColorStop(0, braking ? "rgba(239, 68, 68, 0.26)" : "rgba(220, 38, 38, 0.11)");
      reflGrad.addColorStop(1, "rgba(239, 68, 68, 0)");
      c.fillStyle = reflGrad;
      c.fillRect(cx - carW * 0.2, y - 4, carW * 1.4, 28 * scale + 8);
    }
  } else {
    c.fillStyle = "#8a1c1c";
    roundRectPath(c, cx + carW * 0.06, lightY, lightW, lightH, 2);
    c.fill();
    roundRectPath(c, cx + carW * 0.94 - lightW, lightY, lightW, lightH, 2);
    c.fill();
  }

  // Minimal Comma/OpenPilot Lead Chevron & Subtle Perception Marker
  const isSide = Math.abs(lateralMeters) > 1.8;
  const accent = braking ? "#f59e0b" : isSide ? "#a78bfa" : "#38bdf8";
  drawPrecisionTicks(c, cx - 3, cy - 3, carW + 6, carH + 5, rgbaStr(accent, 0.72));

  // Crisp lead chevron (only prominent on in-lane lead or braking car)
  if (!isSide) {
    const chevY = cy - 11;
    c.fillStyle = braking ? "#fbbf24" : "#4ade80";
    c.beginPath();
    c.moveTo(x, chevY + 7);
    c.lineTo(x - 6, chevY);
    c.lineTo(x + 6, chevY);
    c.closePath();
    c.fill();
  }

  const tag = isTruck ? `TRUCK ${dist.toFixed(0)}m` : isSide ? `LATERAL ${dist.toFixed(0)}m` : `${dist.toFixed(1)} m`;
  const tagW = Math.max(54, tag.length * 6.8 + 12);
  c.fillStyle = braking ? "rgba(154, 52, 18, 0.88)" : "rgba(10, 15, 25, 0.72)";
  roundRectPath(c, x - tagW / 2, cy - 30, tagW, 16, 4);
  c.fill();
  c.strokeStyle = rgbaStr(accent, 0.45);
  c.lineWidth = 1;
  c.stroke();
  c.fillStyle = "#f1f5f9";
  c.font = "600 10px ui-monospace, monospace";
  c.textAlign = "center";
  c.fillText(tag, x, cy - 18.5);
  c.textAlign = "left";
}

function drawRealisticDeer(c, x, y, scale, animPhase, env) {
  const w = 68 * scale + 18;
  const h = 58 * scale + 16;
  const stride = Math.sin(animPhase * 7.5) * 6.5 * scale;

  c.fillStyle = env.isNight ? "rgba(0,0,0,0.65)" : "rgba(12,15,20,0.42)";
  c.beginPath();
  c.ellipse(x + 3 * scale, y + 2, w * 0.46, Math.max(3, 6 * scale), 0, 0, Math.PI * 2);
  c.fill();

  c.strokeStyle = "#5c422c";
  c.lineWidth = Math.max(2, 3.8 * scale);
  c.lineCap = "round";
  c.beginPath();
  c.moveTo(x - w * 0.24, y - h * 0.35); c.lineTo(x - w * 0.28 + stride, y);
  c.moveTo(x - w * 0.14, y - h * 0.35); c.lineTo(x - w * 0.10 - stride, y);
  c.moveTo(x + w * 0.18, y - h * 0.35); c.lineTo(x + w * 0.24 - stride, y);
  c.moveTo(x + w * 0.26, y - h * 0.35); c.lineTo(x + w * 0.30 + stride, y);
  c.stroke();

  const furGrad = c.createLinearGradient(x, y - h * 0.62, x, y - h * 0.28);
  furGrad.addColorStop(0, "#8f6944");
  furGrad.addColorStop(1, "#5c4128");
  c.fillStyle = furGrad;
  c.beginPath();
  c.ellipse(x, y - h * 0.44, w * 0.34, h * 0.17, 0, 0, Math.PI * 2);
  c.fill();

  // Subtle pale underbelly
  c.fillStyle = "#cbb89d";
  c.beginPath();
  c.ellipse(x - w * 0.04, y - h * 0.34, w * 0.2, h * 0.06, 0, 0, Math.PI * 2);
  c.fill();

  c.fillStyle = "#7a5837";
  c.beginPath();
  c.moveTo(x + w * 0.18, y - h * 0.48);
  c.lineTo(x + w * 0.32, y - h * 0.78);
  c.lineTo(x + w * 0.40, y - h * 0.72);
  c.lineTo(x + w * 0.28, y - h * 0.40);
  c.closePath();
  c.fill();
  c.beginPath();
  c.ellipse(x + w * 0.37, y - h * 0.78, w * 0.11, h * 0.08, 0.2, 0, Math.PI * 2);
  c.fill();

  // Antlers
  c.strokeStyle = "#d6c5a7";
  c.lineWidth = Math.max(1.4, 2 * scale);
  c.beginPath();
  c.moveTo(x + w * 0.33, y - h * 0.84); c.lineTo(x + w * 0.28, y - h * 1.02);
  c.moveTo(x + w * 0.30, y - h * 0.94); c.lineTo(x + w * 0.38, y - h * 0.98);
  c.stroke();

  drawPrecisionTicks(c, x - w * 0.48, y - h * 1.06, w * 0.98, h * 1.08, "rgba(239, 68, 68, 0.85)");
}

function drawRealisticPedestrian(c, x, y, scale, animPhase, dist, env) {
  const w = 28 * scale + 11;
  const h = 82 * scale + 18;
  const bx = x - w / 2;
  const by = y - h;
  const stride = Math.sin(animPhase * 6.5) * 5.5 * scale;

  c.fillStyle = env.isNight ? "rgba(0,0,0,0.6)" : "rgba(12,16,22,0.42)";
  c.beginPath();
  c.ellipse(x + 3 * scale, y + 1, w * 0.44, Math.max(2, 5 * scale), 0, 0, Math.PI * 2);
  c.fill();

  // Dark denim / charcoal trousers
  c.strokeStyle = "#2b3648";
  c.lineWidth = Math.max(2.2, 4.2 * scale);
  c.lineCap = "round";
  c.beginPath();
  c.moveTo(x - 2 * scale, by + h * 0.58);
  c.lineTo(x - 4 * scale + stride, y);
  c.moveTo(x + 2 * scale, by + h * 0.58);
  c.lineTo(x + 4 * scale - stride, y);
  c.stroke();

  // Realistic muted urban coat (olive/rust/slate)
  const coatGrad = c.createLinearGradient(bx, by + h * 0.27, bx + w, by + h * 0.62);
  coatGrad.addColorStop(0, "#9a5232");
  coatGrad.addColorStop(1, "#63331e");
  c.fillStyle = coatGrad;
  roundRectPath(c, x - 6.5 * scale - 2, by + h * 0.27, 13 * scale + 4, h * 0.34, 4);
  c.fill();

  // Natural head & hair
  c.fillStyle = "#dfb595";
  c.beginPath();
  c.arc(x, by + h * 0.17, Math.max(3.2, 7.2 * scale), 0, Math.PI * 2);
  c.fill();
  c.fillStyle = "#29221d";
  c.beginPath();
  c.arc(x, by + h * 0.14, Math.max(3.2, 7.2 * scale), Math.PI * 0.95, Math.PI * 2.05);
  c.fill();

  drawPrecisionTicks(c, bx - 4, by - 2, w + 8, h + 4, "rgba(239, 68, 68, 0.85)");
  c.fillStyle = "rgba(153, 27, 27, 0.84)";
  roundRectPath(c, x - 42, by - 21, 84, 15, 4);
  c.fill();
  c.fillStyle = "#fef2f2";
  c.font = "600 9.5px ui-monospace, monospace";
  c.textAlign = "center";
  c.fillText(`PEATÓN ${dist.toFixed(1)}m`, x, by - 10);
  c.textAlign = "left";
}

function drawRealisticCyclist(c, x, y, scale, dist, env) {
  const w = 34 * scale + 13;
  const h = 74 * scale + 16;
  const bx = x - w / 2;
  const by = y - h;

  c.fillStyle = env.isNight ? "rgba(0,0,0,0.6)" : "rgba(12,16,22,0.42)";
  c.beginPath();
  c.ellipse(x + 3 * scale, y + 1, w * 0.42, Math.max(2, 5 * scale), 0, 0, Math.PI * 2);
  c.fill();

  c.strokeStyle = "#1f242c";
  c.lineWidth = Math.max(2, 3 * scale);
  c.beginPath();
  c.ellipse(x, y - h * 0.19, Math.max(2.5, 4 * scale), h * 0.19, 0, 0, Math.PI * 2);
  c.stroke();

  c.fillStyle = "#3f5b46";
  roundRectPath(c, x - 6.5 * scale - 2, by + h * 0.26, 13 * scale + 4, h * 0.34, 4);
  c.fill();
  c.fillStyle = "#c99736";
  c.beginPath();
  c.arc(x, by + h * 0.15, Math.max(3.8, 7.6 * scale), Math.PI, 0);
  c.fill();

  drawPrecisionTicks(c, bx - 4, by - 2, w + 8, h + 4, "rgba(245, 158, 11, 0.85)");
  c.fillStyle = "rgba(120, 53, 15, 0.84)";
  roundRectPath(c, x - 42, by - 21, 84, 15, 4);
  c.fill();
  c.fillStyle = "#fefce8";
  c.font = "600 9.5px ui-monospace, monospace";
  c.textAlign = "center";
  c.fillText(`CICLISTA ${dist.toFixed(1)}m`, x, by - 10);
  c.textAlign = "left";
}

function drawRoadsideTrafficSign(c, x, y, scale, sign, env) {
  const poleH = 92 * scale + 26;
  const size = 25 * scale + 11;
  const cx = x;
  const cy = y - poleH;
  const kind = String(sign.kind || "stop");

  c.fillStyle = env.isNight ? "rgba(0,0,0,0.6)" : "rgba(12,16,22,0.36)";
  c.beginPath();
  c.ellipse(x + 4 * scale, y + 1, Math.max(4, 9 * scale), Math.max(2, 4 * scale), 0, 0, Math.PI * 2);
  c.fill();

  // Galvanized steel U-channel post
  const poleGrad = c.createLinearGradient(x - 2, y, x + 2, y);
  poleGrad.addColorStop(0, "#8f98a3");
  poleGrad.addColorStop(1, "#555d66");
  c.strokeStyle = poleGrad;
  c.lineWidth = Math.max(2, 4 * scale);
  c.beginPath();
  c.moveTo(x, y);
  c.lineTo(x, cy);
  c.stroke();

  if (kind === "stop") {
    c.fillStyle = "#b91c1c";
    c.strokeStyle = "#e5e7eb";
    c.lineWidth = Math.max(1.8, 2.8 * scale);
    c.beginPath();
    for (let i = 0; i < 8; i++) {
      const ang = (i * Math.PI) / 4 + Math.PI / 8;
      const px = cx + Math.cos(ang) * size;
      const py = cy + Math.sin(ang) * size;
      if (i === 0) c.moveTo(px, py);
      else c.lineTo(px, py);
    }
    c.closePath();
    c.fill();
    c.stroke();
    c.fillStyle = "#f8fafc";
    c.font = `bold ${Math.max(8, Math.round(size * 0.56))}px system-ui, sans-serif`;
    c.textAlign = "center";
    c.fillText("PARE", cx, cy + size * 0.2);
    c.textAlign = "left";
  } else if (kind === "yield") {
    c.fillStyle = "#eef1f4";
    c.strokeStyle = "#b91c1c";
    c.lineWidth = Math.max(2.5, 4.2 * scale);
    c.beginPath();
    c.moveTo(cx - size, cy - size * 0.8);
    c.lineTo(cx + size, cy - size * 0.8);
    c.lineTo(cx, cy + size * 0.95);
    c.closePath();
    c.fill();
    c.stroke();
    c.fillStyle = "#111827";
    c.font = `bold ${Math.max(7, Math.round(size * 0.38))}px system-ui, sans-serif`;
    c.textAlign = "center";
    c.fillText("CEDA", cx, cy - size * 0.12);
    c.textAlign = "left";
  } else if (kind === "turn_left" || kind === "turn_right") {
    c.fillStyle = "#0369a1";
    c.strokeStyle = "#e5e7eb";
    c.lineWidth = Math.max(1.8, 2.5 * scale);
    c.beginPath();
    c.arc(cx, cy, size, 0, Math.PI * 2);
    c.fill();
    c.stroke();
    c.strokeStyle = "#f8fafc";
    c.lineWidth = Math.max(2.2, 3.8 * scale);
    const dir = kind === "turn_right" ? 1 : -1;
    c.beginPath();
    c.moveTo(cx - dir * size * 0.25, cy + size * 0.42);
    c.lineTo(cx - dir * size * 0.25, cy - size * 0.1);
    c.lineTo(cx + dir * size * 0.42, cy - size * 0.1);
    c.moveTo(cx + dir * size * 0.18, cy - size * 0.34);
    c.lineTo(cx + dir * size * 0.44, cy - size * 0.1);
    c.lineTo(cx + dir * size * 0.18, cy + size * 0.14);
    c.stroke();
  } else if (kind === "speed_limit_30") {
    c.fillStyle = "#f1f5f9";
    c.strokeStyle = "#b91c1c";
    c.lineWidth = Math.max(2.5, 4.2 * scale);
    c.beginPath();
    c.arc(cx, cy, size, 0, Math.PI * 2);
    c.fill();
    c.stroke();
    c.fillStyle = "#111827";
    c.font = `bold ${Math.max(10, Math.round(size * 0.85))}px ui-monospace, monospace`;
    c.textAlign = "center";
    c.fillText("30", cx, cy + size * 0.3);
    c.textAlign = "left";
  } else {
    c.fillStyle = "#d99b16";
    c.strokeStyle = "#18181b";
    c.lineWidth = Math.max(1.5, 2.4 * scale);
    c.beginPath();
    c.moveTo(cx, cy - size * 1.1);
    c.lineTo(cx + size * 1.1, cy);
    c.lineTo(cx, cy + size * 1.1);
    c.lineTo(cx - size * 1.1, cy);
    c.closePath();
    c.fill();
    c.stroke();
    c.fillStyle = "#111827";
    c.font = `bold ${Math.max(8, Math.round(size * 0.52))}px system-ui, sans-serif`;
    c.textAlign = "center";
    c.fillText(kind === "animal_crossing" ? "FAUNA" : "CRUCE", cx, cy + size * 0.18);
    c.textAlign = "left";
  }

  const dist = Number(sign.distanceM || 20);
  const tag = `${String(sign.label || kind).toUpperCase()} ${dist.toFixed(0)}m`;
  const tagW = Math.max(66, tag.length * 6.4 + 12);
  c.fillStyle = "rgba(10, 15, 25, 0.78)";
  roundRectPath(c, cx - tagW / 2, cy - size - 23, tagW, 15, 3);
  c.fill();
  c.strokeStyle = "rgba(56, 189, 248, 0.55)";
  c.lineWidth = 1;
  c.stroke();
  c.fillStyle = "#bae6fd";
  c.font = "600 9px ui-monospace, monospace";
  c.textAlign = "center";
  c.fillText(tag, cx, cy - size - 12);
  c.textAlign = "left";
}

function drawSceneryTree(c, x, y, scale, variant, z, env) {
  const haze = Math.max(0, Math.min(0.65, Math.pow(z, 1.35)));
  const trunkW = Math.max(2, 6 * scale);
  const trunkH = (24 + variant * 10) * scale + 4;

  // Directional soft shadow
  c.fillStyle = env.isNight ? "rgba(0,0,0,0.35)" : "rgba(14,18,16,0.28)";
  c.beginPath();
  c.ellipse(x + 8 * scale, y + 1, 16 * scale + 3, Math.max(2, 4.5 * scale), 0, 0, Math.PI * 2);
  c.fill();

  // Natural textured bark trunk
  c.fillStyle = mixColor("#4f4337", env.hazeHex, haze);
  c.fillRect(x - trunkW * 0.5, y - trunkH, trunkW, trunkH);

  if (variant < 0.36) {
    // Natural conifer / pine silhouette with sun-lit left edge
    const tiers = [
      { dy: 0.72, w: 19, h: 24, col: "#293b26" },
      { dy: 1.15, w: 15, h: 21, col: "#32472e" },
      { dy: 1.55, w: 10, h: 16, col: "#3c5436" },
    ];
    for (const t of tiers) {
      c.fillStyle = mixColor(t.col, env.hazeHex, haze);
      c.beginPath();
      c.moveTo(x, y - trunkH * t.dy - t.h * scale);
      c.lineTo(x + t.w * scale + 3, y - trunkH * t.dy + 4 * scale);
      c.lineTo(x - t.w * scale - 3, y - trunkH * t.dy + 4 * scale);
      c.closePath();
      c.fill();
    }
  } else {
    // Realistic olive/oak multi-lobe natural crown
    const r = (17 + variant * 6) * scale + 5;
    const cy = y - trunkH - r * 0.44;
    const darkLeaf = mixColor("#293924", env.hazeHex, haze);
    const midLeaf = mixColor("#3b4f31", env.hazeHex, haze);
    const sunLeaf = mixColor("#566c41", env.hazeHex, haze);

    c.fillStyle = darkLeaf;
    c.beginPath(); c.arc(x + r * 0.36, cy + r * 0.22, r * 0.78, 0, Math.PI * 2); c.fill();
    c.fillStyle = midLeaf;
    c.beginPath(); c.arc(x - r * 0.36, cy + r * 0.16, r * 0.76, 0, Math.PI * 2); c.fill();
    c.beginPath(); c.arc(x, cy - r * 0.14, r * 0.9, 0, Math.PI * 2); c.fill();
    if (!env.isNight && !env.isFog) {
      c.fillStyle = sunLeaf;
      c.beginPath(); c.arc(x - r * 0.2, cy - r * 0.34, r * 0.44, 0, Math.PI * 2); c.fill();
    }
  }
}

function drawFloraBush(c, x, y, scale, z, env) {
  const haze = Math.max(0, Math.min(0.65, Math.pow(z, 1.35)));
  const rx = 12 * scale + 3;
  const ry = 6.5 * scale + 2.5;
  c.fillStyle = mixColor("#2d3f28", env.hazeHex, haze);
  c.beginPath(); c.ellipse(x, y - ry * 0.55, rx, ry, 0, 0, Math.PI * 2); c.fill();
  c.fillStyle = mixColor("#455b39", env.hazeHex, haze);
  c.beginPath(); c.ellipse(x - rx * 0.22, y - ry * 0.85, rx * 0.55, ry * 0.62, 0, 0, Math.PI * 2); c.fill();
}

function drawStreetLamp(c, x, y, scale, side, z, env) {
  const haze = Math.max(0, Math.min(0.6, Math.pow(z, 1.3)));
  const poleH = 74 * scale + 16;
  const arm = -side * (18 * scale + 4);
  const poleColor = mixColor("#5b636e", env.hazeHex, haze);

  // Concrete base
  c.fillStyle = mixColor("#686f77", env.hazeHex, haze);
  c.fillRect(x - 2.5 * scale, y - 6 * scale, 5 * scale, 6 * scale);

  // Curved steel cobra-head mast
  c.strokeStyle = poleColor;
  c.lineWidth = Math.max(1.4, 2.8 * scale);
  c.beginPath();
  c.moveTo(x, y);
  c.lineTo(x, y - poleH * 0.86);
  c.quadraticCurveTo(x, y - poleH, x + arm, y - poleH + 2 * scale);
  c.stroke();

  const bulbX = x + arm;
  const bulbY = y - poleH + 2.5 * scale;
  if (env.isNight || env.isRain) {
    // Ground sodium/LED pool
    const pool = c.createRadialGradient(x + arm * 0.6, y + 2, 2, x + arm * 0.6, y + 2, 34 * scale + 8);
    pool.addColorStop(0, env.isNight ? "rgba(254, 240, 199, 0.24)" : "rgba(254, 240, 199, 0.10)");
    pool.addColorStop(1, "rgba(254, 240, 199, 0)");
    c.fillStyle = pool;
    c.beginPath();
    c.ellipse(x + arm * 0.6, y + 2, 34 * scale + 8, 12 * scale + 3, 0, 0, Math.PI * 2);
    c.fill();

    // Fixture halo
    c.fillStyle = "rgba(254, 243, 199, 0.28)";
    c.beginPath(); c.arc(bulbX, bulbY, 11 * scale + 3, 0, Math.PI * 2); c.fill();
    c.fillStyle = "#fffbeb";
    c.beginPath(); c.arc(bulbX, bulbY, Math.max(1.6, 2.8 * scale), 0, Math.PI * 2); c.fill();
  } else {
    c.fillStyle = "#cbd5e1";
    c.fillRect(bulbX - 3 * scale, bulbY - 1.5 * scale, 6 * scale, 3 * scale);
  }
}

function drawBuilding3D(c, x, y, scale, side, h1, h2, h3, z, env) {
  const haze = Math.max(0, Math.min(0.72, Math.pow(z, 1.25)));
  const arch = Math.floor(h1 * 4); // 0: glass office tower, 1: brick apartment, 2: shop+condo, 3: suburban house

  // True 3D depth extrusion angled subtly toward the horizon vanishing point
  const depthX = -side * (16 + h2 * 14) * scale;
  const depthY = -10 * scale;

  if (arch === 3) {
    // Realistic Suburban House / Townhouse with 3D side wall & sloped shingle roof
    const bw = (66 + h2 * 24) * scale + 16;
    const bh = (48 + h3 * 18) * scale + 12;
    const roofH = (20 + h2 * 8) * scale + 5;
    const bx = side < 0 ? x - bw * 0.94 : x - bw * 0.06;
    const by = y - bh;

    const wallBases = ["#9c9488", "#888f96", "#a89886", "#7c838a"];
    const roofBases = ["#4a3832", "#3a4048", "#593e34", "#32373d"];
    const frontCol = mixColor(wallBases[Math.floor(h2 * wallBases.length)], env.hazeHex, haze);
    const sideCol = mixColor("#5b564f", env.hazeHex, haze);
    const roofCol = mixColor(roofBases[Math.floor(h3 * roofBases.length)], env.hazeHex, haze);

    // 3D inner side wall facing road
    const innerEdge = side < 0 ? bx + bw : bx;
    c.fillStyle = sideCol;
    c.beginPath();
    c.moveTo(innerEdge, y);
    c.lineTo(innerEdge, by);
    c.lineTo(innerEdge + depthX, by + depthY);
    c.lineTo(innerEdge + depthX, y + depthY * 0.35);
    c.closePath();
    c.fill();

    // Front wall
    c.fillStyle = frontCol;
    c.fillRect(bx, by, bw, bh);

    // 3D gable + roof plane
    c.fillStyle = roofCol;
    c.beginPath();
    c.moveTo(bx - bw * 0.05, by + 1);
    c.lineTo(bx + bw * 0.5, by - roofH);
    c.lineTo(bx + bw * 1.05, by + 1);
    c.closePath();
    c.fill();

    c.fillStyle = mixColor("#292d33", env.hazeHex, haze);
    c.beginPath();
    c.moveTo(bx + bw * 0.5, by - roofH);
    c.lineTo(bx + bw * 0.5 + depthX, by - roofH + depthY);
    c.lineTo(innerEdge + depthX, by + depthY);
    c.lineTo(innerEdge, by + 1);
    c.closePath();
    c.fill();

    // Recessed reflective glass windows (warm only at night)
    const winW = bw * 0.21;
    const winH = bh * 0.26;
    const winColor = env.isNight ? "rgba(253, 224, 140, 0.72)" : env.glassDark;
    c.fillStyle = winColor;
    c.fillRect(bx + bw * 0.14, by + bh * 0.24, winW, winH);
    c.fillRect(bx + bw * 0.65, by + bh * 0.24, winW, winH);
    c.strokeStyle = mixColor("#d6d3cd", env.hazeHex, haze);
    c.lineWidth = Math.max(0.8, 1.2 * scale);
    c.strokeRect(bx + bw * 0.14, by + bh * 0.24, winW, winH);
    c.strokeRect(bx + bw * 0.65, by + bh * 0.24, winW, winH);

    // Front door & garden hedge
    c.fillStyle = mixColor("#3e352e", env.hazeHex, haze);
    c.fillRect(bx + bw * 0.43, by + bh * 0.48, bw * 0.14, bh * 0.52);
    drawFloraBush(c, bx + bw * 0.22, y + 1, scale * 0.8, z, env);
    return;
  }

  // Urban Multi-Story Architecture (Office Tower / Brick Apartments / Mixed-Use Storefront)
  const isTower = arch === 0;
  const isBrick = arch === 1;
  const bw = (isTower ? 84 : 78) * scale + h2 * 34 * scale + 18;
  const bh = (isTower ? 156 : isBrick ? 124 : 104) * scale + h3 * 88 * scale + 26;
  const bx = side < 0 ? x - bw * 0.94 : x - bw * 0.06;
  const by = y - bh;

  const frontPalettes = isTower
    ? ["#69737e", "#77818c", "#59636e"]
    : isBrick
    ? ["#785449", "#876355", "#948879"]
    : ["#6d7278", "#7c776f", "#5b636b"];
  const sidePalettes = isTower
    ? ["#424a54", "#4b535e", "#373e47"]
    : isBrick
    ? ["#4f362f", "#5c4239", "#625a50"]
    : ["#474c52", "#524e48", "#3a4047"];

  const idx = Math.floor(h2 * frontPalettes.length);
  const frontCol = mixColor(frontPalettes[idx], env.hazeHex, haze);
  const sideCol = mixColor(sidePalettes[idx], env.hazeHex, haze);

  // Cast building ground shadow onto sidewalk
  if (!env.isNight) {
    c.fillStyle = "rgba(18, 22, 28, 0.18)";
    c.fillRect(bx, y, bw, Math.max(2, 6 * scale));
  }

  // 3D Extruded Perspective Side Wall (facing road)
  const innerEdge = side < 0 ? bx + bw : bx;
  const sideTopY = by + depthY * 1.4;
  c.fillStyle = sideCol;
  c.beginPath();
  c.moveTo(innerEdge, y);
  c.lineTo(innerEdge, by);
  c.lineTo(innerEdge + depthX, sideTopY);
  c.lineTo(innerEdge + depthX, y + depthY * 0.35);
  c.closePath();
  c.fill();

  // Side wall subtle window strips for genuine 3D parallax realism
  if (scale > 0.22) {
    const fStep = Math.max(10, 22 * scale);
    c.fillStyle = mixColor(env.glassDark, env.hazeHex, haze);
    for (let wy = by + fStep * 0.55; wy < y - fStep * 0.85; wy += fStep) {
      c.beginPath();
      c.moveTo(innerEdge + depthX * 0.2, wy + depthY * 0.2);
      c.lineTo(innerEdge + depthX * 0.78, wy + depthY * 0.78);
      c.lineTo(innerEdge + depthX * 0.78, wy + depthY * 0.78 + fStep * 0.42);
      c.lineTo(innerEdge + depthX * 0.2, wy + depthY * 0.2 + fStep * 0.42);
      c.closePath();
      c.fill();
    }
  }

  // Front facade
  c.fillStyle = frontCol;
  c.fillRect(bx, by, bw, bh);

  // Subtle concrete parapet cornice & rooftop mechanical box
  c.fillStyle = mixColor("#4b525a", env.hazeHex, haze);
  c.fillRect(bx - 1.5 * scale, by - 3 * scale, bw + 3 * scale, Math.max(2, 4 * scale));
  if (isTower && h3 > 0.45) {
    c.fillStyle = mixColor("#3c434a", env.hazeHex, haze);
    c.fillRect(bx + bw * 0.24, by - 12 * scale, bw * 0.34, 10 * scale);
  }

  // Realistic Recessed Windows / Glass Curtain Wall
  const floorStep = Math.max(11, 22 * scale);
  let fl = 0;
  for (let wy = by + floorStep * 0.45; wy < y - floorStep * 1.1; wy += floorStep) {
    fl++;
    if (isTower) {
      // Sky-reflecting glass ribbon with crisp aluminum mullions
      const gCol = mixColor(env.glassLight, env.glassDark, (fl % 2) * 0.45);
      c.fillStyle = mixColor(gCol, env.hazeHex, haze * 0.8);
      c.fillRect(bx + bw * 0.08, wy, bw * 0.84, floorStep * 0.56);
      if (env.isNight && slotHash(fl + Math.floor(h2 * 20), 11) > 0.58) {
        c.fillStyle = "rgba(253, 230, 138, 0.45)";
        c.fillRect(bx + bw * 0.14, wy + 1, bw * 0.22, floorStep * 0.46);
      }
    } else {
      // Apartment / office paired windows with dark recessed frames & balcony slab
      for (const wxFrac of [0.13, 0.57]) {
        const lit = env.isNight && slotHash(fl + Math.floor((h2 + wxFrac) * 19), 5) > 0.45;
        c.fillStyle = lit
          ? "rgba(253, 224, 140, 0.68)"
          : mixColor(env.glassDark, env.hazeHex, haze * 0.7);
        c.fillRect(bx + bw * wxFrac, wy, bw * 0.30, floorStep * 0.48);
        if (isBrick && scale > 0.25) {
          c.fillStyle = mixColor("#5b6168", env.hazeHex, haze);
          c.fillRect(bx + bw * (wxFrac - 0.03), wy + floorStep * 0.48, bw * 0.36, Math.max(1.5, 2.5 * scale));
        }
      }
    }
  }

  // Ground-level commercial storefront / lobby glazing
  const shopH = Math.min(bh * 0.24, Math.max(14, 34 * scale));
  c.fillStyle = env.isNight ? "rgba(253, 230, 150, 0.48)" : mixColor("#1e2b38", env.hazeHex, haze * 0.6);
  c.fillRect(bx + bw * 0.08, y - shopH, bw * 0.84, shopH);
  const awningPalette = ["#334155", "#3f4e45", "#5c3d35", "#2d4356"];
  c.fillStyle = mixColor(awningPalette[Math.floor(h2 * awningPalette.length)], env.hazeHex, haze);
  c.fillRect(bx + bw * 0.04, y - shopH - Math.max(2, 4 * scale), bw * 0.92, Math.max(3, 5 * scale));
}

function drawEgoWindshieldAndHood(c, w, h, now, env, isRain, nearShift) {
  const hoodTopY = h * 0.905;

  // Curved metallic ego vehicle hood reflecting sky/horizon
  const hoodGrad = c.createLinearGradient(0, hoodTopY, 0, h);
  hoodGrad.addColorStop(0, env.isNight ? "#121822" : "#3a4552");
  hoodGrad.addColorStop(0.28, env.isNight ? "#0d121a" : "#252c36");
  hoodGrad.addColorStop(1, "#0b0e14");
  c.fillStyle = hoodGrad;
  c.beginPath();
  c.moveTo(0, h);
  c.lineTo(0, hoodTopY + 14);
  c.quadraticCurveTo(w * 0.5, hoodTopY - 8, w, hoodTopY + 14);
  c.lineTo(w, h);
  c.closePath();
  c.fill();

  // Subtle hood specular reflection lip + center character crease
  c.strokeStyle = env.isNight ? "rgba(148, 163, 184, 0.14)" : "rgba(226, 232, 240, 0.25)";
  c.lineWidth = 1.4;
  c.beginPath();
  c.moveTo(0, hoodTopY + 14);
  c.quadraticCurveTo(w * 0.5, hoodTopY - 8, w, hoodTopY + 14);
  c.stroke();

  c.strokeStyle = "rgba(255, 255, 255, 0.07)";
  c.lineWidth = 1;
  c.beginPath();
  c.moveTo(w * 0.5, hoodTopY - 3);
  c.lineTo(w * 0.5, h);
  c.stroke();

  // Resting windshield wiper blade (animated sweep during Rain!)
  const sweep = isRain ? Math.max(0, Math.sin(now * 0.0024)) : 0;
  c.save();
  c.translate(w * 0.24, h * 0.96);
  c.rotate(-0.12 - sweep * 1.18);
  c.strokeStyle = "#111419";
  c.lineWidth = 4;
  c.lineCap = "round";
  c.beginPath();
  c.moveTo(0, 0);
  c.lineTo(w * 0.38, -12);
  c.stroke();
  c.restore();

  // Subtle upper rearview mirror / Comma mount silhouette at top edge
  c.fillStyle = "rgba(7, 10, 16, 0.85)";
  roundRectPath(c, w * 0.5 - 38, -4, 76, 15, 6);
  c.fill();

  // Optical 120-deg wide-angle lens corner vignette
  const vig = c.createRadialGradient(
    w * 0.5 + nearShift * 0.05,
    h * 0.48,
    w * 0.34,
    w * 0.5,
    h * 0.5,
    w * 0.72
  );
  vig.addColorStop(0, "rgba(0, 0, 0, 0)");
  vig.addColorStop(0.75, "rgba(0, 0, 0, 0.08)");
  vig.addColorStop(1, "rgba(4, 6, 12, 0.42)");
  c.fillStyle = vig;
  c.fillRect(0, 0, w, h);
}

export function createDashcamRenderer({
  canvas,
  camState,
  getWeatherPreset,
  calcStoppingDistanceM,
  onFpsUpdate,
}) {
  const ctx = canvas.getContext("2d");
  const textures = buildTextures(ctx);
  const smoothCam = { steerDeg: 0, curveNear: 0, curveFar: 0, aEgo: 0, vEgo: 0 };
  const fpsCounter = { frames: 0, lastTs: performance.now(), fps: 60 };
  let rafId = null;

  function drawFrame(now) {
    const dt = Math.min(0.05, Math.max(0.001, (now - camState.lastAnimTs) / 1000));
    camState.lastAnimTs = now;

    // 60 FPS exponential filter keeps steering & curves fluid with zero staircase jumps
    const k = 1 - Math.exp(-10 * dt);
    smoothCam.steerDeg += (camState.steerDeg - smoothCam.steerDeg) * k;
    smoothCam.curveNear += (camState.curveNear - smoothCam.curveNear) * k;
    smoothCam.curveFar += (camState.curveFar - smoothCam.curveFar) * k;
    smoothCam.aEgo += (camState.aEgo - smoothCam.aEgo) * k;
    smoothCam.vEgo += (camState.vEgo - smoothCam.vEgo) * k;

    camState.roadOffset = (camState.roadOffset + smoothCam.vEgo * dt * 0.85) % 100000;

    // Sync SVG steering wheel & cockpit counters
    const wheelEl = document.getElementById("steer-wheel");
    if (wheelEl) wheelEl.setAttribute("transform", `rotate(${smoothCam.steerDeg.toFixed(1)} 60 60)`);
    const hudSteer = document.getElementById("hud-steer-val");
    if (hudSteer) {
      const arrow = smoothCam.steerDeg > 2 ? "▶ " : smoothCam.steerDeg < -2 ? "◀ " : "";
      hudSteer.textContent = `${arrow}${smoothCam.steerDeg.toFixed(1)}°`;
    }
    const hudSpeed = document.getElementById("hud-speed-val");
    if (hudSpeed) hudSpeed.textContent = `${Math.round(smoothCam.vEgo * 3.6)} km/h`;

    fpsCounter.frames += 1;
    if (now - fpsCounter.lastTs >= 600) {
      fpsCounter.fps = Math.round((fpsCounter.frames * 1000) / (now - fpsCounter.lastTs));
      fpsCounter.frames = 0;
      fpsCounter.lastTs = now;
      if (typeof onFpsUpdate === "function") {
        onFpsUpdate(fpsCounter.fps);
      }
    }

    const weather = camState.weather || "clear";
    const env = getLightingEnv(weather);
    const w = canvas.width;
    const h = canvas.height;
    const isCity = camState.envMode === "city";
    const horizonY = h * 0.43 - Math.max(-10, Math.min(10, smoothCam.aEgo * 1.5));
    const nearShift = Math.tanh(smoothCam.curveNear * 1.35 + smoothCam.steerDeg * 0.018) * (w * 0.24);
    const farShift = Math.tanh(smoothCam.curveFar * 1.15) * (w * 0.16);

    ctx.clearRect(0, 0, w, h);

    if (camState.cameraImage) {
      ctx.drawImage(camState.cameraImage, 0, 0, w, h);
    } else {
      // Natural Atmospheric Sky Gradient
      const sky = ctx.createLinearGradient(0, 0, 0, horizonY);
      sky.addColorStop(0, env.skyTop);
      sky.addColorStop(0.55, env.skyMid);
      sky.addColorStop(1, env.skyHor);
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, w, horizonY + 2);

      // Solar atmospheric scatter (daytime) or faint stars + crescent moon (night)
      if (env.isNight) {
        ctx.fillStyle = "rgba(241, 245, 249, 0.48)";
        for (let st = 0; st < 20; st++) {
          ctx.fillRect((st * 139) % w, (st * 59) % Math.max(20, horizonY - 24), 1.4, 1.4);
        }
        ctx.fillStyle = "rgba(248, 250, 252, 0.85)";
        ctx.beginPath();
        ctx.arc(w * 0.82 - nearShift * 0.04, horizonY * 0.34, 11, 0, Math.PI * 2);
        ctx.fill();
      } else if (!env.isFog && !env.isRain) {
        const sunX = w * 0.24 - nearShift * 0.05;
        const sunY = horizonY * 0.28;
        const sunGlow = ctx.createRadialGradient(sunX, sunY, 4, sunX, sunY, 175);
        sunGlow.addColorStop(0, "rgba(255, 250, 235, 0.55)");
        sunGlow.addColorStop(0.35, "rgba(255, 247, 224, 0.16)");
        sunGlow.addColorStop(1, "rgba(255, 247, 224, 0)");
        ctx.fillStyle = sunGlow;
        ctx.fillRect(0, 0, w, horizonY);
      }

      // Soft high-altitude clouds
      ctx.fillStyle = env.isRain
        ? "rgba(82, 92, 102, 0.42)"
        : env.isNight
        ? "rgba(30, 41, 59, 0.22)"
        : "rgba(248, 250, 252, 0.24)";
      for (let cl = 0; cl < 5; cl++) {
        const cxCloud = ((cl * 230 + now * 0.005 - nearShift * 0.07) % (w + 220)) - 110;
        ctx.beginPath();
        ctx.ellipse(cxCloud, horizonY * (0.24 + (cl % 3) * 0.14), 76, 13, 0, 0, Math.PI * 2);
        ctx.fill();
      }

      // Distant Aerial-Perspective City Skyline or Mountain Ridge
      if (isCity) {
        const farSkylineCol = mixColor("#5b6e80", env.hazeHex, 0.65);
        ctx.fillStyle = farSkylineCol;
        for (let sx = -10; sx < w; sx += 30) {
          const sh = 14 + Math.abs(Math.sin((sx + 29) * 0.085)) * 34;
          ctx.fillRect(sx - nearShift * 0.09, horizonY - sh, 26, sh + 2);
        }
      } else {
        ctx.fillStyle = mixColor("#556a7c", env.hazeHex, 0.65);
        ctx.beginPath();
        ctx.moveTo(0, horizonY);
        for (let x = 0; x <= w; x += 36) {
          const ridge = Math.sin((x + nearShift * 0.12) * 0.013) * 19 + Math.cos(x * 0.031) * 9;
          ctx.lineTo(x, horizonY - 12 - Math.abs(ridge));
        }
        ctx.lineTo(w, horizonY + 2);
        ctx.closePath();
        ctx.fill();

        ctx.fillStyle = mixColor("#3b4c38", env.hazeHex, 0.48);
        ctx.beginPath();
        ctx.moveTo(0, horizonY);
        for (let x = 0; x <= w; x += 22) {
          const treeLine = Math.abs(Math.sin((x + nearShift * 0.18) * 0.06)) * 9 + 4;
          ctx.lineTo(x, horizonY - treeLine);
        }
        ctx.lineTo(w, horizonY + 2);
        ctx.closePath();
        ctx.fill();
      }

      // Natural Terrain Ground
      const gnd = ctx.createLinearGradient(0, horizonY, 0, h);
      gnd.addColorStop(0, env.groundTop);
      gnd.addColorStop(1, env.groundBot);
      ctx.fillStyle = gnd;
      ctx.fillRect(0, horizonY, w, h - horizonY);
    }

    function project(z, laneOffsetUnits) {
      const persp = Math.pow(1 - z, 1.55);
      const hillOffset = !isCity ? Math.sin(camState.roadOffset * 0.009 + z * 2.6) * 10 * z : 0;
      const y = horizonY + (h - horizonY) * persp - hillOffset;
      const halfRoadW = (w * (isCity ? 0.41 : 0.46)) * persp + 20 * (1 - persp);
      const centerShift = nearShift * Math.pow(z, 1.48) + farShift * Math.pow(Math.max(0, z - 0.16), 2.1);
      const cx = w * 0.5 + centerShift;
      const x = cx + laneOffsetUnits * halfRoadW;
      return { x, y, scale: persp, halfRoadW };
    }

    const maxRange = (isCity ? 70 : 115) * getWeatherPreset(weather).sensorRangeFactor;

    if (!camState.cameraImage) {
      const roadHalf = isCity ? 1.35 : 1.75;
      const steps = 22;

      if (isCity) {
        // Textured Concrete Sidewalks + Raised Curb Bevel
        for (const side of [-1, 1]) {
          ctx.beginPath();
          for (let i = 0; i <= steps; i++) {
            const p = project(i / steps, side * roadHalf);
            if (i === 0) ctx.moveTo(p.x, p.y);
            else ctx.lineTo(p.x, p.y);
          }
          for (let i = steps; i >= 0; i--) {
            const p = project(i / steps, side * (roadHalf + 0.78));
            ctx.lineTo(p.x, p.y);
          }
          ctx.closePath();
          ctx.fillStyle = env.sidewalkHex;
          ctx.fill();
          if (textures.sidewalkPattern) {
            ctx.fillStyle = textures.sidewalkPattern;
            ctx.fill();
          }

          // Curb edge stone highlight
          ctx.beginPath();
          for (let i = 0; i <= steps; i++) {
            const p = project(i / steps, side * roadHalf);
            if (i === 0) ctx.moveTo(p.x, p.y);
            else ctx.lineTo(p.x, p.y);
          }
          ctx.strokeStyle = env.curbHex;
          ctx.lineWidth = 3;
          ctx.stroke();
        }
      }

      // Asphalt Road Surface + Micro-Aggregate Grain
      ctx.beginPath();
      for (let i = 0; i <= steps; i++) {
        const p = project(i / steps, -roadHalf);
        if (i === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      }
      for (let i = steps; i >= 0; i--) {
        const p = project(i / steps, roadHalf);
        ctx.lineTo(p.x, p.y);
      }
      ctx.closePath();
      const asphalt = ctx.createLinearGradient(0, horizonY, 0, h);
      asphalt.addColorStop(0, mixColor(env.asphaltTop, env.hazeHex, 0.35));
      asphalt.addColorStop(0.4, env.asphaltTop);
      asphalt.addColorStop(1, env.asphaltBot);
      ctx.fillStyle = asphalt;
      ctx.fill();
      if (textures.asphaltPattern) {
        ctx.fillStyle = textures.asphaltPattern;
        ctx.fill();
      }

      // Subtle tire-wear polishing tracks along main driving lane
      for (const trackOff of [-0.26, 0.26]) {
        ctx.beginPath();
        for (let i = 0; i <= steps; i++) {
          const p = project(i / steps, trackOff);
          if (i === 0) ctx.moveTo(p.x, p.y);
          else ctx.lineTo(p.x, p.y);
        }
        ctx.strokeStyle = env.isRain ? "rgba(186, 210, 232, 0.14)" : "rgba(14, 16, 20, 0.22)";
        ctx.lineWidth = 14;
        ctx.stroke();
      }

      // Subtle transverse tar expansion seams scrolling with distance
      const seamFreq = 8;
      for (let sm = 0; sm < seamFreq; sm++) {
        const sz = ((sm / seamFreq) - ((camState.roadOffset * 0.03) % (1 / seamFreq)) + 1) % 1;
        if (sz > 0.85 || sz < 0.04) continue;
        const pL = project(sz, -roadHalf + 0.05);
        const pR = project(sz, roadHalf - 0.05);
        ctx.strokeStyle = `rgba(12, 14, 18, ${(0.22 * (1 - sz)).toFixed(2)})`;
        ctx.lineWidth = Math.max(0.7, 1.8 * pL.scale);
        ctx.beginPath();
        ctx.moveTo(pL.x, pL.y);
        ctx.lineTo(pR.x, pR.y);
        ctx.stroke();
      }

      if (isCity) {
        // Smooth cross-street intersection
        if (camState.nextIntersectionDistM > 2 && camState.nextIntersectionDistM < 62) {
          const cz = Math.min(0.88, Math.max(0.06, camState.nextIntersectionDistM / 70));
          const cL = project(cz, -3.2);
          const cR = project(cz, 3.2);
          const bandH = Math.max(8, 30 * cL.scale);
          const fade = Math.min(1, (62 - camState.nextIntersectionDistM) / 14) * Math.min(1, (camState.nextIntersectionDistM - 2) / 6);
          ctx.save();
          ctx.globalAlpha = Math.max(0, Math.min(1, fade));
          ctx.fillStyle = mixColor(env.asphaltTop, env.hazeHex, cz * 0.4);
          ctx.beginPath();
          ctx.moveTo(cL.x, cL.y - bandH * 0.5);
          ctx.lineTo(cR.x, cR.y - bandH * 0.5);
          ctx.lineTo(cR.x, cR.y + bandH * 0.5);
          ctx.lineTo(cL.x, cL.y + bandH * 0.5);
          ctx.closePath();
          ctx.fill();
          ctx.restore();
        }

        // 3D Extruded Urban Buildings, Parks & Streetlamps (far -> near)
        const blockSpan = 0.14;
        const worldStep = (camState.roadOffset * 0.025) / blockSpan;
        const baseSlot = Math.floor(worldStep);
        const isParkZone = /Parque|Plaza|Río/i.test(camState.streetName || "");

        for (let b = 7; b >= 0; b--) {
          const slotIdx = baseSlot + b;
          const z = (slotIdx - worldStep) * blockSpan;
          if (z > 0.94 || z < 0.03) continue;

          for (const side of [-1, 1]) {
            const h1 = slotHash(slotIdx, side * 11 + 1);
            const h2 = slotHash(slotIdx, side * 23 + 2);
            const h3 = slotHash(slotIdx, side * 37 + 3);

            const pBldg = project(z, side * 2.28);
            if ((isParkZone && h1 > 0.25) || h1 < 0.18) {
              drawSceneryTree(ctx, pBldg.x, pBldg.y, pBldg.scale * 1.1, h2, z, env);
              drawFloraBush(ctx, pBldg.x - side * 16 * pBldg.scale, pBldg.y + 2, pBldg.scale, z, env);
            } else {
              drawBuilding3D(ctx, pBldg.x, pBldg.y, pBldg.scale, side, h1, h2, h3, z, env);
            }

            const pCurb = project(z, side * 1.56);
            if (slotIdx % 2 === 0) {
              drawStreetLamp(ctx, pCurb.x, pCurb.y, pCurb.scale, side, z, env);
            } else {
              drawSceneryTree(ctx, pCurb.x, pCurb.y, pCurb.scale * 0.78, h3, z, env);
              if (h2 > 0.4) {
                drawFloraBush(ctx, pCurb.x + side * 10 * pCurb.scale, pCurb.y + 1, pCurb.scale * 0.75, z, env);
              }
            }
          }
        }

        if (camState.redLight || camState.detections.some((d) => d.kind === "pedestrian")) {
          const pL = project(0.32, -1.2);
          const pR = project(0.32, 1.2);
          const stripeCount = 7;
          ctx.fillStyle = "rgba(235, 238, 242, 0.74)";
          for (let s = 0; s < stripeCount; s++) {
            const sx = pL.x + (pR.x - pL.x) * (s / stripeCount + 0.03);
            const sw = ((pR.x - pL.x) / stripeCount) * 0.55;
            ctx.fillRect(sx, pL.y - 6, sw, 12);
          }
        }
      } else {
        // Highway natural forest corridor, occasional rural houses, guardrails
        const hwySpan = 0.13;
        const worldStep = (camState.roadOffset * 0.028) / hwySpan;
        const baseSlot = Math.floor(worldStep);

        for (let b = 7; b >= 0; b--) {
          const slotIdx = baseSlot + b;
          const z = (slotIdx - worldStep) * hwySpan;
          if (z > 0.94 || z < 0.03) continue;

          for (const side of [-1, 1]) {
            const h1 = slotHash(slotIdx, side * 17 + 5);
            const h2 = slotHash(slotIdx, side * 29 + 9);
            const h3 = slotHash(slotIdx, side * 41 + 13);

            const pFar = project(z, side * (2.35 + h1 * 0.65));
            if (h1 > 0.89) {
              drawBuilding3D(ctx, pFar.x, pFar.y, pFar.scale * 0.85, side, 0.85, h2, h3, z, env);
            } else {
              drawSceneryTree(ctx, pFar.x, pFar.y, pFar.scale * (1.0 + h2 * 0.35), h1 * 0.6, z, env);
            }

            const pMid = project(z, side * 2.12);
            drawFloraBush(ctx, pMid.x, pMid.y, pMid.scale, z, env);
          }
        }

        // Galvanized W-beam steel guardrails with posts
        for (const side of [-1, 1]) {
          ctx.beginPath();
          for (let i = 0; i <= steps; i++) {
            const p = project(i / steps, side * 1.9);
            if (i === 0) ctx.moveTo(p.x, p.y - 14 * p.scale);
            else ctx.lineTo(p.x, p.y - 14 * p.scale);
          }
          ctx.strokeStyle = mixColor("#8e97a3", env.hazeHex, 0.35);
          ctx.lineWidth = 3;
          ctx.stroke();
        }
      }

      // Thermoplastic Road Edge Lines
      for (const edgeOffset of [-roadHalf + 0.08, roadHalf - 0.08]) {
        ctx.beginPath();
        for (let i = 0; i <= steps; i++) {
          const p = project(i / steps, edgeOffset);
          if (i === 0) ctx.moveTo(p.x, p.y);
          else ctx.lineTo(p.x, p.y);
        }
        ctx.strokeStyle = !isCity && edgeOffset < 0 ? "rgba(218, 165, 48, 0.78)" : "rgba(226, 232, 238, 0.62)";
        ctx.lineWidth = 2.2;
        ctx.stroke();
      }

      // Animated Dashed Lane Dividers
      const dashFreq = 12;
      const laneDivs = isCity ? [0] : [-0.58, 0.58];
      for (const laneX of laneDivs) {
        for (let d = 0; d < dashFreq; d++) {
          const z0 = ((d / dashFreq) - ((camState.roadOffset * 0.03) % (1 / dashFreq)) + 1) % 1;
          const z1 = Math.min(0.98, z0 + 0.042);
          if (z1 <= z0) continue;
          const p0 = project(z0, laneX);
          const p1 = project(z1, laneX);
          ctx.beginPath();
          ctx.moveTo(p0.x, p0.y);
          ctx.lineTo(p1.x, p1.y);
          ctx.strokeStyle = isCity ? "rgba(222, 174, 54, 0.8)" : "rgba(232, 236, 240, 0.82)";
          ctx.lineWidth = Math.max(1.2, 4.6 * p0.scale);
          ctx.stroke();
        }
      }

      // Night asymmetric low-beam LED headlights illuminating asphalt
      if (env.isNight) {
        const beamG = ctx.createRadialGradient(w * 0.5 + nearShift * 0.2, h, 20, w * 0.5 + nearShift * 0.4, horizonY + 26, h * 0.62);
        beamG.addColorStop(0, "rgba(255, 251, 230, 0.28)");
        beamG.addColorStop(0.55, "rgba(224, 242, 254, 0.11)");
        beamG.addColorStop(1, "rgba(15, 23, 42, 0)");
        ctx.fillStyle = beamG;
        ctx.beginPath();
        ctx.moveTo(w * 0.32, h);
        ctx.lineTo(w * 0.22 + nearShift * 0.6, horizonY + 18);
        ctx.lineTo(w * 0.78 + nearShift * 0.6, horizonY + 18);
        ctx.lineTo(w * 0.68, h);
        ctx.closePath();
        ctx.fill();
      }
    }

    // Refined OpenPilot Feathered Trajectory Carpet + Lane Edge Confidence Splines
    const pathRgb = camState.engaged ? (camState.redLight ? "239, 68, 68" : "34, 197, 94") : "245, 158, 11";
    const pSteps = 20;
    ctx.beginPath();
    for (let i = 0; i <= pSteps; i++) {
      const p = project((i / pSteps) * 0.88, -0.34);
      if (i === 0) ctx.moveTo(p.x, p.y);
      else ctx.lineTo(p.x, p.y);
    }
    for (let i = pSteps; i >= 0; i--) {
      const p = project((i / pSteps) * 0.88, 0.34);
      ctx.lineTo(p.x, p.y);
    }
    ctx.closePath();
    const pathGrad = ctx.createLinearGradient(0, h, 0, horizonY);
    pathGrad.addColorStop(0, `rgba(${pathRgb}, 0.34)`);
    pathGrad.addColorStop(1, `rgba(${pathRgb}, 0.03)`);
    ctx.fillStyle = pathGrad;
    ctx.fill();

    // Detected left/right lane-line splines (OpenPilot style)
    for (const laneEdge of [-0.54, 0.54]) {
      ctx.beginPath();
      for (let i = 0; i <= pSteps; i++) {
        const p = project((i / pSteps) * 0.88, laneEdge);
        if (i === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      }
      ctx.strokeStyle = camState.engaged ? "rgba(96, 165, 250, 0.45)" : "rgba(148, 163, 184, 0.32)";
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }

    // Center desired path line
    ctx.beginPath();
    for (let i = 0; i <= pSteps; i++) {
      const p = project((i / pSteps) * 0.88, 0);
      if (i === 0) ctx.moveTo(p.x, p.y);
      else ctx.lineTo(p.x, p.y);
    }
    ctx.strokeStyle = camState.engaged ? "rgba(56, 189, 248, 0.82)" : "rgba(245, 158, 11, 0.72)";
    ctx.lineWidth = 2;
    ctx.stroke();

    // Projected Physical Stopping Distance Bar
    if (smoothCam.vEgo > 1.5) {
      const brakeM = calcStoppingDistanceM(smoothCam.vEgo, weather);
      const bz = Math.min(0.84, Math.max(0.06, brakeM / maxRange));
      const bL = project(bz, -0.44);
      const bR = project(bz, 0.44);
      ctx.strokeStyle = env.isRain ? "rgba(248, 113, 113, 0.88)" : "rgba(56, 189, 248, 0.78)";
      ctx.lineWidth = Math.max(1.8, 3.4 * bL.scale);
      ctx.setLineDash([6, 4]);
      ctx.beginPath(); ctx.moveTo(bL.x, bL.y); ctx.lineTo(bR.x, bR.y); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = env.isRain ? "#fecaca" : "#bae6fd";
      ctx.font = "600 9.5px ui-monospace, monospace";
      ctx.fillText(`FRENO ${Math.round(brakeM)}m`, bR.x + 6, bR.y + 3);
    }

    // Pavement markings for active traffic signs
    const activeSigns = camState.trafficSigns || [];
    const hasStopSign = activeSigns.some((s) => s.kind === "stop");
    const hasPedSign = activeSigns.some((s) => s.kind === "pedestrian_crossing");
    const turnSign = activeSigns.find((s) => s.kind === "turn_left" || s.kind === "turn_right");

    if (!camState.cameraImage && (hasStopSign || camState.redLight)) {
      const stopDist = activeSigns.find((s) => s.kind === "stop")?.distanceM ?? 14;
      const sz = Math.min(0.85, Math.max(0.08, Number(stopDist) / maxRange));
      const pL = project(sz, -1.1);
      const pR = project(sz, 1.1);
      ctx.strokeStyle = "rgba(238, 242, 246, 0.84)";
      ctx.lineWidth = Math.max(3, 9 * pL.scale);
      ctx.beginPath(); ctx.moveTo(pL.x, pL.y); ctx.lineTo(pR.x, pR.y); ctx.stroke();
    }

    if (!camState.cameraImage && hasPedSign) {
      const pL = project(0.28, -1.2);
      const pR = project(0.28, 1.2);
      ctx.fillStyle = "rgba(235, 238, 242, 0.74)";
      for (let s = 0; s < 7; s++) {
        const sx = pL.x + (pR.x - pL.x) * (s / 7 + 0.03);
        const sw = ((pR.x - pL.x) / 7) * 0.55;
        ctx.fillRect(sx, pL.y - 6, sw, 12);
      }
    }

    if (!camState.cameraImage && turnSign) {
      const pA = project(0.25, 0);
      ctx.save();
      ctx.translate(pA.x, pA.y);
      ctx.scale(Math.max(0.45, pA.scale), Math.max(0.45, pA.scale));
      const dir = turnSign.kind === "turn_right" ? 1 : -1;
      ctx.strokeStyle = "rgba(235, 238, 242, 0.85)";
      ctx.lineWidth = 4.5;
      ctx.beginPath();
      ctx.moveTo(0, 18); ctx.lineTo(0, -6); ctx.lineTo(dir * 24, -6);
      ctx.moveTo(dir * 14, -15); ctx.lineTo(dir * 26, -6); ctx.lineTo(dir * 14, 3);
      ctx.stroke();
      ctx.restore();
    }

    // Detected Objects (sorted far -> near)
    const detections = [...(camState.detections || [])].sort(
      (a, b) => Number(b.distanceM || 40) - Number(a.distanceM || 40)
    );
    const animSec = now / 1000;

    for (const obj of detections) {
      const dist = Math.max(4, Math.min(maxRange, Number(obj.distanceM || 35)));
      const latMeters = Number(obj.lateralOffsetM || 0);
      const laneUnits = latMeters / 3.3;
      const z = Math.min(0.95, Math.max(0.05, dist / maxRange));
      const p = project(z, laneUnits);
      const s = Math.max(0.14, p.scale);

      if (obj.kind === "animal") {
        drawRealisticDeer(ctx, p.x, p.y, s, animSec, env);
        ctx.fillStyle = "rgba(153, 27, 27, 0.88)";
        roundRectPath(ctx, p.x - 52, p.y - (58 * s + 38), 104, 15, 4);
        ctx.fill();
        ctx.fillStyle = "#fff";
        ctx.font = "600 9.5px ui-monospace, monospace";
        ctx.textAlign = "center";
        ctx.fillText(`VENADO ${dist.toFixed(1)}m`, p.x, p.y - (58 * s + 27));
        ctx.textAlign = "left";
      } else if (obj.kind === "pedestrian") {
        drawRealisticPedestrian(ctx, p.x, p.y, s, animSec, dist, env);
      } else if (obj.kind === "cyclist") {
        drawRealisticCyclist(ctx, p.x, p.y, s, dist, env);
      } else {
        drawRealisticVehicle(
          ctx, p.x, p.y, s, obj.kind || "sedan", dist, Boolean(obj.alert), camState.aEgo < -1.5, latMeters, obj.id, env
        );
      }
    }

    // Roadside Traffic Signs
    for (const sign of activeSigns) {
      const dist = Math.max(4, Math.min(maxRange, Number(sign.distanceM || 20)));
      const z = Math.min(0.92, Math.max(0.07, dist / maxRange));
      const pSign = project(z, isCity ? 1.48 : 1.85);
      const sSign = Math.max(0.18, pSign.scale);
      drawRoadsideTrafficSign(ctx, pSign.x, pSign.y, sSign, sign, env);
    }

    // Realistic Traffic Light Signal Gantry when Red Light active
    if (isCity && camState.redLight) {
      const tlX = w * 0.72;
      const tlY = h * 0.18;
      ctx.fillStyle = "#181d25";
      roundRectPath(ctx, tlX, tlY, 24, 62, 4);
      ctx.fill();
      ctx.strokeStyle = "#3f4752";
      ctx.lineWidth = 1.2;
      ctx.stroke();
      ctx.save();
      ctx.shadowColor = "#ef4444";
      ctx.shadowBlur = 14;
      ctx.fillStyle = "#ef4444";
      ctx.beginPath(); ctx.arc(tlX + 12, tlY + 13, 6.8, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
      ctx.fillStyle = "#272d36";
      ctx.beginPath(); ctx.arc(tlX + 12, tlY + 31, 6, 0, Math.PI * 2); ctx.fill();
      ctx.beginPath(); ctx.arc(tlX + 12, tlY + 49, 6, 0, Math.PI * 2); ctx.fill();
    }

    // Ego Windshield, Metallic Hood, Wiper & Lens Vignette
    drawEgoWindshieldAndHood(ctx, w, h, now, env, env.isRain, nearShift);

    // Rain streaks / Fog atmospheric layer on glass
    if (env.isRain) {
      ctx.strokeStyle = "rgba(215, 232, 248, 0.25)";
      ctx.lineWidth = 1.1;
      const dropPhase = (now * 0.9) % h;
      ctx.beginPath();
      for (let r = 0; r < 60; r++) {
        const rx = ((r * 73 + now * 0.08) % w);
        const ry = ((r * 97 + dropPhase) % h);
        ctx.moveTo(rx, ry);
        ctx.lineTo(rx - 4, ry + 15);
      }
      ctx.stroke();
    } else if (env.isFog) {
      const fogGrad = ctx.createLinearGradient(0, horizonY - 26, 0, h * 0.72);
      fogGrad.addColorStop(0, "rgba(182, 192, 201, 0.45)");
      fogGrad.addColorStop(1, "rgba(182, 192, 201, 0)");
      ctx.fillStyle = fogGrad;
      ctx.fillRect(0, horizonY - 26, w, h * 0.56);
    }

    // Side Radar Edge Warnings
    if (camState.leftBlindspot) {
      ctx.fillStyle = "rgba(245, 158, 11, 0.28)";
      ctx.fillRect(0, h * 0.34, 14, h * 0.48);
      ctx.fillStyle = "#fde68a";
      ctx.font = "600 11px ui-monospace, monospace";
      ctx.fillText("◀ RADAR IZQ", 20, h * 0.58);
    }
    if (camState.rightBlindspot) {
      ctx.fillStyle = "rgba(245, 158, 11, 0.28)";
      ctx.fillRect(w - 14, h * 0.34, 14, h * 0.48);
      ctx.fillStyle = "#fde68a";
      ctx.font = "600 11px ui-monospace, monospace";
      ctx.fillText("RADAR DER ▶", w - 110, h * 0.58);
    }

    // Refined Frosted-Glass Top-Left Speed + Limit Sign
    ctx.fillStyle = "rgba(9, 13, 22, 0.70)";
    roundRectPath(ctx, 14, 14, 130, 62, 8);
    ctx.fill();
    ctx.strokeStyle = camState.engaged ? "rgba(74, 222, 128, 0.65)" : "rgba(148, 163, 184, 0.35)";
    ctx.lineWidth = 1.4;
    ctx.stroke();

    ctx.fillStyle = "#f8fafc";
    ctx.font = "bold 28px ui-monospace, monospace";
    ctx.fillText(String(Math.round(camState.vEgo * 3.6)), 23, 49);
    ctx.fillStyle = "#94a3b8";
    ctx.font = "600 11px system-ui, sans-serif";
    ctx.fillText("KM/H", 84, 49);
    ctx.fillStyle = camState.engaged ? "#4ade80" : "#fbbf24";
    ctx.fillText(camState.engaged ? "OPENPILOT ON" : "STANDBY", 23, 66);

    // Speed Limit Sign
    ctx.fillStyle = "#f1f5f9";
    ctx.beginPath(); ctx.arc(172, 44, 20, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = "#dc2626";
    ctx.lineWidth = 3.5;
    ctx.stroke();
    ctx.fillStyle = "#111827";
    ctx.font = "bold 13px ui-monospace, monospace";
    ctx.textAlign = "center";
    ctx.fillText(String(camState.speedLimitKmh || (isCity ? 50 : 110)), 172, 48.5);
    ctx.textAlign = "left";

    const blinkOn = Math.floor(now / 360) % 2 === 0;
    if (camState.turnSignal === "left" && blinkOn) {
      ctx.fillStyle = "#4ade80";
      ctx.font = "bold 21px system-ui, sans-serif";
      ctx.fillText("◀", 204, 52);
    } else if (camState.turnSignal === "right" && blinkOn) {
      ctx.fillStyle = "#4ade80";
      ctx.font = "bold 21px system-ui, sans-serif";
      ctx.fillText("▶", 206, 52);
    }

    // Refined Frosted-Glass Top-Right Camera OSD & Telemetry
    ctx.fillStyle = "rgba(9, 13, 22, 0.70)";
    roundRectPath(ctx, w - 266, 14, 252, 60, 8);
    ctx.fill();
    ctx.strokeStyle = "rgba(148, 163, 184, 0.28)";
    ctx.lineWidth = 1.2;
    ctx.stroke();

    ctx.fillStyle = "#7dd3fc";
    ctx.font = "600 10.5px ui-monospace, monospace";
    ctx.fillText(`${isCity ? "CIUDAD" : "AUTOPISTA"} · ${camState.streetName}`, w - 256, 32);
    ctx.fillStyle = "#e2e8f0";
    ctx.fillText(`STEER ${camState.steerDeg.toFixed(1)}° · ACC ${camState.aEgo.toFixed(1)}m/s²`, w - 256, 49);
    const wpHud = getWeatherPreset(weather);
    const ttcHud = camState.ttcSec !== null ? `TTC ${camState.ttcSec.toFixed(1)}s` : `TTC OK`;
    ctx.fillStyle = camState.ttcSec !== null && camState.ttcSec < 2.2 ? "#f87171" : "#94a3b8";
    ctx.fillText(`${wpHud.labelEs.toUpperCase()} μ=${wpHud.mu} · ${ttcHud} · ${fpsCounter.fps}fps`, w - 256, 65);

    // Subtle Dashcam Hardware OSD Stamp on lower-right hood margin
    ctx.fillStyle = "rgba(226, 232, 240, 0.45)";
    ctx.font = "600 9.5px ui-monospace, monospace";
    ctx.textAlign = "right";
    ctx.fillText(`CAM_FRONT_WIDE · 120° FOV · HDR · ${fpsCounter.fps} FPS`, w - 16, h - 12);
    ctx.textAlign = "left";

    // Active Safety / Navigation Banner
    let bannerText = null;
    let bannerBg = "rgba(185, 28, 28, 0.88)";
    if (camState.detections.some((d) => d.kind === "animal")) {
      bannerText = "⚠ FAUNA / VENADO EN VÍA — FRENADO DE EMERGENCIA";
    } else if (camState.detections.some((d) => d.kind === "pedestrian")) {
      bannerText = "⚠ PEATÓN CRUZANDO — FRENADO ACTIVO";
    } else if (camState.redLight) {
      bannerText = "SEMÁFORO EN ROJO — DETENIENDO VEHÍCULO";
    } else if (camState.slowingReason) {
      bannerText = `↪ ${camState.slowingReason}`;
      bannerBg = "rgba(146, 64, 14, 0.88)";
    }

    if (bannerText) {
      ctx.fillStyle = bannerBg;
      roundRectPath(ctx, w * 0.5 - 190, 16, 380, 29, 6);
      ctx.fill();
      ctx.fillStyle = "#ffffff";
      ctx.font = "600 12px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(bannerText, w * 0.5, 34.5);
      ctx.textAlign = "left";
    }

    rafId = requestAnimationFrame(drawFrame);
  }

  rafId = requestAnimationFrame(drawFrame);
  return {
    stop() {
      if (rafId !== null) cancelAnimationFrame(rafId);
    },
  };
}
