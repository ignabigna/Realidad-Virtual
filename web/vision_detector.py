"""Motor de deteccion de mano levantada (MediaPipe Hands) para Proyecto-RV.

Procesa frames del stream MJPEG del ESP32-CAM (sin abrir un segundo socket)
o desde la webcam local de la PC para pruebas sin hardware.
Cuando confirma una mano levantada durante N frames consecutivos (con cooldown),
imprime en consola con Pan/Tilt, guarda captura JPG en web/capturas/, emite
alerta sonora con winsound y expone el evento al HUD Web / Modo VR.
"""

from collections import deque
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
import sys
import threading
import time
import urllib.request

try:
    import cv2
    import mediapipe as mp
    import numpy as np
    HAS_VISION_DEPS = True
    VISION_IMPORT_ERROR = ""
except Exception as exc:  # pragma: no cover - fallback sin dependencias
    cv2 = None
    mp = None
    np = None
    HAS_VISION_DEPS = False
    VISION_IMPORT_ERROR = str(exc)

if sys.platform == "win32":
    import winsound
else:  # pragma: no cover
    winsound = None

WEB_DIR = Path(__file__).resolve().parent
MODELS_DIR = WEB_DIR / "models"
CAPTURES_DIR = WEB_DIR / "capturas"
HAND_MODEL_PATH = MODELS_DIR / "hand_landmarker.task"
HAND_MODEL_URL = (
    "https://storage.googleapis.com/mediapipe-models/hand_landmarker/"
    "hand_landmarker/float16/1/hand_landmarker.task"
)

# Conexiones de dedos para dibujar el esqueleto sobre las capturas guardadas
HAND_CONNECTIONS = (
    (0, 1), (1, 2), (2, 3), (3, 4),
    (0, 5), (5, 6), (6, 7), (7, 8),
    (5, 9), (9, 10), (10, 11), (11, 12),
    (9, 13), (13, 14), (14, 15), (15, 16),
    (13, 17), (17, 18), (18, 19), (19, 20),
    (0, 17),
)


@dataclass
class HandDetection:
    raised: bool
    confidence: float
    extended_fingers: int
    box: dict
    landmarks: list


def ensure_hand_model() -> Path:
    """Verifica el modelo offline hand_landmarker.task y lo descarga si falta."""
    MODELS_DIR.mkdir(parents=True, exist_ok=True)
    if HAND_MODEL_PATH.is_file() and HAND_MODEL_PATH.stat().st_size > 100_000:
        return HAND_MODEL_PATH
    urllib.request.urlretrieve(HAND_MODEL_URL, str(HAND_MODEL_PATH))
    return HAND_MODEL_PATH


def rotate_bgr_frame(frame, rotation_deg: int):
    """Rota una imagen OpenCV BGR segun la configuracion del ESP32-CAM."""
    if frame is None or cv2 is None:
        return frame
    rot = int(rotation_deg) % 360
    if rot == 90:
        return cv2.rotate(frame, cv2.ROTATE_90_CLOCKWISE)
    if rot == 180:
        return cv2.rotate(frame, cv2.ROTATE_180)
    if rot == 270:
        return cv2.rotate(frame, cv2.ROTATE_90_COUNTERCLOCKWISE)
    return frame


def evaluate_raised_hand(
    hand_landmarks,
    score: float = 1.0,
    min_confidence: float = 0.60,
    min_fingers: int = 3,
) -> HandDetection:
    """Evalua 21 landmarks normalizados (y=0 arriba) para detectar mano levantada."""
    xs = [float(lm.x) for lm in hand_landmarks]
    ys = [float(lm.y) for lm in hand_landmarks]

    pad = 0.02
    x_min = max(0.0, min(xs) - pad)
    y_min = max(0.0, min(ys) - pad)
    x_max = min(1.0, max(xs) + pad)
    y_max = min(1.0, max(ys) + pad)
    box = {
        "x": round(x_min, 4),
        "y": round(y_min, 4),
        "w": round(max(0.01, x_max - x_min), 4),
        "h": round(max(0.01, y_max - y_min), 4),
    }

    wrist_y = ys[0]
    middle_mcp_y = ys[9]
    upright = middle_mcp_y < (wrist_y - 0.04)

    # Indice (8 vs 6), Mayor (12 vs 10), Anular (16 vs 14), Menique (20 vs 18)
    finger_pairs = ((8, 6), (12, 10), (16, 14), (20, 18))
    extended = 0
    for tip_idx, pip_idx in finger_pairs:
        if ys[tip_idx] < (ys[pip_idx] - 0.015) and ys[tip_idx] < wrist_y:
            extended += 1

    is_raised = bool(score >= min_confidence and upright and extended >= min_fingers)
    pts = [(round(xs[i], 4), round(ys[i], 4)) for i in range(len(xs))]
    return HandDetection(
        raised=is_raised,
        confidence=round(float(score), 3),
        extended_fingers=extended,
        box=box,
        landmarks=pts,
    )


def play_alert_sound():
    """Emite un doble pitido de alerta en Windows sin bloquear el hilo principal."""
    if winsound is None:
        return

    def _beep():
        try:
            winsound.Beep(1100, 160)
            winsound.Beep(1550, 240)
        except Exception:
            try:
                winsound.MessageBeep(winsound.MB_ICONEXCLAMATION)
            except Exception:
                pass

    threading.Thread(target=_beep, daemon=True).start()


def annotate_snapshot_bgr(
    frame_bgr,
    detections: list[HandDetection],
    pan: int,
    tilt: int,
    ts_display: str,
    source: str,
    confidence: float,
):
    """Genera una copia anotada del frame con caja, landmarks y barra CCTV."""
    img = frame_bgr.copy()
    h, w = img.shape[:2]

    for det in detections:
        color = (60, 235, 90) if det.raised else (0, 200, 255)
        bx = int(det.box["x"] * w)
        by = int(det.box["y"] * h)
        bw = int(det.box["w"] * w)
        bh = int(det.box["h"] * h)
        cv2.rectangle(img, (bx, by), (bx + bw, by + bh), color, 2)

        if len(det.landmarks) == 21:
            pts_px = [(int(px * w), int(py * h)) for px, py in det.landmarks]
            for a, b in HAND_CONNECTIONS:
                cv2.line(img, pts_px[a], pts_px[b], color, 2)
            for px, py in pts_px:
                cv2.circle(img, (px, py), 3, (255, 255, 255), -1)

        tag = f"MANO {int(det.confidence * 100)}% ({det.extended_fingers}d)"
        cv2.putText(
            img,
            tag,
            (bx, max(28, by - 8)),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.55,
            color,
            2,
            cv2.LINE_AA,
        )

    # Barra superior estilo camara de seguridad / rescate
    overlay = img.copy()
    cv2.rectangle(overlay, (0, 0), (w, 34), (10, 15, 24), -1)
    cv2.addWeighted(overlay, 0.78, img, 0.22, 0, img)

    banner = (
        f"ALERTA MANO | {ts_display} | "
        f"PAN {pan} TILT {tilt} | {source.upper()} | {int(confidence * 100)}%"
    )
    cv2.putText(
        img,
        banner,
        (10, 22),
        cv2.FONT_HERSHEY_SIMPLEX,
        0.5,
        (90, 240, 130),
        1,
        cv2.LINE_AA,
    )
    return img


class MjpegFrameTap:
    """Extrae el ultimo JPEG completo desde los chunks del proxy sin bloquear."""

    MAX_BUFFER = 512 * 1024

    def __init__(self):
        self._lock = threading.Lock()
        self._buf = bytearray()
        self._latest_jpeg: bytes | None = None
        self._frame_id: int = 0
        self._last_ts: float = 0.0

    def feed(self, chunk: bytes):
        if not chunk:
            return
        with self._lock:
            self._buf.extend(chunk)
            if len(self._buf) > self.MAX_BUFFER:
                # Conserva solo la cola reciente si el stream se desincroniza
                del self._buf[:-self.MAX_BUFFER // 2]

            while True:
                soi = self._buf.find(b"\xff\xd8")
                if soi < 0:
                    self._buf.clear()
                    break
                if soi > 0:
                    del self._buf[:soi]
                eoi = self._buf.find(b"\xff\xd9", 2)
                if eoi < 0:
                    break
                jpeg = bytes(self._buf[: eoi + 2])
                del self._buf[: eoi + 2]
                self._latest_jpeg = jpeg
                self._frame_id += 1
                self._last_ts = time.monotonic()

    def get_latest(self, last_seen_id: int) -> tuple[bytes | None, int, float]:
        with self._lock:
            if self._frame_id == last_seen_id or self._latest_jpeg is None:
                return None, self._frame_id, self._last_ts
            return self._latest_jpeg, self._frame_id, self._last_ts

    def get_any_latest(self) -> bytes | None:
        with self._lock:
            return self._latest_jpeg


class WebcamManager:
    """Captura la webcam de la PC bajo demanda para pruebas sin ESP32-CAM."""

    def __init__(self, device_index: int = 0):
        self._device_index = device_index
        self._lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._running = False
        self._thread: threading.Thread | None = None
        self._latest_bgr = None
        self._latest_jpeg: bytes | None = None
        self._frame_id = 0
        self._last_error: str | None = None
        self._stream_clients = 0
        self._vision_needs = False

    def set_vision_need(self, needed: bool):
        with self._lock:
            self._vision_needs = needed
            should_run = self._vision_needs or self._stream_clients > 0
        if should_run:
            self._ensure_started()
        else:
            self.stop()

    def add_stream_client(self):
        with self._lock:
            self._stream_clients += 1
        self._ensure_started()

    def remove_stream_client(self):
        with self._lock:
            self._stream_clients = max(0, self._stream_clients - 1)
            should_run = self._vision_needs or self._stream_clients > 0
        if not should_run:
            self.stop()

    def _ensure_started(self):
        if not HAS_VISION_DEPS:
            with self._lock:
                self._last_error = f"Faltan dependencias OpenCV/MediaPipe: {VISION_IMPORT_ERROR}"
            return
        with self._lock:
            if self._running:
                return
            self._running = True
            self._last_error = None
            self._thread = threading.Thread(target=self._capture_loop, daemon=True)
            self._thread.start()

    def stop(self):
        with self._lock:
            self._running = False
            thread = self._thread
            self._cond.notify_all()
        if thread and thread.is_alive() and thread is not threading.current_thread():
            thread.join(timeout=1.5)
        with self._lock:
            self._thread = None

    def get_latest_bgr(self, last_seen_id: int):
        with self._lock:
            if self._frame_id == last_seen_id or self._latest_bgr is None:
                return None, self._frame_id, self._last_error
            return self._latest_bgr.copy(), self._frame_id, self._last_error

    def get_any_bgr(self):
        with self._lock:
            return None if self._latest_bgr is None else self._latest_bgr.copy()

    def wait_next_jpeg(self, last_seen_id: int, timeout: float = 2.0) -> tuple[bytes | None, int]:
        with self._cond:
            if self._frame_id == last_seen_id and self._running:
                self._cond.wait(timeout=timeout)
            if self._latest_jpeg is None or self._frame_id == last_seen_id:
                return None, self._frame_id
            return self._latest_jpeg, self._frame_id

    def get_error(self) -> str | None:
        with self._lock:
            return self._last_error

    def _capture_loop(self):
        cap = None
        try:
            if sys.platform == "win32":
                cap = cv2.VideoCapture(self._device_index, cv2.CAP_DSHOW)
                if not cap.isOpened():
                    cap.release()
                    cap = cv2.VideoCapture(self._device_index)
            else:
                cap = cv2.VideoCapture(self._device_index)

            if not cap.isOpened():
                with self._lock:
                    self._last_error = "No se pudo abrir la webcam de la PC (indice 0)."
                    self._running = False
                    self._cond.notify_all()
                return

            cap.set(cv2.CAP_PROP_FRAME_WIDTH, 640)
            cap.set(cv2.CAP_PROP_FRAME_HEIGHT, 480)

            while True:
                with self._lock:
                    if not self._running:
                        break
                ok, frame = cap.read()
                if not ok or frame is None:
                    time.sleep(0.05)
                    continue

                enc_ok, buf = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, 80])
                if enc_ok:
                    jpeg_bytes = buf.tobytes()
                    with self._cond:
                        self._latest_bgr = frame
                        self._latest_jpeg = jpeg_bytes
                        self._frame_id += 1
                        self._last_error = None
                        self._cond.notify_all()
                time.sleep(0.04)  # ~20-25 FPS fluidos sin saturar CPU
        except Exception as exc:
            with self._lock:
                self._last_error = f"Error webcam: {exc}"
                self._running = False
                self._cond.notify_all()
        finally:
            if cap is not None:
                cap.release()


class VisionDetector:
    """Orquesta MediaPipe HandLandmarker, confirmacion temporal, capturas y alertas."""

    def __init__(self, pose_provider=None):
        self._pose_provider = pose_provider or (lambda: {"pan": 90, "tilt": 90, "light": 0})
        self._lock = threading.Lock()
        self.tap = MjpegFrameTap()
        self.webcam = WebcamManager()

        self._enabled: bool = False
        self._source: str = "esp32"  # "esp32" | "webcam"
        self._esp32_rotation: int = 90
        self._sound_enabled: bool = True
        self._confirm_frames: int = 4
        self._cooldown_sec: float = 5.0

        self._streak: int = 0
        self._last_alert_mono: float = -999.0
        self._alert_seq: int = 0
        self._last_alert: dict | None = None
        self._recent_alerts: deque[dict] = deque(maxlen=20)
        self._live_boxes: list[dict] = []
        self._status: str = "Inactiva"
        self._last_error: str | None = None

        self._landmarker = None
        self._worker_thread: threading.Thread | None = None
        self._stop_event = threading.Event()
        CAPTURES_DIR.mkdir(parents=True, exist_ok=True)

    def feed_esp32_chunk(self, chunk: bytes):
        self.tap.feed(chunk)

    def configure(
        self,
        enabled: bool | None = None,
        source: str | None = None,
        rotation: int | None = None,
        sound: bool | None = None,
        confirm_frames: int | None = None,
        cooldown_sec: float | None = None,
    ) -> dict:
        need_start_worker = False
        with self._lock:
            if source in ("esp32", "webcam") and source != self._source:
                self._source = source
                self._streak = 0
                self._live_boxes = []
            if rotation is not None and int(rotation) in (0, 90, 180, 270):
                self._esp32_rotation = int(rotation)
            if sound is not None:
                self._sound_enabled = bool(sound)
            if confirm_frames is not None:
                self._confirm_frames = max(1, min(10, int(confirm_frames)))
            if cooldown_sec is not None:
                self._cooldown_sec = max(1.0, min(60.0, float(cooldown_sec)))
            if enabled is not None:
                if enabled and not HAS_VISION_DEPS:
                    self._enabled = False
                    self._last_error = f"Instalá mediapipe y opencv-python: {VISION_IMPORT_ERROR}"
                    self._status = "Faltan librerías IA"
                else:
                    self._enabled = bool(enabled)
                    if self._enabled:
                        self._last_error = None
                        self._status = "Iniciando IA..."
                        need_start_worker = True
                    else:
                        self._streak = 0
                        self._live_boxes = []
                        self._status = "Inactiva"

            use_webcam_for_vision = self._enabled and self._source == "webcam"

        self.webcam.set_vision_need(use_webcam_for_vision)
        if need_start_worker:
            self._ensure_worker()
        return self.get_state()

    def _ensure_worker(self):
        with self._lock:
            if self._worker_thread is not None and self._worker_thread.is_alive():
                return
            self._stop_event.clear()
            self._worker_thread = threading.Thread(target=self._worker_loop, daemon=True)
            self._worker_thread.start()

    def stop(self):
        self._stop_event.set()
        with self._lock:
            self._enabled = False
            self._status = "Inactiva"
        self.webcam.stop()
        if self._worker_thread and self._worker_thread.is_alive():
            self._worker_thread.join(timeout=1.5)
        self._close_landmarker()

    def _ensure_landmarker(self):
        if self._landmarker is not None:
            return self._landmarker
        model_path = ensure_hand_model()
        BaseOptions = mp.tasks.BaseOptions
        HandLandmarker = mp.tasks.vision.HandLandmarker
        HandLandmarkerOptions = mp.tasks.vision.HandLandmarkerOptions
        RunningMode = mp.tasks.vision.RunningMode

        options = HandLandmarkerOptions(
            base_options=BaseOptions(model_asset_buffer=model_path.read_bytes()),
            running_mode=RunningMode.IMAGE,
            num_hands=2,
            min_hand_detection_confidence=0.55,
            min_hand_presence_confidence=0.55,
            min_tracking_confidence=0.55,
        )
        self._landmarker = HandLandmarker.create_from_options(options)
        return self._landmarker

    def _close_landmarker(self):
        lm = self._landmarker
        self._landmarker = None
        if lm is not None:
            try:
                lm.close()
            except Exception:
                pass

    def _worker_loop(self):
        last_esp_id = 0
        last_cam_id = 0
        target_interval = 0.10  # ~10 FPS

        while not self._stop_event.is_set():
            t0 = time.monotonic()
            with self._lock:
                enabled = self._enabled
                source = self._source

            if not enabled:
                time.sleep(0.15)
                continue

            frame_bgr = None
            if source == "webcam":
                frame_bgr, last_cam_id, cam_err = self.webcam.get_latest_bgr(last_cam_id)
                if cam_err:
                    with self._lock:
                        self._last_error = cam_err
                        self._status = "Error webcam"
                    time.sleep(0.3)
                    continue
                if frame_bgr is None:
                    with self._lock:
                        if self._status == "Iniciando IA...":
                            self._status = "Esperando webcam..."
                    time.sleep(0.05)
                    continue
            else:
                jpeg_bytes, last_esp_id, last_ts = self.tap.get_latest(last_esp_id)
                if jpeg_bytes is None:
                    with self._lock:
                        if last_ts == 0.0 or (time.monotonic() - last_ts) > 2.5:
                            self._status = "Esperando stream ESP32..."
                            self._live_boxes = []
                            self._streak = 0
                    time.sleep(0.06)
                    continue
                arr = np.frombuffer(jpeg_bytes, dtype=np.uint8)
                frame_bgr = cv2.imdecode(arr, cv2.IMREAD_COLOR)
                if frame_bgr is None:
                    continue

            try:
                self.process_bgr_frame(frame_bgr, now=time.monotonic(), source_label=source)
            except Exception as exc:
                with self._lock:
                    self._last_error = f"Error IA: {exc}"
                    self._status = "Error IA"
                time.sleep(0.4)

            elapsed = time.monotonic() - t0
            if elapsed < target_interval:
                time.sleep(target_interval - elapsed)

    def process_bgr_frame(
        self,
        frame_bgr,
        now: float | None = None,
        source_label: str | None = None,
        precomputed_detections: list[HandDetection] | None = None,
    ) -> dict | None:
        """Procesa un frame BGR: rota (si es ESP32), corre MediaPipe y aplica streak + cooldown."""
        now = time.monotonic() if now is None else now
        with self._lock:
            src = source_label or self._source
            rot = self._esp32_rotation if src == "esp32" else 0
            confirm_target = self._confirm_frames
            cooldown = self._cooldown_sec

        upright_bgr = rotate_bgr_frame(frame_bgr, rot)

        if precomputed_detections is not None:
            detections = precomputed_detections
        else:
            landmarker = self._ensure_landmarker()
            rgb = cv2.cvtColor(upright_bgr, cv2.COLOR_BGR2RGB)
            mp_img = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
            result = landmarker.detect(mp_img)
            detections = []
            for idx, hand_lms in enumerate(result.hand_landmarks or []):
                score = 1.0
                if result.handedness and idx < len(result.handedness) and result.handedness[idx]:
                    score = float(result.handedness[idx][0].score)
                detections.append(evaluate_raised_hand(hand_lms, score=score))

        raised_list = [d for d in detections if d.raised]
        live_boxes = [
            {
                **d.box,
                "raised": d.raised,
                "confidence": d.confidence,
                "fingers": d.extended_fingers,
            }
            for d in detections
        ]

        fired_alert = None
        with self._lock:
            self._live_boxes = live_boxes
            self._last_error = None
            in_cooldown = (now - self._last_alert_mono) < cooldown

            if raised_list:
                best = max(raised_list, key=lambda d: (d.extended_fingers, d.confidence))
                if in_cooldown:
                    rem = max(0.0, cooldown - (now - self._last_alert_mono))
                    self._status = f"Mano detectada (cooldown {rem:.1f}s)"
                    self._streak = 0
                else:
                    self._streak += 1
                    if self._streak >= confirm_target:
                        self._streak = 0
                        self._last_alert_mono = now
                        self._status = "¡ALERTA! Mano levantada"
                        fired_alert = best
                    else:
                        self._status = f"Confirmando mano ({self._streak}/{confirm_target})..."
            else:
                self._streak = 0
                self._status = f"Buscando ({src.upper()})"

        if fired_alert is not None:
            return self._trigger_alert(upright_bgr, detections, fired_alert, src)
        return None

    def _trigger_alert(
        self,
        upright_bgr,
        detections: list[HandDetection],
        best: HandDetection,
        source: str,
    ) -> dict:
        CAPTURES_DIR.mkdir(parents=True, exist_ok=True)
        dt = datetime.now()
        ts_file = dt.strftime("%Y%m%d_%H%M%S")
        ts_display = dt.strftime("%d/%m/%Y %H:%M:%S")

        pose = self._pose_provider() or {}
        pan = int(pose.get("pan", 90))
        tilt = int(pose.get("tilt", 90))

        filename = f"deteccion_{ts_file}.jpg"
        filepath = CAPTURES_DIR / filename
        # Evitar colision si se dispara 2 veces dentro del mismo segundo en tests
        if filepath.exists():
            filename = f"deteccion_{ts_file}_{int(dt.microsecond / 1000):03d}.jpg"
            filepath = CAPTURES_DIR / filename

        if cv2 is not None and upright_bgr is not None:
            annotated = annotate_snapshot_bgr(
                upright_bgr, detections, pan, tilt, ts_display, source, best.confidence
            )
            cv2.imwrite(str(filepath), annotated, [cv2.IMWRITE_JPEG_QUALITY, 90])

        with self._lock:
            self._alert_seq += 1
            alert_id = self._alert_seq
            sound_on = self._sound_enabled
            alert = {
                "id": alert_id,
                "ts": dt.strftime("%H:%M:%S"),
                "dateTime": ts_display,
                "pan": pan,
                "tilt": tilt,
                "confidence": round(best.confidence, 3),
                "fingers": best.extended_fingers,
                "source": source,
                "captureFile": filename,
                "captureUrl": f"/capturas/{filename}",
                "box": best.box,
            }
            self._last_alert = alert
            self._recent_alerts.appendleft(alert)

        print(
            f"[ALERTA SISMO {ts_display}] Mano levantada detectada "
            f"({int(best.confidence * 100)}%, {best.extended_fingers} dedos) | "
            f"Pan: {pan}° · Tilt: {tilt}° | Fuente: {source} | "
            f"Captura: web/capturas/{filename}",
            flush=True,
        )

        if sound_on:
            play_alert_sound()

        return alert

    def trigger_simulated_alert(self) -> dict:
        """Dispara una alerta de prueba completa (terminal, captura, sonido y HUD)."""
        with self._lock:
            src = self._source
            rot = self._esp32_rotation

        frame_bgr = None
        if HAS_VISION_DEPS:
            if src == "webcam":
                frame_bgr = self.webcam.get_any_bgr()
            else:
                raw_jpeg = self.tap.get_any_latest()
                if raw_jpeg:
                    arr = np.frombuffer(raw_jpeg, dtype=np.uint8)
                    decoded = cv2.imdecode(arr, cv2.IMREAD_COLOR)
                    if decoded is not None:
                        frame_bgr = rotate_bgr_frame(decoded, rot)

            if frame_bgr is None:
                frame_bgr = np.zeros((480, 640, 3), dtype=np.uint8)
                frame_bgr[:] = (24, 16, 12)
                cv2.putText(
                    frame_bgr,
                    "PRUEBA DE ALERTA — PROYECTO-RV",
                    (90, 235),
                    cv2.FONT_HERSHEY_SIMPLEX,
                    0.8,
                    (90, 240, 130),
                    2,
                    cv2.LINE_AA,
                )

        sim_det = HandDetection(
            raised=True,
            confidence=0.98,
            extended_fingers=5,
            box={"x": 0.35, "y": 0.25, "w": 0.30, "h": 0.45},
            landmarks=[],
        )
        return self._trigger_alert(frame_bgr, [sim_det], sim_det, "demo")

    def get_state(self) -> dict:
        with self._lock:
            return {
                "available": HAS_VISION_DEPS,
                "enabled": self._enabled,
                "source": self._source,
                "rotation": self._esp32_rotation,
                "sound": self._sound_enabled,
                "confirmFrames": self._confirm_frames,
                "cooldownSec": self._cooldown_sec,
                "streak": self._streak,
                "status": self._status,
                "error": self._last_error,
                "liveBoxes": list(self._live_boxes),
                "lastAlert": self._last_alert,
                "recentAlerts": list(self._recent_alerts)[:15],
            }
