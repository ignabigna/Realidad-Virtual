/****************************************************
 *  Proyecto-RV — ESP32-CAM Pan & Tilt Control
 *  Live Camera Streaming (MJPEG :81) + HTTP Control (:80)
 *  Camera Model: AI Thinker ESP32-CAM
 *  Servos via LEDC (ledcAttachChannel) - Core 3.x API
 *  Sin ESP32Servo - control manual para evitar
 *  conflicto de timers con la camara
 ****************************************************/

#include "esp_camera.h"
#include <WiFi.h>
#include "esp_timer.h"
#include "img_converters.h"
#include "Arduino.h"
#include "fb_gfx.h"

// Disable brownout reset problem
#include "soc/soc.h"
#include "soc/rtc_cntl_reg.h"

#include "esp_http_server.h"

/* ========= WiFi Credentials (Access Point) ========= */
const char *ssid = "Proyecto-RV";
const char *password = "12345678";

/* ========= MJPEG Stream Boundary ========= */
#define PART_BOUNDARY "123456789000000000000987654321"

/* ========= Camera Model Selection ========= */
#define CAMERA_MODEL_AI_THINKER

/* ========= AI Thinker Pin Definition ========= */
#if defined(CAMERA_MODEL_AI_THINKER)

#define PWDN_GPIO_NUM 32
#define RESET_GPIO_NUM -1
#define XCLK_GPIO_NUM 0
#define SIOD_GPIO_NUM 26
#define SIOC_GPIO_NUM 27

#define Y9_GPIO_NUM 35
#define Y8_GPIO_NUM 34
#define Y7_GPIO_NUM 39
#define Y6_GPIO_NUM 36
#define Y5_GPIO_NUM 21
#define Y4_GPIO_NUM 19
#define Y3_GPIO_NUM 18
#define Y2_GPIO_NUM 5

#define VSYNC_GPIO_NUM 25
#define HREF_GPIO_NUM 23
#define PCLK_GPIO_NUM 22

#else
#error "Camera model not selected"
#endif

/* ========= Servo Pins & LEDC Config ========= */
#define SERVO_1_PIN 14  // Tilt Servo (GPIO14)
#define SERVO_2_PIN 13  // Pan Servo  (GPIO13)

// Canales LEDC altos (la camara usa 0 y 1)
#define SERVO_1_CH 4
#define SERVO_2_CH 5
#define SERVO_FREQ 50  // 50 Hz = periodo 20ms (estandar servo)
#define SERVO_RES 16   // 16 bits de resolucion (0-65535)

/* ========= Flash LED Config ========= */
#define FLASH_LED_PIN 4  // LED flash del AI Thinker (GPIO4)
#define FLASH_LED_CH 6   // Canal LEDC para el flash
#define FLASH_LED_FREQ 1000
#define FLASH_LED_RES 8  // 8 bits = 0-255

/* ========= Servo & Flash State ========= */
int servo1Pos = 90;       // Tilt (0-180)
int servo2Pos = 90;       // Pan  (0-180)
int flashBrightness = 0;  // Flash (0-255)

/* Convierte grados (0-180) a duty cycle para LEDC 16-bit a 50Hz */
/* 50Hz => periodo 20ms. Pulso servo: 0.5ms (0deg) a 2.5ms (180deg) */
void servoWrite(int pin, int degrees) {
  double pulseMs = 0.5 + (degrees / 180.0) * 2.0;
  uint32_t duty = (uint32_t)((pulseMs / 20.0) * 65536.0);
  ledcWrite(pin, duty);
}

static int clampInt(int val, int minVal, int maxVal) {
  if (val < minVal) return minVal;
  if (val > maxVal) return maxVal;
  return val;
}

static void addCorsHeaders(httpd_req_t *req) {
  httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
  httpd_resp_set_hdr(req, "Access-Control-Allow-Methods", "GET, OPTIONS");
  httpd_resp_set_hdr(req, "Access-Control-Allow-Headers", "Content-Type");
  httpd_resp_set_hdr(req, "Access-Control-Allow-Private-Network", "true");
  httpd_resp_set_hdr(req, "Cache-Control", "no-store");
}

/* ========= Streaming Variables ========= */
static const char *_STREAM_CONTENT_TYPE =
  "multipart/x-mixed-replace;boundary=" PART_BOUNDARY;
static const char *_STREAM_BOUNDARY = "\r\n--" PART_BOUNDARY "\r\n";
static const char *_STREAM_PART =
  "Content-Type: image/jpeg\r\nContent-Length: %u\r\n\r\n";

httpd_handle_t camera_httpd = NULL;
httpd_handle_t stream_httpd = NULL;

/* ========= Web Page (HTML UI integrada) ========= */
static const char PROGMEM INDEX_HTML[] = R"rawliteral(
<!DOCTYPE html>
<html lang="es">
<head>
<title>Proyecto-RV | ESP32-CAM</title>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
body { font-family: Arial, sans-serif; background: #111; color: #eee; text-align: center; margin: 20px; }
.button {
  background-color: #2f4468;
  color: white;
  padding: 10px 20px;
  font-size: 16px;
  margin: 6px;
  border: none;
  border-radius: 6px;
  cursor: pointer;
}
img { max-width: 100%; height: auto; border-radius: 8px; background: #000; }
</style>
</head>
<body>

<h1>Proyecto-RV — ESP32-CAM Live View</h1>
<img src="" id="photo">

<table align="center">
<tr><td colspan="3"><button class="button" onclick="move('up')">Up</button></td></tr>
<tr>
<td><button class="button" onclick="move('left')">Left</button></td>
<td><button class="button" onclick="center()">Center</button></td>
<td><button class="button" onclick="move('right')">Right</button></td>
</tr>
<tr><td colspan="3"><button class="button" onclick="move('down')">Down</button></td></tr>
</table>

<script>
function move(dir) {
  fetch("/action?go=" + dir).catch(() => {});
}
function center() {
  fetch("/action?pan=90&tilt=90").catch(() => {});
}
window.onload = () => {
  var loc = window.location;
  document.getElementById("photo").src =
    loc.protocol + "//" + loc.hostname + ":81/stream";
}
</script>

</body>
</html>
)rawliteral";

/* ========= Root Page ========= */
static esp_err_t index_handler(httpd_req_t *req) {
  httpd_resp_set_type(req, "text/html");
  return httpd_resp_send(req, INDEX_HTML, strlen(INDEX_HTML));
}

/* ========= Camera Stream Handler ========= */
static esp_err_t stream_handler(httpd_req_t *req) {
  camera_fb_t *fb = NULL;
  esp_err_t res = ESP_OK;

  httpd_resp_set_type(req, _STREAM_CONTENT_TYPE);
  httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");

  while (true) {
    fb = esp_camera_fb_get();
    if (!fb) {
      res = ESP_FAIL;
      break;
    }

    char header[64];
    int hlen = snprintf(header, sizeof(header), _STREAM_PART, fb->len);

    res = httpd_resp_send_chunk(req, header, hlen);
    if (res == ESP_OK) {
      res = httpd_resp_send_chunk(req, (const char *)fb->buf, fb->len);
    }
    if (res == ESP_OK) {
      res = httpd_resp_send_chunk(req, _STREAM_BOUNDARY, strlen(_STREAM_BOUNDARY));
    }

    esp_camera_fb_return(fb);
    if (res != ESP_OK) break;
  }
  return res;
}

/* ========= Servo & Flash Control ========= */
static esp_err_t cmd_handler(httpd_req_t *req) {
  addCorsHeaders(req);

  char query[96] = { 0 };
  if (httpd_req_get_url_query_str(req, query, sizeof(query)) == ESP_OK) {
    char param[16] = { 0 };

    if (httpd_query_key_value(query, "go", param, sizeof(param)) == ESP_OK) {
      if (strcmp(param, "up") == 0 && servo1Pos <= 170) servo1Pos += 10;
      else if (strcmp(param, "down") == 0 && servo1Pos >= 10) servo1Pos -= 10;
      else if (strcmp(param, "left") == 0 && servo2Pos <= 170) servo2Pos += 10;
      else if (strcmp(param, "right") == 0 && servo2Pos >= 10) servo2Pos -= 10;
    }

    if (httpd_query_key_value(query, "pan", param, sizeof(param)) == ESP_OK) {
      servo2Pos = clampInt(atoi(param), 0, 180);
    }

    if (httpd_query_key_value(query, "tilt", param, sizeof(param)) == ESP_OK) {
      servo1Pos = clampInt(atoi(param), 0, 180);
    }

    if (httpd_query_key_value(query, "light", param, sizeof(param)) == ESP_OK) {
      flashBrightness = clampInt(atoi(param), 0, 255);
      ledcWrite(FLASH_LED_PIN, flashBrightness);
    }
  }

  servoWrite(SERVO_1_PIN, servo1Pos);
  servoWrite(SERVO_2_PIN, servo2Pos);

  char json[64];
  snprintf(json, sizeof(json), "{\"pan\":%d,\"tilt\":%d,\"light\":%d}", servo2Pos, servo1Pos, flashBrightness);
  httpd_resp_set_type(req, "application/json");
  return httpd_resp_sendstr(req, json);
}

static esp_err_t status_handler(httpd_req_t *req) {
  addCorsHeaders(req);
  char json[64];
  snprintf(json, sizeof(json), "{\"pan\":%d,\"tilt\":%d,\"light\":%d}", servo2Pos, servo1Pos, flashBrightness);
  httpd_resp_set_type(req, "application/json");
  return httpd_resp_sendstr(req, json);
}

static esp_err_t options_handler(httpd_req_t *req) {
  addCorsHeaders(req);
  return httpd_resp_send(req, NULL, 0);
}

/* ========= Start Web Server ========= */
void startCameraServer() {
  // Servidor de control en puerto 80
  httpd_config_t config = HTTPD_DEFAULT_CONFIG();
  config.server_port = 80;

  httpd_uri_t index_uri = { "/", HTTP_GET, index_handler, NULL };
  httpd_uri_t cmd_uri = { "/action", HTTP_GET, cmd_handler, NULL };
  httpd_uri_t cmd_opt_uri = { "/action", HTTP_OPTIONS, options_handler, NULL };
  httpd_uri_t status_uri = { "/status", HTTP_GET, status_handler, NULL };
  httpd_uri_t status_opt_uri = { "/status", HTTP_OPTIONS, options_handler, NULL };

  httpd_start(&camera_httpd, &config);
  httpd_register_uri_handler(camera_httpd, &index_uri);
  httpd_register_uri_handler(camera_httpd, &cmd_uri);
  httpd_register_uri_handler(camera_httpd, &cmd_opt_uri);
  httpd_register_uri_handler(camera_httpd, &status_uri);
  httpd_register_uri_handler(camera_httpd, &status_opt_uri);

  delay(100);

  // Servidor de stream en puerto 81 (separado para no bloquear el servidor de control)
  httpd_config_t stream_config = HTTPD_DEFAULT_CONFIG();
  stream_config.server_port = 81;
  stream_config.ctrl_port = 32769;
  stream_config.max_open_sockets = 2;

  httpd_uri_t stream_uri = { "/stream", HTTP_GET, stream_handler, NULL };

  httpd_start(&stream_httpd, &stream_config);
  httpd_register_uri_handler(stream_httpd, &stream_uri);
}

/* ========= Setup ========= */
void setup() {
  WRITE_PERI_REG(RTC_CNTL_BROWN_OUT_REG, 0);

  Serial.begin(115200);

  /* --- 1. Inicializar camara PRIMERO --- */
  camera_config_t config = {};
  config.ledc_channel = LEDC_CHANNEL_0;
  config.ledc_timer = LEDC_TIMER_0;
  config.pixel_format = PIXFORMAT_JPEG;
  config.frame_size = FRAMESIZE_VGA;
  config.jpeg_quality = 10;
  config.fb_count = 2;
  config.fb_location = CAMERA_FB_IN_PSRAM;  // usa PSRAM para los frame buffers, libera DRAM

  config.pin_pwdn = PWDN_GPIO_NUM;
  config.pin_reset = RESET_GPIO_NUM;
  config.pin_xclk = XCLK_GPIO_NUM;
  config.pin_sccb_sda = SIOD_GPIO_NUM;
  config.pin_sccb_scl = SIOC_GPIO_NUM;
  config.pin_d7 = Y9_GPIO_NUM;
  config.pin_d6 = Y8_GPIO_NUM;
  config.pin_d5 = Y7_GPIO_NUM;
  config.pin_d4 = Y6_GPIO_NUM;
  config.pin_d3 = Y5_GPIO_NUM;
  config.pin_d2 = Y4_GPIO_NUM;
  config.pin_d1 = Y3_GPIO_NUM;
  config.pin_d0 = Y2_GPIO_NUM;
  config.pin_vsync = VSYNC_GPIO_NUM;
  config.pin_href = HREF_GPIO_NUM;
  config.pin_pclk = PCLK_GPIO_NUM;
  config.xclk_freq_hz = 20000000;

  esp_err_t camErr = esp_camera_init(&config);
  if (camErr != ESP_OK) {
    Serial.printf("Error al inicializar camara: 0x%x\n", camErr);
  }

  /* --- 2. Inicializar servos DESPUES con canales LEDC altos --- */
  /* ledcAttachChannel(pin, freq, resolution, channel)            */
  /* Canales 4 y 5: lejos de los canales 0-1 que usa la camara   */
  ledcAttachChannel(SERVO_1_PIN, SERVO_FREQ, SERVO_RES, SERVO_1_CH);
  ledcAttachChannel(SERVO_2_PIN, SERVO_FREQ, SERVO_RES, SERVO_2_CH);
  ledcAttachChannel(FLASH_LED_PIN, FLASH_LED_FREQ, FLASH_LED_RES, FLASH_LED_CH);

  servoWrite(SERVO_1_PIN, servo1Pos);
  servoWrite(SERVO_2_PIN, servo2Pos);
  ledcWrite(FLASH_LED_PIN, flashBrightness);  // flash apagado al iniciar

  /* --- 3. Iniciar WiFi en modo Access Point --- */
  WiFi.mode(WIFI_AP);
  WiFi.softAP(ssid, password);

  Serial.print("AP iniciado. SSID: ");
  Serial.println(ssid);
  Serial.print("Camera Ready: http://");
  Serial.println(WiFi.softAPIP());  // siempre 192.168.4.1

  /* --- 4. Iniciar servidores web --- */
  startCameraServer();
}

void loop() {
  // Nothing here
}
