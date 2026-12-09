# Proyecto-RV

Sistema de exploración remota con visualización en **Realidad Virtual (VR)** basado en un módulo **ESP32-CAM (AI-Thinker)** montado sobre un gimbal de 2 servomotores (Pan/Tilt) y controlado desde **Chrome** (PC o celular).

## Estructura del proyecto

```text
Proyecto-RV/
├── firmware/
│   └── Proyecto-RV/
│       └── Proyecto-RV.ino   # Firmware ESP32-CAM (AP Wi-Fi + MJPEG :81 + HTTP :80)
├── web/
│   ├── index.html            # Interfaz Web en Chrome (Normal + Modo VR Split-Screen + IA)
│   ├── styles.css
│   ├── app.js
│   ├── serve.py              # Servidor local HTTP/HTTPS + proxy + Monitor Serie USB
│   ├── vision_detector.py    # Detección de mano levantada con MediaPipe Hands + Webcam PC
│   ├── models/               # Modelo local hand_landmarker.task (ignorado en Git)
│   └── capturas/             # Evidencia automática de detecciones JPG (ignorado en Git)
└── tesina_1/                 # Plantilla Gradle Android opcional (en pausa)
```

## Cómo probarlo por primera vez

### 1. Probar la interfaz Web ahora mismo (sin hardware)
1. Abrí una terminal en `web/` y ejecutá:
   ```bash
   python serve.py
   ```
2. Entrá en Chrome a `http://localhost:8080`.
3. Activá **Modo Demo** para probar controles (sliders, `WASD`/flechas, arrastre con mouse) y el **Modo VR** de doble pantalla.

### 2. Cargar el firmware al ESP32-CAM
1. Abrí [Proyecto-RV.ino](firmware/Proyecto-RV/Proyecto-RV.ino) en **Arduino IDE**.
2. En el *Boards Manager*, verificá tener **ESP32 by Espressif Systems v3.x** y seleccioná la placa **AI Thinker ESP32-CAM**.
3. Conexiones de hardware:
   - Servo Pan → `GPIO 13`
   - Servo Tilt → `GPIO 14`
   - Alimentación servos → Fuente externa **5V / 2A** con **GND común** al ESP32-CAM
4. Flasheá la placa, conectate al Wi-Fi **`Proyecto-RV`** (clave **`12345678`**) y abrí `http://localhost:8080` (o directo `http://192.168.4.1/`).

## Notas para usar el giroscopio en el celular (Redmi Note 9 / Chrome)
- El **Modo VR** incluye vista lado a lado para visores tipo Google Cardboard.
- Si abrís la web en Chrome desde el celular conectándote a la PC (`http://<IP-de-tu-PC>:8080`) o directo al ESP32 (`http://192.168.4.1/`), Chrome móvil bloquea el giroscopio (`DeviceOrientationEvent`) en orígenes HTTP sin HTTPS. Para habilitarlo en pruebas podés activar `chrome://flags/#unsafely-treat-insecure-origin-as-secure` en el teléfono o servir el proxy por HTTPS local.
