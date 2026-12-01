# Projeto MoraVoz 2.0

> **Sua casa sempre ao seu alcance.**

Monorepositório oficial da plataforma **MoraVoz 2.0**, estruturado com isolamento multiempresa (*multi-tenant*) desde a concepção e preparado para evolução modular em etapas.

## Status do Projeto

- **Etapa atual:** Etapa 1 — Estrutura inicial do monorepositório (concluída).
- **Escopo desta etapa:** organização de diretórios, workspaces `pnpm`, configurações base de TypeScript, infraestrutura estrutural (PostgreSQL e MQTT com TLS), tokens oficiais de identidade visual e documentação técnica.
- **Fora de escopo nesta etapa:** implementação de funcionalidades, telas/protótipos, autenticação, integrações reais (Firebase, câmeras, WebRTC, módulos físicos) e dados fictícios.

## Estrutura do Monorepositório

```text
moravoz-2.0/
├── apps/
│   ├── web/              # Painel administrativo e técnico (Next.js)
│   ├── mobile/           # Aplicativo dos moradores (React Native)
│   └── guest/            # Acesso web dos hóspedes (Next.js)
├── backend/              # API e regras de negócio (NestJS)
├── packages/
│   ├── brand/            # Tokens oficiais de identidade visual MoraVoz
│   ├── config/           # Configurações base compartilhadas (TypeScript)
│   └── shared-types/     # Contratos e tipos multiempresa compartilhados
├── infrastructure/       # Configurações estruturais (Docker, PostgreSQL, MQTT TLS)
├── docs/                 # Documentação técnica e arquitetural
├── .editorconfig
├── .env.example
├── .gitignore
├── .npmrc
├── README.md
├── package.json
├── pnpm-workspace.yaml
└── tsconfig.base.json
```

## Stack Tecnológica Prevista

| Camada | Tecnologia | Versão de Referência |
| :--- | :--- | :--- |
| Gerenciamento do Monorepo | pnpm workspaces | `9.15.4` |
| Runtime JavaScript | Node.js | `>=22.0.0` |
| Linguagem | TypeScript | `5.7.3` |
| Frontend Web (`apps/web`, `apps/guest`) | Next.js + React | `15.5.29` / `19.0.9` |
| Aplicativo Moradores (`apps/mobile`) | React Native + React | `0.78.2` / `19.0.9` |
| Backend (`backend`) | NestJS | `11.2.12` |
| Banco de Dados | PostgreSQL | `16` |
| Comunicação de Módulos | MQTT com TLS (Eclipse Mosquitto) | `2.0` (porta `8883`) |

## Identidade Visual Oficial

- **Cores principais:** Azul-marinho (`#0A1E3F`) e degradê azul/verde-água (`#0A1E3F` → `#0F4C81` → `#14B8A6`).
- **Slogan oficial:** *Sua casa sempre ao seu alcance.*
- Consulte `docs/brand/visual-identity.md` e `packages/brand` para os tokens oficiais.

## Arquitetura Multiempresa

O isolamento de dados entre empresas (*tenants*) é previsto desde a fundação em todas as camadas:

- **Contratos compartilhados:** `packages/shared-types` define `TenantId`, `TenantContext` e entidades obrigatoriamente escopadas por `tenantId`.
- **Banco de dados:** `infrastructure/postgres` estabelece o padrão de isolamento via `tenant_id` obrigatório e *Row-Level Security (RLS)*.
- **Mensageria MQTT:** `infrastructure/mqtt` e `docs/architecture/mqtt-tls-architecture.md` padronizam tópicos segregados por `tenantId` sob TLS obrigatório.

Consulte `docs/README.md` para o índice completo da documentação técnica.
