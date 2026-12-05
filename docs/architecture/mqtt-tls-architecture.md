# Arquitetura MQTT com TLS — MoraVoz 2.0

A comunicação entre o backend e os módulos futuros da plataforma utiliza **MQTT sobre TLS (porta 8883)**, com modelo estrutural baseado em **Eclipse Mosquitto 2.0**.

## Diretrizes de Transporte e Segurança

- **Protocolo obrigatório:** `mqtts://` com TLS `1.2+` (`rejectUnauthorized: true`).
- **Porta padrão:** `8883`. A porta `1883` sem criptografia permanece desabilitada.
- **Acesso anônimo:** proibido (`allow_anonymous false`).
- **Autenticação de módulos (etapas futuras):** recomendada via certificados de cliente (*mTLS*), mapeando a identidade do certificado para políticas de ACL por empresa (*tenant*).

## Convenção Estrutural de Tópicos

> **Atualizado (2026-12-05):** a forma abaixo era a convenção da Etapa
> 1 e **nunca foi implementada**. A forma em vigor é a do documento
> [Hardware do portão — broker MQTT, tópicos e payloads](./gate-hardware.md):
> o prefixo por módulo é `moravoz/<tenantId>/devices/<deviceCode>`
> (`gate_devices.mqtt_topic_prefix`, com CHECK no banco) e os canais
> penduram dele — comandos em `<prefixo>/commands`, acks em
> `<prefixo>/ack`. O resto deste documento (TLS obrigatório, sem
> anónimo) mantém-se.

```text
moravoz/<tenantId>/devices/<deviceId>/commands
moravoz/<tenantId>/devices/<deviceId>/ack
moravoz/<tenantId>/telemetry/<deviceId>
moravoz/<tenantId>/events/<deviceId>
moravoz/<tenantId>/status/<deviceId>
```

> **Escopo da Etapa 1:** Apenas convenções, contratos de tipos (`packages/shared-types/src/mqtt.ts`) e templates de infraestrutura (`infrastructure/mqtt/`). Nenhuma conexão ou integração com módulos físicos foi implementada.
