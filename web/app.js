/**
 * Proyecto-RV — Cliente Web (Chrome) para ESP32-CAM
 * Conecta por HTTP al stream MJPEG (:81/stream) y comandos (:80/action),
 * e incluye modo Demo, VR Split-Screen y giroscopio 3D sin gimbal lock.
 */

const BLANK_IMG_SRC =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

const CONFIG = {
  defaultIp: "192.168.4.1",
  centerPan: 90,
  centerTilt: 45,
  throttleMs: 100, // ~10 Hz para no saturar el ESP32
  commandTimeoutMs: 1800,
  gyroAlpha: 0.15, // Filtro pasa-bajos
  gyroDeadbandDeg: 3, // Zona muerta
  tiltSensitivity: 1.5,
  reconnectDelayMs: 3000,
  displayPollMs: 250,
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
  lastPoseSeq: 0,
  localPoseLockUntil: 0,
  forcePoseSync: false,
  forceLightSync: false,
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
  lastNonZeroLight: 255,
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
    recentAlerts: [],
  },
  lastSeenAlertId: 0,
  visionAlertText: "",
  visionAlertUntil: 0,
  twinVisible: true,
  twinClearedAlertId: 0,
};

const el = {
  appShell: document.getElementById("appShell"),
  mainGrid: document.getElementById("mainGrid"),
  statusDot: document.getElementById("statusDot"),
  statusText: document.getElementById("statusText"),
  ipInput: document.getElementById("ipInput"),
  connectBtn: document.getElementById("connectBtn"),
  rotateBtn: document.getElementById("rotateBtn"),
  mobileModeBtn: document.getElementById("mobileModeBtn"),
  remoteCalibrateBtn: document.getElementById("remoteCalibrateBtn"),
  demoBtn: document.getElementById("demoBtn"),
  demoScenarioBtn: document.getElementById("demoScenarioBtn"),
  reportBtn: document.getElementById("reportBtn"),
  twinToggleBtn: document.getElementById("twinToggleBtn"),
  vrBtn: document.getElementById("vrBtn"),
  viewerStage: document.getElementById("viewerStage"),
  viewerCanvas: document.getElementById("viewerCanvas"),
  mjpegSource: document.getElementById("mjpegSource"),
  twinCard: document.getElementById("twinCard"),
  twinStage: document.getElementById("twinStage"),
  twinCanvas: document.getElementById("twinCanvas"),
  twinPoseBadge: document.getElementById("twinPoseBadge"),
  twinResetViewBtn: document.getElementById("twinResetViewBtn"),
  twinClearPinsBtn: document.getElementById("twinClearPinsBtn"),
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
const gimbalTwin =
  state.isMasterPc && el.twinCanvas && typeof window.GimbalTwin3D === "function"
    ? new window.GimbalTwin3D(el.twinCanvas)
    : null;

function playDemoRescueChime() {
  if (!state.vision.sound) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ac = new AudioCtx();
    const t0 = ac.currentTime;
    const playTone = (freq, start, dur) => {
      const osc = ac.createOscillator();
      const gain = ac.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, start);
      gain.gain.setValueAtTime(0.08, start);
      gain.gain.exponentialRampToValueAtTime(0.001, start + dur);
      osc.connect(gain);
      gain.connect(ac.destination);
      osc.start(start);
      osc.stop(start + dur);
    };
    playTone(880, t0, 0.14);
    playTone(1320, t0 + 0.13, 0.22);
    setTimeout(() => ac.close().catch(() => {}), 500);
  } catch (_) {
    // Navegador sin gesto previo o sin Web Audio
  }
}

const demoWorld =
  typeof window.DemoWorld3D === "function"
    ? new window.DemoWorld3D({
        onTargetFound: (alertObj, scenario, summary) => {
          playDemoRescueChime();
          state.visionAlertText = `✓ RESCATE ${summary.found}/${summary.total} · ${alertObj.label}`;
          state.visionAlertUntil = performance.now() + 3000;
          updateTwinUI();
        },
      })
    : null;

async function syncDemoToServer(enabled, scenario = null) {
  if (!state.useProxy) return;
  const params = new URLSearchParams();
  if (typeof enabled === "boolean") params.set("enabled", enabled ? "1" : "0");
  if (scenario === 1 || scenario === 2) params.set("scenario", String(scenario));
  try {
    await fetch(`/demo/state?${params.toString()}`, { cache: "no-store" });
  } catch (_) {
    // Ignorar error transitorio
  }
}

function setDemoScenario(id, fromRemote = false) {
  if (!demoWorld) return;
  if (!demoWorld.setScenario(id)) return;
  const sc = demoWorld.getScenario();
  state.visionAlertText = "";
  state.visionAlertUntil = 0;
  state.pan = CONFIG.centerPan;
  state.tilt = CONFIG.centerTilt;
  state.lastSentPan = CONFIG.centerPan;
  state.lastSentTilt = CONFIG.centerTilt;
  if (!fromRemote) {
    state.localPoseLockUntil = performance.now() + 900;
    state.forcePoseSync = true;
    syncDemoToServer(state.demoMode, sc.id);
    scheduleServoSync();
  }
  showVrToast(`ESCENARIO ${sc.id}: ${sc.name.toUpperCase()}`, 1800);
  updateUI();
}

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
  if (el.reportBtn) {
    el.reportBtn.hidden = !state.isMasterPc;
  }
  el.vrBtn.setAttribute("aria-pressed", String(state.vrMode));
  el.appShell.classList.toggle("vr-active", state.vrMode);
  el.vrFloatingBar.hidden = !state.vrMode;

  el.statusDot.classList.remove("ok", "demo");
  if (el.demoScenarioBtn) {
    el.demoScenarioBtn.hidden = !state.demoMode || !demoWorld;
    if (demoWorld) {
      const sc = demoWorld.getScenario();
      el.demoScenarioBtn.textContent = `Escenario ${sc.id}/2: ${sc.shortName}`;
    }
  }
  if (state.demoMode) {
    el.statusDot.classList.add("demo");
    const sc = demoWorld ? demoWorld.getScenario() : null;
    el.statusText.textContent = sc
      ? `Modo Demo 3D — Escenario ${sc.id}: ${sc.name} (teclas 1 y 2 para cambiar · Espacio flash)`
      : "Modo Demo activo (simulación sin ESP32-CAM)";
    el.hudMode.textContent = sc
      ? state.vrMode
        ? `DEMO 3D · E${sc.id} · VR`
        : `DEMO 3D · E${sc.id}`
      : state.vrMode
        ? "DEMO · VR"
        : "DEMO";
  } else if (!isVideoAllowedHere()) {
    el.statusDot.classList.add("demo");
    if (state.isMasterPc) {
      el.statusText.textContent = "Modo Móvil activo — video derivado al celular (controles PC activos)";
      el.hudMode.textContent = state.vision.enabled ? "MODO MÓVIL · IA" : "MODO MÓVIL";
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
        : `Sin conexión con ${state.ip} — conectate al Wi-Fi "Proyecto-RV"`;
    el.hudMode.textContent = "SIN SEÑAL";
  }

  const gyroLabel = state.gyroEnabled ? "Giroscopio: Activo" : "Giroscopio: Desactivado";
  el.gyroToggleBtn.textContent = gyroLabel;
  el.gyroToggleBtn.setAttribute("aria-pressed", String(state.gyroEnabled));
  el.vrGyroBtn.textContent = state.gyroEnabled ? "Desactivar Giro" : "Activar Giroscopio";

  updateVisionUI();
  updateTwinUI();
  requestRender();
}

function getVisibleTwinAlerts() {
  const rawList =
    Array.isArray(state.vision.recentAlerts) && state.vision.recentAlerts.length > 0
      ? state.vision.recentAlerts
      : state.vision.lastAlert
        ? [state.vision.lastAlert]
        : [];
  return rawList.filter((a) => a && typeof a.id === "number" && a.id > state.twinClearedAlertId);
}

function updateTwinUI() {
  const showTwin = Boolean(state.isMasterPc && state.twinVisible && !state.vrMode);
  if (el.twinToggleBtn) {
    el.twinToggleBtn.hidden = !state.isMasterPc;
    el.twinToggleBtn.setAttribute("aria-pressed", String(state.twinVisible));
    el.twinToggleBtn.textContent = state.twinVisible ? "Gemelo 3D: ON" : "Gemelo 3D";
  }
  if (el.twinCard) {
    el.twinCard.hidden = !showTwin;
  }
  if (el.mainGrid) {
    el.mainGrid.classList.toggle("with-twin", showTwin);
  }
  if (!showTwin || !gimbalTwin) return;

  const demoTwin = state.demoMode && demoWorld ? demoWorld.getTwinSyncState() : null;
  const visibleAlerts = demoTwin ? demoTwin.alerts : getVisibleTwinAlerts();
  if (el.twinPoseBadge) {
    const flashIcon = state.light > 0 ? " · ⚡" : "";
    el.twinPoseBadge.textContent = `Pan ${Math.round(state.pan)}° · Tilt ${Math.round(state.tilt)}°${flashIcon}`;
  }
  if (el.twinClearPinsBtn) {
    el.twinClearPinsBtn.textContent = `Limpiar (${visibleAlerts.length})`;
    el.twinClearPinsBtn.disabled = visibleAlerts.length === 0;
  }

  gimbalTwin.resize();
  gimbalTwin.setState({
    pan: state.pan,
    tilt: state.tilt,
    light: state.light,
    invertTilt: Boolean(state.demoMode),
    visionEnabled: demoTwin ? true : state.vision.enabled,
    streak: demoTwin ? demoTwin.streak : state.vision.streak,
    confirmFrames: state.vision.confirmFrames,
    liveBoxes: demoTwin ? demoTwin.liveBoxes : state.vision.liveBoxes,
    alerts: visibleAlerts,
    alertHot: performance.now() < state.visionAlertUntil,
  });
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
    // Firmware anterior sin /status: usamos pasos relativos go=up/down/left/right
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
    recentAlerts: Array.isArray(v.recentAlerts) ? v.recentAlerts : [],
  };

  if (v.lastAlert && typeof v.lastAlert.id === "number") {
    if (initial) {
      state.lastSeenAlertId = v.lastAlert.id;
    } else if (v.lastAlert.id > state.lastSeenAlertId) {
      state.lastSeenAlertId = v.lastAlert.id;
      const a = v.lastAlert;
      state.visionAlertText = `⚠ ¡MANO DETECTADA! · Pan ${a.pan}° · Tilt ${a.tilt}°`;
      state.visionAlertUntil = performance.now() + 4500;
      setTimeout(() => updateTwinUI(), 4550);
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

function applyRemotePose(pose) {
  if (!pose) return;
  let changed = false;
  if (typeof pose.pan === "number") {
    const nextPan = clamp(pose.pan, 0, 180);
    if (nextPan !== state.pan) changed = true;
    state.pan = nextPan;
    state.lastSentPan = nextPan;
  }
  if (typeof pose.tilt === "number") {
    const nextTilt = clamp(pose.tilt, 0, 180);
    if (nextTilt !== state.tilt) changed = true;
    state.tilt = nextTilt;
    state.lastSentTilt = nextTilt;
  }
  if (typeof pose.light === "number") {
    const nextLight = clamp(pose.light, 0, 255);
    if (nextLight !== state.light) changed = true;
    state.light = nextLight;
    state.lastSentLight = nextLight;
    if (nextLight >= 25) state.lastNonZeroLight = nextLight;
  }
  if (changed) updateUI();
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
      if (typeof data.demoMode === "boolean") {
        state.demoMode = data.demoMode;
      }
      if (demoWorld && typeof data.demoScenario === "number") {
        demoWorld.setScenario(data.demoScenario);
      }
      if (data.pose) {
        state.lastPoseSeq = Number(data.pose.seq || 0);
        if (state.lastPoseSeq > 0) {
          applyRemotePose(data.pose);
        }
      }
      if (data.vision) applyVisionState(data.vision, true);
      return;
    }

    if (typeof data.demoMode === "boolean" && data.demoMode !== state.demoMode) {
      state.demoMode = data.demoMode;
      if (demoWorld && typeof data.demoScenario === "number") {
        demoWorld.setScenario(data.demoScenario);
      }
      startStream(0);
      showVrToast(state.demoMode ? "MODO DEMO 3D ACTIVO" : "MODO DEMO DESACTIVADO", 1800);
    } else if (
      state.demoMode &&
      demoWorld &&
      typeof data.demoScenario === "number" &&
      data.demoScenario !== demoWorld.scenarioId
    ) {
      setDemoScenario(data.demoScenario, true);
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

    if (data.pose && typeof data.pose.seq === "number" && data.pose.seq > state.lastPoseSeq) {
      state.lastPoseSeq = data.pose.seq;
      if (
        !state.dragging &&
        !state.commandInFlight &&
        performance.now() >= state.localPoseLockUntil
      ) {
        applyRemotePose(data.pose);
      }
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
  centerServos(true);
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

  if (state.demoMode) {
    if (!state.useProxy) return;
    if (state.commandInFlight) {
      state.pendingSync = true;
      return;
    }
    const pan = Math.round(state.pan);
    const tilt = Math.round(state.tilt);
    const light = Math.round(state.light);
    const params = [];
    if (pan !== state.lastSentPan || tilt !== state.lastSentTilt || state.forcePoseSync) {
      params.push(`pan=${pan}`, `tilt=${tilt}`);
      state.lastSentPan = pan;
      state.lastSentTilt = tilt;
    }
    state.forcePoseSync = false;
    if (light !== state.lastSentLight || state.forceLightSync) {
      params.push(`light=${light}`);
      state.lastSentLight = light;
    }
    state.forceLightSync = false;
    if (params.length === 0) return;

    state.lastCommandTs = performance.now();
    state.commandInFlight = true;
    try {
      const res = await fetch(`/demo/pose?${params.join("&")}`, { cache: "no-store" });
      if (res.ok) {
        const data = await res.json();
        if (data.pose && typeof data.pose.seq === "number") {
          state.lastPoseSeq = Math.max(state.lastPoseSeq, data.pose.seq);
        }
      }
    } catch (_) {
      // Ignorar fallo transitorio
    } finally {
      state.commandInFlight = false;
      if (state.pendingSync) {
        state.pendingSync = false;
        scheduleServoSync();
      }
    }
    return;
  }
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
    if (pan !== state.lastSentPan || tilt !== state.lastSentTilt || state.forcePoseSync) {
      params.push(`pan=${pan}`, `tilt=${tilt}`);
      state.lastSentPan = pan;
      state.lastSentTilt = tilt;
    }
    state.forcePoseSync = false;
  } else {
    state.forcePoseSync = false;
    // Compatibilidad con firmware original que solo acepta pasos de 10 grados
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

  if (light !== state.lastSentLight || state.forceLightSync) {
    params.push(`light=${light}`);
    state.lastSentLight = light;
  }
  state.forceLightSync = false;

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

function setPose(pan, tilt, force = false) {
  state.pan = clamp(pan, 0, 180);
  state.tilt = clamp(tilt, 0, 180);
  state.localPoseLockUntil = performance.now() + 900;
  if (force) state.forcePoseSync = true;
  updateUI();
  scheduleServoSync();
}

function setLight(value, force = false) {
  const next = clamp(Math.round(value), 0, 255);
  if (next >= 25) state.lastNonZeroLight = next;
  state.light = next;
  state.localPoseLockUntil = performance.now() + 900;
  if (force) state.forceLightSync = true;
  updateUI();
  scheduleServoSync();
}

function toggleFlash() {
  const next = state.light > 0 ? 0 : (state.lastNonZeroLight || 255);
  setLight(next, true);
  showVrToast(next > 0 ? `FLASH ON (${next})` : "FLASH OFF", 1500);
}

function stepGo(dir) {
  let nextPan = state.pan;
  let nextTilt = state.tilt;
  if (dir === "up") nextTilt = clamp(state.tilt + 10, 0, 180);
  if (dir === "down") nextTilt = clamp(state.tilt - 10, 0, 180);
  if (dir === "left") nextPan = clamp(state.pan + 10, 0, 180);
  if (dir === "right") nextPan = clamp(state.pan - 10, 0, 180);
  if (state.demoMode) {
    setPose(nextPan, nextTilt, true);
    return;
  }
  state.pan = nextPan;
  state.tilt = nextTilt;
  state.lastSentPan = Math.round(nextPan);
  state.lastSentTilt = Math.round(nextTilt);
  state.localPoseLockUntil = performance.now() + 900;
  updateUI();
  sendHttpAction(`go=${encodeURIComponent(dir)}`, true);
}

function centerServos(force = true) {
  setPose(CONFIG.centerPan, CONFIG.centerTilt, force);
}

async function centerAllModes() {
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
  if (!state.isMasterPc && state.gyroEnabled) {
    calibrateGyro(true);
  } else {
    centerServos(true);
  }
  showVrToast(`CENTRADO · Pan ${CONFIG.centerPan}° / Tilt ${CONFIG.centerTilt}°`, 1800);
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
  state.filteredPan = CONFIG.centerPan;
  state.filteredTilt = CONFIG.centerTilt;
  if (centerNow) {
    setPose(CONFIG.centerPan, CONFIG.centerTilt, true);
  }
  el.gyroStatus.textContent =
    `0° calibrado: tu orientación actual es el centro (Pan ${CONFIG.centerPan}° / Tilt ${CONFIG.centerTilt}°).`;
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

  const targetPan = clamp(CONFIG.centerPan - yawDelta, 0, 180);
  const pitchSign = state.demoMode ? 1 : -1;
  const targetTilt = clamp(
    CONFIG.centerTilt + pitchSign * pitchDelta * CONFIG.tiltSensitivity,
    0,
    180
  );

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
function drawDemoScene(targetCtx, x, y, w, h, eyeOffsetPx = 0, nowMs = performance.now()) {
  if (demoWorld) {
    const eyeOffsetMeters = eyeOffsetPx ? eyeOffsetPx * 0.012 : 0;
    demoWorld.renderEye(
      targetCtx,
      x,
      y,
      w,
      h,
      state.pan,
      state.tilt,
      state.light,
      nowMs,
      eyeOffsetMeters
    );
    return;
  }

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
  const panShift = ((state.pan - CONFIG.centerPan) / 90) * (w * 0.45) + eyeOffsetPx;
  const tiltShift = ((state.tilt - CONFIG.centerTilt) / 90) * (h * 0.45);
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

function drawMobileRecognitionStage(targetCtx, x, y, w, h) {
  targetCtx.save();
  targetCtx.fillStyle = "#070a10";
  targetCtx.fillRect(x, y, w, h);

  const v = state.vision;
  const alert = v.lastAlert;
  const img = el.visionCaptureImg;
  const hasCapture = Boolean(
    alert &&
      img &&
      img.complete &&
      img.naturalWidth > 1 &&
      img.dataset.alertId === String(alert.id)
  );
  const now = performance.now();
  const alertHot = now < state.visionAlertUntil;

  if (hasCapture) {
    const pad = 12;
    const footerH = 54;
    const availW = Math.max(40, w - pad * 2);
    const availH = Math.max(40, h - footerH - pad * 2);
    const imgRatio = img.naturalWidth / img.naturalHeight;
    const boxRatio = availW / availH;

    let drawW = availW;
    let drawH = availH;
    if (imgRatio > boxRatio) {
      drawH = availW / imgRatio;
    } else {
      drawW = availH * imgRatio;
    }
    const drawX = x + (w - drawW) / 2;
    const drawY = y + pad + (availH - drawH) / 2;

    targetCtx.drawImage(img, drawX, drawY, drawW, drawH);

    targetCtx.strokeStyle = alertHot
      ? Math.floor(now / 280) % 2 === 0
        ? "#ef4444"
        : "#fef08a"
      : "rgba(34, 197, 94, 0.55)";
    targetCtx.lineWidth = alertHot ? 4 : 2;
    targetCtx.strokeRect(drawX, drawY, drawW, drawH);

    // Barra inferior con metadatos de la deteccion y estado vivo de la IA
    targetCtx.fillStyle = "rgba(11, 15, 23, 0.88)";
    targetCtx.fillRect(x, y + h - footerH, w, footerH);
    targetCtx.strokeStyle = "rgba(255, 255, 255, 0.12)";
    targetCtx.lineWidth = 1;
    targetCtx.beginPath();
    targetCtx.moveTo(x, y + h - footerH);
    targetCtx.lineTo(x + w, y + h - footerH);
    targetCtx.stroke();

    const metaText =
      `DETECCIÓN #${alert.id} · ${alert.dateTime} · Pan ${alert.pan}° · Tilt ${alert.tilt}° · ` +
      `${Math.round(alert.confidence * 100)}% (${String(alert.source || "").toUpperCase()})`;
    const aiText = v.enabled
      ? `IA ACTIVA · ${v.status}`
      : "IA INACTIVA · Activá IA para detectar nuevas manos desde el stream móvil";

    targetCtx.fillStyle = "#86efac";
    targetCtx.font = "700 13px ui-monospace, SFMono-Regular, Consolas, monospace";
    targetCtx.fillText(metaText, x + 14, y + h - 31, Math.max(80, w - 28));

    targetCtx.fillStyle = v.enabled ? "#93c5fd" : "#93a4bf";
    targetCtx.font = "12px system-ui, sans-serif";
    targetCtx.fillText(aiText, x + 14, y + h - 12, Math.max(80, w - 28));
  } else {
    targetCtx.textAlign = "center";
    targetCtx.fillStyle = "#fde68a";
    targetCtx.font = "700 16px system-ui, sans-serif";
    targetCtx.fillText(
      "Modo Móvil activo — Reconocimiento IA en pantalla principal",
      x + w / 2,
      y + h / 2 - 22
    );

    let subText = "Activá la IA o tocá 'Probar' para ver la captura de detección en grande aquí";
    let subColor = "#93a4bf";
    if (v.enabled) {
      if (v.streak > 0) {
        subText = `Confirmando mano levantada (${v.streak}/${v.confirmFrames})...`;
        subColor = "#fde68a";
      } else {
        subText = `IA ACTIVA · ${v.status}`;
        subColor = "#86efac";
      }
    }
    targetCtx.fillStyle = subColor;
    targetCtx.font = "600 13px system-ui, sans-serif";
    targetCtx.fillText(subText, x + w / 2, y + h / 2 + 6);

    targetCtx.fillStyle = "#64748b";
    targetCtx.font = "12px ui-monospace, SFMono-Regular, Consolas, monospace";
    targetCtx.fillText(
      `Atajos PC: Enter centrar (${CONFIG.centerPan}°/${CONFIG.centerTilt}°) · Espacio flash · WASD servos`,
      x + w / 2,
      y + h / 2 + 34
    );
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

  const now = performance.now();
  if (state.demoMode && demoWorld) {
    demoWorld.update(now, state.pan, state.tilt, state.light);
    if (gimbalTwin && state.isMasterPc && state.twinVisible && !state.vrMode) {
      const demoTwin = demoWorld.getTwinSyncState();
      gimbalTwin.setState({
        pan: state.pan,
        tilt: state.tilt,
        light: state.light,
        invertTilt: true,
        visionEnabled: true,
        streak: demoTwin.streak,
        liveBoxes: demoTwin.liveBoxes,
        alerts: demoTwin.alerts,
        alertHot: now < state.visionAlertUntil,
      });
    }
  }

  if (state.vrMode) {
    const gap = state.vrSeparationPx;
    const eyeW = Math.max(1, (w - gap) / 2);
    if (state.demoMode) {
      drawDemoScene(ctx, 0, 0, eyeW, h, -6, now);
      drawDemoScene(ctx, eyeW + gap, 0, eyeW, h, 6, now);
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
      drawDemoScene(ctx, 0, 0, w, h, 0, now);
    } else if (hasLiveFrame) {
      drawStreamFit(ctx, el.mjpegSource, 0, 0, w, h);
    } else if (state.isMasterPc && !isVideoAllowedHere() && state.displayTarget === "mobile") {
      drawMobileRecognitionStage(ctx, 0, 0, w, h);
    } else {
      drawNoSignal(ctx, 0, 0, w, h);
    }
    drawSecurityClock(ctx, 0, 0, w, h, hasLiveFrame);
  }

  state.needsRender = false;

  const hasActiveBanner =
    (state.visionAlertText && now < state.visionAlertUntil) ||
    (state.vrToastText && now < state.vrToastUntil);

  // Animamos en bucle continuo cuando hay stream MJPEG vivo, Modo Demo 3D o banner temporal
  if ((hasLiveFrame || hasActiveBanner || (state.demoMode && demoWorld)) && !document.hidden) {
    state.rafId = requestAnimationFrame(renderFrame);
  }
}

/* ========= Generador de Reporte HTML Offline ========= */
function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function fetchImageAsDataUrl(url) {
  try {
    const res = await fetch(url, { cache: "no-store" });
    if (!res.ok) return null;
    const blob = await res.blob();
    return await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(typeof reader.result === "string" ? reader.result : null);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  } catch (_) {
    return null;
  }
}

async function generateSessionReport() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stampFile =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const stampDisplay = formatSecurityTimestamp(now);

  const alerts =
    Array.isArray(state.vision.recentAlerts) && state.vision.recentAlerts.length > 0
      ? [...state.vision.recentAlerts]
      : state.vision.lastAlert
        ? [state.vision.lastAlert]
        : [];

  let twinSnapshot = null;
  if (el.twinCanvas && !el.twinCard.hidden && el.twinCanvas.width > 1 && el.twinCanvas.height > 1) {
    try {
      twinSnapshot = el.twinCanvas.toDataURL("image/png");
    } catch (_) {
      twinSnapshot = null;
    }
  }

  const embeddedAlerts = [];
  for (const a of alerts) {
    const dataUrl = a.captureUrl ? await fetchImageAsDataUrl(`${a.captureUrl}?id=${a.id}`) : null;
    embeddedAlerts.push({ ...a, dataUrl });
  }

  const modeLabel = state.demoMode
    ? demoWorld
      ? `Modo Demo 3D (Escenario ${demoWorld.getScenario().id}: ${demoWorld.getScenario().name})`
      : "Modo Demo"
    : state.displayTarget === "mobile"
      ? "Modo Móvil (VR)"
      : "Modo PC";
  const sourceLabel = state.vision.source === "webcam" ? "Webcam PC" : `ESP32-CAM (${state.ip})`;

  const rowsHtml =
    embeddedAlerts.length > 0
      ? embeddedAlerts
          .map(
            (a) => `
          <article class="card">
            <div class="card-meta">
              <strong>Detección #${escapeHtml(a.id)}</strong>
              <span>${escapeHtml(a.dateTime || a.ts)}</span>
              <span>Pan ${escapeHtml(a.pan)}° · Tilt ${escapeHtml(a.tilt)}°</span>
              <span>Confianza ${Math.round((a.confidence || 0) * 100)}% (${escapeHtml(a.fingers || 0)} dedos)</span>
              <span>Fuente: ${escapeHtml(String(a.source || "").toUpperCase())}</span>
            </div>
            ${
              a.dataUrl
                ? `<img src="${a.dataUrl}" alt="Captura detección #${escapeHtml(a.id)}" />`
                : `<p class="muted">Captura no disponible (${escapeHtml(a.captureFile || "sin archivo")})</p>`
            }
          </article>`
          )
          .join("\n")
      : `<p class="empty">No se registraron detecciones de mano levantada en esta sesión.</p>`;

  const reportHtml = `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <title>Reporte Proyecto-RV — ${escapeHtml(stampDisplay)}</title>
  <style>
    body { font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: #0b0f17; color: #e8eef8; margin: 0; padding: 24px; }
    .wrap { max-width: 980px; margin: 0 auto; }
    header { display: flex; justify-content: space-between; align-items: center; gap: 12px; border-bottom: 1px solid #2a364d; padding-bottom: 14px; margin-bottom: 18px; }
    h1 { margin: 0; font-size: 1.4rem; }
    .sub { color: #93a4bf; font-size: 0.9rem; margin-top: 4px; }
    .print-btn { background: #3b82f6; color: #fff; border: none; border-radius: 8px; padding: 8px 14px; font-weight: 600; cursor: pointer; }
    .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 10px; margin-bottom: 20px; }
    .kpi { background: #131a26; border: 1px solid #2a364d; border-radius: 10px; padding: 12px; }
    .kpi span { display: block; color: #93a4bf; font-size: 0.78rem; }
    .kpi strong { font-size: 1.05rem; color: #f8fafc; }
    .twin-box { background: #131a26; border: 1px solid #2a364d; border-radius: 10px; padding: 12px; margin-bottom: 20px; }
    .twin-box img { width: 100%; max-height: 320px; object-fit: contain; border-radius: 8px; background: #060910; display: block; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(290px, 1fr)); gap: 12px; }
    .card { background: #131a26; border: 1px solid #2a364d; border-radius: 10px; padding: 12px; }
    .card-meta { display: flex; flex-wrap: wrap; gap: 6px 12px; font-size: 0.82rem; color: #cbd5e1; margin-bottom: 8px; }
    .card img { width: 100%; border-radius: 6px; border: 1px solid #2a364d; display: block; }
    .empty, .muted { color: #93a4bf; }
    @media print {
      body { background: #fff; color: #111; }
      .print-btn { display: none; }
      .kpi, .twin-box, .card { background: #fff; border-color: #cbd5e1; color: #111; break-inside: avoid; }
      .sub, .kpi span, .card-meta { color: #334155; }
      .kpi strong { color: #0f172a; }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>Proyecto-RV — Reporte de Exploración y Detección IA</h1>
        <div class="sub">Generado: ${escapeHtml(stampDisplay)}</div>
      </div>
      <button class="print-btn" onclick="window.print()">Imprimir / Guardar PDF</button>
    </header>
    <section class="kpis">
      <div class="kpi"><span>Modo de operación</span><strong>${escapeHtml(modeLabel)}</strong></div>
      <div class="kpi"><span>Fuente de video</span><strong>${escapeHtml(sourceLabel)}</strong></div>
      <div class="kpi"><span>Pose actual</span><strong>Pan ${Math.round(state.pan)}° · Tilt ${Math.round(state.tilt)}°</strong></div>
      <div class="kpi"><span>Flash LED</span><strong>${Math.round(state.light)} / 255</strong></div>
      <div class="kpi"><span>Manos detectadas</span><strong>${embeddedAlerts.length}</strong></div>
    </section>
    ${
      twinSnapshot
        ? `<section class="twin-box"><h2>Mapa Espacial 3D (Estado del Gimbal y Detecciones)</h2><img src="${twinSnapshot}" alt="Vista 3D del gimbal" /></section>`
        : ""
    }
    <section>
      <h2>Historial de Detecciones (${embeddedAlerts.length})</h2>
      <div class="grid">${rowsHtml}</div>
    </section>
  </div>
</body>
</html>`;

  const blob = new Blob([reportHtml], { type: "text/html;charset=utf-8" });
  const blobUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = blobUrl;
  a.download = `reporte_proyecto_rv_${stampFile}.html`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(blobUrl), 2500);
  showVrToast(`REPORTE GENERADO (${embeddedAlerts.length} det.)`, 2200);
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
  e.target.blur();
});
el.visionSoundBtn.addEventListener("click", () => {
  sendVisionConfig({ sound: state.vision.sound ? "0" : "1" });
});
el.visionNotifyBtn.addEventListener("click", requestDesktopNotifications);
el.visionTestBtn.addEventListener("click", simulateVisionAlert);
el.visionCaptureImg.addEventListener("load", () => requestRender());
el.ipInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    connectToIp();
    el.ipInput.blur();
  }
});

el.demoBtn.addEventListener("click", () => {
  state.demoMode = !state.demoMode;
  if (state.demoMode) {
    if (demoWorld) demoWorld.setScenario(1);
    state.pan = CONFIG.centerPan;
    state.tilt = CONFIG.centerTilt;
    state.lastSentPan = CONFIG.centerPan;
    state.lastSentTilt = CONFIG.centerTilt;
    state.localPoseLockUntil = performance.now() + 900;
    state.forcePoseSync = true;
    if (demoWorld) {
      const sc = demoWorld.getScenario();
      showVrToast(`ESCENARIO ${sc.id}: ${sc.name.toUpperCase()}`, 1800);
    }
    syncDemoToServer(true, demoWorld ? demoWorld.scenarioId : 1);
    scheduleServoSync();
  } else {
    syncDemoToServer(false, demoWorld ? demoWorld.scenarioId : 1);
  }
  startStream();
});

if (el.demoScenarioBtn) {
  el.demoScenarioBtn.addEventListener("click", () => {
    if (!demoWorld) return;
    setDemoScenario(demoWorld.scenarioId === 1 ? 2 : 1);
  });
}

if (el.reportBtn) {
  el.reportBtn.addEventListener("click", generateSessionReport);
}

if (el.twinToggleBtn) {
  el.twinToggleBtn.addEventListener("click", () => {
    state.twinVisible = !state.twinVisible;
    updateUI();
  });
}

if (el.twinResetViewBtn && gimbalTwin) {
  el.twinResetViewBtn.addEventListener("click", () => gimbalTwin.resetView());
}

if (el.twinClearPinsBtn) {
  el.twinClearPinsBtn.addEventListener("click", () => {
    if (state.demoMode && demoWorld) {
      demoWorld.resetCurrentTargets();
      updateUI();
      return;
    }
    const visible = getVisibleTwinAlerts();
    const maxId = visible.reduce((acc, a) => Math.max(acc, a.id || 0), state.twinClearedAlertId);
    state.twinClearedAlertId = maxId;
    updateUI();
  });
}

el.vrBtn.addEventListener("click", () => toggleVrMode());
el.vrExitBtn.addEventListener("click", () => toggleVrMode(false));
el.vrFullscreenBtn.addEventListener("click", () => toggleFullscreen());
el.fullscreenBtn.addEventListener("click", () => toggleFullscreen());
el.vrCalibrateBtn.addEventListener("click", () => calibrateGyro(true));
el.vrCalibrate5sBtn.addEventListener("click", () => startCalibrateCountdown(5));
el.calibrateBtn.addEventListener("click", () => calibrateGyro(true));
el.gyroToggleBtn.addEventListener("click", toggleGyro);
el.vrGyroBtn.addEventListener("click", toggleGyro);

el.panSlider.addEventListener("input", (e) => setPose(Number(e.target.value), state.tilt));
el.tiltSlider.addEventListener("input", (e) => setPose(state.pan, Number(e.target.value)));
el.lightSlider.addEventListener("input", (e) => setLight(Number(e.target.value)));

el.separationSlider.addEventListener("input", (e) => {
  state.vrSeparationPx = clamp(Number(e.target.value), 0, 40);
  updateUI();
});

document.querySelectorAll("[data-go]").forEach((btn) => {
  btn.addEventListener("click", () => stepGo(btn.dataset.go));
});
el.centerBtn.addEventListener("click", centerAllModes);

// Arrastre con mouse o tactil sobre el visor
el.viewerStage.addEventListener("pointerdown", (e) => {
  if (e.target.closest("button") || e.target.closest("#twinCard")) return;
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
    document.activeElement === el.visionSourceSelect
  ) {
    return;
  }

  if (e.key === "Enter") {
    e.preventDefault();
    if (document.activeElement && document.activeElement.tagName === "BUTTON") {
      document.activeElement.blur();
    }
    if (!e.repeat) centerAllModes();
    return;
  }

  if (e.code === "Space" || e.key === " ") {
    e.preventDefault();
    if (document.activeElement && document.activeElement.tagName === "BUTTON") {
      document.activeElement.blur();
    }
    if (!e.repeat) toggleFlash();
    return;
  }

  if (state.demoMode && demoWorld) {
    if (e.key === "1" || e.code === "Digit1" || e.code === "Numpad1") {
      e.preventDefault();
      if (!e.repeat) setDemoScenario(1);
      return;
    }
    if (e.key === "2" || e.code === "Digit2" || e.code === "Numpad2") {
      e.preventDefault();
      if (!e.repeat) setDemoScenario(2);
      return;
    }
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
    centerAllModes();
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
  if (el.twinStage && gimbalTwin) {
    new ResizeObserver(() => gimbalTwin.resize()).observe(el.twinStage);
  }
}

/* ========= Inicializacion ========= */
async function attachLocalProxy() {
  state.useProxy = true;
  await pollDisplayMode(true);
  if (state.isMasterPc) {
    sendVisionConfig({ rotation: String(state.rotationDeg) });
  }
  fetchInitialStatus();
  clearInterval(state.displayPollTimer);
  state.displayPollTimer = setInterval(() => pollDisplayMode(false), CONFIG.displayPollMs);
  updateUI();
  startStream(0);
}

(async function init() {
  el.ipInput.value = state.ip;
  const proxyReady = await detectLocalProxy();
  if (proxyReady) {
    await attachLocalProxy();
  } else {
    updateUI();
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
