/**
 * MoraVoz 2.0 — Configuração do módulo de portão (ESP32 + relé).
 *
 * COPIAR este ficheiro para `config.h` (na mesma pasta) e editar os
 * valores antes de gravar. `config.h` está no .gitignore do projeto e
 * NUNCA deve ser commitado: contém a senha do Wi-Fi e as credenciais
 * do broker MQTT. Sem `config.h`, o firmware compila com estes valores
 * de exemplo (placeholders) — o módulo arranca, mas não se liga a
 * lado nenhum.
 *
 * Os valores de TENANT_ID, DEVICE_CODE, RELAY_CHANNEL e
 * PULSE_DURATION_MS têm de ser IGUAIS aos do módulo registado no
 * painel do dono (tabela moravoz_core.gate_devices). O painel gera:
 *   mqtt_client_id = "mv.<8 primeiros do tenant_id>.<device_code>"
 *   mqtt_topic_prefix = "moravoz/<tenant_id>/devices/<device_code>"
 * Ver firmware/PROTOCOL.md para o contrato exato de tópicos/payloads.
 */
#pragma once

// ---------------------------------------------------------------------------
// Wi-Fi (rede 2.4 GHz — o ESP32 não liga a redes só de 5 GHz)
// ---------------------------------------------------------------------------
#define WIFI_SSID "SUA_REDE_WIFI"
#define WIFI_PASSWORD "SUA_SENHA_WIFI"
// Tentativas de ligação antes de reiniciar o ESP32 (0 = tentar para sempre).
#define WIFI_MAX_ATTEMPTS 20

// ---------------------------------------------------------------------------
// Broker MQTT
// ---------------------------------------------------------------------------
// Endereço do broker. Ex.: "broker.exemplo.com" ou o IP do Mosquitto
// local. Ainda NÃO há broker de produção do MoraVoz: o agente do
// backend está a implementá-lo em paralelo (ver PROTOCOL.md, "Assunções").
#define MQTT_HOST "broker.exemplo.com"
// TLS (mqtts, porta 8883) é o obrigatório pela arquitetura do MoraVoz.
// Ponha 0 só para testes locais sem TLS (porta 1883).
#define MQTT_USE_TLS 1
#define MQTT_PORT_TLS 8883
#define MQTT_PORT_PLAIN 1883
#define MQTT_USERNAME ""  // utilizador do broker (vazio = sem autenticação)
#define MQTT_PASSWORD ""  // senha do broker
// Client ID: tem de ser IGUAL ao mqtt_client_id do painel, único global.
// Formato gerado pelo painel: mv.<8 primeiros do tenant_id>.<device_code>
#define MQTT_CLIENT_ID "mv.00000000.MV-ESP32-0000"

// Certificado CA do broker (PEM), para validar o TLS.
// Cole o conteúdo entre R"PEM(...)PEM" quando o broker estiver definido.
// Se ficar vazio, o firmware liga com TLS SEM validar o certificado
// (setInsecure) — aceitável só em teste; NUNCA em produção.
#define MQTT_CA_CERT_PEM ""

// ---------------------------------------------------------------------------
// Identidade do módulo (tem de bater com o registo no painel do dono)
// ---------------------------------------------------------------------------
// UUID do condomínio/residência (tenant_id em gate_devices).
#define TENANT_ID "00000000-0000-0000-0000-000000000000"
// Código do módulo (device_code em gate_devices, 3..64 chars).
#define DEVICE_CODE "MV-ESP32-0000"
// Prefixo de tópicos: "moravoz/<tenant_id>/devices/<device_code>".
// É o CHECK da migration 0001; não inventar outro formato.
#define MQTT_TOPIC_PREFIX "moravoz/00000000-0000-0000-0000-000000000000/devices/MV-ESP32-0000"

// ---------------------------------------------------------------------------
// Relé / acionamento
// ---------------------------------------------------------------------------
// GPIO ligado ao IN do módulo de relé. GPIO 26 por omissão (livre no
// DevKit, sem funções de boot). Evitar GPIO 0, 2, 12, 15 (boot/strapping).
#define RELAY_PIN 26
// Canal do relé (relay_channel no painel, 1..16). Só há um relé físico
// nesta fase; comandos para outro canal são rejeitados com ack de erro.
#define RELAY_CHANNEL 1
// Tipo de acionamento (activation_type no painel):
//   "dry_contact_pulse" — pulso contato seco (omissão)
//   "active_pulse"      — pulso ativo (eletroímã)
//   "ppa_motor"         — motor PPA (pulso; validar no hardware PPA)
// Os três são um pulso temporizado; a diferença está na ligação
// elétrica (ver firmware/README.md). O firmware não distingue o
// comportamento entre eles — só o reporta no heartbeat.
#define ACTIVATION_TYPE "dry_contact_pulse"
// Nível que ENERGIZA o relé. A maioria dos módulos de relé baratos
// (com optoacoplador) é ATIVO EM LOW: GPIO LOW = relé ligado.
// Se o seu módulo for ativo em HIGH, ponha 1.
#define RELAY_ACTIVE_LEVEL 0
// Duração do pulso em ms (pulse_duration_ms no painel, 100..15000).
// Omissão: 1000 ms (~1 s, contato seco). O comando MQTT pode pedir
// outra duração dentro do intervalo; fora dele, usa-se este valor.
#define PULSE_DURATION_MS 1000
// LED de estado (GPIO 2 no DevKit; -1 = sem LED). Aceso quando há
// ligação MQTT, a piscar devagar enquanto o broker não responde.
// (O Arduino core 4.0 não define LED_BUILTIN para a board esp32dev.)
#define STATUS_LED_PIN 2

// ---------------------------------------------------------------------------
// Heartbeat / estado
// ---------------------------------------------------------------------------
// Intervalo do heartbeat (s). O painel considera o módulo online se
// `status = 'active'` E `last_seen_at` < 5 min. 60 s dá margem larga.
#define HEARTBEAT_INTERVAL_S 60
// Versão do firmware, reportada no heartbeat/ack e guardada em
// gate_devices.firmware_version pelo backend (quando implementado).
#define FIRMWARE_VERSION "1.0.0"
// Fuso para os timestamps ISO 8601 (NTP, melhor esforço). -03:00 = Brasil.
#define TIMEZONE_OFFSET_SECONDS (-3 * 3600)
