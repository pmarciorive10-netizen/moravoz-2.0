# Links de convidado para visitantes — MoraVoz 2.0

## O modelo de produto

O morador abre a função **Visitante** no app, gera um link de
convidado (nome do visitante + período de validade em datas, de um
dia a outro) e partilha-o pelo WhatsApp do visitante (ou copia /
partilha por outro meio). O visitante abre o link e vê uma página
com um botão **"Abrir Portão"**; depois da validade, o link é
inválido. Não há chamada nem é preciso instalar a app.

- **Criação**: `POST /mobile/guest-links` com `{visitorName,
  validFrom, validUntil, maxUses?, visitorEmail?}`. Devolve 201 com a URL completa
  (`${GUEST_APP_URL}/convidado?token=<token>`) **uma única vez** — a
  listagem nunca a volta a devolver. Com `visitorEmail`, o link é
  também enviado automaticamente por email ao visitante (ver
  «Envio automático por email»); sem ele, o morador partilha o link
  manualmente, como antes.
- **Validade**: janela `validFrom`/`validUntil` escolhida pelo
  morador (datas de início/fim). Fora dela, o link responde com a
  mesma resposta genérica do link inválido.
- **Multi-uso**: dentro da validade, um link pode abrir o portão
  várias vezes. `maxUses` (opcional) limita o nº de aberturas;
  `null` (omissão) = ilimitado dentro da janela. A **expiração é o
  que limita o risco** de um link partilhado: um link de um dia só
  serve nesse dia, e a revogação corta o acesso de imediato.
- **Revogação**: `DELETE /mobile/guest-links/:id` — transição de
  estado `active` -> `revoked`, idempotente (revogar duas vezes
  responde 200 `{revoked: true}` nas duas).
- **Número de WhatsApp**: é só o destino da partilha no app do
  morador — **não é guardado no servidor** nem faz parte do corpo de
  criação. O mesmo vale para o **email do visitante**
  (`visitorEmail`): é só o destino do envio automático e **não é
  guardado** — depois do envio, nada fica na tabela (ver «Envio
  automático por email»).

## Envio automático por email

Quando a criação inclui `visitorEmail` (opcional, validado como
email — mesma regra dos convites — inválido responde 400), o
backend envia o link ao visitante por email, em PT-BR, com o nome
do condomínio/residência, o nome do visitante, o link completo e a
janela de validade formatada no fuso horário do condomínio
(`EmailService.sendGuestLink`, em
`backend/src/core/email/email.service.ts`).

- **Resposta**: a criação devolve sempre `emailSent` — `true` só
  quando o email saiu de facto; `false` quando não há `visitorEmail`
  ou quando o email não está configurado. Sem `visitorEmail`, o
  comportamento é o de sempre (link criado + URL para partilha
  manual, com `emailSent: false`).
- **Degradação honesta (igual aos convites)**: sem `EMAIL_API_KEY`
  + `EMAIL_FROM`, o envio é um no-op (`{sent: false, reason:
  'email_not_configured'}`) — o link é criado na mesma e a URL é
  devolvida com `emailSent: false` para partilha manual. **Nunca se
  diz que o email saiu quando não saiu.** Uma falha do Resend
  (`resend_http_*`, `email_send_failed`) também não impede a
  criação do link: o morador recebe a URL e partilha manualmente.
- **Dependência**: conta no Resend + API key (`EMAIL_API_KEY`) e um
  domínio remetente verificado (`EMAIL_FROM`) — o mesmo que os
  convites já exigem (ver `docs/architecture/invites-and-recovery.md`).
  **A conta Resend ainda não existe** (5 Dez 2026): até o Marcio a
  criar, todos os envios degradam para `emailSent: false` + partilha
  manual, sem erro.
- **Decisão de armazenamento — TRANSIENTE (sem migration)**:
  o email do visitante **não é guardado** na tabela `guest_links`
  nem em nenhuma outra: só existe durante o envio. Razões: (1) não
  há necessidade — depois do envio, nada precisa dele (o link
  continua válido e revogável sem saber o email); (2) coerência com
  o WhatsApp, que também não é guardado; (3) menos dados pessoais
  retidos (LGPD); (4) sem migration nova — a tabela 0012 fica
  intacta. Se um dia for preciso reenviar ou auditar para que email
  foi o link, aí sim será preciso guardar — com migration nova e
  decisão do Marcio.

## Dados (`moravoz_core.guest_links`, migration 0012)

| Coluna | Regra |
| --- | --- |
| `tenant_id`, `unit_id` | FK composta anti-cross-tenant para `units (tenant_id, id)` |
| `token_hash` | Hash SHA-256 (hex, 64 caracteres) do token, **o único valor guardado**; único na tabela |
| `visitor_name` | Nome do visitante, 2–80 caracteres |
| `valid_from`, `valid_until` | Janela de validade; `valid_until > valid_from` |
| `max_uses` | Nº máximo de aberturas; `NULL` = ilimitado dentro da janela (`>= 1` quando definido) |
| `use_count` | Nº de aberturas bem-sucedidas (`>= 0`, nunca acima de `max_uses`) |
| `status` | `'active'` \| `'revoked'` (a revogação é lógica, não apaga) |
| `created_by` | Quem criou o link (morador do tenant) |
| `last_used_at` | Última abertura bem-sucedida com o link |

RLS por tenant (`can_access_tenant`) com `FORCE ROW LEVEL SECURITY`,
`DELETE` só para o escopo global — o mesmo padrão das tabelas
anteriores. `moravoz_app`: `SELECT, INSERT, UPDATE`;
`moravoz_global_admin`: `SELECT, INSERT, UPDATE, DELETE`.

A migration 0012 também alarga o CHECK existente de
`gate_access_logs.trigger_source` (sem tocar nas migrations
antigas, como a 0011 fez): passa a aceitar `'guest_link'`.

## Endpoints

### Página e abertura públicas

- `GET /guest/links/:token` (público): devolve só o mínimo para a
  página — `{organizationName, unitCode, visitorName, validUntil}`.
  Link inválido, expirado ou revogado → 404 genérico «Link de
  convidado inválido ou expirado.», sem revelar se o token existe.
  O esgotamento (`max_uses` atingido) **não** esconde a página: só
  bloqueia a abertura (a página mostra o link e o botão responde
  401 quando o visitante tenta abrir).
- `POST /guest/links/:token/open` (público, rate-limited): valida o
  link (estado, janela, `max_uses`) e despacha a abertura pelo
  **mesmo caminho** de `POST /gate/open`
  (`GateService.dispatchGuestLinkCommand`, origem `guest_link`,
  registo em `gate_access_logs`, `last_used_at` / `use_count`
  atualizados). Sucesso 200: a mesma forma de `POST /gate/open`
  (`GateOpenResult`) mais `opened: true`.
  - `opened: true` significa «link aceite e comando emitido». A
    abertura **física** só aconteceu quando `result` é `dispatched`:
    sem hardware ligado, `result` é `device_offline` e o portão **não**
    abriu, apesar de `opened: true`. O frontend tem de ler
    `result`/`status` para dizer ao visitante se o portão abriu de
    facto. Sem módulo configurado no imóvel, responde 409 como
    `POST /gate/open`.
  - Link inválido, expirado, revogado ou esgotado → 401 genérico
    «Link de convidado inválido ou expirado.», sem enumeração.

### Gestão no app

- `GET /mobile/guest-links`, `POST /mobile/guest-links` (201),
  `DELETE /mobile/guest-links/:id` (200 `{revoked: true}`): sessão
  de tenant, papéis `resident`, `resident_owner`, `org_admin`,
  `syndic` apenas (os outros recebem 403). Sem `unitId`, usa a
  unidade da sessão; sem unidade na sessão, 400.
  - **O porteiro (`doorman`) NÃO gere links**, por decisão de
    produto: o link é o convite do morador para o seu visitante — é
    o morador (ou o proprietário/síndico do imóvel) quem o cria e
    revoga. O porteiro continua a abrir o portão e a ver os pedidos
    pendentes. `dependent` também não gere links.
  - **Âmbito da listagem**: com unidade na sessão, o morador só vê
    os links da **sua** unidade; sem unidade na sessão
    (`org_admin`/`syndic`), vê os links do condomínio todo.
  - A criação devolve `{...view, url}` — a URL completa **só aqui**.
    Sem auditoria no Relatório: o `admin_audit_log` só aceita o
    âmbito `global_admin`. Com `visitorEmail`, devolve também
    `emailSent` (`true` só quando o email saiu de facto); sem
    `visitorEmail`, `emailSent` é `false`.

`GuestLinkView`:

```json
{
  "id": "…",
  "organizationId": "…",
  "unitId": "…",
  "unitCode": "101 Bloco A",
  "visitorName": "Ana Beatriz Souza",
  "status": "active",
  "validFrom": "2026-12-05T08:00:00.000Z",
  "validUntil": "2026-12-08T08:00:00.000Z",
  "maxUses": null,
  "useCount": 0,
  "createdAt": "…",
  "lastUsedAt": null
}
```

## Segurança

- **O token em claro nunca é guardado.** É gerado no servidor (32
  bytes aleatórios, `crypto.randomBytes`, base64url — 43
  caracteres), guardado fica só o hash SHA-256 em hexadecimal, no
  mesmo formato dos convites
  (`backend/src/core/guest/guest-token.ts`). A URL completa só é
  devolvida uma vez, na criação. O token nunca é registado em logs
  (nem no limitador: a chave é o hash SHA-256).
- **Sem enumeração.** Link errado, expirado, revogado e esgotado
  respondem sempre o mesmo 401 genérico na abertura (e o mesmo 404
  genérico na página).
- **Rate limit forte.** `POST /guest/links/:token/open` aceita 5
  tentativas / 15 min **por IP e por link** (hash SHA-256 do token
  como chave); exceder qualquer um dos dois responde 429
  (`GuestLinkRateLimiter`, em memória — ver o comentário na classe:
  em produção, o limite tem de ser distribuído, como o
  `GuestRateLimiter`). O limite conta antes de qualquer validação,
  por isso nem um token inexistente pode ser enumerado.
- **Expiração, revogação e limite de usos.** A janela de validade e
  o estado são verificados antes do despacho; o `use_count` é
  incrementado por um `UPDATE` condicional (só quando o link
  continua usável) — rede de segurança contra uma corrida de dois
  toques ao mesmo tempo com `max_uses: 1`. Revogar não apaga: o
  registo e o histórico de uso ficam.
- **Multi-tenant.** Todas as operações passam por RLS + GUCs como no
  resto do código: a abertura e a página públicas correm no pool
  global dedicado (`withGuestPublicOperation`, consultas
  parametrizadas pelo hash do token); a gestão no app corre sob o
  tenant da sessão (`withNeonValidatedSession`) e filtra sempre pelo
  `tenant_id` da sessão (e pela unidade, quando a sessão a tem).
- **Auditoria.** Cada abertura por link fica em `gate_access_logs`
  (origem `guest_link`, sem ator — o visitante é anónimo).

## Configuração

- `GUEST_APP_URL`: origem da página do visitante usada na URL do
  link. Quando não está definida, usa
  `https://moravoz-guest.onrender.com`. (Em produção, definir a
  variável no Render do backend quando a página mudar de origem.)
- `EMAIL_API_KEY` + `EMAIL_FROM` (Resend): sem eles, o envio
  automático do link é um no-op honesto (`emailSent: false`) e o
  link é criado na mesma para partilha manual — ver «Envio
  automático por email».

## Ficheiros

- Migration: `infrastructure/postgres/migrations/0012_guest_links.sql`
- Módulo: `backend/src/core/guest-links/` (`guest-link.module.ts`,
  `guest-link.controller.ts`, `guest-link.service.ts`,
  `guest-link.types.ts`, `guest-link-rate-limiter.ts`)
- Envio de email: `backend/src/core/email/email.service.ts`
  (`sendGuestLink`) — partilhado com os convites
- Despacho partilhado: `backend/src/core/gate/gate.service.ts`
  (`dispatchGuestLinkCommand`)
- Testes: `backend/test/guest-links.test.mjs`
- Aplicação da migration: `~/workspace/moravoz-auth-test/apply-migration-0012.mjs`
  (testes) e `apply-migration-0012-prod.mjs` (produção)
