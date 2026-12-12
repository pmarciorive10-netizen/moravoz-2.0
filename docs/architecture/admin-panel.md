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
| `/painel/gestao` | Gestão do imóvel (passo 3): o administrador/síndico gere SÓ o seu imóvel — moradores, módulos, QR e códigos. |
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
- `POST /admin/organizations/:id/units` (201) · `GET …/units` — cadastro e listagem das unidades ATIVAS do imóvel (`{code, block_label?, floor_label?, unit_type?}`; duplicado de bloco + código responde 409).
- `POST /admin/organizations/:id/qr-invitation` (201) · `GET …/qr-invitation` — convite QR fixo do imóvel (ver «Cadastro completo do imóvel» abaixo).
- `GET /admin/audit-log?category=add|edit|remove&limit=50`.

Login do dono usa o fluxo normal (`POST /auth/login`, sem o passo 409
de escolha de condomínio — o dono não tem vínculo). O refresh/logout
também são os normais.

## Cadastro completo do imóvel (migration 0014)

Fluxo do dono para deixar um imóvel pronto a receber visitantes
(org → unidades → QR → imprimir → visitante lê → chamada):

1. `POST /admin/organizations` — cria o imóvel (condomínio,
   residência ou casa de temporada). A casa de temporada já nasce
   com a unidade única (`UNICA`) e o convite fixo próprio
   (`seasonalInvitation` na resposta).
2. `POST /admin/organizations/:id/units` — regista cada unidade
   (`code` 1–40, `block_label?` 1–40, `floor_label?` 1–20,
   `unit_type?` — `apartment` por omissão; valores da 0001:
   `apartment`, `house`, `lot`, `commercial_room`, `common_area`).
   O par (bloco, código) é único por imóvel (índice
   `uq_units_tenant_block_code` da 0001; bloco vazio conta como '').
3. `POST /admin/organizations/:id/qr-invitation` (201) — emite o
   convite QR fixo do imóvel e devolve `{token, url}` com
   `url = /?convite=<token>` (o token em claro só sai aqui, uma vez;
   na base fica só o hash SHA-256). Regras:
   - condomínio sem `unitId`: QR da PORTARIA — o convite fica com
     `unit_id` NULL (0014: `unit_invitations.unit_id` anulável) e o
     visitante escolhe a unidade na página do convite;
   - condomínio com `unitId`: QR da unidade indicada;
   - residência sem `unitId`: QR da sua unidade única ativa (0 ou
     2+ unidades ativas → 400: criar/escolher uma unidade);
   - casa de temporada → 400 (usa o convite fixo próprio,
     `POST …/seasonal-invitation`).
   A regeneração revoga o convite fixo anterior (o QR antigo deixa
   de funcionar) e emite outro token; o índice único parcial
   `uq_unit_invitations_fixed_qr_per_tenant` (0014) impõe no banco
   no máximo um QR fixo aprovado por imóvel. Validade de 5 anos
   (a mesma do convite fixo da temporada).
4. Na mesma transação, a emissão garante o ponto de chamada QR
   (`qr_call_points`): `unit_direct` para a unidade, ou
   `condominium_entrance` (sem unidade) para a portaria — sem ponto
   ativo, `POST /guest/calls` responderia 409. O ponto é reutilizado
   quando já existe um ativo; o `public_token` (32+ base64url, único)
   é exigido pela 0002 mas nunca é lido por nenhum código.
5. `GET /admin/organizations/:id/qr-invitation` — estado do QR
   fixo: `{exists, expiresAt}`. O token NUNCA é devolvido aqui.
6. O visitante lê o QR e segue o fluxo guest com escolha de unidade:
   `GET /guest/invitations/:token` devolve `unitCode: null`,
   `unitId: null` e `requiresUnitChoice: true` no convite da
   portaria; `GET /guest/invitations/:token/units` lista as unidades
   ativas do condomínio; `GET …/units/:unitId/residents` lista os
   moradores da unidade escolhida; `POST /guest/visits` e
   `POST /guest/calls` aceitam `unitId` (obrigatório no convite da
   portaria; divergente do convite de unidade dá 400). O pedido de
   visita guarda a unidade escolhida
   (`guest_visit_requests.unit_id`, 0014) e a lista de visitas
   pendentes mostra o código dessa unidade. `GET
   /guest/turn-credentials?token=…` continua a aceitar o convite da
   portaria (só precisa de validade).

Auditoria: `unit_created` e `qr_invitation_created` (ações novas da
0014 no CHECK de `admin_audit_log`) registam o cadastro de unidades
e a emissão do QR na mesma transação que os causou. A migração 0014
(`infrastructure/postgres/migrations/0014_qr_invitations_org_level.sql`,
aplicada na branch de testes como `moravoz_migrator`; script
`apply-migration-0014.mjs` em `~/workspace/moravoz-auth-test/`) não
toca nas migrations 0001–0013: só relaxa o NOT NULL de
`unit_invitations.unit_id`, acrescenta `is_fixed_qr_invitation` e
`guest_visit_requests.unit_id` (+ FK composta anti-cross-tenant) e
alarga o CHECK de ações da auditoria.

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

## Cadastro com administrador + moradores (passo 2, 2026-12-11)

- O formulário de cadastro (`/painel/proprietario/novo`) e o de
  edição (detalhe do imóvel) têm os campos **Administrador** (um
  email) e **Moradores**/**Gestores** (lista de emails). Ambos
  opcionais: em branco, o dono gere o imóvel.
- Na criação, o servidor cria os convites na mesma transação do
  imóvel (`POST /admin/organizations` devolve `invitationsCreated`
  + `invitationsSkipped`); na edição, só emails novos disparam
  convite (`PATCH /admin/organizations/:id`, idem). Os emails saem
  depois do commit. Ver `invites-and-recovery.md` § "Convites do
  cadastro do imóvel" (papéis por tipo, unidade automática no
  condomínio, ressalva da senha de conta existente).
- O painel de gestão por imóvel completo (moradores, módulos, QR e
  códigos num só lugar) continua a ser o passo 3 — fora de âmbito
  aqui; a edição só adiciona pessoas novas e mostra as já
  convidadas na secção de convites existente.

## Gestão do imóvel pelo administrador/síndico (passo 3, 2026-12-11)

O administrador/síndico gere UM imóvel — o dele — a partir de
`/painel/gestao` (web) e dos endpoints `/tenant/*` (backend,
`backend/src/core/tenant-panel/`). O dono continua pelo caminho do
dono (`/admin/*`); o painel do imóvel não toca no painel do dono.

Endpoints novos (todos com `JwtAuthGuard` + `withTenantAdminSession`):

- `GET /tenant/organization` — resumo do imóvel da sessão.
- `GET /tenant/members` — vínculos do imóvel (nome, email, papel,
  unidade, estado `active`/`invited`).
- `GET /tenant/qr-points` · `PATCH /tenant/qr-points/:pointId/default-device`
  — pontos de chamada QR e o módulo padrão de cada ponto
  (`deviceId: null` limpa o padrão; sem padrão, o portão abre pelo
  módulo mais antigo do imóvel).
- `GET /tenant/qr-invitation` · `POST /tenant/qr-invitation` (201) ·
  `POST /tenant/qr-invitation/image` — QR fixo do imóvel (na casa de
  temporada, o convite fixo próprio; nos outros tipos, o convite QR
  fixo, com ponto de chamada criado quando falta — as mesmas regras do
  `POST /admin/organizations/:id/qr-invitation`).

Convites de moradores e códigos de acesso NÃO têm endpoints novos:
a web reutiliza os endpoints de tenant que já existem e já são
isolados por tenant — `POST/GET/DELETE /mobile/invitations`
(convites; só papéis de morador) e `GET/POST/DELETE
/mobile/access-codes` (códigos; a secção de códigos só aparece na
casa de temporada, que é onde a API os suporta). Os módulos vêm de
`GET /gate/devices` (já tenant-scoped).

Segurança (o essencial do passo 3): o tenant NUNCA vem da URL, do
corpo nem da query — vem da sessão validada. `withTenantAdminSession`
(`AuthSessionService`, ao lado de `withOwnerValidatedSession`) só
aceita `org_admin`/`syndic` com vínculo ativo no banco (passo 4:
também `technician`, só nos imóveis atribuídos pelo dono); token do
dono responde 401, outro papel de tenant responde 403, e um id de
outro imóvel (ponto, módulo, unidade) responde 404 — como se não
existisse. Testes de isolamento em
`backend/test/tenant-panel.test.mjs` (25 testes: o administrador de
A não lê nem altera nada de B; o de A gere A; o dono recebe 401;
morador e porteiro recebem 403).

Deliberadamente FORA (documentado no `TenantPanelService`):

- Remover membros: não existe mecanismo seguro de remoção de
  moradores — nenhuma suspensão/desativação no código, e as FKs
  `ON DELETE RESTRICT` impedem apagar a linha. (Desatribuir um
  técnico pelo dono, passo 4, revoga o vínculo sem apagar.)
- Criar módulos: a criação exige identificadores de hardware
  (hardware_uid, Tuya device id) que o administrador do imóvel não
  tem no painel; o formulário web de módulos não tem campos Tuya, e
  os módulos hoje são registados pelo dono/instalador.
- Editar dados do imóvel (nome, morada, foto): só visual no painel
  do imóvel; a edição fica com o dono.
- Auditoria: as escritas do painel do imóvel (gerar QR, mudar o
  módulo padrão) NÃO vão para `admin_audit_log`, porque o `CHECK` de
  `actor_role` da migration 0010 só aceita `'global_admin'`.
  Registar ações de tenant exige uma migration nova — decisão futura
  do Marcio.

## Técnicos (passo 4, 2026-12-11)

Só o proprietário regista técnicos e lhes atribui imóveis, na
página `/painel/proprietario/tecnicos` (web) e nos endpoints
`/admin/technicians` (backend, `backend/src/core/admin/technician.*`,
sob `withOwnerValidatedSession`):

- `GET /admin/technicians` — técnicos com os imóveis atribuídos.
- `POST /admin/technicians` (201) — regista (`{email, fullName?,
  organizationIds}`).
- `POST /admin/technicians/:userId/assignments` — atribui mais imóveis.
- `DELETE /admin/technicians/:userId/assignments/:organizationId` —
  desatribui um imóvel.

Modelo: cada atribuição é um vínculo `technician` sem unidade no
tenant do imóvel. O técnico entra na web como qualquer papel
(login com papel pedido + seletor quando tem vários imóveis) e usa
o painel por imóvel do passo 3 nos imóveis atribuídos —
`withTenantAdminSession` passou a aceitar `technician`, e o técnico
também convida moradores (`requireTenantInviter`) e gere códigos de
acesso (`ACCESS_CODE_MANAGE_ROLES`) nesses imóveis. É a mesma
superfície do `org_admin`, que não tem operações de excluir imóvel,
morador nem histórico de chamadas — respeita o modelo da
especificação (técnico adiciona, não apaga). Registar módulos
continua com o dono; abrir o portão continua vedado ao técnico
(`canOpenGate` não mudou). `technician` entrou em
`OWNER_INVITABLE_ROLES` (só o dono concede) e continua fora de
`TENANT_INVITABLE_ROLES`: org_admin/síndico/técnico não convidam
técnicos (403). Na web, os formulários de convite não oferecem o
papel técnico — a página de técnicos é a única porta.

Registo/atribuição, sem migration nova:

- **Conta existente e ativa**: o vínculo nasce/reativa `active`
  diretamente. Sem convite, sem email, sem tocar na senha nem nas
  sessões.
- **Email novo** (ou conta `invited` sem convite pendente): UM só
  convite de primeiro acesso, criado no primeiro imóvel da lista
  pelo fluxo existente; os restantes imóveis recebem o vínculo já
  `active`. Sem conta ativa não há login (a validação de sessão
  exige utilizador `active`), por isso nada fica acessível antes da
  aceitação; ao aceitar e definir a senha, todos os imóveis
  atribuídos desbloqueiam de uma vez. Um técnico novo recebe
  exatamente um email, tenha 1 ou 20 imóveis. Se já houver um
  convite pendente para o email, não se envia outro.
- **Desatribuir**: o vínculo passa a `revoked` (valor que o CHECK
  de `organization_memberships.status` da migration 0001 já aceita)
  — nunca se apaga a linha — e os convites de técnico pendentes
  desse imóvel são revogados (aceitar um convite recriaria o
  acesso). O acesso cai de imediato: login e validação de sessão
  exigem vínculo `active`. Reatribuir reativa a mesma linha. Se o
  técnico ainda não fez o primeiro acesso e ficou sem convite
  pendente mas com outros imóveis, a resposta avisa
  (`needsNewInvitation`) e atribuir um imóvel gera convite novo.

Auditoria: atribuir/desatribuir escreve no `admin_audit_log` na
mesma transação, como ação do dono. Não há ação `technician_*` no
CHECK das migrations 0010/0014, por isso regista-se
`organization_updated` sobre o imóvel com o detalhe a explicar
(categoria `add`/`remove`) — o mesmo padrão dos convites do passo
2. As ações do próprio técnico dentro do painel têm a lacuna
conhecida das ações de admin de tenant (`actor_role` só aceita
`global_admin`).

Testes: `backend/test/technicians.test.mjs` (12 testes: registo com
um email, aceitação desbloqueia todos, conta existente sem tocar na
senha, org_admin/técnico não convidam técnicos, desatribuir corta o
acesso, isolamento no imóvel não atribuído).

**Migration pendente (decisão do Marcio):** o CHECK
`user_invitations_role_check` da migration 0013 não aceita o papel
`technician` (foi escrito quando o técnico não era convidável), por
isso registar um técnico com email NOVO falha com 409 legível até
ser aplicada uma migration que alargue o CHECK
(`ALTER TABLE moravoz_core.user_invitations DROP CONSTRAINT
user_invitations_role_check; ADD CONSTRAINT ... CHECK (role IN
('org_admin','syndic','technician','resident_owner','resident',
'dependent'))`). Conta existente, atribuir/desatribuir e o painel
do técnico já funcionam sem ela (E2E em teste 56/56 pelo caminho de
conta existente).

## Por fazer (fora desta tarefa)

- Upload de ficheiros para logótipo/foto da entrada (hoje são URLs).
- Impressão do QR no painel (o token e o URL já existem; falta a página de impressão/QR como imagem).
- Módulos Sonoff com Tasmota/MQTT: o tipo de acionamento já cobre o
  comportamento; o `device_type` ainda só prevê ESP32/ponte/controlador
  — registar um Sonoff hoje seria como `access_controller`.

## Auditoria das ações do administrador do imóvel (migration 0021)

Decisão do Marcio (12/12/2026): as ações de gestão do administrador
do imóvel ficam no mesmo `admin_audit_log` das ações do dono. A
migration 0021 adiciona `tenant_id` (NULL nas linhas do dono),
alarga `actor_role` para `org_admin`/`syndic`/`technician`/
`resident_owner` (este gere senhas de acesso no app), adiciona as
ações `member_invited`, `member_invite_revoked`, `member_removed`
e `qr_point_default_device_changed` (QR, senhas e edição do imóvel
reutilizam `qr_invitation_created`, `access_code_*` e
`organization_updated`) e abre RLS/GRANTs para `moravoz_app` só
nas linhas do tenant da transação — o administrador vê a
atividade recente do seu imóvel (`GET /tenant/audit-log`, secção
«Atividade recente» em `/painel/gestao`) e nunca a de outro; o
Relatório do dono mostra tudo, com imóvel e papel do ator. Cada
registo é escrito na mesma transação da ação
(`backend/src/core/audit/audit-log.ts`): ou os dois acontecem, ou
nenhum. Aplicada só na branch de testes; produção recebe-a com o
pacote do passo 5, após aprovação do Marcio.

## Registar módulo pelo painel do imóvel (técnico/instalador)

Decisão do Marcio (12/12/2026): o técnico/instalador regista o
módulo do portão diretamente no imóvel que atende
(`POST /tenant/gate-devices`, secção «Módulos» de
`/painel/gestao`), em vez de só o dono registar. Quem regista:
`org_admin`/`syndic` do imóvel e o técnico atribuído (a mesma
superfície de gestão dos passos 4–5; morador 403, dono 401 neste
caminho). O tenant vem sempre da sessão validada.

A validação é a partilhada do caminho do dono
(`validateCreateGateDeviceInput`), com lista branca de campos:
credenciais nunca vão no formulário (as da Tuya são da
plataforma, variáveis de ambiente do backend) e nenhum campo
pode indicar outro imóvel — campo fora da lista responde 400.
Formulário por provedor: Tuya (device id + canal `switch_1`/
`switch_2`; o canal do relé deriva do canal Tuya) ou ESP32/MQTT
(identificador de hardware), mais nome, acionamento, pulso e
rede Wi-Fi opcional. Num módulo Tuya sem `hardwareUid` explícito,
o identificador de hardware é o próprio device id — é o que faz
a unicidade global de `hardware_uid` impedir o mesmo aparelho
Tuya em dois imóveis (a coluna `tuya_device_id` não tem
unicidade e o RLS esconde módulos de outros imóveis).
Identificador já registado, neste ou noutro imóvel, responde o
mesmo 409 genérico, sem revelar onde está registado.

O módulo registado pelo painel do imóvel nasce `active` — já nasce funcionando (decisão do Marcio, 12/12/2026); o registo pelo dono continua em `provisioning`:
aparece na lista do imóvel com o estado online, pode ser o
módulo padrão de um ponto QR, e a ativação continua a ser do
dono (botão «Ativar» no detalhe do imóvel). Desativar e remover
continuam a ser só do dono — a especificação: o instalador
adiciona dispositivos, não apaga. A criação fica na auditoria na
mesma transação, reutilizando a ação do dono
`gate_device_created` (o CHECK da 0021 já a aceita) com ator de
tenant — sem migration nova; aparece no Relatório do dono e na
«Atividade recente» do imóvel.
