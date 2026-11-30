# Visão Geral do Monorepositório — MoraVoz 2.0

O repositório `moravoz-2.0` adota o modelo de **monorepositório com pnpm workspaces** para manter aplicações, API, contratos compartilhados, infraestrutura e documentação sincronizados sob o mesmo ciclo de versionamento.

## Mapeamento de Workspaces

| Caminho | Pacote | Tecnologia | Responsabilidade |
| :--- | :--- | :--- | :--- |
| `apps/web` | `@moravoz/web` | Next.js `15.5.29` | Painel administrativo e técnico |
| `apps/mobile` | `@moravoz/mobile` | React Native `0.78.2` | Aplicativo dos moradores |
| `apps/guest` | `@moravoz/guest` | Next.js `15.5.29` | Acesso web dos hóspedes |
| `backend` | `@moravoz/backend` | NestJS `11.0.12` | API central e regras de negócio |
| `packages/brand` | `@moravoz/brand` | TypeScript `5.7.3` | Tokens oficiais da identidade visual |
| `packages/config` | `@moravoz/config` | TypeScript `5.7.3` | Perfis compartilhados de `tsconfig` |
| `packages/shared-types` | `@moravoz/shared-types` | TypeScript `5.7.3` | Contratos multiempresa e MQTT |

## Regras de Dependência entre Camadas

1. `packages/*` não podem depender de `apps/*` nem de `backend`.
2. `apps/*` consomem `packages/*` e se comunicam com `backend` exclusivamente via contratos de API (em etapas futuras).
3. `backend` concentra as regras de negócio, acesso ao PostgreSQL e comunicação com o broker MQTT com TLS.
4. Novas aplicações ou pacotes podem ser adicionados diretamente sob `apps/*` ou `packages/*` sem reestruturar o monorepositório.
