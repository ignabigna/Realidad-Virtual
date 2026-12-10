/**
 * Proyecto-RV — Gemelo Digital 3D Offline (Sin dependencias externas)
 * Renderiza en Canvas 2D con pipeline 3D en perspectiva la réplica del gimbal físico:
 * Base fija + Servo Pan (GPIO 13) + Horquilla + Servo Tilt (GPIO 14) + ESP32-CAM +
 * LED Flash reactivo + Cono de visión semitransparente + Marcadores 3D de manos detectadas.
 */
(function (global) {
  "use strict";

  const FOV_H_DEG = 56;
  const FOV_V_DEG = 42;
  const CONE_LEN = 3.15;
  const TILT_AXIS_Y = 1.08;
  const LENS_LOCAL_Z = 0.28;
  const LENS_LOCAL_Y = 0.14;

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

  function vecNorm(v) {
    const len = Math.hypot(v[0], v[1], v[2]) || 1;
    return [v[0] / len, v[1] / len, v[2] / len];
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

  /**
   * Mapea el ángulo de Tilt del servo (0..180, con 0° de mirada en 45°)
   * a elevación visual en grados respecto al horizonte.
   * En modo hardware real el eje Y del servo está invertido (45 - tilt);
   * en Modo Demo 3D (invertTilt = true) acompaña la cámara virtual (tilt - 45).
   */
  function tiltToElevationDeg(tiltDeg, invertTilt = false) {
    return invertTilt
      ? clamp((tiltDeg - 45) * 0.85, -42, 88)
      : clamp((45 - tiltDeg) * 0.85, -88, 42);
  }

  /**
   * Transforma un punto local desde el cabezal (ESP32-CAM) a coordenadas mundo.
   * Ejes mundo: +Y arriba, +Z frente (Pan 90°), +X izquierda (Pan 180°), -X derecha (Pan 0°).
   */
  function headToWorld(pt, yawRad, elevRad) {
    const tilted = rotX(pt, -elevRad);
    const shifted = [tilted[0], tilted[1] + TILT_AXIS_Y, tilted[2]];
    return rotY(shifted, yawRad);
  }

  function panTowerToWorld(pt, yawRad) {
    return rotY(pt, yawRad);
  }

  function directionFromPanTilt(panDeg, tiltDeg, invertTilt = false) {
    const yawRad = degToRad(panDeg - 90);
    const elevRad = degToRad(tiltToElevationDeg(tiltDeg, invertTilt));
    const localFwd = rotX([0, 0, 1], -elevRad);
    return vecNorm(rotY(localFwd, yawRad));
  }

  function shadeHexColor(rgb, factor) {
    const r = clamp(Math.round(rgb[0] * factor), 0, 255);
    const g = clamp(Math.round(rgb[1] * factor), 0, 255);
    const b = clamp(Math.round(rgb[2] * factor), 0, 255);
    return `rgb(${r},${g},${b})`;
  }

  function pushSubdividedQuad(faces, p0, p1, p2, p3, rgb, alpha, subdiv, lightDir) {
    const n = vecNorm(vecCross(vecSub(p1, p0), vecSub(p2, p0)));
    const diff = Math.max(0, vecDot(n, lightDir));
    const shade = 0.42 + diff * 0.58;
    const steps = Math.max(1, subdiv || 1);

    for (let i = 0; i < steps; i++) {
      const u0 = i / steps;
      const u1 = (i + 1) / steps;
      for (let j = 0; j < steps; j++) {
        const v0 = j / steps;
        const v1 = (j + 1) / steps;
        const bilerp = (u, v) => {
          const top = vecAdd(vecScale(p0, 1 - u), vecScale(p1, u));
          const bot = vecAdd(vecScale(p3, 1 - u), vecScale(p2, u));
          return vecAdd(vecScale(top, 1 - v), vecScale(bot, v));
        };
        const q0 = bilerp(u0, v0);
        const q1 = bilerp(u1, v0);
        const q2 = bilerp(u1, v1);
        const q3 = bilerp(u0, v1);
        faces.push({
          pts: [q0, q1, q2, q3],
          rgb,
          shade,
          alpha,
          unlit: false,
        });
      }
    }
  }

  function addBox(faces, sx, sy, sz, cx, cy, cz, xform, rgb, subdiv, lightDir, alpha = 1) {
    const hx = sx / 2;
    const hy = sy / 2;
    const hz = sz / 2;
    const v = [
      [cx - hx, cy - hy, cz - hz],
      [cx + hx, cy - hy, cz - hz],
      [cx + hx, cy + hy, cz - hz],
      [cx - hx, cy + hy, cz - hz],
      [cx - hx, cy - hy, cz + hz],
      [cx + hx, cy - hy, cz + hz],
      [cx + hx, cy + hy, cz + hz],
      [cx - hx, cy + hy, cz + hz],
    ].map(xform);

    // Orden CCW visto desde afuera para normal saliente
    const quads = [
      [v[4], v[5], v[6], v[7]], // +Z frente
      [v[1], v[0], v[3], v[2]], // -Z atras
      [v[5], v[1], v[2], v[6]], // +X izquierda
      [v[0], v[4], v[7], v[3]], // -X derecha
      [v[7], v[6], v[2], v[3]], // +Y arriba
      [v[0], v[1], v[5], v[4]], // -Y abajo
    ];

    for (const q of quads) {
      pushSubdividedQuad(faces, q[0], q[1], q[2], q[3], rgb, alpha, subdiv, lightDir);
    }
  }

  function addCylinderZ(faces, radius, length, cx, cy, cz, segs, xform, rgb, lightDir) {
    const hz = length / 2;
    const frontRing = [];
    const backRing = [];
    for (let i = 0; i < segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      const px = cx + Math.cos(a) * radius;
      const py = cy + Math.sin(a) * radius;
      frontRing.push(xform([px, py, cz + hz]));
      backRing.push(xform([px, py, cz - hz]));
    }
    const frontCenter = xform([cx, cy, cz + hz]);
    const backCenter = xform([cx, cy, cz - hz]);

    for (let i = 0; i < segs; i++) {
      const nxt = (i + 1) % segs;
      pushSubdividedQuad(
        faces,
        backRing[i],
        frontRing[i],
        frontRing[nxt],
        backRing[nxt],
        rgb,
        1,
        1,
        lightDir
      );
      // Tapa frontal y trasera como triangulos degenerados en quad
      const nf = vecNorm(vecCross(vecSub(frontRing[i], frontCenter), vecSub(frontRing[nxt], frontCenter)));
      const df = 0.45 + Math.max(0, vecDot(nf, lightDir)) * 0.55;
      faces.push({
        pts: [frontCenter, frontRing[i], frontRing[nxt]],
        rgb,
        shade: df,
        alpha: 1,
        unlit: false,
      });
      const nb = vecNorm(vecCross(vecSub(backRing[nxt], backCenter), vecSub(backRing[i], backCenter)));
      const db = 0.45 + Math.max(0, vecDot(nb, lightDir)) * 0.55;
      faces.push({
        pts: [backCenter, backRing[nxt], backRing[i]],
        rgb,
        shade: db,
        alpha: 1,
        unlit: false,
      });
    }
  }

  function addCylinderY(faces, radius, height, cx, cy, cz, segs, xform, rgb, lightDir) {
    const hy = height / 2;
    const topRing = [];
    const botRing = [];
    for (let i = 0; i < segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      const px = cx + Math.cos(a) * radius;
      const pz = cz + Math.sin(a) * radius;
      topRing.push(xform([px, cy + hy, pz]));
      botRing.push(xform([px, cy - hy, pz]));
    }
    const topCenter = xform([cx, cy + hy, cz]);

    for (let i = 0; i < segs; i++) {
      const nxt = (i + 1) % segs;
      pushSubdividedQuad(
        faces,
        botRing[i],
        botRing[nxt],
        topRing[nxt],
        topRing[i],
        rgb,
        1,
        1,
        lightDir
      );
      const nt = vecNorm(vecCross(vecSub(topRing[nxt], topCenter), vecSub(topRing[i], topCenter)));
      const dt = 0.45 + Math.max(0, vecDot(nt, lightDir)) * 0.55;
      faces.push({
        pts: [topCenter, topRing[nxt], topRing[i]],
        rgb,
        shade: dt,
        alpha: 1,
        unlit: false,
      });
    }
  }

  class GimbalTwin3D {
    constructor(canvas) {
      this.canvas = canvas;
      this.ctx = canvas.getContext("2d");

      this.state = {
        pan: 90,
        tilt: 90,
        light: 0,
        invertTilt: false,
        visionEnabled: false,
        streak: 0,
        confirmFrames: 4,
        liveBoxes: [],
        alerts: [],
        alertHot: false,
      };

      this.displayPan = 90;
      this.displayTilt = 90;
      this.displayLight = 0;

      // Vista trasera-elevada por defecto: mira desde detrás del gimbal hacia el frente (90°)
      this.defaultView = {
        yaw: Math.PI,
        pitch: 0.62,
        dist: 4.5,
      };
      this.orbitYaw = this.defaultView.yaw;
      this.orbitPitch = this.defaultView.pitch;
      this.orbitDist = this.defaultView.dist;

      this.dragging = false;
      this.lastPointerX = 0;
      this.lastPointerY = 0;
      this.rafId = null;
      this.lastFrameTs = 0;
      this.destroyed = false;

      this._bindEvents();
      this.resize();
      this._requestTick();
    }

    _bindEvents() {
      this._onPointerDown = (e) => {
        this.dragging = true;
        this.lastPointerX = e.clientX;
        this.lastPointerY = e.clientY;
        try {
          this.canvas.setPointerCapture(e.pointerId);
        } catch (_) {
          // Ignorar si no soporta capture
        }
        this._requestTick();
      };

      this._onPointerMove = (e) => {
        if (!this.dragging) return;
        const dx = e.clientX - this.lastPointerX;
        const dy = e.clientY - this.lastPointerY;
        this.lastPointerX = e.clientX;
        this.lastPointerY = e.clientY;
        this.orbitYaw -= dx * 0.009;
        this.orbitPitch = clamp(this.orbitPitch + dy * 0.007, 0.12, 1.32);
        this._requestTick();
      };

      this._onPointerUp = () => {
        this.dragging = false;
      };

      this._onWheel = (e) => {
        e.preventDefault();
        this.orbitDist = clamp(this.orbitDist + e.deltaY * 0.004, 3.1, 9.2);
        this._requestTick();
      };

      this._onDblClick = () => {
        this.resetView();
      };

      this.canvas.addEventListener("pointerdown", this._onPointerDown);
      this.canvas.addEventListener("pointermove", this._onPointerMove);
      this.canvas.addEventListener("pointerup", this._onPointerUp);
      this.canvas.addEventListener("pointercancel", this._onPointerUp);
      this.canvas.addEventListener("wheel", this._onWheel, { passive: false });
      this.canvas.addEventListener("dblclick", this._onDblClick);
    }

    destroy() {
      this.destroyed = true;
      if (this.rafId !== null) {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
      this.canvas.removeEventListener("pointerdown", this._onPointerDown);
      this.canvas.removeEventListener("pointermove", this._onPointerMove);
      this.canvas.removeEventListener("pointerup", this._onPointerUp);
      this.canvas.removeEventListener("pointercancel", this._onPointerUp);
      this.canvas.removeEventListener("wheel", this._onWheel);
      this.canvas.removeEventListener("dblclick", this._onDblClick);
    }

    resetView() {
      this.orbitYaw = this.defaultView.yaw;
      this.orbitPitch = this.defaultView.pitch;
      this.orbitDist = this.defaultView.dist;
      this._requestTick();
    }

    resize() {
      if (!this.canvas || !this.canvas.parentElement) return;
      const rect = this.canvas.parentElement.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const dpr = window.devicePixelRatio || 1;
      const targetW = Math.max(1, Math.floor(rect.width * dpr));
      const targetH = Math.max(1, Math.floor(rect.height * dpr));
      if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
        this.canvas.width = targetW;
        this.canvas.height = targetH;
      }
      this._requestTick();
    }

    setState(next) {
      if (!next) return;
      this.state = {
        ...this.state,
        ...next,
        liveBoxes: Array.isArray(next.liveBoxes) ? next.liveBoxes : this.state.liveBoxes,
        alerts: Array.isArray(next.alerts) ? next.alerts : this.state.alerts,
      };
      this._requestTick();
    }

    _requestTick() {
      if (this.destroyed || this.rafId !== null) return;
      this.rafId = requestAnimationFrame((ts) => this._render(ts));
    }

    _project(pt, cam) {
      const rel = vecSub(pt, cam.pos);
      const xCam = vecDot(rel, cam.right);
      const yCam = vecDot(rel, cam.up);
      const zCam = vecDot(rel, cam.forward);
      if (zCam <= 0.12) return null;
      const scale = cam.focal / zCam;
      return {
        x: cam.cx + xCam * scale,
        y: cam.cy - yCam * scale,
        z: zCam,
      };
    }

    _drawLine3D(ctx, cam, a, b, color, width = 1, dash = null) {
      const pa = this._project(a, cam);
      const pb = this._project(b, cam);
      if (!pa || !pb) return;
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      if (dash) ctx.setLineDash(dash);
      ctx.beginPath();
      ctx.moveTo(pa.x, pa.y);
      ctx.lineTo(pb.x, pb.y);
      ctx.stroke();
      ctx.restore();
    }

    _drawPolarFloor(ctx, cam, yawRad, elevRad, lightRatio) {
      const maxR = 3.25;
      const rings = [1.0, 2.0, 3.0];

      // Anillos concentricos (semicirculo frontal + arco trasero tenue)
      for (let idx = 0; idx < rings.length; idx++) {
        const r = rings[idx];
        const segs = 48;
        ctx.beginPath();
        let started = false;
        for (let i = 0; i <= segs; i++) {
          const deg = (i / segs) * 180;
          const rad = degToRad(deg - 90);
          const p = this._project([Math.sin(rad) * r, 0, Math.cos(rad) * r], cam);
          if (!p) continue;
          if (!started) {
            ctx.moveTo(p.x, p.y);
            started = true;
          } else {
            ctx.lineTo(p.x, p.y);
          }
        }
        ctx.strokeStyle = idx === 2 ? "rgba(56, 189, 248, 0.34)" : "rgba(148, 163, 184, 0.18)";
        ctx.lineWidth = idx === 2 ? 1.4 : 1;
        ctx.stroke();

        // Arco trasero sutil para cerrar referencia espacial
        ctx.beginPath();
        started = false;
        for (let i = 0; i <= 24; i++) {
          const deg = 180 + (i / 24) * 180;
          const rad = degToRad(deg - 90);
          const p = this._project([Math.sin(rad) * r, 0, Math.cos(rad) * r], cam);
          if (!p) continue;
          if (!started) {
            ctx.moveTo(p.x, p.y);
            started = true;
          } else {
            ctx.lineTo(p.x, p.y);
          }
        }
        ctx.strokeStyle = "rgba(148, 163, 184, 0.08)";
        ctx.lineWidth = 1;
        ctx.stroke();
      }

      // Rayos cada 45 grados en el frente (0, 45, 90, 135, 180)
      for (let deg = 0; deg <= 180; deg += 45) {
        const rad = degToRad(deg - 90);
        const end = [Math.sin(rad) * maxR, 0, Math.cos(rad) * maxR];
        this._drawLine3D(
          ctx,
          cam,
          [0, 0, 0],
          end,
          deg === 90 ? "rgba(56, 189, 248, 0.38)" : "rgba(148, 163, 184, 0.16)",
          deg === 90 ? 1.3 : 1
        );
      }

      // Sombra angular en el piso del barrido horizontal actual
      const halfH = degToRad(FOV_H_DEG / 2);
      const horizReach = Math.max(1.2, Math.cos(elevRad) * CONE_LEN);
      const aL = yawRad + halfH;
      const aR = yawRad - halfH;
      const pO = this._project([0, 0.01, 0], cam);
      const pL = this._project([Math.sin(aL) * horizReach, 0.01, Math.cos(aL) * horizReach], cam);
      const pM = this._project([Math.sin(yawRad) * horizReach, 0.01, Math.cos(yawRad) * horizReach], cam);
      const pR = this._project([Math.sin(aR) * horizReach, 0.01, Math.cos(aR) * horizReach], cam);
      if (pO && pL && pM && pR) {
        ctx.save();
        ctx.fillStyle =
          lightRatio > 0.05
            ? `rgba(253, 224, 71, ${0.08 + lightRatio * 0.1})`
            : "rgba(6, 182, 212, 0.11)";
        ctx.beginPath();
        ctx.moveTo(pO.x, pO.y);
        ctx.lineTo(pL.x, pL.y);
        ctx.lineTo(pM.x, pM.y);
        ctx.lineTo(pR.x, pR.y);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      }

      // Etiquetas angulares en el borde del radar
      const labels = [
        { deg: 0, text: "DER 0°" },
        { deg: 45, text: "45°" },
        { deg: 90, text: "FRENTE 90°" },
        { deg: 135, text: "135°" },
        { deg: 180, text: "IZQ 180°" },
      ];
      ctx.save();
      ctx.font = "600 10px ui-monospace, SFMono-Regular, Consolas, monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (const item of labels) {
        const rad = degToRad(item.deg - 90);
        const p = this._project([Math.sin(rad) * 3.45, 0.04, Math.cos(rad) * 3.45], cam);
        if (!p) continue;
        ctx.fillStyle = item.deg === 90 ? "#67e8f9" : "#93a4bf";
        ctx.fillText(item.text, p.x, p.y);
      }
      ctx.restore();
    }

    _buildSceneFaces(yawRad, elevRad, lightRatio, now) {
      const faces = [];
      const lightDir = vecNorm([0.45, 0.85, 0.55]);
      const idXform = (pt) => pt;
      const panXform = (pt) => panTowerToWorld(pt, yawRad);
      const headXform = (pt) => headToWorld(pt, yawRad, elevRad);

      // 1. Base fija + Servo Pan (GPIO 13)
      addBox(faces, 1.15, 0.1, 1.15, 0, 0.05, 0, idXform, [36, 46, 66], 2, lightDir);
      addBox(faces, 0.84, 0.06, 0.84, 0, 0.13, 0, idXform, [52, 65, 89], 1, lightDir);
      // Cuerpo azul SG90/MG90S Servo Pan
      addBox(faces, 0.34, 0.38, 0.54, 0, 0.35, -0.02, idXform, [37, 99, 235], 1, lightDir);
      addBox(faces, 0.36, 0.04, 0.72, 0, 0.44, -0.02, idXform, [29, 78, 216], 1, lightDir);
      // Eje rotatorio Pan
      addCylinderY(faces, 0.09, 0.12, 0, 0.59, 0, 10, idXform, [226, 232, 240], lightDir);

      // 2. Torreta Pan + Horquilla en U + Servo Tilt (GPIO 14)
      addBox(faces, 0.66, 0.08, 0.34, 0, 0.68, 0, panXform, [71, 85, 105], 1, lightDir);
      // Brazos laterales de la horquilla
      addBox(faces, 0.08, 0.48, 0.28, -0.29, 0.94, 0, panXform, [71, 85, 105], 1, lightDir);
      addBox(faces, 0.08, 0.48, 0.28, 0.29, 0.94, 0, panXform, [71, 85, 105], 1, lightDir);
      // Cuerpo del Servo Tilt montado en lateral derecho de horquilla
      addBox(faces, 0.24, 0.32, 0.42, -0.43, 1.05, -0.04, panXform, [37, 99, 235], 1, lightDir);
      // Eje/brazo Tilt
      addBox(faces, 0.12, 0.12, 0.12, -0.24, TILT_AXIS_Y, 0, panXform, [226, 232, 240], 1, lightDir);

      // 3. Cabezal Tilt + Placa ESP32-CAM (AI-Thinker)
      // PCB principal oscura
      addBox(faces, 0.46, 0.58, 0.08, 0, 0.06, 0.02, headXform, [20, 28, 42], 2, lightDir);
      // Blindaje metalico trasero
      addBox(faces, 0.32, 0.34, 0.05, 0, 0.0, -0.045, headXform, [165, 177, 194], 1, lightDir);
      // Modulo OV2640 frontal + lente cilindrica
      addBox(faces, 0.18, 0.18, 0.08, 0, LENS_LOCAL_Y, 0.1, headXform, [30, 41, 59], 1, lightDir);
      addCylinderZ(faces, 0.085, 0.18, 0, LENS_LOCAL_Y, 0.2, 12, headXform, [15, 23, 42], lightDir);
      addCylinderZ(faces, 0.058, 0.03, 0, LENS_LOCAL_Y, 0.295, 10, headXform, [56, 189, 248], lightDir);

      // LED Flash SMD (GPIO 4) en esquina inferior izquierda frontal de la PCB
      const ledColor =
        lightRatio > 0.03
          ? [255, Math.round(220 + lightRatio * 35), Math.round(90 + lightRatio * 135)]
          : [100, 116, 139];
      addBox(faces, 0.09, 0.09, 0.05, 0.13, -0.1, 0.075, headXform, ledColor, 1, lightDir);

      // 4. Cono / Frustum de vision semitransparente desde la lente OV2640
      const halfW = Math.tan(degToRad(FOV_H_DEG / 2)) * CONE_LEN;
      const halfH = Math.tan(degToRad(FOV_V_DEG / 2)) * CONE_LEN;
      const apex = headXform([0, LENS_LOCAL_Y, LENS_LOCAL_Z]);
      const fTL = headXform([halfW, LENS_LOCAL_Y + halfH, LENS_LOCAL_Z + CONE_LEN]);
      const fTR = headXform([-halfW, LENS_LOCAL_Y + halfH, LENS_LOCAL_Z + CONE_LEN]);
      const fBR = headXform([-halfW, LENS_LOCAL_Y - halfH, LENS_LOCAL_Z + CONE_LEN]);
      const fBL = headXform([halfW, LENS_LOCAL_Y - halfH, LENS_LOCAL_Z + CONE_LEN]);

      const { streak, alertHot } = this.state;
      let coneRgb = [6, 182, 212];
      let coneAlpha = 0.13;
      if (alertHot) {
        const pulse = Math.floor(now / 260) % 2 === 0;
        coneRgb = pulse ? [239, 68, 68] : [34, 197, 94];
        coneAlpha = 0.22;
      } else if (streak > 0) {
        coneRgb = [245, 158, 11];
        coneAlpha = 0.18;
      } else if (lightRatio > 0.05) {
        coneRgb = [
          Math.round(6 + lightRatio * 220),
          Math.round(182 + lightRatio * 55),
          Math.round(212 - lightRatio * 70),
        ];
        coneAlpha = 0.13 + lightRatio * 0.09;
      }

      // Caras laterales del cono (subdivididas en 2 para ordenamiento limpio)
      const coneTris = [
        [apex, fTL, fTR],
        [apex, fTR, fBR],
        [apex, fBR, fBL],
        [apex, fBL, fTL],
      ];
      for (const [a, b, c] of coneTris) {
        const mAB = vecScale(vecAdd(a, b), 0.5);
        const mBC = vecScale(vecAdd(b, c), 0.5);
        const mCA = vecScale(vecAdd(c, a), 0.5);
        faces.push({ pts: [a, mAB, mCA], rgb: coneRgb, shade: 1, alpha: coneAlpha, unlit: true });
        faces.push({ pts: [mAB, b, mBC], rgb: coneRgb, shade: 1, alpha: coneAlpha, unlit: true });
        faces.push({ pts: [mCA, mBC, c], rgb: coneRgb, shade: 1, alpha: coneAlpha, unlit: true });
        faces.push({ pts: [mAB, mBC, mCA], rgb: coneRgb, shade: 1, alpha: coneAlpha, unlit: true });
      }

      return {
        faces,
        cone: { apex, fTL, fTR, fBR, fBL, coneRgb },
        flashPos: headXform([0.13, -0.1, 0.11]),
      };
    }

    _drawConeWireAndFlash(ctx, cam, cone, flashPos, lightRatio, yawRad, elevRad) {
      const edgeColor =
        this.state.alertHot
          ? "rgba(254, 240, 138, 0.78)"
          : this.state.streak > 0
            ? "rgba(253, 230, 138, 0.68)"
            : "rgba(103, 232, 249, 0.5)";

      const { apex, fTL, fTR, fBR, fBL } = cone;
      this._drawLine3D(ctx, cam, apex, fTL, edgeColor, 1.1);
      this._drawLine3D(ctx, cam, apex, fTR, edgeColor, 1.1);
      this._drawLine3D(ctx, cam, apex, fBR, edgeColor, 1.1);
      this._drawLine3D(ctx, cam, apex, fBL, edgeColor, 1.1);

      this._drawLine3D(ctx, cam, fTL, fTR, edgeColor, 1.3);
      this._drawLine3D(ctx, cam, fTR, fBR, edgeColor, 1.3);
      this._drawLine3D(ctx, cam, fBR, fBL, edgeColor, 1.3);
      this._drawLine3D(ctx, cam, fBL, fTL, edgeColor, 1.3);

      // Eje optico central
      const centerFar = headToWorld([0, LENS_LOCAL_Y, LENS_LOCAL_Z + CONE_LEN], yawRad, elevRad);
      this._drawLine3D(ctx, cam, apex, centerFar, "rgba(226, 232, 240, 0.45)", 1, [5, 5]);

      // Halo de LED Flash activo
      if (lightRatio > 0.03) {
        const pf = this._project(flashPos, cam);
        if (pf) {
          const r = 10 + lightRatio * 26;
          const grad = ctx.createRadialGradient(pf.x, pf.y, 1, pf.x, pf.y, r);
          grad.addColorStop(0, `rgba(255, 250, 210, ${0.85 * lightRatio})`);
          grad.addColorStop(0.45, `rgba(253, 224, 71, ${0.42 * lightRatio})`);
          grad.addColorStop(1, "rgba(253, 224, 71, 0)");
          ctx.save();
          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.arc(pf.x, pf.y, r, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }
      }
    }

    _drawLiveHandsAndAlerts(ctx, cam, apex, now) {
      const inv = Boolean(this.state.invertTilt);
      const tiltSign = inv ? -1 : 1;

      // 1. Rayos en vivo desde la lente hacia cada mano detectada actualmente
      if (this.state.visionEnabled && this.state.liveBoxes.length > 0) {
        for (const box of this.state.liveBoxes) {
          const cx = clamp((box.x || 0) + (box.w || 0) / 2, 0, 1);
          const cy = clamp((box.y || 0) + (box.h || 0) / 2, 0, 1);
          const rayPan = clamp(this.displayPan - (cx - 0.5) * FOV_H_DEG, 0, 180);
          const rayTilt = clamp(this.displayTilt + tiltSign * (cy - 0.5) * FOV_V_DEG, 0, 180);
          const dir = directionFromPanTilt(rayPan, rayTilt, inv);
          const hit = vecAdd(apex, vecScale(dir, CONE_LEN * 0.85));
          const col = box.raised ? "#22c55e" : "#f59e0b";
          this._drawLine3D(ctx, cam, apex, hit, col, 2);

          const ph = this._project(hit, cam);
          if (ph) {
            ctx.save();
            ctx.strokeStyle = col;
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.arc(ph.x, ph.y, 7, 0, Math.PI * 2);
            ctx.stroke();
            ctx.restore();
          }
        }
      }

      // 2. Pines espaciales de detecciones confirmadas
      const alerts = this.state.alerts || [];
      if (alerts.length === 0) return;

      const sorted = [...alerts].sort((a, b) => a.id - b.id);
      const latestId = sorted[sorted.length - 1].id;

      for (const alert of sorted) {
        const box = alert.box || { x: 0.35, y: 0.35, w: 0.3, h: 0.3 };
        const cx = clamp((box.x || 0) + (box.w || 0) / 2, 0, 1);
        const cy = clamp((box.y || 0) + (box.h || 0) / 2, 0, 1);
        const handPan = clamp((alert.pan ?? 90) - (cx - 0.5) * FOV_H_DEG, 0, 180);
        const handTilt = clamp((alert.tilt ?? 45) + tiltSign * (cy - 0.5) * FOV_V_DEG, 0, 180);

        const dir = directionFromPanTilt(handPan, handTilt, inv);
        const origin = [0, TILT_AXIS_Y, 0];
        const markerPos = vecAdd(origin, vecScale(dir, 2.85));
        markerPos[1] = Math.max(0.28, markerPos[1]);
        const floorPos = [markerPos[0], 0.02, markerPos[2]];

        const isLatest = alert.id === latestId;
        const pinColor = isLatest ? "#22c55e" : "#f59e0b";

        this._drawLine3D(ctx, cam, floorPos, markerPos, "rgba(255, 255, 255, 0.35)", 1.1, [3, 4]);

        const pf = this._project(floorPos, cam);
        if (pf) {
          ctx.save();
          ctx.strokeStyle = pinColor;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.arc(pf.x, pf.y, 5, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        }

        const pm = this._project(markerPos, cam);
        if (pm) {
          ctx.save();
          if (isLatest) {
            const pulseR = 10 + Math.sin(now * 0.008) * 3.5;
            ctx.fillStyle = "rgba(34, 197, 94, 0.25)";
            ctx.beginPath();
            ctx.arc(pm.x, pm.y, pulseR, 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.fillStyle = pinColor;
          ctx.strokeStyle = "#0b0f17";
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(pm.x, pm.y, isLatest ? 6.5 : 5, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();

          const lbl = `✋ #${alert.id} (${Math.round(handPan)}°/${Math.round(handTilt)}°)`;
          ctx.font = "700 10px ui-monospace, SFMono-Regular, Consolas, monospace";
          const tw = ctx.measureText(lbl).width;
          ctx.fillStyle = "rgba(7, 10, 16, 0.84)";
          ctx.fillRect(pm.x + 8, pm.y - 10, tw + 8, 16);
          ctx.strokeStyle = pinColor;
          ctx.lineWidth = 1;
          ctx.strokeRect(pm.x + 8, pm.y - 10, tw + 8, 16);
          ctx.fillStyle = isLatest ? "#86efac" : "#fde68a";
          ctx.textBaseline = "middle";
          ctx.fillText(lbl, pm.x + 12, pm.y - 2);
          ctx.restore();
        }
      }
    }

    _render(ts) {
      this.rafId = null;
      if (this.destroyed) return;

      const dt = this.lastFrameTs ? Math.min(0.05, (ts - this.lastFrameTs) / 1000) : 0.016;
      this.lastFrameTs = ts;

      const lerpFactor = Math.min(1, dt * 14);
      this.displayPan += (this.state.pan - this.displayPan) * lerpFactor;
      this.displayTilt += (this.state.tilt - this.displayTilt) * lerpFactor;
      this.displayLight += (this.state.light - this.displayLight) * lerpFactor;

      const stillMoving =
        Math.abs(this.state.pan - this.displayPan) > 0.08 ||
        Math.abs(this.state.tilt - this.displayTilt) > 0.08 ||
        Math.abs(this.state.light - this.displayLight) > 0.5;

      const ctx = this.ctx;
      const dpr = window.devicePixelRatio || 1;
      const w = this.canvas.width / dpr;
      const h = this.canvas.height / dpr;
      if (w <= 1 || h <= 1) return;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      // Fondo espacial sutil
      const bg = ctx.createLinearGradient(0, 0, 0, h);
      bg.addColorStop(0, "#0b1220");
      bg.addColorStop(1, "#060910");
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, w, h);

      const target = [0, 0.85, 0.25];
      const cosP = Math.cos(this.orbitPitch);
      const camPos = [
        target[0] + this.orbitDist * cosP * Math.sin(this.orbitYaw),
        target[1] + this.orbitDist * Math.sin(this.orbitPitch),
        target[2] + this.orbitDist * cosP * Math.cos(this.orbitYaw),
      ];
      const forward = vecNorm(vecSub(target, camPos));
      const right = vecNorm(vecCross(forward, [0, 1, 0]));
      const up = vecCross(right, forward);
      const cam = {
        pos: camPos,
        forward,
        right,
        up,
        cx: w / 2,
        cy: h * 0.56,
        focal: Math.min(w, h) * 1.04,
      };

      const yawRad = degToRad(this.displayPan - 90);
      const elevRad = degToRad(
        tiltToElevationDeg(this.displayTilt, Boolean(this.state.invertTilt))
      );
      const lightRatio = clamp(this.displayLight / 255, 0, 1);

      this._drawPolarFloor(ctx, cam, yawRad, elevRad, lightRatio);

      const { faces, cone, flashPos } = this._buildSceneFaces(yawRad, elevRad, lightRatio, ts);

      // Proyectar y ordenar por profundidad (Painter's algorithm)
      const projected = [];
      for (const face of faces) {
        const p2d = [];
        let zSum = 0;
        let visible = true;
        for (const pt of face.pts) {
          const proj = this._project(pt, cam);
          if (!proj) {
            visible = false;
            break;
          }
          p2d.push(proj);
          zSum += proj.z;
        }
        if (!visible) continue;
        projected.push({
          pts: p2d,
          depth: zSum / p2d.length,
          rgb: face.rgb,
          shade: face.shade,
          alpha: face.alpha,
          unlit: face.unlit,
        });
      }

      projected.sort((a, b) => b.depth - a.depth);

      for (const poly of projected) {
        ctx.beginPath();
        ctx.moveTo(poly.pts[0].x, poly.pts[0].y);
        for (let i = 1; i < poly.pts.length; i++) {
          ctx.lineTo(poly.pts[i].x, poly.pts[i].y);
        }
        ctx.closePath();

        if (poly.alpha < 1) {
          ctx.fillStyle = `rgba(${poly.rgb[0]},${poly.rgb[1]},${poly.rgb[2]},${poly.alpha})`;
          ctx.fill();
        } else {
          ctx.fillStyle = shadeHexColor(poly.rgb, poly.shade);
          ctx.fill();
          ctx.strokeStyle = "rgba(8, 12, 20, 0.28)";
          ctx.lineWidth = 0.7;
          ctx.stroke();
        }
      }

      this._drawConeWireAndFlash(ctx, cam, cone, flashPos, lightRatio, yawRad, elevRad);
      this._drawLiveHandsAndAlerts(ctx, cam, cone.apex, ts);

      const needsContinuousAnim =
        stillMoving ||
        this.dragging ||
        this.state.alertHot ||
        (this.state.visionEnabled && this.state.liveBoxes.length > 0) ||
        (this.state.alerts && this.state.alerts.length > 0);

      if (needsContinuousAnim) {
        this._requestTick();
      }
    }
  }

  global.GimbalTwin3D = GimbalTwin3D;
})(window);
