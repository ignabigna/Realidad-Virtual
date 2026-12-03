# Proyecto-RV — Módulo Android (Opcional / En pausa)

Esta carpeta conserva la base de configuración Gradle (`Kotlin + Jetpack Compose + OkHttp3`) pensada para una eventual aplicación Android nativa de **Proyecto-RV**.

> **Nota:** El desarrollo principal actual de **Proyecto-RV** utiliza la interfaz Web en Chrome (`web/`), conectada al firmware en `firmware/Proyecto-RV/Proyecto-RV.ino`. En `app/src/main/` solo se encuentra `AndroidManifest.xml` (faltan los archivos fuente Kotlin y `res/`, que se implementarán únicamente si se decide compilar una APK nativa para Android).

## Configuración prevista

| Parámetro | Valor |
|---|---|
| Package / Namespace | `com.proyectorv.esp32cam` |
| SDK | Min API 29 (Android 10), Target API 35 |
| Red Wi-Fi del ESP32-CAM | `Proyecto-RV` (`192.168.4.1`) |
| Stream MJPEG | `http://192.168.4.1:81/stream` |
| Comandos | `http://192.168.4.1/action` (`?go=...`, `?pan=...&tilt=...`, `?light=...`) |
