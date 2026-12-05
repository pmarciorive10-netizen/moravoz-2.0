# Módulos Sonoff como portão — MoraVoz 2.0

**SEGUNDO PASSO.** Prioridade do Marcio (2026-12-05 09:46 -03): começar
com o **ESP32 DevKit + relé** (firmware em `firmware/esp32-gate/`, guia
em `firmware/README.md`). Os Sonoff ficam para depois, para instalações
em clientes. Este documento deixa o caminho deles preparado — não é
para executar já.

## 1. Modelos — o Marcio JÁ TEM os dois em casa

Confirmado pelo Marcio em 2026-12-05 09:45 -03: ele **já possui** o
Sonoff Basic e o Sonoff MINIR4. Identificação inicial pelas capturas
do Mercado Livre (2026-12-05 09:40 -03):

| Modelo | Aspeto | Chip | Preço visto |
|---|---|---|---|
| **Sonoff Basic** ("Wi-Fi Smart Switch") | Interruptor branco comprido, em linha | **ESP8266** | ~R$ 24,99 |
| **Sonoff MINIR4** | Pequeno, branco com base laranja; terminais N, N, L Out, L In, S1, S2 | **ESP32-C3** | (não anotado na captura) |

## 2. Ressalva IMPORTANTE — nenhum tem contato seco de fábrica

Os relés dos dois modelos **comutam a fase da rede (220 V)**: ligam e
desligam a alimentação que passa por eles. A entrada de botoeira de um
portão espera um **contato seco** — um simples fechar de contacto sem
tensão.

**Consequência:** não se pode ligar a saída do Sonoff direta à
botoeira do portão — isso injetaria 220 V na placa do portão e podia
queimá-la. Opções:

1. **Relé intermediário de contato seco (recomendado):** o Sonoff
   alimenta a bobina de um relé auxiliar (ou um módulo de relé 5 V
   com alimentação própria); os contactos COM/NO desse relé auxiliar
   é que ligam à botoeira do portão, como no ESP32 DevKit.
2. **Modelo com contato seco:** trocar por um Sonoff com saída de
   contato seco (ex.: Sonoff 4CH Pro / Dual R3 em modo contato seco,
   ou um "Sonoff SV"), a confirmar na compra.

Isto vale para os dois modelos. Não há atalho: sem relé intermediário
(ou sem modelo de contato seco), não ligar ao portão.

## 3. O que o Marcio precisa para gravar os Sonoff

O Marcio **não tem adaptador USB-TTL** (confirmado 2026-12-05) — é
preciso comprar um; só faz falta quando chegar a vez dos Sonoff, não
para o ESP32 (que grava por USB direto). Lista completa:

| Item | Para quê |
|---|---|
| Adaptador **USB-TTL 3,3 V** (ex.: CP2102 ou CH340G com jumper 3,3 V) | Gravar os dois Sonoff por série. **Tem de estar a 3,3 V** — a 5 V pode queimar o chip. |
| Fios jumper macho-fêmea e fêmea-fêmea | Ligar o adaptador aos pinos/pontos do Sonoff. |
| Chave de fendas pequena / espátula de plástico | Abrir a caixa do MINIR4 (e do Basic, se necessário). |
| Ferro de soldar + solda (opcional, MINIR4) | Soldar fios aos pontos de teste, se não houver contacto fiável com pinos pogo. |
| Pinos pogo / clipes de teste (opcional, MINIR4) | Alternativa à solda para manter contacto nos pontos de teste durante a gravação. |
| PC com `esptool.py` ou Tasmotizer + Tasmota | Gravação propriamente dita (ver §5). |
| Relé intermediário de contato seco | Entre o Sonoff e o portão (ver §2) — só para o teste no portão real, não para o teste na bancada. |

**Segurança:** trabalhar com os módulos **desligados da rede** durante
a gravação. Nunca ligar o adaptador USB-TTL ao Sonoff com o Sonoff
ligado a 220 V.

## 4. Decisão de firmware: Tasmota para o teste básico, firmware próprio para o MoraVoz

O firmware de fábrica só fala com a nuvem eWeLink — não serve para o
MoraVoz. Há dois firmwares possíveis:

| Firmware | Serve para |
|---|---|
| **Tasmota** | Teste básico: Wi-Fi + MQTT + relé a funcionar, configuração pela página web. **Não fala o protocolo MoraVoz nativamente**: o comando MoraVoz é JSON em `<prefix>/commands` (`commandId`, `pulse_ms`, …) e as regras do Tasmota não fazem parse de JSON arbitrário — não dá para traduzir o comando completo com uma `Rule`. |
| **Firmware próprio (recomendado para o MoraVoz)** | O mesmo protocolo de `firmware/esp32-gate/` (`PROTOCOL.md`), adaptado ao chip e ao pino do relé de cada modelo. O MINIR4 é ESP32-C3 — o código Arduino é o mesmo, muda a board (`esp32-c3-devkitm-1`) e o GPIO do relé. O Basic é ESP8266 — o mesmo código, compilado com o core ESP8266. |

**Plano:** (1) gravar Tasmota para validar que o módulo funciona
(Wi-Fi, MQTT, relé); (2) quando chegar a vez do Sonoff no MoraVoz,
portar o firmware `esp32-gate` para o modelo (ou, em alternativa,
avaliar Tasmota + tradução no backend — decisão a tomar nessa altura,
não agora).

## 5. Guia de gravação — Tasmota (teste básico)

### 5.1. Sonoff Basic (ESP8266)

1. **Abrir a caixa** (parafusos na traseira) e identificar o header de
   série na placa: `VCC (3V3)`, `RX`, `TX`, `GND` e o pino `GPIO0`.
2. **Ligar o adaptador USB-TTL (a 3,3 V!)**:
   `adaptador TX → Sonoff RX`, `adaptador RX → Sonoff TX`,
   `GND → GND`, `3V3 → VCC`. Não ligar nada a 220 V.
3. **Modo flash:** ligar `GPIO0` à massa (GND), ligar o USB ao PC e
   só depois retirar o jumper do GPIO0 (o chip entra em modo de
   gravação ao arrancar com GPIO0 em LOW).
4. **Gravar** (firmware `tasmota.bin` — build standard ESP8266):

   ```bash
   esptool.py --port /dev/ttyUSB0 write_flash -fs 1MB -fm dout 0x0 tasmota.bin
   ```

   No Windows, a porta é `COMx`; em alternativa, usar o
   [Tasmotizer](https://github.com/tasmota/tasmotizer) (interface
   gráfica, faz o mesmo).
5. **Reiniciar** o módulo (desligar e voltar a ligar o USB). O Tasmota
   cria um AP Wi-Fi próprio (`tasmota-XXXX`); ligar a ele e configurar
   o Wi-Fi da casa na página `192.168.4.1`.

### 5.2. Sonoff MINIR4 (ESP32-C3)

1. **Abrir a caixa.** O MINIR4 é fechado por encaixe/colagem — abrir
   com cuidado com uma espátula de plástico nas juntas, sem forçar os
   terminais. Guardar a tampa e os parafusos.
2. **Localizar os pontos de teste de série na placa** (TX, RX, GND,
   3V3). **Confirmar na placa antes de ligar:** identificar os pontos
   pela serigrafia da PCB e, se houver dúvida, por fotos/ documentação
   do modelo exato — não adivinhar os pontos, porque ligar 3V3 ou TX
   no ponto errado pode danificar a placa.
3. **Modo flash (ESP32-C3):** manter o pino de boot em LOW ao
   arrancar (no C3, o GPIO9) e ligar o USB-TTL a 3,3 V
   (`TX → RX`, `RX → TX`, `GND → GND`, `3V3 → 3V3`). Manter contacto
   nos pontos de teste durante toda a gravação (pinos pogo, clipes ou
   fios soldados temporariamente).
4. **Gravar** (firmware **`tasmota32c3.bin`** — build própria para
   ESP32-C3; **não** usar o `tasmota.bin` do ESP8266 nem o
   `tasmota32.bin` do ESP32 clássico):

   ```bash
   esptool.py --port /dev/ttyUSB0 write_flash 0x0 tasmota32c3.bin
   ```

5. **Reiniciar** e configurar o Wi-Fi como no Basic (§5.1 passo 5).

## 6. Configuração Tasmota + tópicos MQTT (teste básico)

Depois de gravado e ligado ao Wi-Fi, o Tasmota configura-se pela sua
página web ou pela consola. Valores a usar (iguais aos do registo no
painel do dono — ver `PROTOCOL.md` §1):

```text
# Consola do Tasmota (Backlog executa tudo de seguida):
Backlog MqttHost <endereço do broker>; MqttPort 8883; MqttUser <utilizador>;
  MqttPassword <senha>; ClientId mv.<8 primeiros do tenant>.<device_code>;
  Topic moravoz/<tenant_id>/devices/<device_code>; FullTopic %prefix%/%topic%/
```

- `ClientId` e `Topic` têm de ser **iguais** aos do painel
  (`mqtt_client_id` e `mqtt_topic_prefix`). `FullTopic %prefix%/%topic%/`
  faz o Tasmota publicar em
  `moravoz/<tenant>/devices/<code>/tele/STATE`,
  `.../stat/RESULT`, etc. — são os tópicos **nativos do Tasmota**, não
  os do protocolo MoraVoz (`<prefix>/commands|ack|status`).
- **TLS (porta 8883):** a configuração TLS do Tasmota (certificado CA /
  fingerprint) depende da versão instalada — confirmar na consola com
  `MqttFingerprint` / na documentação da versão gravada, na altura do
  teste. Para o primeiro teste na bancada, pode usar-se um broker
  local sem TLS (porta 1883, `MqttPort 1883`) — nunca em produção.
- Comandos úteis do portão (consola):

```text
PulseTime1 10        # pulso de 1 s (valor em décimos de segundo)
PowerOnState 0       # relé DESLIGADO ao arrancar (nunca abrir sozinho)
Power1 ON            # teste manual: liga o relé e o PulseTime desliga-o ao fim de 1 s
```

## 7. Verificação depois da gravação (para cada Sonoff)

1. **Wi-Fi:** o módulo aparece na rede (página web do Tasmota
   acessível pelo IP; consola mostra `WIFI: Ligado`).
2. **MQTT:** na consola do Tasmota, `MQT: Ligado` (ou `MQTT: Connected`).
   Num terminal, subscrever tudo do módulo e confirmar as mensagens:
   `mosquitto_sub -h <broker> -t "moravoz/<tenant>/devices/<code>/#" -v`
   — deve aparecer o `tele/.../STATE` periódico.
3. **Pulso:** na consola, `Power1 ON` — o relé tem de estalar (clique
   audível) e desligar sozinho ao fim de 1 s (`PulseTime1 10`). No
   `mosquitto_sub`, ver o `stat/.../RESULT` com `POWER1: OFF` após o pulso.
4. **Sem 220 V no teste de bancada:** o relé do Sonoff comuta a fase;
   o teste do pulso faz-se **sem nada ligado à saída** (só o clique).
   A ligação ao portão real só se faz com o relé intermediário de
   contato seco (§2) e com o portão desligado durante a instalação.
5. **Registo no painel:** o módulo já deve existir no painel do dono
   (mesmo `device_code` / `mqtt_client_id`); o estado `online` do
   painel só passa a funcionar quando o backend tiver o subscritor
   MQTT (ver `PROTOCOL.md` A3) — até lá, a verificação é pelo
   `mosquitto_sub` e pela consola do Tasmota.

## 8. O que falta para avançar com Sonoff

1. ESP32 DevKit primeiro (prioridade do Marcio): comprar, esperar a
   entrega, firmware + teste físico — o teste dos Sonoff vem depois.
2. Comprar o adaptador USB-TTL 3,3 V (o Marcio não tem) + jumpers.
3. Broker MQTT do MoraVoz definido (endereço, TLS, credenciais por
   módulo) — sem ele, nem o ESP32 nem o Tasmota têm com quem falar.
4. Portar o firmware `esp32-gate` para o MINIR4 (ESP32-C3) e para o
   Basic (ESP8266), ou decidir a alternativa Tasmota + tradução.
5. Relé intermediário de contato seco para a ligação ao portão real.
