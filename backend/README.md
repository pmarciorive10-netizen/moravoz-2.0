# @moravoz/backend

API central e regras de negócio da plataforma **MoraVoz 2.0**, estruturada em **NestJS** com suporte nativo a arquitetura multiempresa (*multi-tenant*).

## Organização de Diretórios

```text
backend/src/
├── config/           # Carregamento e validação futura de configurações por ambiente
├── core/
│   ├── database/     # Camada de persistência PostgreSQL com isolamento por tenant_id (RLS)
│   ├── mqtt/         # Camada estrutural de mensageria MQTT com TLS
│   └── tenancy/      # Contratos de contexto multiempresa
├── modules/          # Módulos de domínio da plataforma (etapas futuras)
└── shared/           # Utilitários e abstrações internas do backend
```

> **Etapa 1:** Apenas estrutura de diretórios, configurações base e contratos estruturais. Nenhuma rota, autenticação ou integração real foi implementada nesta etapa.
