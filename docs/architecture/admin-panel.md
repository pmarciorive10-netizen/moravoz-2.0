# Painel do proprietário — MoraVoz 2.0

Data: 04/12/2026. Decisão do Marcio: ele é o DONO (proprietário) da
plataforma e gere TODOS os imóveis a partir deste painel — condomínios,
residências e casas de temporada — com relatório de auditoria das suas
ações. A prévia visual (escuro azul-marinho + azul/verde-água, 4 blocos)
foi aprovada por ele a 04/12/2026.

## Rotas e endpoints

Web (`apps/web`, `NEXT_PUBLIC_API_URL` = backend):

| Rota | O que faz |
|---|---|
| `/painel` | Painel do condomínio (síndico/porteiro). A sessão do dono é redirecionada daqui para `/painel/proprietario`. |
| `/painel/proprietario` | Painel do dono: só resumo + atalhos (4 blocos: Condomínio, Residência, Casa de temporada, Relatório). |
| `/painel/proprietario/condominios` | Só condomínios. |
| `/painel/proprietario/residencias` | Só residências. |
| `/painel/proprietario/temporadas` | Só casas de temporada. |
| `/painel/proprietario/novo` | Cadastro de imóvel (nome, tipo, logótipo, endereço, GPS, nº de unidades, plano, foto da entrada). |
| `/painel/proprietario/[id]` | Detalhe: resumo, edição, módulos do portão (registar, alterar acionamento, desativar, remover) e remoção do imóvel. |
| `/painel/proprietario/relatorio` | Relatório: histórico real de eventos, com filtros Todos/Adicionados/Alterações/Removidos. |

Backend (`backend/src/core/admin/`, `GET/POST/PATCH/DELETE /admin/*`):

- `GET /admin/summary` — totais (por tipo, módulos online/offline, eventos de hoje).
- `GET /admin/organizations?type=…&includeArchived=…` · `POST /admin/organizations` (201) · `GET/PATCH/DELETE /admin/organizations/:id`.
- `GET /admin/organizations/:id/devices` · `POST …/devices` (201) · `PATCH/DELETE …/devices/:deviceId`.
- `GET /admin/audit-log?category=add|edit|remove&limit=50`.

Login do dono usa o fluxo normal (`POST /auth/login`, sem o passo 409
de escolha de condomínio — o dono não tem vínculo). O refresh/logout
também são os normais.

## Segurança (o que NÃO muda)

- Só a sessão do dono entra: `JwtAuthGuard` + `AuthSessionService.
  withOwnerValidatedSession` (token verificado localmente, conta
  revalidada no banco — `active` + `is_global_admin` — a cada operação).
  Token de tenant responde 401 em `/admin/*`, mesmo com corpo inválido
  (a sessão é validada antes do corpo). Sem token, 401.
- Tudo corre no pool dedicado `moravoz_global_admin`, sob o escopo
  `global_admin` (`withGlobalAdminTransaction`). O token do dono
  continua a NÃO abrir dados de tenant: nenhum endpoint de tenant o
  aceita, e nenhum papel de condomínio (síndico, porteiro, morador)
  ganha acesso a outro condomínio — nada disso foi mexido.
- `moravoz_app` não tem qualquer privilégio em `admin_audit_log`
  (verificado: `SELECT` como `moravoz_app` dá 42501).

## Modelo de dados (migration 0010)

Ficheiro `infrastructure/postgres/migrations/0010_admin_audit_log.sql`
(aplicada primeiro na branch de testes e depois na `main` de produção,
como `moravoz_migrator`; scripts `apply-migration-0010.mjs` e
`apply-migration-0010-prod.mjs` em `~/workspace/moravoz-auth-test/`).
Não toca nas migrations 0001–0009.

- `organizations`: + `logo_url`, `address`, `latitude`/`longitude`,
  `plan` (`basic`/`professional`/`business` — Básico/Profissional/
  Empresarial; limites e preços ainda por formalizar),
  `entrance_photo_url`, `declared_unit_count` (nº declarado no
  cadastro; o nº real vive em `units`). `organization_type` passa a
  aceitar `residence` e `seasonal_house` (os tipos do painel são
  `condominium`, `residence`, `seasonal_house`).
- `gate_devices`: + `activation_type` (`dry_contact_pulse` — pulso
  contato seco, `active_pulse` — pulso ativo/eletroímã, `ppa_motor` —
  motor PPA) e `wifi_ssid` (só o nome da rede, nunca a senha).
  `mqtt_client_id` é gerado pelo serviço (`mv.<8 primeiros do id da
  org>.<device_code>`) e `mqtt_topic_prefix` segue o CHECK da 0001
  (`moravoz/<tenant_id>/devices/<device_code>`). O `device_code` pode
  vir do formulário ou é gerado (`MV-ESP32-XXXX`).
- `admin_audit_log`: ação, entidade, ator e data/hora. Sem `tenant_id`
  (âmbito global por desenho) e **append-only**: só `SELECT` e `INSERT`
  para `moravoz_global_admin`; sem políticas nem privilégios de
  UPDATE/DELETE. Cada escrita do painel regista a entrada **na mesma
  transação** que a escrita que a causou. O nome do ator e da entidade
  são snapshots do momento da ação.

## Decisões (porquê)

- **Remoção = arquivamento/revogação, não apagamento físico.**
  `gate_devices` é referenciado por `qr_call_points` e
  `gate_access_logs`, e `organizations` por todas as tabelas de tenant
  (FKs `ON DELETE RESTRICT`). `DELETE /admin/organizations/:id` põe
  `status = 'archived'`; `DELETE …/devices/:deviceId` põe
  `status = 'revoked'`. O slug do imóvel arquivado e o `hardware_uid`
  do módulo revogado continuam reservados (unicidade global). A
  auditoria guarda o que foi removido (com contagens de unidades e
  moradores, quando houver).
- **Online/offline do módulo é derivado, não declarado.** Um módulo é
  `online` quando está `active` E foi visto nos últimos 5 minutos
  (`last_seen_at`). Sem hardware ligado, tudo fica offline — a API
  nunca inventa um módulo online. O estado `status` continua a ser o
  da 0001 (`provisioning`/`active`/`maintenance`/`disabled`/`revoked`).
- **Sem ecrãs de demonstração.** Unidades e moradores no detalhe são
  contagens reais (`units` e `organization_memberships`); as abas de
  gestão de unidades/moradores ainda não existem e por isso não
  aparecem — o detalhe mostra Resumo + Módulos. O logótipo e a foto da
  entrada são URLs (o envio de ficheiros ainda não existe).
- **Reutilização do schema.** Nenhuma tabela nova de domínio: as
  colunas do painel vivem em `organizations` e `gate_devices`. A única
  tabela nova é a de auditoria.
- **Slug.** Gerado do nome (sem acentos, minúsculas, hífens); em
  colisão, `-2`, `-3`, … — nunca é erro para o dono.

## Verificação (04/12/2026)

- Backend: `node --test test/*.test.mjs` — **117/117** (103 anteriores +
  14 novos em `test/admin-owner-panel.test.mjs`: dono lista/cria/edita/
  remove; tenant → 401; sem token → 401; validação 400; conflitos 409;
  auditoria e resumo). `tsc --noEmit` limpo (backend e web).
- E2E ao vivo na branch de testes (backend local + Neon
  `moravoz-auth-ed25519-test`): **24/24 PASS** — login do dono,
  criar os 3 tipos de imóvel, criar/editar módulo, editar plano,
  auditoria (add/edit), tenant → 401, sem token → 401, 400/404, e
  limpeza (os 3 imóveis de teste arquivados). Os imóveis/módulos de
  teste ficaram arquivados/revogados na branch de testes, com o
  histórico na auditoria — a produção nunca recebeu dados de teste.
- Web: `next build` limpo (rotas `/painel/proprietario/*`); smoke
  HTTP 11/11 (todas as páginas do painel + `/painel`, `/login`, `/`
  respondem 200 com a concha do dono).

## Por fazer (fora desta tarefa)

- Gestão de unidades e moradores por imóvel (páginas e endpoints).
- Upload de ficheiros para logótipo/foto da entrada (hoje são URLs).
- QR Code por imóvel (o QR é fixo por produto; ainda não há geração
  nem impressão no painel).
- Registo de síndico/moradores no cadastro do imóvel.
- Módulos Sonoff com Tasmota/MQTT: o tipo de acionamento já cobre o
  comportamento; o `device_type` ainda só prevê ESP32/ponte/controlador
  — registar um Sonoff hoje seria como `access_controller`.
