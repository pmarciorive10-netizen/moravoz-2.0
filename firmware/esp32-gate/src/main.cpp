/**
 * MoraVoz 2.0 — Firmware do módulo de portão (ESP32 DevKit + relé).
 *
 * Contrato de tópicos/payloads: ver firmware/PROTOCOL.md.
 * Configuração: copiar src/config.example.h para src/config.h e editar.
 *
 * Fluxo:
 *   1. Liga ao Wi-Fi (com retry; reinicia após WIFI_MAX_ATTEMPTS).
 *   2. Liga ao broker MQTT (TLS 8883 quando configurado) com LWT
 *      "offline" no tópico de estado e subscreve <prefix>/commands.
 *   3. Ao receber um comando "open_gate" válido, dá um pulso no relé
 *      (duração configurável, ~1 s por omissão) e publica o ack em
 *      <prefix>/ack, no formato do contrato do backend
 *      (`packages/shared-types/src/mqtt.ts`): `status` igual a
 *      "relay_triggered" (pulso feito) ou "rejected" (recusado).
 *      Comandos duplicados (mesmo command_id) são
 *      ignorados — o QoS 1 pode reentregar.
 *   4. Publica heartbeat periódico em <prefix>/status (retido), que o
 *      backend usa para atualizar gate_devices.last_seen_at e o painel
 *      usa para o estado online (visto nos últimos 5 min).
 *
 * O pulso é não-bloqueante (máquina de estados com millis()): o loop
 * MQTT e o heartbeat continuam a correr durante o pulso.
 * Sem OTA nesta fase — gravação por USB.
 */
#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <time.h>

// config.h é local e ignorado pelo git (tem credenciais). Sem ele, o
// projeto compila com os placeholders de config.example.h e o módulo
// arranca mas não se liga a lado nenhum.
#if __has_include("config.h")
#include "config.h"
#else
#warning "config.h em falta — a compilar com os placeholders de config.example.h; copie config.example.h para config.h e edite antes de gravar."
#include "config.example.h"
#endif

// ---------------------------------------------------------------------------
// Constantes derivadas da configuração
// ---------------------------------------------------------------------------
static const char *kFirmwareVersion = FIRMWARE_VERSION;
static const char *kTopicPrefix = MQTT_TOPIC_PREFIX;
static const uint16_t kPulseMinMs = 100;    // CHECK da migration 0001
static const uint16_t kPulseMaxMs = 15000;  // CHECK da migration 0001
static const unsigned long kMqttReconnectDelayMs = 5000;
static const unsigned long kCommandDedupWindowMs = 60000;

// Tópicos (prefixo = moravoz/<tenant_id>/devices/<device_code>).
static char kTopicCommands[160];
static char kTopicAck[160];
static char kTopicStatus[160];

// ---------------------------------------------------------------------------
// Estado
// ---------------------------------------------------------------------------
static WiFiClientSecure g_tlsClient;
static WiFiClient g_plainClient;
static PubSubClient g_mqtt(g_plainClient);
static bool g_useTls = MQTT_USE_TLS == 1;

static unsigned long g_lastHeartbeatMs = 0;
static unsigned long g_lastMqttAttemptMs = 0;
static uint8_t g_wifiAttempts = 0;

// Estado do pulso (não-bloqueante).
static bool g_pulseActive = false;
static unsigned long g_pulseEndsAtMs = 0;
static char g_pulseCommandId[64] = "";
static uint16_t g_pulseDurationMs = PULSE_DURATION_MS;
// Valores do comando tal como recebidos (eco no ack): o backend só
// aceita o ack quando relay_channel/pulse_ms coincidem com o despacho
// (ver GateAckService) — o pulso executado pode diferir do pedido
// quando o pulse_ms vem fora do intervalo e se usa o configurado.
static int g_pulseCommandRelayChannel = RELAY_CHANNEL;
static int g_pulseCommandPulseMs = PULSE_DURATION_MS;

// Último command_id aceite (deduplicação de reentregas QoS 1).
static char g_lastCommandId[64] = "";
static unsigned long g_lastCommandAtMs = 0;

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------
static void logLine(const char *tag, const String &msg) {
  Serial.print("[");
  Serial.print(millis() / 1000);
  Serial.print("s] ");
  Serial.print(tag);
  Serial.print(": ");
  Serial.println(msg);
}

// Timestamp ISO 8601 com o fuso configurado; string vazia se o NTP
// ainda não sincronizou (o heartbeat continua sem o campo "at").
static String isoNow() {
  time_t now = time(nullptr);
  if (now < 1577836800) {  // antes de 2020-01-01 => NTP ainda não sincronizou
    return String();
  }
  now += TIMEZONE_OFFSET_SECONDS;
  struct tm tmInfo;
  gmtime_r(&now, &tmInfo);
  char buf[32];
  strftime(buf, sizeof(buf), "%Y-%m-%dT%H:%M:%S", &tmInfo);
  int32_t offH = TIMEZONE_OFFSET_SECONDS / 3600;
  int32_t offM = abs(TIMEZONE_OFFSET_SECONDS / 60) % 60;
  char tz[8];
  snprintf(tz, sizeof(tz), "%+03d:%02d", (int)offH, (int)offM);
  return String(buf) + tz;
}

static void setStatusLed(bool on) {
  if (STATUS_LED_PIN >= 0) {
    digitalWrite(STATUS_LED_PIN, on ? HIGH : LOW);
  }
}

static void relayOff() {
  digitalWrite(RELAY_PIN, RELAY_ACTIVE_LEVEL ? LOW : HIGH);
}

static void relayOn() {
  digitalWrite(RELAY_PIN, RELAY_ACTIVE_LEVEL ? HIGH : LOW);
}

// ---------------------------------------------------------------------------
// Publicação MQTT
// ---------------------------------------------------------------------------
static bool publishJson(const char *topic, const JsonDocument &doc,
                        bool retained) {
  char payload[512];
  size_t len = serializeJson(doc, payload, sizeof(payload));
  if (len == 0) {
    logLine("MQTT", "falha a serializar payload JSON");
    return false;
  }
  bool ok = g_mqtt.publish(topic, payload, retained);
  if (!ok) {
    logLine("MQTT", String("falha a publicar em ") + topic);
  }
  return ok;
}

static void publishStatus(const char *status) {
  JsonDocument doc;
  doc["device_code"] = DEVICE_CODE;
  doc["status"] = status;
  doc["firmware_version"] = kFirmwareVersion;
  doc["uptime_s"] = (uint32_t)(millis() / 1000);
  doc["rssi_dbm"] = WiFi.RSSI();
  doc["ip"] = WiFi.localIP().toString();
  doc["relay_channel"] = RELAY_CHANNEL;
  doc["activation_type"] = ACTIVATION_TYPE;
  doc["pulse_ms"] = PULSE_DURATION_MS;
  String at = isoNow();
  if (at.length() > 0) {
    doc["at"] = at;
  }
  publishJson(kTopicStatus, doc, /*retained=*/true);
}

static void publishHeartbeat() {
  publishStatus("online");
  g_lastHeartbeatMs = millis();
}

/**
 * Ack do comando (módulo -> backend), no contrato do backend
 * (`packages/shared-types/src/mqtt.ts`, `GateCommandAckPayload`):
 * tópico <prefix>/ack, QoS 1, não retido, payload
 * `{command_id, status: "relay_triggered"|"rejected", relay_channel,
 *  pulse_ms, executed_at}`.
 *
 * `relay_channel`/`pulse_ms` são o eco dos valores do comando tal
 * como recebidos — o backend ignora o ack quando divergem do despacho.
 * `reason` (só em rejeições) é um campo extra, fora do contrato, para
 * diagnóstico (`unknown_action`, `wrong_relay_channel`,
 * `pulse_in_progress`); o backend ignora campos desconhecidos.
 * `executed_at` é omitido se o NTP ainda não sincronizou.
 */
static void publishAck(const char *status, const char *commandId,
                       const char *reason, int relayChannel, int pulseMs) {
  JsonDocument doc;
  doc["command_id"] = commandId;
  doc["status"] = status;
  doc["relay_channel"] = relayChannel;
  doc["pulse_ms"] = pulseMs;
  if (reason != nullptr && reason[0] != '\0') {
    doc["reason"] = reason;
  }
  String at = isoNow();
  if (at.length() > 0) {
    doc["executed_at"] = at;
  }
  publishJson(kTopicAck, doc, /*retained=*/false);
}

// ---------------------------------------------------------------------------
// Execução do pulso
// ---------------------------------------------------------------------------
static void startPulse(const char *commandId, uint16_t pulseMs,
                     int commandRelayChannel, int commandPulseMs) {
  g_pulseDurationMs = pulseMs;
  g_pulseCommandRelayChannel = commandRelayChannel;
  g_pulseCommandPulseMs = commandPulseMs;
  strncpy(g_pulseCommandId, commandId, sizeof(g_pulseCommandId) - 1);
  g_pulseCommandId[sizeof(g_pulseCommandId) - 1] = '\0';
  relayOn();
  g_pulseActive = true;
  g_pulseEndsAtMs = millis() + pulseMs;
  logLine("GATE", String("pulso iniciado: command_id=") + commandId +
                     " pulse_ms=" + pulseMs);
}

static void updatePulse() {
  if (!g_pulseActive) {
    return;
  }
  if ((long)(millis() - g_pulseEndsAtMs) >= 0) {
    relayOff();
    g_pulseActive = false;
    logLine("GATE", String("pulso terminado: command_id=") + g_pulseCommandId);
    publishAck("relay_triggered", g_pulseCommandId, "",
               g_pulseCommandRelayChannel, g_pulseCommandPulseMs);
    g_pulseCommandId[0] = '\0';
  }
}

// ---------------------------------------------------------------------------
// Receção de comandos
// ---------------------------------------------------------------------------
static void onMqttMessage(char *topic, byte *payload, unsigned int length) {
  logLine("MQTT", String("mensagem em ") + topic + " (" + length + " bytes)");
  if (length >= 1024) {
    logLine("MQTT", "payload demasiado grande, ignorado");
    return;
  }
  char buf[1024];
  memcpy(buf, payload, length);
  buf[length] = '\0';

  JsonDocument doc;
  DeserializationError err = deserializeJson(doc, buf);
  if (err) {
    logLine("MQTT", String("JSON inválido: ") + err.c_str());
    return;
  }

  // O publicador do backend envia snake_case
  // ({command_id, action, relay_channel, pulse_ms, tenant_id,
  //  device_code, issued_at} — ver packages/shared-types/src/mqtt.ts);
  // aceitam-se também as chaves camelCase equivalentes — ver PROTOCOL.md.
  const char *commandId = doc["commandId"] | doc["command_id"] | (const char *)nullptr;
  const char *action = doc["action"] | (const char *)"open_gate";
  int relayChannel = doc["relayChannel"] | doc["relay_channel"] | RELAY_CHANNEL;
  int pulseMs = doc["pulseDurationMs"] | doc["pulse_ms"] | PULSE_DURATION_MS;

  if (commandId == nullptr || commandId[0] == '\0') {
    logLine("MQTT", "comando sem command_id, ignorado");
    return;
  }
  if (strcmp(action, "open_gate") != 0 && strcmp(action, "open") != 0) {
    publishAck("rejected", commandId, "unknown_action", relayChannel,
               pulseMs);
    logLine("MQTT", String("ação desconhecida: ") + action);
    return;
  }
  if (relayChannel != RELAY_CHANNEL) {
    publishAck("rejected", commandId, "wrong_relay_channel", relayChannel,
               pulseMs);
    logLine("MQTT", String("canal de relé errado: ") + relayChannel);
    return;
  }
  // Deduplicação: o QoS 1 pode reentregar o mesmo comando.
  if (strcmp(commandId, g_lastCommandId) == 0 &&
      (millis() - g_lastCommandAtMs) < kCommandDedupWindowMs) {
    logLine("MQTT", String("comando duplicado ignorado: ") + commandId);
    return;
  }
  strncpy(g_lastCommandId, commandId, sizeof(g_lastCommandId) - 1);
  g_lastCommandId[sizeof(g_lastCommandId) - 1] = '\0';
  g_lastCommandAtMs = millis();

  // Duração dentro do intervalo do banco (100..15000 ms); fora dele,
  // usa-se o valor configurado no firmware.
  uint16_t pulse = (uint16_t)PULSE_DURATION_MS;
  if (pulseMs >= (int)kPulseMinMs && pulseMs <= (int)kPulseMaxMs) {
    pulse = (uint16_t)pulseMs;
  } else {
    logLine("MQTT", String("pulse_ms fora do intervalo (") + pulseMs +
                       "), a usar o configurado (" + PULSE_DURATION_MS + ")");
  }
  if (g_pulseActive) {
    publishAck("rejected", commandId, "pulse_in_progress", relayChannel,
               pulseMs);
    logLine("MQTT", "pulso já em curso, comando rejeitado");
    return;
  }
  startPulse(commandId, pulse, relayChannel, pulseMs);
}

// ---------------------------------------------------------------------------
// Wi-Fi
// ---------------------------------------------------------------------------
static bool connectWifi() {
  if (WiFi.status() == WL_CONNECTED) {
    return true;
  }
  logLine("WIFI", String("a ligar a ") + WIFI_SSID + " ...");
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  unsigned long started = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - started < 20000) {
    delay(500);
    Serial.print(".");
  }
  Serial.println();
  if (WiFi.status() != WL_CONNECTED) {
    g_wifiAttempts++;
    logLine("WIFI", String("falhou (tentativa ") + g_wifiAttempts + ")");
    if (WIFI_MAX_ATTEMPTS > 0 && g_wifiAttempts >= WIFI_MAX_ATTEMPTS) {
      logLine("WIFI", "demasiadas falhas, a reiniciar o ESP32");
      delay(1000);
      ESP.restart();
    }
    return false;
  }
  g_wifiAttempts = 0;
  logLine("WIFI", String("ligado: IP ") + WiFi.localIP().toString() +
                     " RSSI " + WiFi.RSSI() + " dBm");
  return true;
}

// ---------------------------------------------------------------------------
// MQTT
// ---------------------------------------------------------------------------
static void connectMqtt() {
  if (g_mqtt.connected()) {
    return;
  }
  if (millis() - g_lastMqttAttemptMs < kMqttReconnectDelayMs &&
      g_lastMqttAttemptMs != 0) {
    return;
  }
  g_lastMqttAttemptMs = millis();

  uint16_t port = g_useTls ? MQTT_PORT_TLS : MQTT_PORT_PLAIN;
  logLine("MQTT", String("a ligar a ") + MQTT_HOST + ":" + port +
                     (g_useTls ? " (TLS)" : " (sem TLS)"));
  g_mqtt.setServer(MQTT_HOST, port);
  // LWT: se o módulo cair, o broker publica "offline" (retido) no status.
  bool ok = g_mqtt.connect(MQTT_CLIENT_ID, MQTT_USERNAME, MQTT_PASSWORD,
                           kTopicStatus, 1, /*retained=*/true,
                           "{\"status\":\"offline\"}");
  if (!ok) {
    logLine("MQTT", String("falhou, state=") + g_mqtt.state() +
                       " — nova tentativa em 5 s");
    return;
  }
  logLine("MQTT", String("ligado como ") + MQTT_CLIENT_ID);
  if (g_mqtt.subscribe(kTopicCommands, 1)) {
    logLine("MQTT", String("subscrito: ") + kTopicCommands);
  } else {
    logLine("MQTT", String("FALHA ao subscrever ") + kTopicCommands);
  }
  publishHeartbeat();  // anunciar presença mal se liga
}

// ---------------------------------------------------------------------------
// setup / loop
// ---------------------------------------------------------------------------
void setup() {
  Serial.begin(115200);
  delay(500);
  Serial.println();
  Serial.println("=== MoraVoz gate module ===");
  Serial.print("firmware: ");
  Serial.println(kFirmwareVersion);
  Serial.print("device: ");
  Serial.println(DEVICE_CODE);
  Serial.print("activation: ");
  Serial.println(ACTIVATION_TYPE);

  pinMode(RELAY_PIN, OUTPUT);
  relayOff();
  if (STATUS_LED_PIN >= 0) {
    pinMode(STATUS_LED_PIN, OUTPUT);
    digitalWrite(STATUS_LED_PIN, LOW);
  }

  // Tópicos derivados do prefixo do painel.
  snprintf(kTopicCommands, sizeof(kTopicCommands), "%s/commands", kTopicPrefix);
  snprintf(kTopicAck, sizeof(kTopicAck), "%s/ack", kTopicPrefix);
  snprintf(kTopicStatus, sizeof(kTopicStatus), "%s/status", kTopicPrefix);

  // TLS: com CA configurado valida o certificado; sem CA, liga sem
  // validar (só para teste — ver config.example.h).
  if (g_useTls) {
    if (strlen(MQTT_CA_CERT_PEM) > 0) {
      g_tlsClient.setCACert(MQTT_CA_CERT_PEM);
      logLine("MQTT", "TLS com validação do certificado CA");
    } else {
      g_tlsClient.setInsecure();
      logLine("MQTT", "AVISO: TLS SEM validação do certificado (só para teste)");
    }
    g_mqtt.setClient(g_tlsClient);
  } else {
    g_mqtt.setClient(g_plainClient);
    logLine("MQTT", "AVISO: MQTT sem TLS (só para teste local)");
  }
  g_mqtt.setCallback(onMqttMessage);
  // Buffer maior que o omissão (256) para os payloads JSON.
  g_mqtt.setBufferSize(1024);

  // NTP (melhor esforço) para os timestamps ISO 8601.
  configTime(0, 0, "pool.ntp.org", "time.nist.gov");
}

void loop() {
  if (!connectWifi()) {
    delay(1000);
    return;
  }
  connectMqtt();
  if (g_mqtt.connected()) {
    g_mqtt.loop();
    setStatusLed(true);  // ligado: LED aceso
    if (millis() - g_lastHeartbeatMs >=
        (unsigned long)HEARTBEAT_INTERVAL_S * 1000UL) {
      publishHeartbeat();
    }
  } else {
    // A piscar devagar enquanto não há MQTT (Wi-Fi ok, broker em falta).
    setStatusLed((millis() / 500) % 2 == 0);
  }
  updatePulse();
  delay(10);
}
