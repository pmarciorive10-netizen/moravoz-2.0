# MQTT com TLS — Comunicação de Módulos (MoraVoz 2.0)

Configuração estrutural do broker **Eclipse Mosquitto 2.0** utilizando exclusivamente **MQTT sobre TLS (porta 8883)**.

## Diretrizes desta Etapa

- Nenhuma porta sem criptografia (`1883`) é habilitada.
- Conexões anônimas são explicitamente desabilitadas (`allow_anonymous false`).
- O diretório `certs/` é mantido vazio e ignorado pelo `.gitignore`; certificados CA, servidor e cliente nunca devem ser commitados.
- O arquivo `acl.example` documenta o padrão estrutural de segregação de tópicos por `tenant_id`.
- Nenhuma integração real com módulos físicos é configurada nesta etapa.
