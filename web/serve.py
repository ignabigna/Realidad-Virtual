"""Servidor local + proxy HTTP + Monitor Serie USB sin dependencias externas para Proyecto-RV.

Sirve la interfaz web en http://localhost:8080, reenvia /esp-api/* y /esp-stream
hacia el ESP32-CAM (192.168.4.1 por defecto) y expone /serial/* para leer el
puerto COM por USB a 115200 baudios usando solo la libreria estandar de Python.
"""

from collections import deque
import ctypes
from ctypes import wintypes
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import shutil
import socket
import ssl
import subprocess
import sys
import threading
import time
from urllib.parse import parse_qs, urlencode, urlparse
import urllib.request

# Silencia logs verbosos C++ de MediaPipe / LiteRT / TensorFlow en la consola
os.environ.setdefault("GLOG_minloglevel", "2")
os.environ.setdefault("TF_CPP_MIN_LOG_LEVEL", "3")
os.environ.setdefault("ABSL_MIN_LOG_LEVEL", "2")

WEB_DIR = Path(__file__).resolve().parent
if str(WEB_DIR) not in sys.path:
    sys.path.insert(0, str(WEB_DIR))
import vision_detector

CERTS_DIR = WEB_DIR / "certs"
DEFAULT_ESP_IP = "192.168.4.1"
ESP_SUBNET_PREFIX = "192.168.4."
DEFAULT_MOBILE_HOST = "192.168.4.2"
PORT = 8080
HTTPS_PORT = 8443
HOST_RE = re.compile(r"^[a-zA-Z0-9.-]+$")
COM_RE = re.compile(r"^COM\d+$", re.IGNORECASE)
CAPTURE_NAME_RE = re.compile(r"^[a-zA-Z0-9._-]+\.jpg$")
DIRECT_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def get_esp_network_ip() -> str | None:
    """Devuelve unicamente la IP de la PC dentro de la red Proyecto-RV (192.168.4.x)."""
    candidates: list[str] = []
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.connect((DEFAULT_ESP_IP, 80))
            candidates.append(sock.getsockname()[0])
    except OSError:
        pass

    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if ip not in candidates:
                candidates.append(ip)
    except OSError:
        pass

    for ip in candidates:
        if ip.startswith(ESP_SUBNET_PREFIX):
            return ip
    return None


def _find_openssl() -> str | None:
    found = shutil.which("openssl")
    if found:
        return found
    for candidate in (
        r"C:\Program Files\Git\usr\bin\openssl.exe",
        r"C:\msys64\ucrt64\bin\openssl.exe",
    ):
        if Path(candidate).is_file():
            return candidate
    return None


def ensure_https_cert(esp_ip: str | None = None) -> tuple[Path, Path] | None:
    """Genera un certificado autofirmado estable en web/certs/ para localhost y 192.168.4.x."""
    openssl_bin = _find_openssl()
    if not openssl_bin:
        return None

    CERTS_DIR.mkdir(parents=True, exist_ok=True)
    cert_path = CERTS_DIR / "server.crt"
    key_path = CERTS_DIR / "server.key"
    san_meta = CERTS_DIR / "san.txt"

    san_entries = [
        "DNS:localhost",
        "IP:127.0.0.1",
        "IP:192.168.4.2",
        "IP:192.168.4.3",
        "IP:192.168.4.4",
        "IP:192.168.4.5",
    ]
    if esp_ip and esp_ip.startswith(ESP_SUBNET_PREFIX) and f"IP:{esp_ip}" not in san_entries:
        san_entries.append(f"IP:{esp_ip}")
    san_str = ",".join(san_entries)

    if cert_path.is_file() and key_path.is_file() and san_meta.is_file():
        if san_meta.read_text(encoding="utf-8").strip() == san_str:
            return cert_path, key_path

    cmd = [
        openssl_bin,
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        str(key_path),
        "-out",
        str(cert_path),
        "-days",
        "365",
        "-subj",
        "/CN=Proyecto-RV Local",
        "-addext",
        f"subjectAltName={san_str}",
    ]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        print("Advertencia: no se pudo generar certificado HTTPS:", res.stderr.strip())
        return None
    san_meta.write_text(san_str, encoding="utf-8")
    return cert_path, key_path


# ========= Monitor Serie Win32 (ctypes + winreg, cero dependencias) =========
GENERIC_READ = 0x80000000
GENERIC_WRITE = 0x40000000
OPEN_EXISTING = 3
INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value
SETRTS = 3
CLRRTS = 4
CLRDTR = 6


class DCB(ctypes.Structure):
    _fields_ = [
        ("DCBlength", wintypes.DWORD),
        ("BaudRate", wintypes.DWORD),
        ("flags", wintypes.DWORD),
        ("wReserved", wintypes.WORD),
        ("XonLim", wintypes.WORD),
        ("XoffLim", wintypes.WORD),
        ("ByteSize", wintypes.BYTE),
        ("Parity", wintypes.BYTE),
        ("StopBits", wintypes.BYTE),
        ("XonChar", ctypes.c_char),
        ("XoffChar", ctypes.c_char),
        ("ErrorChar", ctypes.c_char),
        ("EofChar", ctypes.c_char),
        ("EvtChar", ctypes.c_char),
        ("wReserved1", wintypes.WORD),
    ]


class COMMTIMEOUTS(ctypes.Structure):
    _fields_ = [
        ("ReadIntervalTimeout", wintypes.DWORD),
        ("ReadTotalTimeoutMultiplier", wintypes.DWORD),
        ("ReadTotalTimeoutConstant", wintypes.DWORD),
        ("WriteTotalTimeoutMultiplier", wintypes.DWORD),
        ("WriteTotalTimeoutConstant", wintypes.DWORD),
    ]


def _setup_kernel32():
    if sys.platform != "win32":
        return None
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.CreateFileW.argtypes = [
        wintypes.LPCWSTR,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.LPVOID,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.HANDLE,
    ]
    k32.CreateFileW.restype = wintypes.HANDLE
    k32.CloseHandle.argtypes = [wintypes.HANDLE]
    k32.CloseHandle.restype = wintypes.BOOL
    k32.GetCommState.argtypes = [wintypes.HANDLE, ctypes.POINTER(DCB)]
    k32.GetCommState.restype = wintypes.BOOL
    k32.SetCommState.argtypes = [wintypes.HANDLE, ctypes.POINTER(DCB)]
    k32.SetCommState.restype = wintypes.BOOL
    k32.SetCommTimeouts.argtypes = [wintypes.HANDLE, ctypes.POINTER(COMMTIMEOUTS)]
    k32.SetCommTimeouts.restype = wintypes.BOOL
    k32.EscapeCommFunction.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    k32.EscapeCommFunction.restype = wintypes.BOOL
    k32.ReadFile.argtypes = [
        wintypes.HANDLE,
        wintypes.LPVOID,
        wintypes.DWORD,
        ctypes.POINTER(wintypes.DWORD),
        wintypes.LPVOID,
    ]
    k32.ReadFile.restype = wintypes.BOOL
    return k32


KERNEL32 = _setup_kernel32()


def list_serial_ports() -> list[str]:
    """Lista los puertos COM activos en Windows mediante el registro."""
    if sys.platform != "win32":
        return []
    import winreg

    ports: list[str] = []
    try:
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"HARDWARE\DEVICEMAP\SERIALCOMM") as key:
            idx = 0
            while True:
                try:
                    _, val, _ = winreg.EnumValue(key, idx)
                    if isinstance(val, str) and val not in ports:
                        ports.append(val)
                    idx += 1
                except OSError:
                    break
    except OSError:
        pass
    ports.sort(key=lambda p: int(p[3:]) if p.upper().startswith("COM") and p[3:].isdigit() else 999)
    return ports


class SerialMonitorManager:
    """Administra la lectura en segundo plano de un puerto COM en Windows."""

    def __init__(self, max_lines: int = 300):
        self._lock = threading.Lock()
        self._handle = None
        self._port: str | None = None
        self._baud: int = 115200
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None
        self._lines: deque[dict] = deque(maxlen=max_lines)
        self._seq: int = 0
        self._last_error: str | None = None

    def _append_line(self, text: str):
        ts = time.strftime("%H:%M:%S")
        with self._lock:
            self._seq += 1
            self._lines.append({"seq": self._seq, "ts": ts, "text": text})

    def connect(self, port: str, baud: int = 115200) -> tuple[bool, str]:
        if KERNEL32 is None:
            return False, "Monitor serie nativo soportado solo en Windows."
        port = port.strip().upper()
        if not COM_RE.match(port):
            return False, f"Nombre de puerto inválido: {port}"

        self.disconnect()

        device_path = f"\\\\.\\{port}"
        handle = KERNEL32.CreateFileW(
            device_path,
            GENERIC_READ | GENERIC_WRITE,
            0,
            None,
            OPEN_EXISTING,
            0,
            None,
        )
        if handle is None or handle == INVALID_HANDLE_VALUE:
            err_code = ctypes.get_last_error()
            hint = " (¿está abierto en Arduino IDE?)" if err_code == 5 else ""
            msg = f"No se pudo abrir {port} (código Win32 {err_code}){hint}"
            with self._lock:
                self._last_error = msg
            return False, msg

        dcb = DCB()
        dcb.DCBlength = ctypes.sizeof(DCB)
        if not KERNEL32.GetCommState(handle, ctypes.byref(dcb)):
            KERNEL32.CloseHandle(handle)
            return False, f"Falló GetCommState en {port}"

        dcb.BaudRate = baud
        dcb.ByteSize = 8
        dcb.Parity = 0   # NOPARITY
        dcb.StopBits = 0  # ONESTOPBIT
        dcb.flags = 0x0001  # fBinary=1, DTR/RTS deshabilitados para no resetear el ESP32
        if not KERNEL32.SetCommState(handle, ctypes.byref(dcb)):
            KERNEL32.CloseHandle(handle)
            return False, f"Falló SetCommState en {port}"

        KERNEL32.EscapeCommFunction(handle, CLRDTR)
        KERNEL32.EscapeCommFunction(handle, CLRRTS)

        timeouts = COMMTIMEOUTS(
            ReadIntervalTimeout=20,
            ReadTotalTimeoutMultiplier=0,
            ReadTotalTimeoutConstant=80,
            WriteTotalTimeoutMultiplier=0,
            WriteTotalTimeoutConstant=100,
        )
        KERNEL32.SetCommTimeouts(handle, ctypes.byref(timeouts))

        with self._lock:
            self._handle = handle
            self._port = port
            self._baud = baud
            self._last_error = None
            self._stop_event.clear()

        self._append_line(f"--- Conectado a {port} ({baud} bps) ---")
        self._thread = threading.Thread(target=self._reader_loop, args=(handle, port), daemon=True)
        self._thread.start()
        return True, f"Conectado a {port}"

    def disconnect(self):
        self._stop_event.set()
        with self._lock:
            handle = self._handle
            port = self._port
            self._handle = None
            self._port = None

        if self._thread and self._thread.is_alive():
            self._thread.join(timeout=0.5)
        self._thread = None

        if handle is not None and KERNEL32 is not None:
            KERNEL32.CloseHandle(handle)
            if port:
                self._append_line(f"--- Desconectado de {port} ---")

    def pulse_reset(self) -> tuple[bool, str]:
        """Pulsa RTS (manteniendo DTR bajo) para reiniciar el ESP32-CAM en modo normal."""
        with self._lock:
            handle = self._handle
            port = self._port
        if handle is None or KERNEL32 is None:
            return False, "Puerto serie no conectado."
        KERNEL32.EscapeCommFunction(handle, CLRDTR)
        KERNEL32.EscapeCommFunction(handle, SETRTS)
        time.sleep(0.1)
        KERNEL32.EscapeCommFunction(handle, CLRRTS)
        self._append_line(f"--- Pulso RST enviado a {port} ---")
        return True, "ESP32 reiniciado"

    def clear_logs(self):
        with self._lock:
            self._lines.clear()

    def get_snapshot(self, after_seq: int = 0) -> dict:
        with self._lock:
            new_lines = [item for item in self._lines if item["seq"] > after_seq]
            return {
                "connected": self._handle is not None,
                "port": self._port,
                "baud": self._baud,
                "error": self._last_error,
                "nextSeq": self._seq,
                "lines": new_lines,
            }

    def _reader_loop(self, handle, port: str):
        buf = ctypes.create_string_buffer(512)
        bytes_read = wintypes.DWORD(0)
        partial = ""

        while not self._stop_event.is_set():
            ok = KERNEL32.ReadFile(handle, buf, 512, ctypes.byref(bytes_read), None)
            if not ok:
                err_code = ctypes.get_last_error()
                with self._lock:
                    if self._handle == handle:
                        KERNEL32.CloseHandle(handle)
                        self._handle = None
                        self._port = None
                        self._last_error = f"Se perdió la conexión USB con {port} (código {err_code})"
                self._append_line(f"--- Conexión cerrada en {port} ---")
                break

            if bytes_read.value > 0:
                chunk = buf.raw[: bytes_read.value].decode("utf-8", errors="replace")
                partial += chunk.replace("\r\n", "\n").replace("\r", "\n")
                while "\n" in partial:
                    line, partial = partial.split("\n", 1)
                    self._append_line(line)

        if partial.strip():
            self._append_line(partial.strip())


SERIAL_MANAGER = SerialMonitorManager()


class DisplayController:
    """Coordina que dispositivo recibe el stream MJPEG unico del ESP32 y la calibracion VR."""

    def __init__(self):
        self._lock = threading.Lock()
        self.target: str = "pc"
        self.epoch: int = 0
        self.calibrate_seq: int = 0
        self.gyro_enabled: bool = False
        self.demo_mode: bool = False
        self.demo_scenario: int = 1
        self._active_stream_resp = None

    def get_state(self) -> dict:
        with self._lock:
            return {
                "target": self.target,
                "epoch": self.epoch,
                "calibrateSeq": self.calibrate_seq,
                "gyroEnabled": self.gyro_enabled,
                "demoMode": self.demo_mode,
                "demoScenario": self.demo_scenario,
            }

    def set_target(self, target: str) -> dict:
        if target not in ("pc", "mobile"):
            raise ValueError(f"Target invalido: {target}")
        resp_to_close = None
        with self._lock:
            if self.target != target:
                self.target = target
                self.epoch += 1
                resp_to_close = self._active_stream_resp
                self._active_stream_resp = None
            state = {
                "ok": True,
                "target": self.target,
                "epoch": self.epoch,
                "calibrateSeq": self.calibrate_seq,
                "gyroEnabled": self.gyro_enabled,
                "demoMode": self.demo_mode,
                "demoScenario": self.demo_scenario,
            }
        self._close_resp_safely(resp_to_close)
        return state

    def trigger_calibrate(self) -> dict:
        with self._lock:
            self.calibrate_seq += 1
            return {"ok": True, "calibrateSeq": self.calibrate_seq}

    def set_gyro_enabled(self, enabled: bool) -> dict:
        with self._lock:
            self.gyro_enabled = bool(enabled)
            return {"ok": True, "gyroEnabled": self.gyro_enabled}

    def set_demo(self, enabled: bool | None = None, scenario: int | None = None) -> dict:
        with self._lock:
            if enabled is not None:
                self.demo_mode = bool(enabled)
            if scenario in (1, 2):
                self.demo_scenario = int(scenario)
            return {
                "ok": True,
                "demoMode": self.demo_mode,
                "demoScenario": self.demo_scenario,
            }

    def register_stream(self, resp):
        old_resp = None
        with self._lock:
            old_resp = self._active_stream_resp
            self._active_stream_resp = resp
        if old_resp is not None and old_resp is not resp:
            self._close_resp_safely(old_resp)

    def unregister_stream(self, resp):
        with self._lock:
            if self._active_stream_resp is resp:
                self._active_stream_resp = None

    @staticmethod
    def _close_resp_safely(resp):
        if resp is None:
            return
        try:
            # Cierra el socket subyacente para destrabar read1() inmediatamente
            raw_fp = getattr(resp, "fp", None)
            if raw_fp is not None and hasattr(raw_fp, "raw") and hasattr(raw_fp.raw, "_sock"):
                sock = raw_fp.raw._sock
                if sock is not None:
                    try:
                        sock.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass
                    sock.close()
        except Exception:
            pass
        try:
            resp.close()
        except Exception:
            pass


DISPLAY_CONTROLLER = DisplayController()


class ServoPoseTracker:
    """Mantiene el ultimo angulo Pan/Tilt/Luz conocido para registrar alertas."""

    def __init__(self):
        self._lock = threading.Lock()
        self._pan = 90
        self._tilt = 90
        self._light = 0
        self._seq = 0

    @staticmethod
    def _clamp(val: int, lo: int, hi: int) -> int:
        return max(lo, min(hi, val))

    def update_from_query(self, qs: dict):
        with self._lock:
            prev = (self._pan, self._tilt, self._light)
            if "pan" in qs:
                try:
                    self._pan = self._clamp(int(qs["pan"][0]), 0, 180)
                except ValueError:
                    pass
            if "tilt" in qs:
                try:
                    self._tilt = self._clamp(int(qs["tilt"][0]), 0, 180)
                except ValueError:
                    pass
            if "light" in qs:
                try:
                    self._light = self._clamp(int(qs["light"][0]), 0, 255)
                except ValueError:
                    pass
            if "go" in qs:
                go = qs["go"][0].lower()
                if "up" in go:
                    self._tilt = self._clamp(self._tilt + 10, 0, 180)
                if "down" in go:
                    self._tilt = self._clamp(self._tilt - 10, 0, 180)
                if "left" in go:
                    self._pan = self._clamp(self._pan + 10, 0, 180)
                if "right" in go:
                    self._pan = self._clamp(self._pan - 10, 0, 180)
            if (self._pan, self._tilt, self._light) != prev:
                self._seq += 1

    def update_from_json(self, body: bytes):
        if not body or not body.lstrip().startswith(b"{"):
            return
        try:
            data = json.loads(body.decode("utf-8", errors="ignore"))
        except Exception:
            return
        with self._lock:
            prev = (self._pan, self._tilt, self._light)
            if isinstance(data.get("pan"), (int, float)):
                self._pan = self._clamp(int(data["pan"]), 0, 180)
            if isinstance(data.get("tilt"), (int, float)):
                self._tilt = self._clamp(int(data["tilt"]), 0, 180)
            if isinstance(data.get("light"), (int, float)):
                self._light = self._clamp(int(data["light"]), 0, 255)
            if (self._pan, self._tilt, self._light) != prev:
                self._seq += 1

    def get_pose(self) -> dict:
        with self._lock:
            return {
                "pan": self._pan,
                "tilt": self._tilt,
                "light": self._light,
                "seq": self._seq,
            }


POSE_TRACKER = ServoPoseTracker()
VISION_DETECTOR = vision_detector.VisionDetector(pose_provider=POSE_TRACKER.get_pose)


class ProyectoRVHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(WEB_DIR), **kwargs)

    def do_GET(self):
        parsed = urlparse(self.path)
        lower_path = parsed.path.lower()
        if lower_path.startswith("/certs") or lower_path.startswith("/models"):
            self._send_json(403, b'{"error":"Forbidden"}')
            return
        if parsed.path == "/favicon.ico":
            self.send_response(204)
            self.end_headers()
            return
        if parsed.path == "/health":
            self._send_json(200, b'{"ok":true,"proxy":true}')
            return
        if parsed.path == "/display/mode":
            self._handle_display_mode(parsed)
            return
        if parsed.path == "/vr/calibrate":
            data = DISPLAY_CONTROLLER.trigger_calibrate()
            self._send_json(200, json.dumps(data).encode("utf-8"))
            return
        if parsed.path == "/vr/gyro":
            qs = parse_qs(parsed.query, keep_blank_values=True)
            if "enabled" in qs:
                enabled = qs["enabled"][0].strip().lower() in ("1", "true", "on", "yes")
                data = DISPLAY_CONTROLLER.set_gyro_enabled(enabled)
            else:
                data = {"ok": True, "gyroEnabled": DISPLAY_CONTROLLER.get_state()["gyroEnabled"]}
            self._send_json(200, json.dumps(data).encode("utf-8"))
            return
        if parsed.path == "/demo/state":
            qs = parse_qs(parsed.query, keep_blank_values=True)
            enabled = None
            if "enabled" in qs:
                enabled = qs["enabled"][0].strip().lower() in ("1", "true", "on", "yes")
            scenario = None
            if "scenario" in qs:
                try:
                    scenario = int(qs["scenario"][0])
                except ValueError:
                    scenario = None
            data = DISPLAY_CONTROLLER.set_demo(enabled=enabled, scenario=scenario)
            self._send_json(200, json.dumps(data).encode("utf-8"))
            return
        if parsed.path == "/demo/pose":
            qs = parse_qs(parsed.query, keep_blank_values=True)
            POSE_TRACKER.update_from_query(qs)
            data = {"ok": True, "pose": POSE_TRACKER.get_pose()}
            self._send_json(200, json.dumps(data).encode("utf-8"))
            return
        if parsed.path.startswith("/vision/"):
            self._handle_vision(parsed)
            return
        if parsed.path == "/webcam-stream":
            self._serve_webcam_stream()
            return
        if parsed.path.startswith("/capturas/"):
            self._serve_capture(parsed.path[len("/capturas/"):])
            return
        if parsed.path.startswith("/serial/"):
            self._handle_serial(parsed)
            return
        if parsed.path.startswith("/esp-api"):
            self._proxy_api(parsed)
            return
        if parsed.path == "/esp-stream":
            self._proxy_stream(parsed)
            return
        super().do_GET()

    def _handle_display_mode(self, parsed):
        qs = parse_qs(parsed.query, keep_blank_values=True)
        requested = qs.get("target", [""])[0].strip().lower()
        if requested:
            try:
                data = DISPLAY_CONTROLLER.set_target(requested)
                data["vision"] = VISION_DETECTOR.get_state()
                data["pose"] = POSE_TRACKER.get_pose()
                self._send_json(200, json.dumps(data).encode("utf-8"))
            except ValueError as exc:
                self._send_json(400, json.dumps({"ok": False, "error": str(exc)}).encode("utf-8"))
            return
        data = DISPLAY_CONTROLLER.get_state()
        data["vision"] = VISION_DETECTOR.get_state()
        data["pose"] = POSE_TRACKER.get_pose()
        self._send_json(200, json.dumps(data).encode("utf-8"))

    def _handle_vision(self, parsed):
        qs = parse_qs(parsed.query, keep_blank_values=True)
        action = parsed.path[len("/vision/"):]

        def parse_bool(key: str) -> bool | None:
            if key not in qs:
                return None
            return qs[key][0].strip().lower() in ("1", "true", "on", "yes")

        if action == "config":
            enabled = parse_bool("enabled")
            sound = parse_bool("sound")
            source = qs["source"][0].strip().lower() if "source" in qs else None
            rotation = None
            if "rotation" in qs:
                try:
                    rotation = int(qs["rotation"][0])
                except ValueError:
                    rotation = None
            confirm = None
            if "confirm" in qs:
                try:
                    confirm = int(qs["confirm"][0])
                except ValueError:
                    confirm = None
            cooldown = None
            if "cooldown" in qs:
                try:
                    cooldown = float(qs["cooldown"][0])
                except ValueError:
                    cooldown = None

            state = VISION_DETECTOR.configure(
                enabled=enabled,
                source=source,
                rotation=rotation,
                sound=sound,
                confirm_frames=confirm,
                cooldown_sec=cooldown,
            )
            self._send_json(200, json.dumps({"ok": True, "vision": state}).encode("utf-8"))
            return

        if action == "simulate":
            alert = VISION_DETECTOR.trigger_simulated_alert()
            payload = {"ok": True, "alert": alert, "vision": VISION_DETECTOR.get_state()}
            self._send_json(200, json.dumps(payload).encode("utf-8"))
            return

        if action == "state":
            self._send_json(200, json.dumps(VISION_DETECTOR.get_state()).encode("utf-8"))
            return

        self._send_json(404, b'{"error":"Vision endpoint not found"}')

    def _serve_capture(self, filename: str):
        if not CAPTURE_NAME_RE.match(filename):
            self._send_json(403, b'{"error":"Invalid capture filename"}')
            return
        filepath = (vision_detector.CAPTURES_DIR / filename).resolve()
        if filepath.parent != vision_detector.CAPTURES_DIR.resolve() or not filepath.is_file():
            self._send_json(404, b'{"error":"Capture not found"}')
            return
        body = filepath.read_bytes()
        try:
            self.send_response(200)
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            pass

    def _serve_webcam_stream(self):
        if not vision_detector.HAS_VISION_DEPS:
            self._send_json(503, b'{"error":"OpenCV/MediaPipe no instalados"}')
            return
        boundary = b"proyecto_rv_webcam_boundary"
        VISION_DETECTOR.webcam.add_stream_client()
        try:
            self.send_response(200)
            self.send_header(
                "Content-Type",
                "multipart/x-mixed-replace;boundary=" + boundary.decode(),
            )
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            last_id = 0
            while True:
                jpeg, last_id = VISION_DETECTOR.webcam.wait_next_jpeg(last_id, timeout=2.0)
                if jpeg is None:
                    if VISION_DETECTOR.webcam.get_error():
                        break
                    continue
                part = (
                    b"\r\n--" + boundary + b"\r\n"
                    + b"Content-Type: image/jpeg\r\n"
                    + f"Content-Length: {len(jpeg)}\r\n\r\n".encode("ascii")
                    + jpeg
                )
                self.wfile.write(part)
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            pass
        finally:
            VISION_DETECTOR.webcam.remove_stream_client()

    def _handle_serial(self, parsed):
        qs = parse_qs(parsed.query, keep_blank_values=True)
        action = parsed.path[len("/serial/"):]

        if action == "ports":
            snap = SERIAL_MANAGER.get_snapshot(after_seq=999999999)
            data = {
                "ports": list_serial_ports(),
                "connected": snap["connected"],
                "port": snap["port"],
                "baud": snap["baud"],
            }
            self._send_json(200, json.dumps(data).encode("utf-8"))
            return

        if action == "connect":
            port = qs.get("port", [""])[0]
            try:
                baud = int(qs.get("baud", ["115200"])[0])
            except ValueError:
                baud = 115200
            ok, msg = SERIAL_MANAGER.connect(port, baud)
            code = 200 if ok else 400
            self._send_json(code, json.dumps({"ok": ok, "message": msg}).encode("utf-8"))
            return

        if action == "disconnect":
            SERIAL_MANAGER.disconnect()
            self._send_json(200, b'{"ok":true}')
            return

        if action == "reset":
            ok, msg = SERIAL_MANAGER.pulse_reset()
            code = 200 if ok else 400
            self._send_json(code, json.dumps({"ok": ok, "message": msg}).encode("utf-8"))
            return

        if action == "clear":
            SERIAL_MANAGER.clear_logs()
            self._send_json(200, b'{"ok":true}')
            return

        if action == "logs":
            try:
                after = int(qs.get("after", ["0"])[0])
            except ValueError:
                after = 0
            snap = SERIAL_MANAGER.get_snapshot(after_seq=after)
            self._send_json(200, json.dumps(snap).encode("utf-8"))
            return

        self._send_json(404, b'{"error":"Serial endpoint not found"}')

    def _extract_ip_and_query(self, parsed):
        qs = parse_qs(parsed.query, keep_blank_values=True)
        raw_ip = qs.pop("ip", [DEFAULT_ESP_IP])[0].strip()
        ip = raw_ip if HOST_RE.match(raw_ip) else DEFAULT_ESP_IP
        forwarded = {k: v[0] for k, v in qs.items() if k != "t"}
        return ip, urlencode(forwarded)

    def _proxy_api(self, parsed):
        qs_raw = parse_qs(parsed.query, keep_blank_values=True)
        POSE_TRACKER.update_from_query(qs_raw)
        ip, query_str = self._extract_ip_and_query(parsed)
        subpath = parsed.path[len("/esp-api"):] or "/action"
        if not subpath.startswith("/"):
            subpath = "/" + subpath
        target = f"http://{ip}{subpath}"
        if query_str:
            target = f"{target}?{query_str}"

        try:
            with DIRECT_OPENER.open(target, timeout=3) as resp:
                body = resp.read()
                POSE_TRACKER.update_from_json(body)
                ctype = resp.headers.get("Content-Type", "application/json")
                self.send_response(resp.status)
                self.send_header("Content-Type", ctype)
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
        except Exception as exc:
            payload = json.dumps({"error": str(exc)}).encode("utf-8")
            self._send_json(502, payload)

    def _proxy_stream(self, parsed):
        qs = parse_qs(parsed.query, keep_blank_values=True)
        client = qs.get("client", [""])[0].strip().lower()
        state = DISPLAY_CONTROLLER.get_state()
        if client in ("pc", "mobile") and state["target"] != client:
            self._send_json(409, json.dumps({"error": "Stream asignado a otro dispositivo", **state}).encode("utf-8"))
            return

        ip, _ = self._extract_ip_and_query(parsed)
        target = f"http://{ip}:81/stream"
        start_epoch = state["epoch"]
        resp = None
        try:
            # Libera primero cualquier conexion previa al ESP32 antes de abrir la nueva
            DISPLAY_CONTROLLER.register_stream(None)
            resp = DIRECT_OPENER.open(target, timeout=5)
            DISPLAY_CONTROLLER.register_stream(resp)
            self.send_response(200)
            ctype = resp.headers.get("Content-Type", "multipart/x-mixed-replace")
            self.send_header("Content-Type", ctype)
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            while True:
                if client in ("pc", "mobile"):
                    cur = DISPLAY_CONTROLLER.get_state()
                    if cur["epoch"] != start_epoch and cur["target"] != client:
                        break
                # read1 reenvia los bytes disponibles sin esperar a llenar 4 KB
                chunk = resp.read1(4096)
                if not chunk:
                    break
                VISION_DETECTOR.feed_esp32_chunk(chunk)
                self.wfile.write(chunk)
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            pass
        except Exception:
            # El ESP32 aun no responde o se corto el stream
            pass
        finally:
            if resp is not None:
                DISPLAY_CONTROLLER.unregister_stream(resp)
                DisplayController._close_resp_safely(resp)

    def _send_json(self, code, payload: bytes):
        try:
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            pass

    def log_message(self, format, *args):
        # Mantiene la consola limpia (solo banner con IPs y alertas IA)
        return


class QuietThreadingHTTPServer(ThreadingHTTPServer):
    """Ignora desconexiones abruptas normales del navegador (WinError 10053/10054/EOF)."""

    def handle_error(self, request, client_address):
        exc = sys.exc_info()[1]
        if isinstance(
            exc,
            (
                BrokenPipeError,
                ConnectionResetError,
                ConnectionAbortedError,
                TimeoutError,
                ssl.SSLError,
            ),
        ):
            return
        super().handle_error(request, client_address)


if __name__ == "__main__":
    host = "0.0.0.0"
    esp_ip = get_esp_network_ip()

    http_server = QuietThreadingHTTPServer((host, PORT), ProyectoRVHandler)
    http_server.daemon_threads = True

    https_server = None
    cert_pair = ensure_https_cert(esp_ip)
    if cert_pair is not None:
        cert_path, key_path = cert_pair
        ssl_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ssl_ctx.load_cert_chain(certfile=str(cert_path), keyfile=str(key_path))
        https_server = QuietThreadingHTTPServer((host, HTTPS_PORT), ProyectoRVHandler)
        https_server.daemon_threads = True
        https_server.socket = ssl_ctx.wrap_socket(https_server.socket, server_side=True)
        threading.Thread(target=https_server.serve_forever, daemon=True).start()

    print("============================================================")
    print(f"Proyecto-RV PC (Maestro):   http://localhost:{PORT}")
    print(f"Acceso celular HTTP:        http://{DEFAULT_MOBILE_HOST}:{PORT}")
    if https_server is not None:
        print(f"Acceso celular HTTPS (VR):  https://{DEFAULT_MOBILE_HOST}:{HTTPS_PORT}")
    if esp_ip and esp_ip != DEFAULT_MOBILE_HOST:
        print(f"IP actual asignada por Wi-Fi Proyecto-RV: https://{esp_ip}:{HTTPS_PORT}")
    elif esp_ip is None:
        print('Aviso: conectate al Wi-Fi "Proyecto-RV" para usar la URL 192.168.4.2.')
    print("============================================================")
    print("Consola en modo limpio (solo alertas IA). Ctrl+C para detener.")
    try:
        http_server.serve_forever()
    except KeyboardInterrupt:
        VISION_DETECTOR.stop()
        SERIAL_MANAGER.disconnect()
        if https_server is not None:
            https_server.shutdown()
        print("\nServidor detenido.")
        sys.exit(0)
