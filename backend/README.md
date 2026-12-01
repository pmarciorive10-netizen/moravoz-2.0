# @moravoz/backend

API central e fundação técnica multiempresa da plataforma **MoraVoz 2.0**, construída em **NestJS** e **PostgreSQL (`pg`)**.

## Organização de Diretórios

```text
backend/
├── src/
│   ├── config/              # Validação fail-fast de variáveis de ambiente e AppConfigService
│   ├── core/
│   │   ├── database/        # Pool real PostgreSQL (pg) e acesso transacional com RLS
│   │   ├── health/          # Rota técnica GET /health (API + verificação do banco)
│   │   ├── mqtt/            # Reservado para camada MQTT com TLS (etapas futuras)
│   │   ├── tenancy/         # AsyncLocalStorage, contratos multiempresa e middleware de requisição
│   │   └── core.module.ts
│   ├── modules/             # Módulos de negócio futuros (nenhum implementado na Etapa 3.0)
│   ├── shared/
│   │   ├── filters/         # Tratamento global seguro de exceções HTTP
│   │   ├── http/            # Contratos tipados HTTP independentes de framework
│   │   ├── logging/         # Logger técnico com sanitização automática de segredos
│   │   └── shared.module.ts
│   ├── app.bootstrap.ts     # Configuração centralizada (CORS, segurança, shutdown hooks)
│   ├── app.module.ts        # Módulo raiz NestJS
│   └── main.ts              # Ponto de entrada HTTP
└── test/
    └── backend-foundation.test.mjs
```

> **Etapa 3.0:** Fundação técnica do backend (configuração, saúde da API, conexão PostgreSQL, isolamento multiempresa e RLS). Autenticação, cadastro de empresas e módulos de negócio serão implementados nas próximas etapas.
