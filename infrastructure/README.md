# Infraestrutura — MoraVoz 2.0

Este diretório concentra os arquivos declarativos e modelos de infraestrutura da plataforma **MoraVoz 2.0**:

- `docker/`: composição base dos serviços locais (PostgreSQL 16 e broker MQTT Eclipse Mosquitto 2.0 com TLS).
- `postgres/`: fundação estrutural do banco de dados para isolamento multiempresa (*Row-Level Security*).
- `mqtt/`: modelo de configuração do broker MQTT com TLS obrigatório (porta `8883`) e exemplo estrutural de ACL por empresa (*tenant*).

> **Segurança:** Nenhuma senha, chave privada ou certificado TLS deve ser versionado neste diretório. Utilize exclusivamente variáveis de ambiente locais (`.env`) e provisionamento seguro por ambiente.
