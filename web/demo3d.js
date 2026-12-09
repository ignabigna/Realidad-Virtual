/**
 * Proyecto-RV — Escenarios 3D Interactivos Offline para Modo Demo (Edición Pro)
 * Motor 3D autocontenido en Canvas 2D: primitivas 3D arquitectónicas, clipping de
 * plano cercano, iluminación hemisférica + luces puntuales dinámicas + cono de Flash LED,
 * niebla atmosférica real, partículas 3D flotantes con paralaje VR estereoscópico
 * e interacción con objetivos de rescate 3D.
 *
 * Escenarios disponibles (teclas 1 y 2 en Modo Demo):
 *   1 — Edificio Colapsado (estructura post-sismo, vigas I, brecha cenital, escombros y 3 rescates)
 *   2 — Túnel / Galería Confinada (bóveda octogonal, durmientes y rieles, ductos, luces guía y 3 rescates)
 */
(function (global) {
  "use strict";

  const NEAR_Z = 0.22;
  const EYE_Y = 1.05;
  const LOCK_RADIUS_DEG = 13.5;
  const LOCK_DURATION_SEC = 0.9;
  const FLASH_THRESHOLD = 40;
  const FOV_H_DEG = 56;
  const FOV_V_DEG = 42;

  function clamp(val, min, max) {
    return Math.max(min, Math.min(max, val));
  }

  function degToRad(deg) {
    return (deg * Math.PI) / 180;
  }

  function vecAdd(a, b) {
    return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
  }

  function vecSub(a, b) {
    return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  }

  function vecScale(v, s) {
    return [v[0] * s, v[1] * s, v[2] * s];
  }

  function vecDot(a, b) {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  }

  function vecCross(a, b) {
    return [
      a[1] * b[2] - a[2] * b[1],
      a[2] * b[0] - a[0] * b[2],
      a[0] * b[1] - a[1] * b[0],
    ];
  }

  function vecLen(v) {
    return Math.hypot(v[0], v[1], v[2]);
  }

  function vecNorm(v) {
    const l = Math.hypot(v[0], v[1], v[2]) || 1;
    return [v[0] / l, v[1] / l, v[2] / l];
  }

  function rotX(v, rad) {
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    return [v[0], v[1] * c - v[2] * s, v[1] * s + v[2] * c];
  }

  function rotY(v, rad) {
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    return [v[0] * c + v[2] * s, v[1], -v[0] * s + v[2] * c];
  }

  function rotZ(v, rad) {
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    return [v[0] * c - v[1] * s, v[0] * s + v[1] * c, v[2]];
  }

  function tiltToElevationDeg(tiltDeg) {
    return clamp((tiltDeg - 45) * 0.85, -42, 85);
  }

  function elevationToTiltDeg(elevDeg) {
    return clamp(45 + elevDeg / 0.85, 0, 180);
  }

  /**
   * Calcula ángulos Pan/Tilt del gimbal correspondientes a una posición mundo 3D.
   * Coordenadas mundo: +Y arriba, +Z frente (Pan 90°), +X izquierda (Pan 180°), -X derecha (Pan 0°).
   */
  function worldPosToPanTilt(pos) {
    const rel = [pos[0], pos[1] - EYE_Y, pos[2]];
    const horiz = Math.hypot(rel[0], rel[2]) || 0.001;
    const yawDeg = (Math.atan2(rel[0], rel[2]) * 180) / Math.PI;
    const elevDeg = (Math.atan2(rel[1], horiz) * 180) / Math.PI;
    return {
      pan: clamp(Math.round(90 + yawDeg), 0, 180),
      tilt: clamp(Math.round(elevationToTiltDeg(elevDeg)), 0, 180),
    };
  }

  /* ========= Constructores de Primitivas 3D ========= */
  function pushQuad(faces, p0, p1, p2, p3, rgb, options = {}) {
    const n = vecNorm(vecCross(vecSub(p1, p0), vecSub(p2, p0)));
    const center = [
      (p0[0] + p1[0] + p2[0] + p3[0]) * 0.25,
      (p0[1] + p1[1] + p2[1] + p3[1]) * 0.25,
      (p0[2] + p1[2] + p2[2] + p3[2]) * 0.25,
    ];
    faces.push({
      pts: [p0, p1, p2, p3],
      normal: n,
      center,
      rgb,
      emissive: options.emissive || 0,
      spec: options.spec || 0,
      stroke: options.stroke !== false,
      alpha: options.alpha ?? 1,
      doubleSided: Boolean(options.doubleSided),
    });
  }

  function pushSubdividedQuad(faces, p0, p1, p2, p3, rgb, subdivU, subdivV, options = {}) {
    const su = Math.max(1, subdivU || 1);
    const sv = Math.max(1, subdivV || 1);
    if (su === 1 && sv === 1) {
      pushQuad(faces, p0, p1, p2, p3, rgb, options);
      return;
    }
    const bilerp = (u, v) => {
      const top = vecAdd(vecScale(p0, 1 - u), vecScale(p1, u));
      const bot = vecAdd(vecScale(p3, 1 - u), vecScale(p2, u));
      return vecAdd(vecScale(top, 1 - v), vecScale(bot, v));
    };
    const checker = options.checker || 0;
    for (let i = 0; i < su; i++) {
      const u0 = i / su;
      const u1 = (i + 1) / su;
      for (let j = 0; j < sv; j++) {
        const v0 = j / sv;
        const v1 = (j + 1) / sv;
        let tileRgb = rgb;
        if (checker) {
          const delta = (i + j) % 2 === 0 ? checker : -checker;
          tileRgb = [
            clamp(rgb[0] + delta, 0, 255),
            clamp(rgb[1] + delta, 0, 255),
            clamp(rgb[2] + delta, 0, 255),
          ];
        }
        pushQuad(
          faces,
          bilerp(u0, v0),
          bilerp(u1, v0),
          bilerp(u1, v1),
          bilerp(u0, v1),
          tileRgb,
          options
        );
      }
    }
  }

  function addBox(faces, sx, sy, sz, cx, cy, cz, rgb, rot = null, subdiv = 1, options = {}) {
    const hx = sx * 0.5;
    const hy = sy * 0.5;
    const hz = sz * 0.5;
    const rx = rot ? rot[0] || 0 : 0;
    const ry = rot ? rot[1] || 0 : 0;
    const rz = rot ? rot[2] || 0 : 0;

    const xform = (p) => {
      let q = p;
      if (rz) q = rotZ(q, rz);
      if (rx) q = rotX(q, rx);
      if (ry) q = rotY(q, ry);
      return [q[0] + cx, q[1] + cy, q[2] + cz];
    };

    const v = [
      [-hx, -hy, -hz],
      [hx, -hy, -hz],
      [hx, hy, -hz],
      [-hx, hy, -hz],
      [-hx, -hy, hz],
      [hx, -hy, hz],
      [hx, hy, hz],
      [-hx, hy, hz],
    ].map(xform);

    // Orden verificado para normales salientes: n = (p1 - p0) x (p2 - p0)
    const quads = [
      [v[4], v[5], v[6], v[7]], // +Z
      [v[0], v[3], v[2], v[1]], // -Z (frente hacia camara)
      [v[1], v[2], v[6], v[5]], // +X
      [v[0], v[4], v[7], v[3]], // -X
      [v[3], v[7], v[6], v[2]], // +Y arriba
      [v[0], v[1], v[5], v[4]], // -Y abajo
    ];

    const faceColors = options.faceColors || null;
    for (let idx = 0; idx < 6; idx++) {
      const q = quads[idx];
      const c = faceColors && faceColors[idx] ? faceColors[idx] : rgb;
      pushSubdividedQuad(faces, q[0], q[1], q[2], q[3], c, subdiv, subdiv, options);
    }
  }

  /**
   * Construye una viga perfil "I" / "H" de acero estructural realista.
   */
  function addIBeam(faces, width, height, length, cx, cy, cz, rgb, rot = null, subdivL = 2) {
    const flangeH = Math.max(0.05, height * 0.18);
    const webW = Math.max(0.05, width * 0.24);
    const rx = rot ? rot[0] || 0 : 0;
    const ry = rot ? rot[1] || 0 : 0;
    const rz = rot ? rot[2] || 0 : 0;

    const placePart = (lx, ly, lz, sx, sy, sz, c) => {
      let off = [lx, ly, lz];
      if (rz) off = rotZ(off, rz);
      if (rx) off = rotX(off, rx);
      if (ry) off = rotY(off, ry);
      addBox(faces, sx, sy, sz, cx + off[0], cy + off[1], cz + off[2], c, rot, 1, {
        spec: 0.25,
      });
    };

    const darker = [
      Math.max(0, rgb[0] - 18),
      Math.max(0, rgb[1] - 18),
      Math.max(0, rgb[2] - 16),
    ];
    // Ala superior, ala inferior y alma central subdividida
    const segLen = length / subdivL;
    for (let s = 0; s < subdivL; s++) {
      const lz = -length * 0.5 + segLen * (s + 0.5);
      placePart(0, height * 0.5 - flangeH * 0.5, lz, width, flangeH, segLen, rgb);
      placePart(0, -height * 0.5 + flangeH * 0.5, lz, width, flangeH, segLen, rgb);
      placePart(0, 0, lz, webW, height - flangeH * 1.9, segLen, darker);
    }
  }

  function addCylinderZ(faces, radius, length, cx, cy, cz, segs, rgb, subLen = 2, options = {}) {
    const stepZ = length / subLen;
    const z0 = cz - length * 0.5;
    for (let s = 0; s < subLen; s++) {
      const za = z0 + s * stepZ;
      const zb = za + stepZ;
      for (let i = 0; i < segs; i++) {
        const a0 = (i / segs) * Math.PI * 2;
        const a1 = ((i + 1) / segs) * Math.PI * 2;
        const p0n = [cx + Math.cos(a0) * radius, cy + Math.sin(a0) * radius, za];
        const p1n = [cx + Math.cos(a1) * radius, cy + Math.sin(a1) * radius, za];
        const p1f = [cx + Math.cos(a1) * radius, cy + Math.sin(a1) * radius, zb];
        const p0f = [cx + Math.cos(a0) * radius, cy + Math.sin(a0) * radius, zb];
        pushQuad(faces, p0n, p1n, p1f, p0f, rgb, options);
      }
    }
  }

  function addCylinderY(faces, radius, height, cx, cy, cz, segs, rgb, rot = null, options = {}) {
    const hy = height * 0.5;
    const rx = rot ? rot[0] || 0 : 0;
    const ry = rot ? rot[1] || 0 : 0;
    const rz = rot ? rot[2] || 0 : 0;
    const xf = (p) => {
      let q = p;
      if (rz) q = rotZ(q, rz);
      if (rx) q = rotX(q, rx);
      if (ry) q = rotY(q, ry);
      return [q[0] + cx, q[1] + cy, q[2] + cz];
    };
    const bot = [];
    const top = [];
    for (let i = 0; i < segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      const px = Math.cos(a) * radius;
      const pz = Math.sin(a) * radius;
      bot.push(xf([px, -hy, pz]));
      top.push(xf([px, hy, pz]));
    }
    for (let i = 0; i < segs; i++) {
      const nxt = (i + 1) % segs;
      pushQuad(faces, bot[i], top[i], top[nxt], bot[nxt], rgb, options);
    }
  }

  /**
   * Construye un objetivo de rescate 3D detallado: baliza SOS con anillo luminoso +
   * antebrazo con banda reflectiva + palma esculpida y 5 dedos articulados agitándose.
   */
  function addRescueHand3D(faces, target, nowSec) {
    const [tx, ty, tz] = target.pos;
    const wave = target.found ? 0 : Math.sin(nowSec * 4.6 + target.phase) * 0.25;
    const faceYaw = Math.atan2(-tx, -tz);

    const sleeveRgb = target.found ? [21, 128, 61] : [234, 88, 12];
    const cuffRgb = target.found ? [187, 247, 208] : [254, 240, 138];
    const beaconRgb = target.found
      ? [34, 197, 94]
      : target.needsFlashNow
        ? [245, 158, 11]
        : [239, 68, 68];
    const handRgb = target.found ? [134, 239, 172] : [245, 208, 169];
    const pulse = 0.5 + 0.5 * Math.sin(nowSec * 6.2 + target.phase);
    const beaconEmissive = target.found ? 0.72 : 0.34 + 0.28 * pulse;

    // Pedestal/escombro base + baliza SOS luminosa
    addBox(faces, 0.46, 0.16, 0.44, tx, ty - 0.35, tz, [38, 48, 64], [0, faceYaw, 0], 1);
    addBox(faces, 0.32, 0.08, 0.32, tx, ty - 0.23, tz, [20, 28, 40], [0, faceYaw, 0], 1);
    addBox(
      faces,
      0.22,
      0.09,
      0.22,
      tx,
      ty - 0.15,
      tz,
      beaconRgb,
      [0, faceYaw, 0],
      1,
      { emissive: beaconEmissive }
    );

    const localPart = (lx, ly, lz, sx, sy, sz, rgb, emissive = 0) => {
      const wPos = rotY(rotZ([lx, ly, lz], wave), faceYaw);
      addBox(
        faces,
        sx,
        sy,
        sz,
        tx + wPos[0],
        ty + wPos[1],
        tz + wPos[2],
        rgb,
        [0, faceYaw, wave],
        1,
        { emissive }
      );
    };

    const handEm = target.found ? 0.42 : 0.14;
    // Antebrazo + cinta reflectiva de rescate en la muñeca
    localPart(0, -0.05, 0, 0.14, 0.3, 0.12, sleeveRgb, target.found ? 0.28 : 0.12);
    localPart(0, 0.06, 0, 0.152, 0.055, 0.132, cuffRgb, target.found ? 0.55 : 0.34);
    // Muñeca y palma esculpida
    localPart(0, 0.12, 0, 0.13, 0.07, 0.09, handRgb, handEm);
    localPart(0, 0.22, 0, 0.25, 0.19, 0.082, handRgb, handEm);
    // 4 dedos + pulgar articulado
    localPart(-0.092, 0.39, 0, 0.045, 0.17, 0.058, handRgb, handEm);
    localPart(-0.031, 0.425, 0, 0.046, 0.22, 0.058, handRgb, handEm);
    localPart(0.031, 0.415, 0, 0.046, 0.205, 0.058, handRgb, handEm);
    localPart(0.092, 0.375, 0, 0.043, 0.155, 0.056, handRgb, handEm);
    localPart(0.155, 0.235, 0.01, 0.095, 0.052, 0.058, handRgb, handEm);
  }

  /* ========= Partículas 3D de Polvo en Suspensión ========= */
  function createDustMotes(count, bounds) {
    const motes = [];
    // Generador determinístico simple para distribución uniforme
    let seed = 1337;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };
    for (let i = 0; i < count; i++) {
      motes.push({
        x: bounds.xMin + rand() * (bounds.xMax - bounds.xMin),
        y: bounds.yMin + rand() * (bounds.yMax - bounds.yMin),
        z: bounds.zMin + rand() * (bounds.zMax - bounds.zMin),
        size: 0.014 + rand() * 0.022,
        speedY: 0.04 + rand() * 0.07,
        drift: 0.15 + rand() * 0.25,
        phase: rand() * Math.PI * 2,
      });
    }
    return motes;
  }

  /* ========= Escenario 1: Edificio Colapsado (Post-Sismo) ========= */
  function buildCollapsedBuildingStatic() {
    const faces = [];

    // 1. Piso de losas de hormigón con variación sutil de baldosas y juntas
    pushSubdividedQuad(
      faces,
      [-6.6, 0, 0.6],
      [-6.6, 0, 9.4],
      [6.6, 0, 9.4],
      [6.6, 0, 0.6],
      [70, 76, 88],
      8,
      6,
      { doubleSided: true, checker: 6 }
    );

    // Grietas oscuras cruzando el suelo de hormigón
    addBox(faces, 0.09, 0.015, 3.8, 0.65, 0.01, 3.6, [24, 28, 36], [0, 0.32, 0], 1, { stroke: false });
    addBox(faces, 0.07, 0.015, 2.6, -0.85, 0.01, 4.4, [24, 28, 36], [0, -0.48, 0], 1, { stroke: false });

    // 2. Techo parcialmente derrumbado dejando una brecha cenital abierta al cielo nocturno
    pushSubdividedQuad(
      faces,
      [1.8, 4.15, 0.8],
      [6.4, 4.15, 0.8],
      [6.4, 4.15, 8.8],
      [1.8, 4.15, 8.8],
      [46, 52, 64],
      3,
      4,
      { doubleSided: true }
    );
    pushSubdividedQuad(
      faces,
      [-6.4, 4.15, 0.8],
      [-1.9, 4.15, 0.8],
      [-1.9, 4.15, 8.8],
      [-6.4, 4.15, 8.8],
      [44, 50, 62],
      3,
      4,
      { doubleSided: true }
    );

    // Silueta urbana lejana vista a través de la brecha del muro trasero
    addBox(faces, 1.8, 3.4, 0.3, 1.3, 2.9, 11.4, [24, 34, 52], null, 1, { emissive: 0.08 });
    addBox(faces, 1.5, 4.1, 0.3, -0.9, 3.2, 11.8, [20, 30, 46], null, 1, { emissive: 0.06 });
    // Ventanas distantes tenues
    addBox(faces, 0.22, 0.14, 0.05, -0.8, 3.9, 11.6, [253, 224, 130], null, 1, { emissive: 0.55, stroke: false });
    addBox(faces, 0.22, 0.14, 0.05, 1.2, 3.4, 11.2, [186, 230, 253], null, 1, { emissive: 0.45, stroke: false });

    // 3. Muro trasero fracturado con gran boquete central iluminado por luz lunar fría
    addBox(faces, 12.8, 1.65, 0.45, 0, 0.82, 8.7, [86, 93, 106], null, 3);
    addBox(faces, 4.3, 2.5, 0.45, 4.25, 2.9, 8.7, [78, 84, 98], null, 2);
    addBox(faces, 4.1, 2.35, 0.45, -4.35, 2.82, 8.7, [76, 82, 96], null, 2);
    // Bloques dentados en el borde de la rotura del muro trasero
    addBox(faces, 0.9, 0.65, 0.46, 1.9, 1.95, 8.7, [82, 88, 102], [0, 0, -0.18], 1);
    addBox(faces, 0.85, 0.55, 0.46, -2.0, 1.88, 8.7, [80, 86, 100], [0, 0, 0.22], 1);

    // 4. Paredes laterales envolventes (para que mirar a 0° o 180° sea inmersivo)
    addBox(faces, 0.45, 4.15, 8.4, 6.15, 2.08, 4.7, [74, 81, 94], null, 3);
    addBox(faces, 0.45, 4.15, 8.4, -6.15, 2.08, 4.7, [72, 78, 90], null, 3);
    // Marcos de ventanas laterales rotas con entrada de luz azulada
    addBox(faces, 0.14, 1.45, 1.6, 5.92, 2.35, 3.4, [36, 54, 82], null, 1, { emissive: 0.22 });
    addBox(faces, 0.16, 1.45, 0.08, 5.88, 2.35, 3.4, [30, 38, 48], null, 1);
    addBox(faces, 0.16, 0.08, 1.6, 5.88, 2.35, 3.4, [30, 38, 48], null, 1);

    // 5. Pilares estructurales con franja industrial amarilla/negra + armadura de hierro doblada
    addBox(faces, 0.68, 4.15, 0.68, 3.85, 2.08, 5.5, [108, 116, 130], null, 2);
    addBox(faces, 0.71, 0.28, 0.71, 3.85, 0.55, 5.5, [217, 158, 26], null, 1);
    // Pilar derecho fracturado a media altura con varillas de acero corrugado
    addBox(faces, 0.68, 2.25, 0.68, -3.5, 1.12, 5.2, [104, 112, 124], [0, 0.08, 0.07], 2);
    addBox(faces, 0.71, 0.26, 0.71, -3.52, 0.5, 5.2, [202, 142, 22], [0, 0.08, 0.07], 1);
    addCylinderY(faces, 0.035, 0.95, -3.35, 2.6, 5.2, 6, [166, 92, 58], [0.15, 0, -0.22], { spec: 0.3 });
    addCylinderY(faces, 0.035, 0.85, -3.62, 2.52, 5.12, 6, [156, 84, 52], [-0.12, 0, 0.28], { spec: 0.3 });
    addCylinderY(faces, 0.032, 0.75, -3.48, 2.48, 5.34, 6, [160, 88, 56], [0.24, 0, 0.12], { spec: 0.3 });

    // 6. Vigas de acero perfil "I" colapsadas cruzando el espacio superior
    addIBeam(faces, 0.44, 0.42, 6.3, 2.05, 2.38, 5.25, [138, 86, 62], [0.22, -0.35, -0.44], 3);
    addIBeam(faces, 0.46, 0.38, 5.9, -1.95, 2.68, 5.75, [96, 108, 124], [-0.18, 0.28, 0.36], 3);

    // 7. Losa de entrepiso colapsada en el sector derecho alto (donde está el objetivo 102)
    addBox(faces, 3.5, 0.28, 2.9, -3.3, 2.05, 5.2, [102, 110, 124], [0.1, 0.18, -0.14], 2);
    // Baranda metálica doblada sobre la losa alta
    addBox(faces, 2.2, 0.06, 0.06, -2.85, 2.48, 3.95, [148, 163, 184], [0.06, 0.18, -0.12], 1);

    // 8. Tablero eléctrico averiado en columna izquierda con baliza ámbar activa
    addBox(faces, 0.48, 0.68, 0.2, 3.48, 1.55, 5.14, [52, 62, 78], null, 1);
    addBox(faces, 0.14, 0.14, 0.14, 3.48, 1.96, 5.14, [245, 158, 11], null, 1, { emissive: 0.85 });

    // 9. Mobiliario volcado y bloques de mampostería / escombros detallados
    // Archivero metálico caído a la derecha cercana
    addBox(faces, 0.72, 1.15, 0.58, -2.75, 0.42, 2.75, [76, 92, 110], [0.15, -0.42, 1.28], 1);
    // Bloques principales de hormigón
    addBox(faces, 1.55, 0.78, 1.15, 2.15, 0.39, 3.65, [96, 102, 114], [0, 0.28, 0.06], 2);
    addBox(faces, 1.2, 0.55, 0.95, 1.1, 0.28, 4.1, [86, 92, 104], [0.06, -0.22, -0.1], 1);
    addBox(faces, 1.45, 0.62, 1.1, -1.6, 0.31, 3.55, [90, 96, 108], [0, -0.35, 0.08], 2);
    addBox(faces, 0.98, 0.46, 0.88, -0.35, 0.23, 6.15, [80, 86, 98], [0, 0.4, 0], 1);
    // Escombros menores en primer plano para dar escala cercana en VR
    addBox(faces, 0.45, 0.24, 0.38, 0.85, 0.12, 2.35, [104, 110, 122], [0.1, 0.5, -0.08], 1);
    addBox(faces, 0.38, 0.2, 0.34, -0.72, 0.1, 2.15, [94, 100, 112], [-0.08, -0.4, 0.12], 1);
    addBox(faces, 0.52, 0.26, 0.42, 3.1, 0.13, 2.6, [88, 94, 106], [0, 0.2, 0.1], 1);
    // Ladrillos sueltos rojizos
    addBox(faces, 0.26, 0.12, 0.14, 0.35, 0.06, 2.55, [154, 76, 58], [0, 0.6, 0], 1);
    addBox(faces, 0.26, 0.12, 0.14, -1.15, 0.06, 2.65, [146, 70, 54], [0, -0.3, 0], 1);

    // 10. Cartel luminoso de SALIDA / EXIT caído con marco metálico
    addBox(faces, 0.94, 0.42, 0.08, -1.55, 0.79, 3.04, [30, 41, 59], [-0.25, -0.35, 0.16], 1);
    addBox(
      faces,
      0.82,
      0.3,
      0.09,
      -1.55,
      0.79,
      3.03,
      [34, 197, 94],
      [-0.25, -0.35, 0.16],
      1,
      { emissive: 0.62 }
    );

    return faces;
  }

  /* ========= Escenario 2: Túnel / Galería Subterránea Confinada ========= */
  function buildTunnelStatic() {
    const faces = [];

    // 1. Plataforma / balasto del suelo del túnel con subdivisión longitudinal
    pushSubdividedQuad(
      faces,
      [-4.1, 0, 0.6],
      [-4.1, 0, 10.7],
      [4.1, 0, 10.7],
      [4.1, 0, 0.6],
      [50, 60, 72],
      6,
      8,
      { doubleSided: true, checker: 4 }
    );

    // 2. Bóveda octogonal (paredes verticales + chaflanes inclinados + clave de techo)
    // Pared izquierda (+X = 3.95, y = 0..2.55, normal -X)
    pushSubdividedQuad(
      faces,
      [3.95, 0, 0.6],
      [3.95, 0, 10.7],
      [3.95, 2.55, 10.7],
      [3.95, 2.55, 0.6],
      [56, 68, 82],
      2,
      7,
      { doubleSided: true, checker: 3 }
    );
    // Chaflán superior izquierdo (de [3.95, 2.55] a [2.55, 3.72])
    pushSubdividedQuad(
      faces,
      [3.95, 2.55, 0.6],
      [3.95, 2.55, 10.7],
      [2.55, 3.72, 10.7],
      [2.55, 3.72, 0.6],
      [48, 60, 74],
      2,
      7,
      { doubleSided: true }
    );
    // Pared derecha (-X = -3.95, y = 0..2.55, normal +X)
    pushSubdividedQuad(
      faces,
      [-3.95, 0, 0.6],
      [-3.95, 2.55, 0.6],
      [-3.95, 2.55, 10.7],
      [-3.95, 0, 10.7],
      [54, 66, 80],
      2,
      7,
      { doubleSided: true, checker: 3 }
    );
    // Chaflán superior derecho (de [-3.95, 2.55] a [-2.55, 3.72])
    pushSubdividedQuad(
      faces,
      [-3.95, 2.55, 0.6],
      [-2.55, 3.72, 0.6],
      [-2.55, 3.72, 10.7],
      [-3.95, 2.55, 10.7],
      [46, 58, 72],
      2,
      7,
      { doubleSided: true }
    );
    // Techo central de la bóveda (y = 3.72, normal -Y)
    pushSubdividedQuad(
      faces,
      [-2.55, 3.72, 0.6],
      [2.55, 3.72, 0.6],
      [2.55, 3.72, 10.7],
      [-2.55, 3.72, 10.7],
      [40, 50, 64],
      3,
      7,
      { doubleSided: true }
    );

    // 3. Durmientes transversales + rieles de acero brillante (perspectiva brutal en VR)
    for (let z = 1.25; z <= 8.65; z += 0.74) {
      addBox(faces, 2.75, 0.07, 0.22, 0, 0.035, z, [78, 58, 42], null, 1);
    }
    addBox(faces, 0.12, 0.11, 8.2, 1.02, 0.11, 4.9, [156, 172, 192], null, 3, { spec: 0.45 });
    addBox(faces, 0.12, 0.11, 8.2, -1.02, 0.11, 4.9, [156, 172, 192], null, 3, { spec: 0.45 });

    // 4. 5 marcos pesados de entibación octogonal en acero + luminarias industriales enjauladas
    const archZs = [2.0, 3.8, 5.6, 7.4, 9.2];
    for (let i = 0; i < archZs.length; i++) {
      const z = archZs[i];
      const steelRgb = i % 2 === 0 ? [92, 108, 128] : [80, 96, 114];
      // Columnas verticales
      addBox(faces, 0.32, 2.55, 0.32, 3.72, 1.28, z, steelRgb, null, 1, { spec: 0.2 });
      addBox(faces, 0.32, 2.55, 0.32, -3.72, 1.28, z, steelRgb, null, 1, { spec: 0.2 });
      // Cartelas inclinadas siguiendo el chaflán octogonal
      addBox(faces, 0.28, 1.78, 0.3, 3.12, 3.08, z, steelRgb, [0, 0, 0.78], 1);
      addBox(faces, 0.28, 1.78, 0.3, -3.12, 3.08, z, steelRgb, [0, 0, -0.78], 1);
      // Viga clave superior
      addBox(faces, 5.1, 0.28, 0.32, 0, 3.56, z, steelRgb, null, 2);

      // Luminarias guía industriales en paredes izquierda y derecha
      if (i < 4) {
        // Luminaria cian izquierda
        addBox(faces, 0.16, 0.34, 0.22, 3.52, 2.15, z, [30, 41, 59], null, 1);
        addBox(faces, 0.12, 0.24, 0.16, 3.46, 2.15, z, [56, 189, 248], null, 1, {
          emissive: 0.88,
        });
        // Baliza ámbar baja derecha en arcos alternados
        if (i % 2 === 0) {
          addBox(faces, 0.12, 0.18, 0.16, -3.52, 1.05, z, [251, 191, 36], null, 1, {
            emissive: 0.72,
          });
        }
      }
    }

    // 5. Ducto cilíndrico de ventilación con anillos de acople (arriba derecha)
    addCylinderZ(faces, 0.38, 8.5, -2.42, 2.88, 5.15, 10, [118, 134, 152], 3, { spec: 0.3 });
    for (const rz of [2.5, 4.7, 6.9]) {
      addCylinderZ(faces, 0.42, 0.14, -2.42, 2.88, rz, 10, [74, 88, 104], 1);
    }

    // 6. Tuberías industriales de bombeo y bandeja portacables amarilla (izquierda)
    addCylinderZ(faces, 0.15, 8.5, 3.35, 1.18, 5.15, 8, [214, 118, 44], 3, { spec: 0.25 });
    addCylinderZ(faces, 0.08, 8.5, 3.38, 1.52, 5.15, 6, [234, 179, 8], 2);

    // 7. Vagoneta / caja minera y barrera de peligro junto al derrumbe
    addBox(faces, 0.95, 0.62, 0.76, 2.38, 0.31, 3.95, [202, 138, 28], [0, 0.28, 0], 1);
    addBox(faces, 0.99, 0.1, 0.8, 2.38, 0.62, 3.95, [71, 85, 105], [0, 0.28, 0], 1);
    // Caballete de advertencia caído frente a las rocas
    addBox(faces, 1.35, 0.22, 0.08, -1.25, 0.42, 6.45, [234, 179, 8], [0.12, 0.24, -0.08], 1, {
      emissive: 0.18,
    });

    // 8. Derrumbe rocoso masivo bloqueando el fondo de la galería + baliza roja de emergencia
    addBox(faces, 3.3, 1.55, 1.85, 0.2, 0.78, 9.4, [78, 84, 96], [0.1, 0.2, -0.06], 2);
    addBox(faces, 2.5, 1.28, 1.55, -1.7, 0.64, 9.05, [68, 74, 86], [-0.08, -0.3, 0.14], 2);
    addBox(faces, 2.35, 1.4, 1.5, 1.95, 0.7, 8.95, [72, 78, 90], [0.12, 0.35, -0.12], 2);
    addBox(faces, 1.75, 0.92, 1.25, 0.12, 1.58, 9.52, [88, 94, 106], [0.22, -0.15, 0.08], 1);
    addBox(faces, 1.1, 0.68, 0.95, -0.75, 1.35, 8.75, [76, 82, 94], [-0.18, 0.25, 0.2], 1);
    // Rocas sueltas adelantadas sobre las vías
    addBox(faces, 0.58, 0.38, 0.52, 0.55, 0.19, 7.55, [84, 90, 102], [0.2, 0.5, 0.1], 1);
    addBox(faces, 0.46, 0.3, 0.44, -0.62, 0.15, 7.25, [74, 80, 92], [-0.1, -0.4, 0.2], 1);
    // Estrobo rojo de peligro sobre roca izquierda del derrumbe
    addBox(faces, 0.16, 0.18, 0.16, -1.25, 1.35, 8.35, [239, 68, 68], null, 1, {
      emissive: 0.85,
    });

    return faces;
  }

  const SCENARIOS = [
    {
      id: 1,
      name: "Edificio Colapsado",
      shortName: "Edificio",
      skyTop: [13, 22, 38],
      skyHorizon: [26, 36, 54],
      skyBottom: [18, 22, 30],
      fogRgb: [24, 33, 48],
      fogDist: 16.5,
      ambientSky: [64, 86, 122],
      ambientGround: [42, 38, 36],
      sunDir: vecNorm([0.28, 0.88, -0.38]),
      sunRgb: [148, 178, 225],
      pointLights: [
        // Luz lunar fría entrando por la brecha superior central
        { pos: [0.0, 4.2, 5.4], rgb: [125, 175, 245], radius: 6.2, intensity: 0.55 },
        // Tablero eléctrico con chisporroteo / baliza ámbar en pilar izquierdo
        { pos: [3.3, 1.95, 5.0], rgb: [251, 168, 36], radius: 4.2, intensity: 0.62, flicker: true },
        // Resplandor verde del cartel EXIT caído
        { pos: [-1.55, 0.8, 2.9], rgb: [52, 211, 120], radius: 2.8, intensity: 0.42 },
      ],
      dustRgb: [215, 224, 238],
      dustBounds: { xMin: -4.8, xMax: 4.8, yMin: 0.2, yMax: 3.6, zMin: 1.4, zMax: 8.0 },
      buildStatic: buildCollapsedBuildingStatic,
      targets: [
        {
          id: 101,
          label: "Víctima bajo viga (Izq)",
          pos: [2.25, 1.12, 4.75],
          requiresFlash: false,
          phase: 0.2,
        },
        {
          id: 102,
          label: "Losa alta (Der)",
          pos: [-3.05, 2.55, 4.95],
          requiresFlash: false,
          phase: 1.9,
        },
        {
          id: 103,
          label: "Hueco oscuro (Frente)",
          pos: [-0.25, 0.62, 5.2],
          requiresFlash: true,
          phase: 3.4,
        },
      ],
    },
    {
      id: 2,
      name: "Túnel / Galería",
      shortName: "Túnel",
      skyTop: [6, 14, 22],
      skyHorizon: [13, 27, 40],
      skyBottom: [9, 17, 25],
      fogRgb: [12, 25, 37],
      fogDist: 14.8,
      ambientSky: [40, 68, 88],
      ambientGround: [34, 38, 44],
      sunDir: vecNorm([-0.15, 0.75, -0.64]),
      sunRgb: [110, 155, 190],
      pointLights: [
        // Luminarias guía cian a lo largo de la galería izquierda
        { pos: [3.2, 2.15, 2.0], rgb: [56, 189, 248], radius: 4.0, intensity: 0.58 },
        { pos: [3.2, 2.15, 5.6], rgb: [56, 189, 248], radius: 4.2, intensity: 0.58 },
        // Baliza ámbar derecha cercana
        { pos: [-3.2, 1.1, 3.8], rgb: [251, 191, 36], radius: 3.4, intensity: 0.45 },
        // Estrobo rojo de emergencia en el derrumbe del fondo
        { pos: [-1.1, 1.5, 8.2], rgb: [248, 82, 82], radius: 4.2, intensity: 0.65, pulse: true },
      ],
      dustRgb: [186, 222, 242],
      dustBounds: { xMin: -3.4, xMax: 3.4, yMin: 0.2, yMax: 3.3, zMin: 1.3, zMax: 8.8 },
      buildStatic: buildTunnelStatic,
      targets: [
        {
          id: 201,
          label: "Derrumbe fondo túnel",
          pos: [0.25, 1.95, 8.6],
          requiresFlash: false,
          phase: 0.6,
        },
        {
          id: 202,
          label: "Galería lateral (Izq)",
          pos: [2.55, 0.92, 3.15],
          requiresFlash: false,
          phase: 2.3,
        },
        {
          id: 203,
          label: "Conducto alto (Der)",
          pos: [-2.35, 2.28, 3.45],
          requiresFlash: true,
          phase: 4.1,
        },
      ],
    },
  ];

  /* ========= Clipping de plano cercano (Sutherland-Hodgman, zCam >= NEAR_Z) ========= */
  function clipPolygonNearZ(camPts) {
    const out = [];
    const len = camPts.length;
    if (len < 3) return out;
    for (let i = 0; i < len; i++) {
      const a = camPts[i];
      const b = camPts[(i + 1) % len];
      const aIn = a[2] >= NEAR_Z;
      const bIn = b[2] >= NEAR_Z;
      if (aIn && bIn) {
        out.push(b);
      } else if (aIn && !bIn) {
        const t = (NEAR_Z - a[2]) / (b[2] - a[2]);
        out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, NEAR_Z]);
      } else if (!aIn && bIn) {
        const t = (NEAR_Z - a[2]) / (b[2] - a[2]);
        out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, NEAR_Z]);
        out.push(b);
      }
    }
    return out;
  }

  /* ========= Motor de Escenarios 3D Interactivos ========= */
  class DemoWorld3D {
    constructor(options = {}) {
      this.onTargetFound = typeof options.onTargetFound === "function" ? options.onTargetFound : null;
      this.scenarioId = 1;
      this.staticCache = new Map();
      this.dustCache = new Map();
      this.targetStates = new Map();
      this.foundAlerts = new Map();
      this.lastUpdateMs = 0;
      this.activeFocus = null;
      this.liveBoxes = [];

      for (const sc of SCENARIOS) {
        this.staticCache.set(sc.id, sc.buildStatic());
        this.dustCache.set(sc.id, createDustMotes(36, sc.dustBounds));
        this._resetScenarioState(sc.id);
      }
    }

    _resetScenarioState(scenarioId) {
      const sc = SCENARIOS.find((s) => s.id === scenarioId) || SCENARIOS[0];
      const list = sc.targets.map((t) => {
        const pt = worldPosToPanTilt(t.pos);
        return {
          ...t,
          pan: pt.pan,
          tilt: pt.tilt,
          progress: 0,
          found: false,
          needsFlashNow: false,
          distMeters: vecLen([t.pos[0], t.pos[1] - EYE_Y, t.pos[2]]),
        };
      });
      this.targetStates.set(sc.id, list);
      this.foundAlerts.set(sc.id, []);
    }

    getScenario(id = this.scenarioId) {
      return SCENARIOS.find((s) => s.id === id) || SCENARIOS[0];
    }

    setScenario(id) {
      const sc = SCENARIOS.find((s) => s.id === Number(id));
      if (!sc) return false;
      this.scenarioId = sc.id;
      this.activeFocus = null;
      this.liveBoxes = [];
      return true;
    }

    toggleScenario() {
      const next = this.scenarioId === 1 ? 2 : 1;
      this.setScenario(next);
      return this.getScenario();
    }

    resetCurrentTargets() {
      this._resetScenarioState(this.scenarioId);
      this.activeFocus = null;
      this.liveBoxes = [];
    }

    getFoundAlerts() {
      return this.foundAlerts.get(this.scenarioId) || [];
    }

    getProgressSummary() {
      const list = this.targetStates.get(this.scenarioId) || [];
      const found = list.filter((t) => t.found).length;
      return { found, total: list.length };
    }

    getTwinSyncState() {
      const alerts = this.getFoundAlerts();
      const focus = this.activeFocus;
      const streak =
        focus && !focus.found && !focus.needsFlashNow && focus.progress > 0.05
          ? Math.min(4, Math.max(1, Math.ceil(focus.progress * 4)))
          : 0;
      return {
        alerts,
        liveBoxes: this.liveBoxes,
        streak,
      };
    }

    _makeCamera(panDeg, tiltDeg, x, y, w, h, eyeOffsetMeters = 0) {
      const yawRad = degToRad(panDeg - 90);
      const elevRad = degToRad(tiltToElevationDeg(tiltDeg));
      const cosE = Math.cos(elevRad);
      const forward = vecNorm([Math.sin(yawRad) * cosE, Math.sin(elevRad), Math.cos(yawRad) * cosE]);
      const right = vecNorm(vecCross(forward, [0, 1, 0]));
      const up = vecCross(right, forward);
      const pos = vecAdd([0, EYE_Y, 0], vecScale(right, eyeOffsetMeters));
      const focal = w / (2 * Math.tan(degToRad(FOV_H_DEG * 0.5)));
      return {
        pos,
        forward,
        right,
        up,
        yawDeg: panDeg - 90,
        elevDeg: tiltToElevationDeg(tiltDeg),
        cx: x + w * 0.5,
        cy: y + h * 0.5,
        focal,
      };
    }

    _toCamSpace(pt, cam) {
      const rel = vecSub(pt, cam.pos);
      return [vecDot(rel, cam.right), vecDot(rel, cam.up), vecDot(rel, cam.forward)];
    }

    _projectCamPt(cPt, cam) {
      if (cPt[2] < NEAR_Z) return null;
      const s = cam.focal / cPt[2];
      return {
        x: cam.cx + cPt[0] * s,
        y: cam.cy - cPt[1] * s,
        z: cPt[2],
      };
    }

    update(nowMs, panDeg, tiltDeg, lightVal) {
      const dt = this.lastUpdateMs ? clamp((nowMs - this.lastUpdateMs) / 1000, 0, 0.08) : 0.016;
      this.lastUpdateMs = nowMs;

      const sc = this.getScenario();
      const targets = this.targetStates.get(sc.id) || [];
      const cam = this._makeCamera(panDeg, tiltDeg, 0, 0, 1, 1, 0);

      let bestFocus = null;
      let bestAngle = 999;
      const nextLiveBoxes = [];

      for (const t of targets) {
        const toT = vecSub(t.pos, cam.pos);
        const dist = vecLen(toT) || 1;
        t.distMeters = dist;
        const dir = vecScale(toT, 1 / dist);
        const dot = clamp(vecDot(dir, cam.forward), -1, 1);
        const angleDeg = (Math.acos(dot) * 180) / Math.PI;
        const inReticle = angleDeg <= LOCK_RADIUS_DEG;
        const darkBlocked = t.requiresFlash && lightVal < FLASH_THRESHOLD;
        t.needsFlashNow = inReticle && darkBlocked && !t.found;

        if (inReticle && angleDeg < bestAngle) {
          bestAngle = angleDeg;
          bestFocus = t;
        }

        if (!t.found) {
          if (inReticle && !darkBlocked) {
            t.progress = clamp(t.progress + dt / LOCK_DURATION_SEC, 0, 1);
            if (t.progress >= 1) {
              t.found = true;
              const alerts = this.foundAlerts.get(sc.id);
              const now = new Date();
              const pad = (n) => String(n).padStart(2, "0");
              const ts = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
              const alertObj = {
                id: t.id,
                ts,
                dateTime: ts,
                pan: t.pan,
                tilt: t.tilt,
                confidence: 0.99,
                fingers: 5,
                source: `demo3d-e${sc.id}`,
                label: t.label,
                box: { x: 0.42, y: 0.42, w: 0.16, h: 0.16 },
              };
              alerts.push(alertObj);
              if (this.onTargetFound) {
                this.onTargetFound(alertObj, sc, this.getProgressSummary());
              }
            }
          } else {
            t.progress = Math.max(0, t.progress - dt * 0.7);
          }
        }

        // Proyectar bounding box normalizada si está dentro del FOV para el rayo del Gemelo 3D
        const cPt = this._toCamSpace(t.pos, cam);
        if (cPt[2] > 0.5 && (inReticle || t.progress > 0.05) && !t.found) {
          const halfW = Math.tan(degToRad(FOV_H_DEG * 0.5)) * cPt[2];
          const halfH = Math.tan(degToRad(FOV_V_DEG * 0.5)) * cPt[2];
          const nx = clamp(0.5 + cPt[0] / (2 * halfW), 0.05, 0.95);
          const ny = clamp(0.5 - cPt[1] / (2 * halfH), 0.05, 0.95);
          nextLiveBoxes.push({
            x: nx - 0.08,
            y: ny - 0.08,
            w: 0.16,
            h: 0.16,
            raised: !darkBlocked,
            confidence: 0.95,
          });
        }
      }

      this.activeFocus = bestFocus;
      this.liveBoxes = nextLiveBoxes;
    }

    _shadeFaceColor(face, sc, ccx, ccy, depth, lightRatio, activeLights) {
      const n = face.normal;
      // 1. Iluminación hemisférica cielo / rebote de suelo
      const hemi = (n[1] + 1) * 0.5;
      let lr = (sc.ambientGround[0] * (1 - hemi) + sc.ambientSky[0] * hemi) / 255;
      let lg = (sc.ambientGround[1] * (1 - hemi) + sc.ambientSky[1] * hemi) / 255;
      let lb = (sc.ambientGround[2] * (1 - hemi) + sc.ambientSky[2] * hemi) / 255;

      // 2. Luz direccional principal
      const sunDiff = Math.max(0, vecDot(n, sc.sunDir));
      if (sunDiff > 0) {
        lr += (sc.sunRgb[0] / 255) * sunDiff * 0.48;
        lg += (sc.sunRgb[1] / 255) * sunDiff * 0.48;
        lb += (sc.sunRgb[2] / 255) * sunDiff * 0.48;
      }

      // 3. Luces puntuales dinámicas del escenario (balizas, luminarias, brecha lunar)
      const fc = face.center;
      for (let i = 0; i < activeLights.length; i++) {
        const pl = activeLights[i];
        const dx = pl.pos[0] - fc[0];
        const dy = pl.pos[1] - fc[1];
        const dz = pl.pos[2] - fc[2];
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 > pl.r2) continue;
        const d = Math.sqrt(d2) || 0.01;
        const ndotl = face.doubleSided ? 0.65 : Math.max(0, (n[0] * dx + n[1] * dy + n[2] * dz) / d);
        if (ndotl <= 0) continue;
        const att = (1 - d / pl.radius);
        const k = pl.power * att * att * ndotl;
        lr += pl.nr * k;
        lg += pl.ng * k;
        lb += pl.nb * k;
      }

      // 4. Emisividad propia del material
      if (face.emissive > 0) {
        lr += face.emissive;
        lg += face.emissive;
        lb += face.emissive;
      }

      // 5. Cono dinámico cálido del Flash LED (con brillo especular en metales)
      if (lightRatio > 0.02) {
        const distSq = ccx * ccx + ccy * ccy + depth * depth;
        const dist = Math.sqrt(distSq) || 1;
        const spotCos = clamp(depth / dist, 0, 1);
        const spotBeam = Math.pow(spotCos, 4.2);
        const atten = 11.2 / (1.0 + distSq * 0.19);
        const flashK = lightRatio * spotBeam * atten * (0.54 + face.spec * 0.55);
        lr += flashK * 1.06;
        lg += flashK * 0.99;
        lb += flashK * 0.84;
      }

      let r = face.rgb[0] * lr;
      let g = face.rgb[1] * lg;
      let b = face.rgb[2] * lb;

      // 6. Niebla atmosférica real (mezcla hacia el color de bruma del escenario con la distancia)
      const fogT = clamp((depth - 1.4) / sc.fogDist, 0, 0.78);
      if (fogT > 0) {
        r = r * (1 - fogT) + sc.fogRgb[0] * fogT;
        g = g * (1 - fogT) + sc.fogRgb[1] * fogT;
        b = b * (1 - fogT) + sc.fogRgb[2] * fogT;
      }

      return [
        clamp(Math.round(r), 0, 255),
        clamp(Math.round(g), 0, 255),
        clamp(Math.round(b), 0, 255),
      ];
    }

    renderEye(ctx, x, y, w, h, panDeg, tiltDeg, lightVal, nowMs, eyeOffsetMeters = 0) {
      const sc = this.getScenario();
      const targets = this.targetStates.get(sc.id) || [];
      const staticFaces = this.staticCache.get(sc.id) || [];
      const dustMotes = this.dustCache.get(sc.id) || [];
      const lightRatio = clamp(lightVal / 255, 0, 1);
      const nowSec = nowMs / 1000;

      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y, w, h);
      ctx.clip();

      const cam = this._makeCamera(panDeg, tiltDeg, x, y, w, h, eyeOffsetMeters);

      // Fondo atmosférico de 3 bandas que acompaña la inclinación vertical (horizonte vivo)
      const horizonY = clamp(cam.cy + Math.tan(degToRad(cam.elevDeg)) * cam.focal * 0.55, y + 20, y + h - 20);
      const boost = lightRatio * 18;
      const grad = ctx.createLinearGradient(x, y, x, y + h);
      const hStop = clamp((horizonY - y) / Math.max(1, h), 0.15, 0.85);
      grad.addColorStop(
        0,
        `rgb(${Math.round(sc.skyTop[0] + boost * 0.4)}, ${Math.round(sc.skyTop[1] + boost * 0.5)}, ${Math.round(sc.skyTop[2] + boost * 0.6)})`
      );
      grad.addColorStop(
        hStop,
        `rgb(${Math.round(sc.skyHorizon[0] + boost * 0.7)}, ${Math.round(sc.skyHorizon[1] + boost * 0.75)}, ${Math.round(sc.skyHorizon[2] + boost * 0.8)})`
      );
      grad.addColorStop(
        1,
        `rgb(${Math.round(sc.skyBottom[0] + boost * 0.6)}, ${Math.round(sc.skyBottom[1] + boost * 0.6)}, ${Math.round(sc.skyBottom[2] + boost * 0.6)})`
      );
      ctx.fillStyle = grad;
      ctx.fillRect(x, y, w, h);

      // Precalcular estado temporal de luces puntuales (flicker eléctrico / pulso estrobo)
      const activeLights = sc.pointLights.map((pl) => {
        let mod = 1;
        if (pl.flicker) {
          mod = 0.72 + 0.28 * Math.sin(nowSec * 13.5) * Math.cos(nowSec * 23.0);
        } else if (pl.pulse) {
          mod = 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(nowSec * 5.5));
        }
        return {
          pos: pl.pos,
          radius: pl.radius,
          r2: pl.radius * pl.radius,
          power: pl.intensity * mod,
          nr: pl.rgb[0] / 255,
          ng: pl.rgb[1] / 255,
          nb: pl.rgb[2] / 255,
        };
      });

      // Añadir luz puntual dinámica por cada baliza de rescate 3D
      for (const t of targets) {
        const lRgb = t.found ? [34, 197, 94] : [249, 115, 22];
        const lPow = t.found ? 0.55 : 0.32 + 0.14 * Math.sin(nowSec * 6 + t.phase);
        activeLights.push({
          pos: [t.pos[0], t.pos[1] + 0.15, t.pos[2]],
          radius: 2.6,
          r2: 6.76,
          power: lPow,
          nr: lRgb[0] / 255,
          ng: lRgb[1] / 255,
          nb: lRgb[2] / 255,
        });
      }

      // Caras dinámicas (objetivos 3D animados)
      const dynFaces = [];
      for (const t of targets) {
        addRescueHand3D(dynFaces, t, nowSec);
      }

      const projected = [];
      const processFaces = (list) => {
        for (let i = 0; i < list.length; i++) {
          const face = list[i];

          if (!face.doubleSided) {
            const toCam = vecSub(cam.pos, face.center);
            if (vecDot(face.normal, toCam) <= 0) continue;
          }

          const camPts = [];
          let anyInFront = false;
          for (let k = 0; k < face.pts.length; k++) {
            const cp = this._toCamSpace(face.pts[k], cam);
            if (cp[2] >= NEAR_Z) anyInFront = true;
            camPts.push(cp);
          }
          if (!anyInFront) continue;

          const clipped = clipPolygonNearZ(camPts);
          if (clipped.length < 3) continue;

          const pts2d = [];
          let zSum = 0;
          let cxCam = 0;
          let cyCam = 0;
          for (let k = 0; k < clipped.length; k++) {
            const cp = clipped[k];
            const p = this._projectCamPt(cp, cam);
            if (!p) continue;
            pts2d.push(p);
            zSum += cp[2];
            cxCam += cp[0];
            cyCam += cp[1];
          }
          if (pts2d.length < 3) continue;

          const invN = 1 / pts2d.length;
          const depth = zSum * invN;
          const ccx = cxCam * invN;
          const ccy = cyCam * invN;

          const litRgb = this._shadeFaceColor(face, sc, ccx, ccy, depth, lightRatio, activeLights);

          projected.push({
            pts: pts2d,
            depth,
            litRgb,
            alpha: face.alpha,
            stroke: face.stroke,
          });
        }
      };

      processFaces(staticFaces);
      processFaces(dynFaces);

      projected.sort((a, b) => b.depth - a.depth);

      for (let i = 0; i < projected.length; i++) {
        const poly = projected[i];
        const [r, g, b] = poly.litRgb;

        ctx.beginPath();
        ctx.moveTo(poly.pts[0].x, poly.pts[0].y);
        for (let k = 1; k < poly.pts.length; k++) {
          ctx.lineTo(poly.pts[k].x, poly.pts[k].y);
        }
        ctx.closePath();

        ctx.fillStyle = poly.alpha < 1 ? `rgba(${r},${g},${b},${poly.alpha})` : `rgb(${r},${g},${b})`;
        ctx.fill();
        if (poly.stroke) {
          ctx.strokeStyle = `rgba(${Math.max(0, r - 26)},${Math.max(0, g - 26)},${Math.max(0, b - 24)},0.42)`;
          ctx.lineWidth = 0.75;
          ctx.stroke();
        }
      }

      // Partículas 3D de polvo flotante (con paralaje real e iluminación intensa bajo el Flash LED)
      this._drawDust3D(ctx, cam, sc, dustMotes, x, y, w, h, nowSec, lightRatio);

      // Haz volumétrico del Flash LED + viñeta óptica de cámara de exploración
      this._drawOpticalAtmosphere(ctx, x, y, w, h, lightRatio);

      // Marcadores AR tácticos sobre objetivos 3D visibles en pantalla
      this._drawTargetOverlays(ctx, cam, targets, x, y, w, h, nowSec);

      // Retícula óptica central + brújula angular + HUD inferior
      this._drawHud(ctx, sc, cam, x, y, w, h, lightRatio);

      ctx.restore();
    }

    _drawDust3D(ctx, cam, sc, dustMotes, x, y, w, h, nowSec, lightRatio) {
      const b = sc.dustBounds;
      const spanY = b.yMax - b.yMin;
      const [dr, dg, db] = sc.dustRgb;

      for (let i = 0; i < dustMotes.length; i++) {
        const m = dustMotes[i];
        const py = b.yMin + (((m.y - b.yMin + nowSec * m.speedY) % spanY) + spanY) % spanY;
        const px = m.x + Math.sin(nowSec * 0.7 + m.phase) * m.drift;
        const pz = m.z + Math.cos(nowSec * 0.55 + m.phase) * (m.drift * 0.6);

        const cPt = this._toCamSpace([px, py, pz], cam);
        if (cPt[2] < 0.6 || cPt[2] > 9.5) continue;
        const p = this._projectCamPt(cPt, cam);
        if (!p || p.x < x || p.x > x + w || p.y < y || p.y > y + h) continue;

        const dist = Math.hypot(cPt[0], cPt[1], cPt[2]) || 1;
        const spot = Math.pow(clamp(cPt[2] / dist, 0, 1), 5);
        const alpha = clamp(0.14 + lightRatio * spot * 0.62, 0.08, 0.78) * clamp(1 - cPt[2] / 10, 0.2, 1);
        const radPx = clamp((m.size * cam.focal) / cPt[2], 0.9, 3.4);

        ctx.fillStyle =
          lightRatio > 0.1
            ? `rgba(255, 246, 214, ${alpha.toFixed(3)})`
            : `rgba(${dr}, ${dg}, ${db}, ${alpha.toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(p.x, p.y, radPx, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    _drawOpticalAtmosphere(ctx, x, y, w, h, lightRatio) {
      const cx = x + w * 0.5;
      const cy = y + h * 0.5;
      const maxR = Math.hypot(w, h) * 0.55;

      // Haz cálido del Flash LED en el centro óptico
      if (lightRatio > 0.04) {
        const beamR = Math.min(w, h) * 0.58;
        const beam = ctx.createRadialGradient(cx, cy, beamR * 0.04, cx, cy, beamR);
        beam.addColorStop(0, `rgba(255, 250, 220, ${(0.16 * lightRatio).toFixed(3)})`);
        beam.addColorStop(0.48, `rgba(253, 224, 110, ${(0.07 * lightRatio).toFixed(3)})`);
        beam.addColorStop(1, "rgba(253, 224, 71, 0)");
        ctx.fillStyle = beam;
        ctx.fillRect(x, y, w, h);
      }

      // Viñeta periférica sutil estilo lente de robot de inspección
      const vig = ctx.createRadialGradient(cx, cy, maxR * 0.52, cx, cy, maxR);
      vig.addColorStop(0, "rgba(0, 0, 0, 0)");
      vig.addColorStop(1, "rgba(3, 6, 12, 0.44)");
      ctx.fillStyle = vig;
      ctx.fillRect(x, y, w, h);
    }

    _drawCornerBox(ctx, cx, cy, halfSize, color, lineWidth = 2) {
      const x0 = cx - halfSize;
      const y0 = cy - halfSize;
      const x1 = cx + halfSize;
      const y1 = cy + halfSize;
      const arm = Math.max(6, halfSize * 0.42);

      ctx.strokeStyle = color;
      ctx.lineWidth = lineWidth;
      ctx.beginPath();
      // Arriba-Izq
      ctx.moveTo(x0, y0 + arm);
      ctx.lineTo(x0, y0);
      ctx.lineTo(x0 + arm, y0);
      // Arriba-Der
      ctx.moveTo(x1 - arm, y0);
      ctx.lineTo(x1, y0);
      ctx.lineTo(x1, y0 + arm);
      // Abajo-Der
      ctx.moveTo(x1, y1 - arm);
      ctx.lineTo(x1, y1);
      ctx.lineTo(x1 - arm, y1);
      // Abajo-Izq
      ctx.moveTo(x0 + arm, y1);
      ctx.lineTo(x0, y1);
      ctx.lineTo(x0, y1 - arm);
      ctx.stroke();
    }

    _drawTargetOverlays(ctx, cam, targets, x, y, w, h, nowSec) {
      const compact = w < 380;
      for (const t of targets) {
        const cPt = this._toCamSpace([t.pos[0], t.pos[1] + 0.28, t.pos[2]], cam);
        if (cPt[2] < 0.45) continue;
        const p = this._projectCamPt(cPt, cam);
        if (!p || p.x < x + 14 || p.x > x + w - 14 || p.y < y + 14 || p.y > y + h - 14) continue;

        const baseR = clamp(155 / cPt[2], 15, 34);
        const distTxt = `${cPt[2].toFixed(1)}m`;

        if (t.found) {
          this._drawCornerBox(ctx, p.x, p.y, baseR, "#22c55e", 2.2);
          ctx.fillStyle = "rgba(22, 163, 74, 0.14)";
          ctx.fillRect(p.x - baseR, p.y - baseR, baseR * 2, baseR * 2);

          const tag = compact ? `✓ ${distTxt}` : `✓ ${t.label} · ${distTxt}`;
          ctx.font = compact ? "700 10px ui-monospace, monospace" : "700 11px ui-monospace, monospace";
          const tw = ctx.measureText(tag).width + 10;
          ctx.fillStyle = "rgba(6, 20, 14, 0.82)";
          ctx.fillRect(p.x - tw * 0.5, p.y - baseR - 20, tw, 15);
          ctx.fillStyle = "#86efac";
          ctx.textAlign = "center";
          ctx.fillText(tag, p.x, p.y - baseR - 9);
          ctx.textAlign = "start";
        } else if (t.needsFlashNow) {
          const blink = Math.floor(nowSec * 4.5) % 2 === 0;
          this._drawCornerBox(ctx, p.x, p.y, baseR, blink ? "#f59e0b" : "#fde68a", 2.2);
          const tag = compact ? "⚡ FLASH" : "⚡ BAJA LUZ · ACTIVÁ FLASH (Espacio)";
          ctx.font = compact ? "700 10px ui-monospace, monospace" : "700 11px ui-monospace, monospace";
          const tw = ctx.measureText(tag).width + 12;
          ctx.fillStyle = "rgba(24, 14, 4, 0.86)";
          ctx.fillRect(p.x - tw * 0.5, p.y - baseR - 21, tw, 16);
          ctx.fillStyle = "#fde68a";
          ctx.textAlign = "center";
          ctx.fillText(tag, p.x, p.y - baseR - 9);
          ctx.textAlign = "start";
        } else if (t.progress > 0.02) {
          this._drawCornerBox(ctx, p.x, p.y, baseR + 2, "rgba(103, 232, 249, 0.7)", 1.6);

          ctx.strokeStyle = "rgba(6, 182, 212, 0.28)";
          ctx.lineWidth = 3;
          ctx.beginPath();
          ctx.arc(p.x, p.y, baseR + 6, 0, Math.PI * 2);
          ctx.stroke();

          ctx.strokeStyle = "#22c55e";
          ctx.lineWidth = 3.5;
          ctx.beginPath();
          ctx.arc(
            p.x,
            p.y,
            baseR + 6,
            -Math.PI / 2,
            -Math.PI / 2 + Math.PI * 2 * t.progress
          );
          ctx.stroke();

          const tag = `ANALIZANDO ${Math.round(t.progress * 100)}% · ${distTxt}`;
          ctx.font = "700 11px ui-monospace, monospace";
          const tw = ctx.measureText(tag).width + 10;
          ctx.fillStyle = "rgba(7, 14, 24, 0.84)";
          ctx.fillRect(p.x - tw * 0.5, p.y - baseR - 23, tw, 15);
          ctx.fillStyle = "#67e8f9";
          ctx.textAlign = "center";
          ctx.fillText(tag, p.x, p.y - baseR - 12);
          ctx.textAlign = "start";
        }
      }
    }

    _drawHud(ctx, sc, cam, x, y, w, h, lightRatio) {
      const cx = x + w * 0.5;
      const cy = y + h * 0.5;
      const compact = w < 380;
      const summary = this.getProgressSummary();
      const focus = this.activeFocus;

      // Escuadras tácticas sutiles del encuadre óptico SAR
      const m = compact ? 10 : 16;
      const br = compact ? 10 : 14;
      const topPad = compact ? 36 : 42;
      const botPad = compact ? 32 : 40;
      ctx.strokeStyle = "rgba(148, 163, 184, 0.22)";
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(x + m, y + topPad + br);
      ctx.lineTo(x + m, y + topPad);
      ctx.lineTo(x + m + br, y + topPad);
      ctx.moveTo(x + w - m - br, y + topPad);
      ctx.lineTo(x + w - m, y + topPad);
      ctx.lineTo(x + w - m, y + topPad + br);
      ctx.moveTo(x + m, y + h - botPad - br);
      ctx.lineTo(x + m, y + h - botPad);
      ctx.lineTo(x + m + br, y + h - botPad);
      ctx.moveTo(x + w - m - br, y + h - botPad);
      ctx.lineTo(x + w - m, y + h - botPad);
      ctx.lineTo(x + w - m, y + h - botPad - br);
      ctx.stroke();

      // Retícula central de apuntamiento 3D
      const reticleColor = focus
        ? focus.found
          ? "#22c55e"
          : focus.needsFlashNow
            ? "#f59e0b"
            : "#38bdf8"
        : "rgba(148, 163, 184, 0.52)";

      const r = compact ? 13 : 18;
      ctx.strokeStyle = reticleColor;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.stroke();

      // Punto central + marcas cruzadas
      ctx.fillStyle = reticleColor;
      ctx.beginPath();
      ctx.arc(cx, cy, 1.8, 0, Math.PI * 2);
      ctx.fill();

      ctx.beginPath();
      ctx.moveTo(cx - r - 7, cy);
      ctx.lineTo(cx - r + 4, cy);
      ctx.moveTo(cx + r - 4, cy);
      ctx.lineTo(cx + r + 7, cy);
      ctx.moveTo(cx, cy - r - 7);
      ctx.lineTo(cx, cy - r + 4);
      ctx.moveTo(cx, cy + r - 4);
      ctx.lineTo(cx, cy + r + 7);
      ctx.stroke();

      // Barra inferior de telemetría del escenario 3D
      const barH = compact ? 24 : 30;
      ctx.fillStyle = "rgba(7, 10, 16, 0.82)";
      ctx.fillRect(x, y + h - barH, w, barH);
      ctx.strokeStyle = "rgba(255, 255, 255, 0.13)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, y + h - barH);
      ctx.lineTo(x + w, y + h - barH);
      ctx.stroke();

      ctx.font = compact
        ? "600 10px ui-monospace, SFMono-Regular, Consolas, monospace"
        : "600 12px ui-monospace, SFMono-Regular, Consolas, monospace";
      ctx.textBaseline = "middle";

      const completed = summary.found >= summary.total;
      ctx.fillStyle = completed ? "#86efac" : "#67e8f9";
      const leftText = compact
        ? `E${sc.id}: ${sc.shortName} · ${summary.found}/${summary.total}`
        : `ESCENARIO ${sc.id}/2: ${sc.name.toUpperCase()} · Rescates: ${summary.found}/${summary.total}`;
      ctx.fillText(leftText, x + 12, y + h - barH * 0.5);

      if (w >= 780) {
        ctx.fillStyle = lightRatio > 0.15 ? "#fde047" : "#93a4bf";
        ctx.textAlign = "right";
        const rightHint = completed
          ? "COMPLETADO · [1]/[2] cambiar escenario"
          : "[1]/[2] escenario · [Espacio] flash · apuntá a las manos";
        ctx.fillText(rightHint, x + w - 12, y + h - barH * 0.5);
        ctx.textAlign = "start";
      }
      ctx.textBaseline = "alphabetic";
    }
  }

  global.DemoWorld3D = DemoWorld3D;
})(window);
