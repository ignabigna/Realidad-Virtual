/**
 * Proyecto-RV — Cliente Web (Chrome) para ESP32-CAM
 * Conecta por HTTP al stream MJPEG (:81/stream) y comandos (:80/action),
 * e incluye modo Demo, VR Split-Screen y giroscopio 3D sin gimbal lock.
 */

const BLANK_IMG_SRC =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

const CONFIG = {
  defaultIp: "192.168.4.1",
  throttleMs: 100, // ~10 Hz para no saturar el ESP32
  commandTimeoutMs: 1800,
  gyroAlpha: 0.15, // Filtro pasa-bajos
  gyroDeadbandDeg: 3, // Zona muerta
  tiltSensitivity: 1.5,
  reconnectDelayMs: 3000,
  displayPollMs: 500,
};

const state = {
  ip: localStorage.getItem("proyecto_rv_ip") || CONFIG.defaultIp,
  useProxy: false,
  isMasterPc:
    window.location.hostname === "localhost" ||
    window.location.hostname === "127.0.0.1" ||
    window.location.protocol === "file:",
  displayTarget: "pc",
  lastCalibrateSeq: 0,
  displayPollTimer: null,
  streamStartTimer: null,
  vrToastText: "",
  vrToastUntil: 0,
  countdownTimer: null,
  supportsAbsoluteAngles: false,
  connected: false,
  demoMode: false,
  vrMode: false,
  vrSeparationPx: 8,
  rotationDeg: (() => {
    const saved = Number(localStorage.getItem("proyecto_rv_rotation"));
    return [0, 90, 180, 270].includes(saved) && localStorage.getItem("proyecto_rv_rotation") !== null
      ? saved
      : 90;
  })(),
  pan: 90,
  tilt: 90,
  light: 0,
  lastSentPan: 90,
  lastSentTilt: 90,
  lastSentLight: 0,
  gyroEnabled: false,
  gyroPermitted: false,
  refAzimuth: null,
  refPitch: null,
  filteredPan: 90,
  filteredTilt: 90,
  lastCommandTs: 0,
  lastKeyStepTs: 0,
  pendingTimer: null,
  commandInFlight: false,
  pendingSync: false,
  reconnectTimer: null,
  rafId: null,
  needsRender: true,
  wakeLock: null,
  dragging: false,
  dragLastX: 0,
  dragLastY: 0,
  serialConnected: false,
  serialPort: "",
  serialSeq: 0,
  serialPollTimer: null,
  serialBuffer: [],
  vision: {
    available: false,
    enabled: false,
    source: "esp32",
    sound: true,
    streak: 0,
    confirmFrames: 4,
    status: "Inactiva",
    error: null,
    liveBoxes: [],
    lastAlert: null,
  },
  lastSeenAlertId: 0,
  visionAlertText: "",
  visionAlertUntil: 0,
};

const el = {
  appShell: document.getElementById("appShell"),
  statusDot: document.getElementById("statusDot"),
  statusText: document.getElementById("statusText"),
  ipInput: document.getElementById("ipInput"),
  connectBtn: document.getElementById("connectBtn"),
  rotateBtn: document.getElementById("rotateBtn"),
  mobileModeBtn: document.getElementById("mobileModeBtn"),
  remoteCalibrateBtn: document.getElementById("remoteCalibrateBtn"),
  demoBtn: document.getElementById("demoBtn"),
  vrBtn: document.getElementById("vrBtn"),
  viewerStage: document.getElementById("viewerStage"),
  viewerCanvas: document.getElementById("viewerCanvas"),
  mjpegSource: document.getElementById("mjpegSource"),
  hudMode: document.getElementById("hudMode"),
  hudAngles: document.getElementById("hudAngles"),
  hudLight: document.getElementById("hudLight"),
  vrFloatingBar: document.getElementById("vrFloatingBar"),
  vrCalibrateBtn: document.getElementById("vrCalibrateBtn"),
  vrCalibrate5sBtn: document.getElementById("vrCalibrate5sBtn"),
  vrGyroBtn: document.getElementById("vrGyroBtn"),
  vrFullscreenBtn: document.getElementById("vrFullscreenBtn"),
  vrExitBtn: document.getElementById("vrExitBtn"),
  panSlider: document.getElementById("panSlider"),
  tiltSlider: document.getElementById("tiltSlider"),
  lightSlider: document.getElementById("lightSlider"),
  panValue: document.getElementById("panValue"),
  tiltValue: document.getElementById("tiltValue"),
  lightValue: document.getElementById("lightValue"),
  centerBtn: document.getElementById("centerBtn"),
  gyroToggleBtn: document.getElementById("gyroToggleBtn"),
  calibrateBtn: document.getElementById("calibrateBtn"),
  fullscreenBtn: document.getElementById("fullscreenBtn"),
  separationSlider: document.getElementById("separationSlider"),
  separationValue: document.getElementById("separationValue"),
  gyroStatus: document.getElementById("gyroStatus"),
  serialBadge: document.getElementById("serialBadge"),
  serialPortSelect: document.getElementById("serialPortSelect"),
  serialRefreshBtn: document.getElementById("serialRefreshBtn"),
  serialToggleBtn: document.getElementById("serialToggleBtn"),
  serialResetBtn: document.getElementById("serialResetBtn"),
  serialClearBtn: document.getElementById("serialClearBtn"),
  serialConsole: document.getElementById("serialConsole"),
  visionCard: document.getElementById("visionCard"),
  visionBadge: document.getElementById("visionBadge"),
  visionToggleBtn: document.getElementById("visionToggleBtn"),
  visionSourceSelect: document.getElementById("visionSourceSelect"),
  visionSoundBtn: document.getElementById("visionSoundBtn"),
  visionNotifyBtn: document.getElementById("visionNotifyBtn"),
  visionTestBtn: document.getElementById("visionTestBtn"),
  visionStatusText: document.getElementById("visionStatusText"),
  visionCaptureBox: document.getElementById("visionCaptureBox"),
  visionCaptureLink: document.getElementById("visionCaptureLink"),
  visionCaptureImg: document.getElementById("visionCaptureImg"),
  visionCaptureMeta: document.getElementById("visionCaptureMeta"),
};

const ctx = el.viewerCanvas.getContext("2d");

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function buildEspUrl(path, queryString = "", port = 80) {
  if (state.useProxy) {
    const base = port === 81 ? "/esp-stream" : `/esp-api${path}`;
    const qs = [`ip=${encodeURIComponent(state.ip)}`];
    if (queryString) qs.push(queryString);
    return `${base}?${qs.join("&")}`;
  }
  const portPart = port === 80 ? "" : `:${port}`;
  const qs = queryString ? `?${queryString}` : "";
  return `http://${state.ip}${portPart}${path}${qs}`;
}

function requestRender() {
  state.needsRender = true;
  if (state.rafId === null) {
    state.rafId = requestAnimationFrame(renderFrame);
  }
}

function isVideoAllowedHere() {
  if (state.demoMode) return true;
  if (!state.useProxy) return true;
  if (state.vision.source === "webcam") return true;
  return state.isMasterPc ? state.displayTarget === "pc" : state.displayTarget === "mobile";
}

function getClientRole() {
  return state.isMasterPc ? "pc" : "mobile";
}

function updateUI() {
  el.panSlider.value = String(Math.round(state.pan));
  el.tiltSlider.value = String(Math.round(state.tilt));
  el.lightSlider.value = String(Math.round(state.light));

  el.panValue.textContent = `${Math.round(state.pan)}°`;
  el.tiltValue.textContent = `${Math.round(state.tilt)}°`;
  el.lightValue.textContent = `${Math.round(state.light)}`;
  el.hudAngles.textContent = `Pan ${Math.round(state.pan)}° · Tilt ${Math.round(state.tilt)}°`;
  el.hudLight.textContent = `Luz ${Math.round(state.light)}`;
  el.separationValue.textContent = `${state.vrSeparationPx} px`;
  el.rotateBtn.textContent = `Rotar: ${state.rotationDeg}°`;

  const mobileActive = state.displayTarget === "mobile";
  el.mobileModeBtn.hidden = !state.isMasterPc || !state.useProxy;
  el.mobileModeBtn.setAttribute("aria-pressed", String(mobileActive));
  el.mobileModeBtn.textContent = mobileActive ? "Modo Móvil: ON" : "Modo Móvil";
  el.remoteCalibrateBtn.hidden = !state.isMasterPc || !state.useProxy;

  el.demoBtn.setAttribute("aria-pressed", String(state.demoMode));
  el.vrBtn.setAttribute("aria-pressed", String(state.vrMode));
  el.appShell.classList.toggle("vr-active", state.vrMode);
  el.vrFloatingBar.hidden = !state.vrMode;

  el.statusDot.classList.remove("ok", "demo");
  if (state.demoMode) {
    el.statusDot.classList.add("demo");
    el.statusText.textContent = "Modo Demo activo (simulación sin ESP32-CAM)";
    el.hudMode.textContent = state.vrMode ? "DEMO · VR" : "DEMO";
  } else if (!isVideoAllowedHere()) {
    el.statusDot.classList.add("demo");
    if (state.isMasterPc) {
      el.statusText.textContent = "Modo Móvil activo — video derivado al celular (controles PC activos)";
      el.hudMode.textContent = "MODO MÓVIL";
    } else {
      el.statusText.textContent = 'Video en la PC — activá "Modo Móvil" en la PC para verlo aquí';
      el.hudMode.textContent = "EN ESPERA";
    }
  } else if (state.connected) {
    el.statusDot.classList.add("ok");
    if (state.vision.source === "webcam" && state.useProxy) {
      el.statusText.textContent = "Conectado a Webcam PC (modo pruebas IA)";
      el.hudMode.textContent = state.vrMode ? "WEBCAM · VR" : "WEBCAM";
    } else {
      el.statusText.textContent = `Conectado a ${state.ip}${state.useProxy ? " (via proxy)" : ""}`;
      el.hudMode.textContent = state.vrMode ? "EN VIVO · VR" : "EN VIVO";
    }
  } else {
    el.statusText.textContent =
      state.vision.source === "webcam" && state.useProxy
        ? "Conectando con Webcam PC..."
        : `Sin conexión con ${state.ip} — conectate al Wi-Fi "Proyecto-RV" (o "tesina")`;
    el.hudMode.textContent = "SIN SEÑAL";
  }

  const gyroLabel = state.gyroEnabled ? "Giroscopio: Activo" : "Giroscopio: Desactivado";
  el.gyroToggleBtn.textContent = gyroLabel;
  el.gyroToggleBtn.setAttribute("aria-pressed", String(state.gyroEnabled));
  el.vrGyroBtn.textContent = state.gyroEnabled ? "Desactivar Giro" : "Activar Giroscopio";

  updateVisionUI();
  requestRender();
}

function updateVisionUI() {
  const v = state.vision;
  const alertHot = performance.now() < state.visionAlertUntil;

  el.visionBadge.classList.remove("ok", "warn", "alert");
  if (alertHot) {
    el.visionBadge.textContent = "¡ALERTA!";
    el.visionBadge.classList.add("alert");
  } else if (v.enabled) {
    el.visionBadge.textContent = v.streak > 0 ? `Mano ${v.streak}/${v.confirmFrames}` : "Activa";
    el.visionBadge.classList.add(v.streak > 0 ? "warn" : "ok");
  } else {
    el.visionBadge.textContent = "Inactiva";
  }

  el.visionToggleBtn.textContent = v.enabled ? "Detener IA" : "Activar IA";
  el.visionToggleBtn.classList.toggle("btn-danger", v.enabled);
  el.visionToggleBtn.classList.toggle("btn-primary", !v.enabled);
  el.visionToggleBtn.disabled = !state.useProxy;

  el.visionSourceSelect.value = v.source;
  el.visionSourceSelect.disabled = !state.useProxy;

  el.visionSoundBtn.textContent = v.sound ? "Sonido: ON" : "Sonido: OFF";
  el.visionSoundBtn.setAttribute("aria-pressed", String(v.sound));
  el.visionSoundBtn.disabled = !state.useProxy;
  el.visionTestBtn.disabled = !state.useProxy;

  if ("Notification" in window) {
    const perm = Notification.permission;
    el.visionNotifyBtn.textContent =
      perm === "granted" ? "Notif: ON" : perm === "denied" ? "Notif: Bloq" : "Notif. PC";
    el.visionNotifyBtn.setAttribute("aria-pressed", String(perm === "granted"));
  } else {
    el.visionNotifyBtn.disabled = true;
    el.visionNotifyBtn.textContent = "Sin Notif.";
  }

  if (!state.useProxy) {
    el.visionStatusText.textContent =
      window.location.protocol === "file:"
        ? "Abrí http://localhost:8080 en Chrome (no index.html directo) con python serve.py corriendo."
        : "No responde serve.py en este origen. Ejecutá python serve.py y abrí http://localhost:8080.";
  } else if (v.error) {
    el.visionStatusText.textContent = v.error;
  } else {
    el.visionStatusText.textContent = `${v.status} · MediaPipe Hands (${v.confirmFrames} frames).`;
  }

  if (v.lastAlert) {
    el.visionCaptureBox.hidden = false;
    const imgUrl = `${v.lastAlert.captureUrl}?id=${v.lastAlert.id}`;
    if (el.visionCaptureImg.dataset.alertId !== String(v.lastAlert.id)) {
      el.visionCaptureImg.dataset.alertId = String(v.lastAlert.id);
      el.visionCaptureImg.src = imgUrl;
      el.visionCaptureLink.href = imgUrl;
    }
    el.visionCaptureMeta.textContent =
      `Última: ${v.lastAlert.dateTime} · Pan ${v.lastAlert.pan}° · Tilt ${v.lastAlert.tilt}° · ` +
      `${Math.round(v.lastAlert.confidence * 100)}% (${v.lastAlert.source.toUpperCase()})`;
  } else {
    el.visionCaptureBox.hidden = true;
  }
}

async function detectLocalProxy() {
  if (!window.location.protocol.startsWith("http")) return false;
  try {
    const res = await fetch("/health", { cache: "no-store" });
    if (res.ok) {
      const data = await res.json();
      return Boolean(data && data.proxy);
    }
  } catch (_) {
    // Ejecutando sin serve.py (archivo local o servidor estático)
  }
  return false;
}

async function fetchInitialStatus() {
  if (state.demoMode) return;
  try {
    const url = buildEspUrl("/status");
    const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
    if (res.ok) {
      const data = await res.json();
      state.supportsAbsoluteAngles = true;
      if (typeof data.pan === "number") state.pan = clamp(data.pan, 0, 180);
      if (typeof data.tilt === "number") state.tilt = clamp(data.tilt, 0, 180);
      if (typeof data.light === "number") state.light = clamp(data.light, 0, 255);
      state.lastSentPan = state.pan;
      state.lastSentTilt = state.tilt;
      state.lastSentLight = state.light;
      updateUI();
      return;
    }
  } catch (_) {
    // Firmware anterior (tesina) sin /status: usamos pasos relativos go=up/down/left/right
  }
  state.supportsAbsoluteAngles = false;
}

function showVrToast(text, durationMs = 2000) {
  state.vrToastText = text;
  state.vrToastUntil = performance.now() + durationMs;
  requestRender();
}

function stopStreamImmediate() {
  clearTimeout(state.reconnectTimer);
  clearTimeout(state.streamStartTimer);
  // Asignar un GIF 1x1 fuerza a Chrome a cancelar inmediatamente la conexion MJPEG previa
  el.mjpegSource.src = BLANK_IMG_SRC;
  state.connected = false;
  updateUI();
}

function startStream(delayMs = 0) {
  clearTimeout(state.reconnectTimer);
  clearTimeout(state.streamStartTimer);
  if (state.demoMode || !isVideoAllowedHere()) {
    stopStreamImmediate();
    return;
  }

  state.connected = false;
  updateUI();
  const launch = () => {
    if (state.demoMode || !isVideoAllowedHere()) return;
    if (state.useProxy && state.vision.source === "webcam") {
      el.mjpegSource.src = `/webcam-stream?t=${Date.now()}`;
      return;
    }
    const extra = state.useProxy
      ? `client=${getClientRole()}&t=${Date.now()}`
      : `t=${Date.now()}`;
    el.mjpegSource.src = buildEspUrl("/stream", extra, 81);
  };

  if (delayMs > 0) {
    state.streamStartTimer = setTimeout(launch, delayMs);
  } else {
    launch();
  }
}

function applyVisionState(v, initial = false) {
  if (!v) return;
  const prevSource = state.vision.source;
  const wasAllowed = isVideoAllowedHere();

  state.vision = {
    ...state.vision,
    available: Boolean(v.available),
    enabled: Boolean(v.enabled),
    source: v.source === "webcam" ? "webcam" : "esp32",
    sound: v.sound !== false,
    streak: Number(v.streak || 0),
    confirmFrames: Number(v.confirmFrames || 4),
    status: v.status || "Inactiva",
    error: v.error || null,
    liveBoxes: Array.isArray(v.liveBoxes) ? v.liveBoxes : [],
    lastAlert: v.lastAlert || null,
  };

  if (v.lastAlert && typeof v.lastAlert.id === "number") {
    if (initial) {
      state.lastSeenAlertId = v.lastAlert.id;
    } else if (v.lastAlert.id > state.lastSeenAlertId) {
      state.lastSeenAlertId = v.lastAlert.id;
      const a = v.lastAlert;
      state.visionAlertText = `⚠ ¡MANO DETECTADA! · Pan ${a.pan}° · Tilt ${a.tilt}°`;
      state.visionAlertUntil = performance.now() + 4500;
      if (state.isMasterPc && "Notification" in window && Notification.permission === "granted") {
        try {
          new Notification("Proyecto-RV — ¡Mano levantada detectada!", {
            body: `Hora: ${a.ts} · Pan ${a.pan}° / Tilt ${a.tilt}° · Confianza ${Math.round(a.confidence * 100)}%`,
            tag: "proyecto-rv-alerta",
          });
        } catch (_) {
          // Ignorar fallo de notificacion
        }
      }
    }
  }

  if (!initial) {
    const nowAllowed = isVideoAllowedHere();
    if (prevSource !== state.vision.source || wasAllowed !== nowAllowed) {
      startStream(0);
    } else {
      updateUI();
    }
  }
}

async function sendVisionConfig(params) {
  if (!state.useProxy) return;
  const qs = new URLSearchParams(params).toString();
  try {
    const res = await fetch(`/vision/config?${qs}`, { cache: "no-store" });
    if (!res.ok) return;
    const data = await res.json();
    if (data.vision) applyVisionState(data.vision, false);
  } catch (_) {
    // Servidor local no disponible
  }
}

async function simulateVisionAlert() {
  if (!state.useProxy) return;
  try {
    const res = await fetch("/vision/simulate", { cache: "no-store" });
    if (!res.ok) return;
    const data = await res.json();
    if (data.vision) applyVisionState(data.vision, false);
  } catch (_) {
    // Servidor local no disponible
  }
}

async function requestDesktopNotifications() {
  if (!("Notification" in window)) return;
  if (Notification.permission === "default") {
    try {
      await Notification.requestPermission();
    } catch (_) {
      // Ignorar
    }
  }
  updateVisionUI();
}

async function pollDisplayMode(initial = false) {
  if (!state.useProxy) return;
  try {
    const res = await fetch("/display/mode", { cache: "no-store" });
    if (!res.ok) return;
    const data = await res.json();

    if (initial) {
      if (data.target) state.displayTarget = data.target;
      if (typeof data.calibrateSeq === "number") state.lastCalibrateSeq = data.calibrateSeq;
      if (typeof data.gyroEnabled === "boolean" && state.isMasterPc) {
        state.gyroEnabled = data.gyroEnabled;
      }
      if (data.vision) applyVisionState(data.vision, true);
      return;
    }

    if (data.target && data.target !== state.displayTarget) {
      const wasAllowed = isVideoAllowedHere();
      state.displayTarget = data.target;
      const nowAllowed = isVideoAllowedHere();
      if (wasAllowed !== nowAllowed) {
        // Pequena pausa al activar para dar tiempo al ESP32 a cerrar el socket anterior
        startStream(nowAllowed ? 220 : 0);
      } else {
        updateUI();
      }
    }

    if (
      typeof data.calibrateSeq === "number" &&
      data.calibrateSeq > state.lastCalibrateSeq
    ) {
      state.lastCalibrateSeq = data.calibrateSeq;
      if (!state.isMasterPc) {
        calibrateGyro(true);
        showVrToast("0° VR FIJADO (DESDE PC)", 2200);
      }
    }

    if (typeof data.gyroEnabled === "boolean" && data.gyroEnabled !== state.gyroEnabled) {
      applyGyroState(data.gyroEnabled, true);
    }

    if (data.vision) {
      applyVisionState(data.vision, false);
    }
  } catch (_) {
    // Ignorar error transitorio
  }
}

async function toggleMobileMode() {
  if (!state.useProxy || !state.isMasterPc) return;
  const nextTarget = state.displayTarget === "mobile" ? "pc" : "mobile";
  try {
    const res = await fetch(`/display/mode?target=${nextTarget}`, { cache: "no-store" });
    if (!res.ok) return;
    const data = await res.json();
    if (data.target) {
      state.displayTarget = data.target;
      startStream(data.target === "pc" ? 220 : 0);
    }
  } catch (_) {
    // Servidor local no disponible
  }
}

async function triggerRemoteCalibrate() {
  if (state.useProxy && state.isMasterPc) {
    try {
      const res = await fetch("/vr/calibrate", { cache: "no-store" });
      if (res.ok) {
        const data = await res.json();
        if (typeof data.calibrateSeq === "number") {
          state.lastCalibrateSeq = data.calibrateSeq;
        }
      }
    } catch (_) {
      // Ignorar fallo transitorio
    }
  }
  centerServos();
  showVrToast("0° VR ENVIADO AL CELULAR", 2000);
}

el.mjpegSource.addEventListener("load", () => {
  if (el.mjpegSource.src === BLANK_IMG_SRC || el.mjpegSource.naturalWidth <= 1) return;
  if (!state.demoMode && isVideoAllowedHere()) {
    state.connected = true;
    updateUI();
    if (state.vision.source !== "webcam") {
      fetchInitialStatus();
    }
  }
});

el.mjpegSource.addEventListener("error", () => {
  if (el.mjpegSource.src === BLANK_IMG_SRC) return;
  if (state.demoMode || !isVideoAllowedHere()) return;
  state.connected = false;
  updateUI();
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = setTimeout(() => startStream(0), CONFIG.reconnectDelayMs);
});

async function sendHttpAction(query, syncLocal = false) {
  if (state.demoMode) return;
  const url = buildEspUrl("/action", query);
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(CONFIG.commandTimeoutMs) });
    if (res.ok) {
      if (!state.connected) {
        state.connected = true;
        updateUI();
      }
      const text = await res.text();
      if (text.startsWith("{")) {
        state.supportsAbsoluteAngles = true;
        const data = JSON.parse(text);
        if (syncLocal) {
          if (typeof data.pan === "number") {
            state.pan = clamp(data.pan, 0, 180);
            state.lastSentPan = state.pan;
          }
          if (typeof data.tilt === "number") {
            state.tilt = clamp(data.tilt, 0, 180);
            state.lastSentTilt = state.tilt;
          }
          if (typeof data.light === "number") {
            state.light = clamp(data.light, 0, 255);
            state.lastSentLight = state.light;
          }
          updateUI();
        }
      }
    }
  } catch (_) {
    // Ignoramos timeouts aislados para mantener fluidez
  }
}

function scheduleServoSync() {
  const now = performance.now();
  const elapsed = now - state.lastCommandTs;
  if (elapsed >= CONFIG.throttleMs) {
    flushServoSync();
    return;
  }
  if (!state.pendingTimer) {
    state.pendingTimer = setTimeout(flushServoSync, CONFIG.throttleMs - elapsed);
  }
}

async function flushServoSync() {
  clearTimeout(state.pendingTimer);
  state.pendingTimer = null;

  if (state.demoMode) return;
  if (state.commandInFlight) {
    // Coalesce: al terminar el envio actual se despacha la ultima posicion deseada
    state.pendingSync = true;
    return;
  }

  const pan = Math.round(state.pan);
  const tilt = Math.round(state.tilt);
  const light = Math.round(state.light);

  const params = [];
  if (state.supportsAbsoluteAngles) {
    if (pan !== state.lastSentPan || tilt !== state.lastSentTilt) {
      params.push(`pan=${pan}`, `tilt=${tilt}`);
      state.lastSentPan = pan;
      state.lastSentTilt = tilt;
    }
  } else {
    // Compatibilidad con firmware original ("tesina") que solo acepta pasos de 10 grados
    const panDelta = pan - state.lastSentPan;
    const tiltDelta = tilt - state.lastSentTilt;
    const dirs = [];

    if (Math.abs(panDelta) >= 5) {
      if (panDelta > 0) {
        dirs.push("left");
        state.lastSentPan = clamp(state.lastSentPan + 10, 0, 180);
      } else {
        dirs.push("right");
        state.lastSentPan = clamp(state.lastSentPan - 10, 0, 180);
      }
    }

    if (Math.abs(tiltDelta) >= 5) {
      if (tiltDelta > 0) {
        dirs.push("up");
        state.lastSentTilt = clamp(state.lastSentTilt + 10, 0, 180);
      } else {
        dirs.push("down");
        state.lastSentTilt = clamp(state.lastSentTilt - 10, 0, 180);
      }
    }

    if (dirs.length > 0) {
      params.push(`go=${dirs.join("_")}`);
    }
    if (Math.abs(pan - state.lastSentPan) >= 5 || Math.abs(tilt - state.lastSentTilt) >= 5) {
      state.pendingSync = true;
    }
  }

  if (light !== state.lastSentLight) {
    params.push(`light=${light}`);
    state.lastSentLight = light;
  }

  if (params.length === 0) return;

  state.lastCommandTs = performance.now();
  state.commandInFlight = true;
  try {
    await sendHttpAction(params.join("&"), false);
  } finally {
    state.commandInFlight = false;
    if (state.pendingSync) {
      state.pendingSync = false;
      scheduleServoSync();
    }
  }
}

function setPose(pan, tilt) {
  state.pan = clamp(pan, 0, 180);
  state.tilt = clamp(tilt, 0, 180);
  updateUI();
  scheduleServoSync();
}

function stepGo(dir) {
  let nextPan = state.pan;
  let nextTilt = state.tilt;
  if (dir === "up") nextTilt = clamp(state.tilt + 10, 0, 180);
  if (dir === "down") nextTilt = clamp(state.tilt - 10, 0, 180);
  if (dir === "left") nextPan = clamp(state.pan + 10, 0, 180);
  if (dir === "right") nextPan = clamp(state.pan - 10, 0, 180);
  state.pan = nextPan;
  state.tilt = nextTilt;
  state.lastSentPan = Math.round(nextPan);
  state.lastSentTilt = Math.round(nextTilt);
  updateUI();
  sendHttpAction(`go=${encodeURIComponent(dir)}`, true);
}

function centerServos() {
  setPose(90, 90);
}

/* ========= Modo VR, Pantalla Completa y Wake Lock ========= */
async function requestWakeLock() {
  if (!("wakeLock" in navigator) || state.wakeLock) return;
  try {
    state.wakeLock = await navigator.wakeLock.request("screen");
    state.wakeLock.addEventListener("release", () => {
      state.wakeLock = null;
    });
  } catch (_) {
    // Algunos navegadores bloquean WakeLock sin gesto o bateria baja
  }
}

function releaseWakeLock() {
  if (state.wakeLock) {
    state.wakeLock.release().catch(() => {});
    state.wakeLock = null;
  }
}

async function toggleFullscreen(forceOn = null) {
  const isFs = Boolean(document.fullscreenElement);
  const wantFs = forceOn === null ? !isFs : forceOn;
  try {
    if (wantFs && !isFs) {
      await el.appShell.requestFullscreen();
    } else if (!wantFs && isFs) {
      await document.exitFullscreen();
    }
  } catch (_) {
    // iOS Safari no soporta Fullscreen API en divs
  }
}

function toggleVrMode(forceState = null) {
  state.vrMode = forceState === null ? !state.vrMode : forceState;
  if (state.vrMode) {
    requestWakeLock();
    if (screen.orientation && screen.orientation.lock) {
      screen.orientation.lock("landscape").catch(() => {});
    }
  } else {
    releaseWakeLock();
    toggleFullscreen(false);
  }
  updateUI();
}

/* ========= Giroscopio Web 3D (sin gimbal lock en visor VR) ========= */
function calibrateGyro(centerNow = true) {
  state.refAzimuth = null;
  state.refPitch = null;
  state.filteredPan = 90;
  state.filteredTilt = 90;
  if (centerNow) {
    setPose(90, 90);
  }
  el.gyroStatus.textContent = "0° calibrado: tu orientación actual es el centro (Pan 90° / Tilt 90°).";
  showVrToast("0° VR FIJADO", 1800);
}

function startCalibrateCountdown(seconds = 5) {
  clearInterval(state.countdownTimer);
  let remaining = seconds;
  showVrToast(`MIRÁ AL FRENTE... ${remaining}s`, 1200);
  state.countdownTimer = setInterval(() => {
    remaining -= 1;
    if (remaining > 0) {
      showVrToast(`MIRÁ AL FRENTE... ${remaining}s`, 1200);
    } else {
      clearInterval(state.countdownTimer);
      state.countdownTimer = null;
      calibrateGyro(true);
    }
  }, 1000);
}

function normalizeAngleDelta(delta) {
  let d = delta;
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return d;
}

/**
 * Convierte Euler Z-X'-Y'' de DeviceOrientationEvent al vector de mirada
 * saliendo por la parte trasera del telefono (-Z_dev) en coordenadas mundo (E, N, U),
 * evitando saltos de gimbal lock cuando el telefono esta vertical en un visor VR.
 */
function getGazeAzimuthAndPitchDeg(alphaDeg, betaDeg, gammaDeg) {
  const deg2rad = Math.PI / 180;
  const a = alphaDeg * deg2rad;
  const b = betaDeg * deg2rad;
  const g = gammaDeg * deg2rad;

  const cA = Math.cos(a);
  const sA = Math.sin(a);
  const cB = Math.cos(b);
  const sB = Math.sin(b);
  const cG = Math.cos(g);
  const sG = Math.sin(g);

  const vEast = -(cA * sG + sA * sB * cG);
  const vNorth = cA * sB * cG - sA * sG;
  const vUp = clamp(-cB * cG, -1, 1);

  const azimuthDeg = Math.atan2(vEast, vNorth) / deg2rad;
  const pitchDeg = Math.asin(vUp) / deg2rad;
  return { azimuthDeg, pitchDeg };
}

function handleDeviceOrientation(event) {
  if (!state.gyroEnabled) return;
  if (event.alpha === null || event.beta === null || event.gamma === null) return;

  const { azimuthDeg, pitchDeg } = getGazeAzimuthAndPitchDeg(
    event.alpha,
    event.beta,
    event.gamma
  );

  if (state.refAzimuth === null || state.refPitch === null) {
    state.refAzimuth = azimuthDeg;
    state.refPitch = pitchDeg;
    return;
  }

  // Girar cabeza a la derecha => azimuth aumenta => pan disminuye (servo right)
  // Agachar cabeza => pitch disminuye => tilt invertido para bajar la camara
  const yawDelta = normalizeAngleDelta(azimuthDeg - state.refAzimuth);
  const pitchDelta = pitchDeg - state.refPitch;

  const targetPan = clamp(90 - yawDelta, 0, 180);
  const targetTilt = clamp(90 - pitchDelta * CONFIG.tiltSensitivity, 0, 180);

  state.filteredPan = CONFIG.gyroAlpha * targetPan + (1 - CONFIG.gyroAlpha) * state.filteredPan;
  state.filteredTilt = CONFIG.gyroAlpha * targetTilt + (1 - CONFIG.gyroAlpha) * state.filteredTilt;

  if (
    Math.abs(state.filteredPan - state.pan) >= CONFIG.gyroDeadbandDeg ||
    Math.abs(state.filteredTilt - state.tilt) >= CONFIG.gyroDeadbandDeg
  ) {
    setPose(state.filteredPan, state.filteredTilt);
  }
}

async function syncGyroToServer(enabled) {
  if (!state.useProxy) return;
  try {
    await fetch(`/vr/gyro?enabled=${enabled ? "1" : "0"}`, { cache: "no-store" });
  } catch (_) {
    // Ignorar error transitorio
  }
}

function applyGyroState(enabled, fromRemote = false) {
  if (state.isMasterPc && state.useProxy) {
    state.gyroEnabled = Boolean(enabled);
    el.gyroStatus.textContent = state.gyroEnabled
      ? "Giroscopio del celular ACTIVO (sincronizado con esta PC)."
      : "Giroscopio desactivado (control manual desde PC).";
    updateUI();
    return;
  }

  if (!enabled) {
    state.gyroEnabled = false;
    window.removeEventListener("deviceorientation", handleDeviceOrientation);
    el.gyroStatus.textContent = fromRemote
      ? "Giroscopio desactivado desde la PC."
      : "Giroscopio desactivado.";
    if (fromRemote) showVrToast("GIROSCOPIO DESACTIVADO (PC)", 2000);
    updateUI();
    return;
  }

  // En iOS la primera activacion requiere permiso por toque directo en el iPhone
  if (
    fromRemote &&
    typeof DeviceOrientationEvent !== "undefined" &&
    typeof DeviceOrientationEvent.requestPermission === "function" &&
    !state.gyroPermitted
  ) {
    el.gyroStatus.textContent = "Tocá 'Activar Giroscopio' una vez en el iPhone para dar permiso a iOS.";
    showVrToast("TOCÁ ACTIVAR GIRO EN EL IPHONE", 2500);
    syncGyroToServer(false);
    updateUI();
    return;
  }

  state.gyroEnabled = true;
  calibrateGyro(true);
  window.addEventListener("deviceorientation", handleDeviceOrientation);
  if (fromRemote) showVrToast("GIROSCOPIO ACTIVO (PC)", 2000);
  updateUI();
}

async function toggleGyro() {
  // Desde la PC maestra el boton activa o desactiva el giroscopio del celular
  if (state.isMasterPc && state.useProxy) {
    const next = !state.gyroEnabled;
    applyGyroState(next, false);
    await syncGyroToServer(next);
    return;
  }

  if (state.gyroEnabled) {
    applyGyroState(false, false);
    await syncGyroToServer(false);
    return;
  }

  if (!window.DeviceOrientationEvent) {
    el.gyroStatus.textContent = "Este navegador o dispositivo no expone DeviceOrientationEvent.";
    return;
  }

  if (!window.isSecureContext && window.location.hostname !== "localhost") {
    el.gyroStatus.textContent =
      "Contexto HTTP no seguro: en Chrome móvil habilitá #unsafely-treat-insecure-origin-as-secure o usá HTTPS.";
  }

  try {
    if (typeof DeviceOrientationEvent.requestPermission === "function") {
      const perm = await DeviceOrientationEvent.requestPermission();
      if (perm !== "granted") {
        el.gyroStatus.textContent = "Permiso de movimiento denegado por el usuario.";
        return;
      }
    }
    state.gyroPermitted = true;
    applyGyroState(true, false);
    await syncGyroToServer(true);
  } catch (err) {
    el.gyroStatus.textContent = `No se pudo activar el giroscopio: ${err.message}`;
  }
}

/* ========= Renderizado de Canvas (Normal, VR Split-Screen y Demo) ========= */
function drawDemoScene(targetCtx, x, y, w, h, eyeOffsetPx = 0) {
  targetCtx.save();
  targetCtx.beginPath();
  targetCtx.rect(x, y, w, h);
  targetCtx.clip();

  const lightBoost = state.light / 255;
  const skyGrad = targetCtx.createLinearGradient(x, y, x, y + h);
  skyGrad.addColorStop(0, `rgb(${15 + lightBoost * 30}, ${28 + lightBoost * 35}, ${54 + lightBoost * 40})`);
  skyGrad.addColorStop(1, `rgb(${10 + lightBoost * 25}, ${14 + lightBoost * 25}, ${22 + lightBoost * 30})`);
  targetCtx.fillStyle = skyGrad;
  targetCtx.fillRect(x, y, w, h);

  // Al mirar a la izquierda (pan > 90), el mundo se desplaza a la derecha (+X)
  const panShift = ((state.pan - 90) / 90) * (w * 0.45) + eyeOffsetPx;
  const tiltShift = ((state.tilt - 90) / 90) * (h * 0.45);
  const cx = x + w / 2 + panShift;
  const cy = y + h / 2 + tiltShift;

  // Grilla de horizonte simulada
  targetCtx.strokeStyle = `rgba(56, 189, 248, ${0.22 + lightBoost * 0.25})`;
  targetCtx.lineWidth = 1;
  const step = Math.max(24, Math.floor(w / 10));
  for (let gx = -w; gx <= w * 2; gx += step) {
    targetCtx.beginPath();
    targetCtx.moveTo(x + gx + (panShift % step), y);
    targetCtx.lineTo(x + gx + (panShift % step), y + h);
    targetCtx.stroke();
  }
  for (let gy = -h; gy <= h * 2; gy += step) {
    targetCtx.beginPath();
    targetCtx.moveTo(x, y + gy + (tiltShift % step));
    targetCtx.lineTo(x + w, y + gy + (tiltShift % step));
    targetCtx.stroke();
  }

  // Linea de horizonte y blanco de referencia
  targetCtx.strokeStyle = "#38bdf8";
  targetCtx.lineWidth = 2;
  targetCtx.beginPath();
  targetCtx.moveTo(x, cy);
  targetCtx.lineTo(x + w, cy);
  targetCtx.stroke();

  targetCtx.strokeStyle = "#22c55e";
  targetCtx.beginPath();
  targetCtx.arc(cx, cy, Math.min(w, h) * 0.1, 0, Math.PI * 2);
  targetCtx.stroke();

  targetCtx.fillStyle = "rgba(232, 238, 248, 0.85)";
  targetCtx.font = "600 13px monospace";
  targetCtx.fillText("SIMULACIÓN ESP32-CAM (640x480)", x + 14, y + h - 16);
  targetCtx.restore();
}

function drawStreamFit(targetCtx, img, x, y, w, h) {
  targetCtx.save();
  targetCtx.beginPath();
  targetCtx.rect(x, y, w, h);
  targetCtx.clip();
  targetCtx.fillStyle = "#000";
  targetCtx.fillRect(x, y, w, h);

  const rot = state.vision.source === "webcam" ? 0 : state.rotationDeg;
  const swapped = rot === 90 || rot === 270;
  const effW = swapped ? img.naturalHeight : img.naturalWidth;
  const effH = swapped ? img.naturalWidth : img.naturalHeight;
  const imgRatio = effW / effH;
  const boxRatio = w / h;

  let fitW = w;
  let fitH = h;
  if (imgRatio > boxRatio) {
    fitH = w / imgRatio;
  } else {
    fitW = h * imgRatio;
  }

  targetCtx.save();
  targetCtx.translate(x + w / 2, y + h / 2);
  if (rot !== 0) {
    targetCtx.rotate((rot * Math.PI) / 180);
  }
  const drawW = swapped ? fitH : fitW;
  const drawH = swapped ? fitW : fitH;
  targetCtx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);
  targetCtx.restore();

  // Dibujar recuadros de manos detectadas alineados al area visible de la imagen
  if (state.vision.enabled && state.vision.liveBoxes.length > 0) {
    const imgLeft = x + (w - fitW) / 2;
    const imgTop = y + (h - fitH) / 2;
    for (const box of state.vision.liveBoxes) {
      const bx = imgLeft + box.x * fitW;
      const by = imgTop + box.y * fitH;
      const bw = box.w * fitW;
      const bh = box.h * fitH;
      targetCtx.strokeStyle = box.raised ? "#22c55e" : "#f59e0b";
      targetCtx.lineWidth = box.raised ? 3 : 2;
      targetCtx.strokeRect(bx, by, bw, bh);

      const lbl = box.raised
        ? `MANO ↑ ${Math.round((box.confidence || 0) * 100)}%`
        : `Mano (${box.fingers || 0}d)`;
      targetCtx.font = "700 11px ui-monospace, SFMono-Regular, Consolas, monospace";
      targetCtx.fillStyle = box.raised ? "#22c55e" : "#fde68a";
      targetCtx.fillText(lbl, bx + 2, Math.max(imgTop + 14, by - 5));
    }
  }

  targetCtx.restore();
}

function drawNoSignal(targetCtx, x, y, w, h) {
  targetCtx.fillStyle = "#090d14";
  targetCtx.fillRect(x, y, w, h);
  targetCtx.fillStyle = "#93a4bf";
  targetCtx.font = "600 14px system-ui, sans-serif";
  targetCtx.textAlign = "center";
  if (!isVideoAllowedHere()) {
    if (state.isMasterPc) {
      targetCtx.fillStyle = "#fde68a";
      targetCtx.fillText("Modo Móvil activo — video derivado al celular", x + w / 2, y + h / 2 - 8);
      targetCtx.fillStyle = "#93a4bf";
      targetCtx.font = "12px system-ui, sans-serif";
      targetCtx.fillText("Los controles de servos, luz y serie siguen activos desde esta PC", x + w / 2, y + h / 2 + 16);
    } else {
      targetCtx.fillStyle = "#fde68a";
      targetCtx.fillText("Pantalla asignada a la PC", x + w / 2, y + h / 2 - 8);
      targetCtx.fillStyle = "#93a4bf";
      targetCtx.font = "12px system-ui, sans-serif";
      targetCtx.fillText('Activá "Modo Móvil" en la PC para ver la cámara aquí', x + w / 2, y + h / 2 + 16);
    }
  } else {
    targetCtx.fillText(`Esperando stream en ${state.ip}:81/stream`, x + w / 2, y + h / 2 - 8);
    targetCtx.font = "12px system-ui, sans-serif";
    targetCtx.fillText('Conectate al Wi-Fi "Proyecto-RV" o activá "Modo Demo"', x + w / 2, y + h / 2 + 16);
  }
  targetCtx.textAlign = "start";
}

function formatSecurityTimestamp(now) {
  const pad = (n) => String(n).padStart(2, "0");
  const dateStr = `${pad(now.getDate())}/${pad(now.getMonth() + 1)}/${now.getFullYear()}`;
  const timeStr = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  return `${dateStr} ${timeStr}`;
}

function drawSecurityClock(targetCtx, x, y, w, h, hasLiveFrame) {
  const now = new Date();
  const compact = w < 380;
  const label = state.demoMode
    ? "DEMO"
    : hasLiveFrame
      ? "REC"
      : !isVideoAllowedHere()
        ? "STANDBY"
        : "OFF";
  const text = compact
    ? `${label} ${formatSecurityTimestamp(now).split(" ")[1]}`
    : `CAM-01 · ${label}  ${formatSecurityTimestamp(now)}`;

  targetCtx.save();
  targetCtx.font = compact
    ? "600 11px ui-monospace, SFMono-Regular, Consolas, monospace"
    : "600 12px ui-monospace, SFMono-Regular, Consolas, monospace";

  const metrics = targetCtx.measureText(text);
  const padX = 8;
  const dotSpace = 12;
  const boxW = metrics.width + padX * 2 + dotSpace;
  const boxH = compact ? 22 : 24;
  const boxX = x + w - boxW - 10;
  const boxY = y + 10;

  targetCtx.fillStyle = "rgba(7, 10, 16, 0.74)";
  targetCtx.strokeStyle = "rgba(255, 255, 255, 0.16)";
  targetCtx.lineWidth = 1;
  targetCtx.beginPath();
  if (typeof targetCtx.roundRect === "function") {
    targetCtx.roundRect(boxX, boxY, boxW, boxH, 6);
  } else {
    targetCtx.rect(boxX, boxY, boxW, boxH);
  }
  targetCtx.fill();
  targetCtx.stroke();

  // Punto indicador parpadeante estilo camara de seguridad
  const blinkOn = now.getSeconds() % 2 === 0;
  let dotColor = "#64748b";
  if (hasLiveFrame) dotColor = blinkOn ? "#ef4444" : "#7f1d1d";
  else if (state.demoMode || !isVideoAllowedHere()) dotColor = "#f59e0b";

  targetCtx.fillStyle = dotColor;
  targetCtx.beginPath();
  targetCtx.arc(boxX + padX + 3, boxY + boxH / 2, 3.5, 0, Math.PI * 2);
  targetCtx.fill();

  targetCtx.fillStyle = "#f1f5f9";
  targetCtx.textBaseline = "middle";
  targetCtx.fillText(text, boxX + padX + dotSpace, boxY + boxH / 2 + 0.5);

  // Banner temporal de calibracion / cuenta regresiva visible dentro del visor VR
  if (state.vrToastText && performance.now() < state.vrToastUntil) {
    const toastFont = compact
      ? "700 13px system-ui, sans-serif"
      : "700 16px system-ui, sans-serif";
    targetCtx.font = toastFont;
    const tw = targetCtx.measureText(state.vrToastText).width;
    const tPadX = 14;
    const tBoxW = tw + tPadX * 2;
    const tBoxH = compact ? 30 : 36;
    const tBoxX = x + (w - tBoxW) / 2;
    const tBoxY = y + h * 0.22;

    targetCtx.fillStyle = "rgba(16, 185, 129, 0.88)";
    targetCtx.beginPath();
    if (typeof targetCtx.roundRect === "function") {
      targetCtx.roundRect(tBoxX, tBoxY, tBoxW, tBoxH, 8);
    } else {
      targetCtx.rect(tBoxX, tBoxY, tBoxW, tBoxH);
    }
    targetCtx.fill();

    targetCtx.fillStyle = "#041b12";
    targetCtx.textAlign = "center";
    targetCtx.fillText(state.vrToastText, x + w / 2, tBoxY + tBoxH / 2 + 0.5);
    targetCtx.textAlign = "start";
  }

  // Banner de ALERTA DE RESCATE (visible en pantalla normal y en ambos ojos del Modo VR)
  if (state.visionAlertText && performance.now() < state.visionAlertUntil) {
    const alertFont = compact
      ? "700 12px system-ui, sans-serif"
      : "700 15px system-ui, sans-serif";
    targetCtx.font = alertFont;
    const alertLabel = compact ? "⚠ ¡MANO DETECTADA!" : state.visionAlertText;
    const aw = targetCtx.measureText(alertLabel).width;
    const aPadX = 14;
    const aBoxW = Math.min(w - 16, aw + aPadX * 2);
    const aBoxH = compact ? 30 : 36;
    const aBoxX = x + (w - aBoxW) / 2;
    const aBoxY = y + h * 0.12;
    const pulse = Math.floor(performance.now() / 350) % 2 === 0;

    targetCtx.fillStyle = pulse ? "rgba(220, 38, 38, 0.92)" : "rgba(185, 28, 28, 0.85)";
    targetCtx.strokeStyle = "#fef08a";
    targetCtx.lineWidth = 2;
    targetCtx.beginPath();
    if (typeof targetCtx.roundRect === "function") {
      targetCtx.roundRect(aBoxX, aBoxY, aBoxW, aBoxH, 8);
    } else {
      targetCtx.rect(aBoxX, aBoxY, aBoxW, aBoxH);
    }
    targetCtx.fill();
    targetCtx.stroke();

    targetCtx.fillStyle = "#ffffff";
    targetCtx.textAlign = "center";
    targetCtx.fillText(alertLabel, x + w / 2, aBoxY + aBoxH / 2 + 0.5);
    targetCtx.textAlign = "start";
  }

  targetCtx.restore();
}

function renderFrame() {
  state.rafId = null;

  const rect = el.viewerStage.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const targetW = Math.max(1, Math.floor(rect.width * dpr));
  const targetH = Math.max(1, Math.floor(rect.height * dpr));

  if (el.viewerCanvas.width !== targetW || el.viewerCanvas.height !== targetH) {
    el.viewerCanvas.width = targetW;
    el.viewerCanvas.height = targetH;
  }

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const w = rect.width;
  const h = rect.height;

  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, w, h);

  const hasLiveFrame =
    !state.demoMode &&
    isVideoAllowedHere() &&
    state.connected &&
    el.mjpegSource.complete &&
    el.mjpegSource.naturalWidth > 1;

  if (state.vrMode) {
    const gap = state.vrSeparationPx;
    const eyeW = Math.max(1, (w - gap) / 2);
    if (state.demoMode) {
      drawDemoScene(ctx, 0, 0, eyeW, h, -6);
      drawDemoScene(ctx, eyeW + gap, 0, eyeW, h, 6);
    } else if (hasLiveFrame) {
      drawStreamFit(ctx, el.mjpegSource, 0, 0, eyeW, h);
      drawStreamFit(ctx, el.mjpegSource, eyeW + gap, 0, eyeW, h);
    } else {
      drawNoSignal(ctx, 0, 0, eyeW, h);
      drawNoSignal(ctx, eyeW + gap, 0, eyeW, h);
    }
    drawSecurityClock(ctx, 0, 0, eyeW, h, hasLiveFrame);
    drawSecurityClock(ctx, eyeW + gap, 0, eyeW, h, hasLiveFrame);
    ctx.fillStyle = "#05070b";
    ctx.fillRect(eyeW, 0, gap, h);
  } else {
    if (state.demoMode) {
      drawDemoScene(ctx, 0, 0, w, h);
    } else if (hasLiveFrame) {
      drawStreamFit(ctx, el.mjpegSource, 0, 0, w, h);
    } else {
      drawNoSignal(ctx, 0, 0, w, h);
    }
    drawSecurityClock(ctx, 0, 0, w, h, hasLiveFrame);
  }

  state.needsRender = false;

  // Solo animamos en bucle continuo cuando hay un stream MJPEG vivo
  if (hasLiveFrame) {
    state.rafId = requestAnimationFrame(renderFrame);
  }
}

/* ========= Monitor Serie USB (via serve.py) ========= */
function updateSerialUI() {
  el.serialBadge.textContent = state.serialConnected ? state.serialPort : "Cerrado";
  el.serialBadge.classList.toggle("ok", state.serialConnected);
  el.serialToggleBtn.textContent = state.serialConnected ? "Cerrar" : "Abrir";
  el.serialToggleBtn.classList.toggle("btn-danger", state.serialConnected);
  el.serialToggleBtn.classList.toggle("btn-primary", !state.serialConnected);
  el.serialResetBtn.disabled = !state.serialConnected;
  el.serialPortSelect.disabled = state.serialConnected;
}

function appendSerialLines(items) {
  if (!items || items.length === 0) return;
  const nearBottom =
    el.serialConsole.scrollHeight - el.serialConsole.scrollTop - el.serialConsole.clientHeight < 36;

  for (const item of items) {
    state.serialBuffer.push(`[${item.ts}] ${item.text}`);
  }
  if (state.serialBuffer.length > 250) {
    state.serialBuffer.splice(0, state.serialBuffer.length - 250);
  }
  el.serialConsole.textContent = state.serialBuffer.join("\n");
  if (nearBottom) {
    el.serialConsole.scrollTop = el.serialConsole.scrollHeight;
  }
}

async function refreshSerialPorts() {
  if (!state.useProxy) {
    el.serialConsole.textContent = "Ejecutá python serve.py para habilitar el Monitor Serie USB.";
    return;
  }
  try {
    const res = await fetch("/serial/ports", { cache: "no-store" });
    if (!res.ok) return;
    const data = await res.json();
    const ports = Array.isArray(data.ports) ? data.ports : [];
    const current = el.serialPortSelect.value || data.port || "";

    el.serialPortSelect.innerHTML = "";
    if (ports.length === 0) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "Sin puertos COM";
      el.serialPortSelect.appendChild(opt);
    } else {
      for (const p of ports) {
        const opt = document.createElement("option");
        opt.value = p;
        opt.textContent = p;
        el.serialPortSelect.appendChild(opt);
      }
      if (ports.includes(current)) {
        el.serialPortSelect.value = current;
      }
    }

    state.serialConnected = Boolean(data.connected);
    state.serialPort = data.port || "";
    updateSerialUI();
    if (state.serialConnected) startSerialPolling();
  } catch (_) {
    // Ignorar fallo transitorio
  }
}

function startSerialPolling() {
  clearInterval(state.serialPollTimer);
  pollSerialLogs();
  state.serialPollTimer = setInterval(pollSerialLogs, 350);
}

function stopSerialPolling() {
  clearInterval(state.serialPollTimer);
  state.serialPollTimer = null;
}

async function pollSerialLogs() {
  if (!state.useProxy) return;
  try {
    const res = await fetch(`/serial/logs?after=${state.serialSeq}`, { cache: "no-store" });
    if (!res.ok) return;
    const snap = await res.json();
    if (typeof snap.nextSeq === "number") {
      state.serialSeq = snap.nextSeq;
    }
    if (Array.isArray(snap.lines) && snap.lines.length > 0) {
      appendSerialLines(snap.lines);
    }
    if (!snap.connected && state.serialConnected) {
      state.serialConnected = false;
      state.serialPort = "";
      stopSerialPolling();
      updateSerialUI();
    }
  } catch (_) {
    // Servidor local reiniciandose o cerrado
  }
}

async function toggleSerialConnection() {
  if (!state.useProxy) {
    el.serialConsole.textContent = "Iniciá python serve.py para abrir puertos COM.";
    return;
  }

  if (state.serialConnected) {
    await fetch("/serial/disconnect", { cache: "no-store" }).catch(() => {});
    state.serialConnected = false;
    state.serialPort = "";
    stopSerialPolling();
    await pollSerialLogs();
    updateSerialUI();
    return;
  }

  const port = el.serialPortSelect.value;
  if (!port) {
    await refreshSerialPorts();
    if (!el.serialPortSelect.value) {
      el.serialConsole.textContent = "No se detectó ningún puerto COM conectado por USB.";
      return;
    }
  }

  const chosenPort = el.serialPortSelect.value;
  try {
    const res = await fetch(`/serial/connect?port=${encodeURIComponent(chosenPort)}&baud=115200`, {
      cache: "no-store",
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      appendSerialLines([{ ts: new Date().toLocaleTimeString(), text: data.message || "Error al abrir puerto" }]);
      return;
    }
    state.serialConnected = true;
    state.serialPort = chosenPort;
    updateSerialUI();
    startSerialPolling();
  } catch (err) {
    appendSerialLines([{ ts: new Date().toLocaleTimeString(), text: `Error de red: ${err.message}` }]);
  }
}

async function resetEspViaSerial() {
  if (!state.serialConnected) return;
  await fetch("/serial/reset", { cache: "no-store" }).catch(() => {});
  pollSerialLogs();
}

async function clearSerialConsole() {
  state.serialBuffer = [];
  el.serialConsole.textContent = "";
  if (state.useProxy) {
    await fetch("/serial/clear", { cache: "no-store" }).catch(() => {});
  }
}

/* ========= Eventos UI ========= */
function connectToIp() {
  state.ip = el.ipInput.value.trim() || CONFIG.defaultIp;
  el.ipInput.value = state.ip;
  localStorage.setItem("proyecto_rv_ip", state.ip);
  state.demoMode = false;
  startStream();
}

el.connectBtn.addEventListener("click", connectToIp);
el.rotateBtn.addEventListener("click", () => {
  state.rotationDeg = (state.rotationDeg + 90) % 360;
  localStorage.setItem("proyecto_rv_rotation", String(state.rotationDeg));
  if (state.useProxy) {
    sendVisionConfig({ rotation: String(state.rotationDeg) });
  }
  updateUI();
});
el.mobileModeBtn.addEventListener("click", toggleMobileMode);
el.remoteCalibrateBtn.addEventListener("click", triggerRemoteCalibrate);
el.visionToggleBtn.addEventListener("click", () => {
  sendVisionConfig({
    enabled: state.vision.enabled ? "0" : "1",
    rotation: String(state.rotationDeg),
  });
});
el.visionSourceSelect.addEventListener("change", (e) => {
  state.demoMode = false;
  sendVisionConfig({
    source: e.target.value,
    rotation: String(state.rotationDeg),
  });
});
el.visionSoundBtn.addEventListener("click", () => {
  sendVisionConfig({ sound: state.vision.sound ? "0" : "1" });
});
el.visionNotifyBtn.addEventListener("click", requestDesktopNotifications);
el.visionTestBtn.addEventListener("click", simulateVisionAlert);
el.ipInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") connectToIp();
});

el.demoBtn.addEventListener("click", () => {
  state.demoMode = !state.demoMode;
  startStream();
});

el.vrBtn.addEventListener("click", () => toggleVrMode());
el.vrExitBtn.addEventListener("click", () => toggleVrMode(false));
el.vrFullscreenBtn.addEventListener("click", () => toggleFullscreen());
el.fullscreenBtn.addEventListener("click", () => toggleFullscreen());
el.vrCalibrateBtn.addEventListener("click", () => calibrateGyro(true));
el.vrCalibrate5sBtn.addEventListener("click", () => startCalibrateCountdown(5));
el.calibrateBtn.addEventListener("click", () => calibrateGyro(true));
el.gyroToggleBtn.addEventListener("click", toggleGyro);
el.vrGyroBtn.addEventListener("click", toggleGyro);
el.serialRefreshBtn.addEventListener("click", refreshSerialPorts);
el.serialToggleBtn.addEventListener("click", toggleSerialConnection);
el.serialResetBtn.addEventListener("click", resetEspViaSerial);
el.serialClearBtn.addEventListener("click", clearSerialConsole);

el.panSlider.addEventListener("input", (e) => setPose(Number(e.target.value), state.tilt));
el.tiltSlider.addEventListener("input", (e) => setPose(state.pan, Number(e.target.value)));
el.lightSlider.addEventListener("input", (e) => {
  state.light = clamp(Number(e.target.value), 0, 255);
  updateUI();
  scheduleServoSync();
});

el.separationSlider.addEventListener("input", (e) => {
  state.vrSeparationPx = clamp(Number(e.target.value), 0, 40);
  updateUI();
});

document.querySelectorAll("[data-go]").forEach((btn) => {
  btn.addEventListener("click", () => stepGo(btn.dataset.go));
});
el.centerBtn.addEventListener("click", centerServos);

// Arrastre con mouse o tactil sobre el visor
el.viewerStage.addEventListener("pointerdown", (e) => {
  if (e.target.closest("button")) return;
  state.dragging = true;
  state.dragLastX = e.clientX;
  state.dragLastY = e.clientY;
  el.viewerStage.setPointerCapture(e.pointerId);
});

el.viewerStage.addEventListener("pointermove", (e) => {
  if (!state.dragging) return;
  const dx = e.clientX - state.dragLastX;
  const dy = e.clientY - state.dragLastY;
  state.dragLastX = e.clientX;
  state.dragLastY = e.clientY;
  setPose(state.pan - dx * 0.35, state.tilt - dy * 0.35);
});

el.viewerStage.addEventListener("pointerup", () => {
  state.dragging = false;
});
el.viewerStage.addEventListener("pointercancel", () => {
  state.dragging = false;
});

// Atajos de teclado (con limitacion de repeticion a 10 Hz)
window.addEventListener("keydown", (e) => {
  if (
    document.activeElement === el.ipInput ||
    document.activeElement === el.serialPortSelect ||
    document.activeElement === el.visionSourceSelect
  ) {
    return;
  }
  const key = e.key.toLowerCase();
  const dirMap = {
    w: "up",
    arrowup: "up",
    s: "down",
    arrowdown: "down",
    a: "left",
    arrowleft: "left",
    d: "right",
    arrowright: "right",
  };

  if (dirMap[key]) {
    e.preventDefault();
    const now = performance.now();
    if (e.repeat && now - state.lastKeyStepTs < CONFIG.throttleMs) return;
    state.lastKeyStepTs = now;
    stepGo(dirMap[key]);
  } else if (key === "r") {
    centerServos();
  } else if (key === "c") {
    triggerRemoteCalibrate();
  } else if (key === "v") {
    toggleVrMode();
  } else if (key === "f") {
    toggleFullscreen();
  } else if (e.key === "Escape" && state.vrMode) {
    toggleVrMode(false);
  }
});

if (typeof ResizeObserver === "function") {
  new ResizeObserver(() => requestRender()).observe(el.viewerStage);
}

/* ========= Inicializacion ========= */
async function attachLocalProxy() {
  state.useProxy = true;
  await pollDisplayMode(true);
  if (state.isMasterPc) {
    sendVisionConfig({ rotation: String(state.rotationDeg) });
  }
  clearInterval(state.displayPollTimer);
  state.displayPollTimer = setInterval(() => pollDisplayMode(false), CONFIG.displayPollMs);
  refreshSerialPorts();
  updateUI();
  updateSerialUI();
  startStream(0);
}

(async function init() {
  el.ipInput.value = state.ip;
  const proxyReady = await detectLocalProxy();
  if (proxyReady) {
    await attachLocalProxy();
  } else {
    updateUI();
    updateSerialUI();
    startStream(0);
    // Si se abrio por HTTP antes de que termine de arrancar serve.py, reintenta automaticamente
    if (window.location.protocol.startsWith("http")) {
      const retryTimer = setInterval(async () => {
        if (await detectLocalProxy()) {
          clearInterval(retryTimer);
          await attachLocalProxy();
        }
      }, 2000);
    }
  }

  // Mantiene actualizado el reloj estilo CCTV cada segundo cuando no hay stream continuo
  setInterval(() => {
    if (state.rafId === null) requestRender();
  }, 1000);
})();
