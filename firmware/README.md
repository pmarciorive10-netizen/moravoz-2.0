# Firmware do módulo de portão — MoraVoz 2.0

Firmware do primeiro módulo de portão do MoraVoz: **ESP32 DevKit + relé**,
pulso de contato seco de ~1 s (configurável), ligado ao backend por
**MQTT sobre TLS**. O contrato exato de tópicos e payloads está em
[`PROTOCOL.md`](PROTOCOL.md). Módulos Sonoff: ver
[`sonoff.md`](sonoff.md).

> Estado (2026-12-05): o firmware existe e **compila** (`pio run`), mas
> **nunca foi testado com hardware real** — não há ESP32 em mãos nem
> broker MQTT a correr. **O Marcio ainda NÃO tem o ESP32** (confirmado
> 2026-12-05 09:46 -03): vai ter de comprar e esperar a entrega; o
> teste físico depende disso. Prioridade do Marcio: ESP32 primeiro; os
> Sonoff (que ele já tem em casa) são o segundo passo (ver `sonoff.md`).
> O publicador do backend também está a ser implementado em paralelo.
> O primeiro teste real é: broker de teste + ESP32 na bancada + comando
> publicado à mão (ver §6).

## 1. O que comprar (primeiro módulo, ~R$ 60–100)

| Item | Notas |
|---|---|
| ESP32 DevKit (WROOM-32, 30 pinos) | O mais fácil para o primeiro teste. Evitar placas "ESP32-S2/C3" nesta fase — o firmware usa a board `esp32dev`. |
| Módulo de relé 1 canal, 5 V, com optoacoplador | **Ativo em LOW** (o mais comum); se for ativo em HIGH, mudar `RELAY_ACTIVE_LEVEL` para `1` em `config.h`. Contacto **NO** (normalmente aberto) para contato seco. |
| Cabo micro-USB de dados (não só de carga) | Para gravar o firmware. |
| Fonte 5 V / 1 A (ou USB do PC) | O relé não deve ser alimentado só pelo pino 3V3 do ESP32. |
| Fios jumper macho-fêmea | Ligação ESP32 → relé. |

Não comprar ainda: fonte externa para o portão, caixa estanque, etc. —
isso decide-se depois do primeiro teste na bancada.

## 2. Ligação elétrica (contato seco)

```text
ESP32 DevKit          Módulo de relé 1 canal
-----------           ----------------------
3V3       ----------> VCC
GND       ----------> GND
GPIO 26   ----------> IN
                       COM  -----> um fio da botoeira do portão
                       NO   -----> outro fio da botoeira do portão
```

- O relé funciona como um **interruptor**: quando o firmware dá o
  pulso, COM–NO fecha durante ~1 s, simulando premir a botoeira.
- **Nunca ligar 220 V ao relé nesta montagem.** O contato seco só
  fecha o circuito de baixa tensão da botoeira do portão.
- `RELAY_ACTIVE_LEVEL = 0` (omissão) assume relé ativo em LOW. Se o
  relé ligar ao contrário (LED do relé aceso sem comando), ponha `1`.
- Outros tipos de acionamento: `active_pulse` (eletroímã) e `ppa_motor`
  usam o mesmo pulso; muda a ligação à placa do portão — ver
  `config.example.h` e `PROTOCOL.md` §7 (A6).

## 3. Registar o módulo no painel (antes de gravar)

1. No painel do dono, criar o condomínio/residência e depois o módulo:
   nome (ex.: "Portão Principal"), código (ex.: `MV-ESP32-0001`),
   tipo de acionamento `dry_contact_pulse`, canal `1`, pulso `1000 ms`.
2. O painel gera e mostra: `mqtt_client_id`
   (`mv.<8 primeiros do tenant>.<device_code>`), o `tenant_id` (UUID)
   e o prefixo `moravoz/<tenant_id>/devices/<device_code>`.
3. Anotar esses três valores — são precisos no passo seguinte.

## 4. Configurar e gravar (USB)

Pré-requisitos no PC: [PlatformIO](https://platformio.org/install/cli)
(`pip install platformio`) ou a extensão PlatformIO no VS Code.

```bash
cd firmware/esp32-gate
cp src/config.example.h src/config.h
# Editar src/config.h: Wi-Fi, broker, TENANT_ID, DEVICE_CODE,
# MQTT_CLIENT_ID, MQTT_TOPIC_PREFIX. NUNCA comitar config.h.
pio run            # compila (tem de passar sem erros)
pio run -t upload  # grava por USB; manter premido BOOT se falhar
pio device monitor # ver os logs (115200 baud)
```

Se `config.h` não existir, o projeto compila na mesma com os
placeholders — o módulo arranca mas não se liga a lado nenhum
(serve para verificar a compilação sem credenciais).

## 5. Verificar que está online

1. **No monitor série** deve aparecer, por esta ordem:
   `WIFI: ligado: IP ...`, `MQTT: ligado como mv....`,
   `MQTT: subscrito: moravoz/.../devices/.../commands` e, a cada 60 s,
   o heartbeat (nada impresso por heartbeat, salvo erro).
2. **No painel do dono**, o módulo passa a `online` quando
   `status = 'active'` e foi visto nos últimos 5 minutos. O `status`
   inicial é `provisioning` — o dono (ou o instalador) muda para
   `active` depois de confirmar o primeiro teste.
3. **Teste de abertura:** no painel/app, "Abrir portão". No monitor
   série deve aparecer `pulso iniciado` / `pulso terminado` e o relé
   deve estalar (LED do relé + clique audível). Sem broker ainda, o
   backend responde `device_offline` — é o comportamento honesto
   atual; o teste manual faz-se publicando no tópico de comandos com
   `mosquitto_pub` ou o MQTT Explorer (ver §6).

## 6. Teste manual sem backend (broker de teste)

```bash
# Broker local de teste (Docker), só para a bancada:
docker run -d --name mosquitto-test -p 1883:1883 eclipse-mosquitto:2
# (sem TLS, sem autenticação — NUNCA em produção)

# Subscrever os eventos/ack do módulo:
mosquitto_sub -h localhost -t "moravoz/<tenant>/devices/<code>/#" -v

# Mandar abrir (num segundo terminal):
mosquitto_pub -h localhost \
  -t "moravoz/<tenant>/devices/<code>/commands" \
  -m '{"command_id":"550e8400-e29b-41d4-a716-446655440000","action":"open_gate","relay_channel":1,"pulse_ms":1000,"tenant_id":"<tenant>","device_code":"<code>"}'
```

Esperado: o relé dá o pulso de 1 s e no `mosquitto_sub` aparece o ack
`{"command_id":"...","status":"relay_triggered",...}` em `.../ack` e o
heartbeat em `.../status`.

## 7. Estrutura

```text
firmware/
├── README.md            # este ficheiro
├── PROTOCOL.md          # contrato MQTT exato + assunções (ler antes de integrar)
├── sonoff.md            # caminho para módulos Sonoff (Tasmota)
└── esp32-gate/          # projeto PlatformIO
    ├── platformio.ini
    └── src/
        ├── main.cpp
        ├── config.example.h   # modelo documentado (versionado)
        └── config.h           # cópia local com credenciais (NÃO versionado)
```

## 8. Limitações conhecidas (não esconder)

- **Sem teste físico.** Compila, mas nunca correu num ESP32 real nem
  falou com um broker real. O Marcio ainda não tem o ESP32 — precisa
  de comprar e esperar a entrega; o teste físico depende disso.
- **Sem OTA.** Atualizações só por USB. Nota: o firmware já ocupa
  83% da flash da partição de app (1,09 MB de 1,31 MB) por causa do
  TLS; uma futura OTA vai exigir outro esquema de partições.
- **Sem sensor de fim-de-curso.** O ack confirma o pulso do relé, não
  que o portão se moveu.
- **TLS sem CA = sem validação.** Se `MQTT_CA_CERT_PEM` estiver vazio,
  o firmware aceita qualquer certificado (só para teste).
- **Um relé.** `relay_channel` existe no modelo, mas o firmware só
  tem um relé físico (canal 1); comandos para outro canal são rejeitados.
- O backend ainda não tem subscritor MQTT: o `last_seen_at` só será
  atualizado quando esse lado for implementado (ver `PROTOCOL.md` A3).
