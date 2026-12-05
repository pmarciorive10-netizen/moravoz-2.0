# Senhas de acesso da casa de temporada — MoraVoz 2.0

## O modelo de produto

A casa de temporada é um ambiente **diferente** do condomínio: **não
há chamada para o hóspede**. O hóspede lê o QR fixo da casa, abre uma
página diferente, digita a senha da estadia e o portão abre. Não é
preciso instalar a app nem o hóspede precisa de conta.

- **Convite fixo**: ao registar uma casa de temporada, o painel do
  proprietário cria automaticamente a unidade única (code `UNICA`) e
  um convite fixo aprovado com validade de 5 anos
  (`unit_invitations.is_fixed_seasonal_invitation`, migration 0011).
  O token em claro só é devolvido uma vez, na criação (ou na
  regeneração) — é ele que vai para o QR impresso no portão. A
  regeneração (`POST /admin/organizations/:id/seasonal-invitation`)
  revoga o convite fixo anterior e emite outro token: o QR antigo
  deixa de funcionar.
- **Senhas**: por estadia/hóspede (`kind: 'guest'`) e temporárias para
  visitantes do hóspede (`kind: 'visitor'`), cada uma com a sua janela
  de validade (`validFrom`/`validUntil`) escolhida pelo dono. O dono
  gere-as no painel do proprietário; o morador-proprietário, o
  `org_admin` e o síndico gerem-nas no app.
- **Página do visitante**: `GET /guest/invitations/:token` devolve
  `organizationType`; com `'seasonal_house'`, a página do visitante
  mostra a entrada da senha em vez da chamada ao morador (ver
  `docs/architecture/guest-visits.md`).

## Dados (`moravoz_core.access_codes`, migration 0011)

| Coluna | Regra |
| --- | --- |
| `tenant_id`, `unit_id` | FK composta anti-cross-tenant para `units (tenant_id, id)` |
| `code_hash` | Hash scrypt da senha, **o único valor guardado** |
| `label` | Rótulo legível, 2–80 caracteres |
| `kind` | `'guest'` \| `'visitor'` |
| `valid_from`, `valid_until` | Janela de validade; `valid_until > valid_from` |
| `status` | `'active'` \| `'revoked'` (a revogação é lógica, não apaga) |
| `created_by` | Quem criou (dono ou utilizador do tenant) |
| `last_used_at`, `use_count` | Última abertura e nº de aberturas com a senha |

RLS por tenant (`can_access_tenant`) com `FORCE ROW LEVEL SECURITY`,
`DELETE` só para o escopo global — o mesmo padrão das tabelas
anteriores. `moravoz_app`: `SELECT, INSERT, UPDATE`;
`moravoz_global_admin`: `SELECT, INSERT, UPDATE, DELETE`.

A migration 0011 também alarga dois CHECKs existentes (sem tocar nas
migrations antigas, como a 0010 fez com `organization_type`):

- `gate_access_logs.trigger_source` aceita `'guest_access_code'`;
- `admin_audit_log` aceita as ações `access_code_created` /
  `access_code_revoked` e a entidade `access_code`.

## Endpoints

### Abertura pública

- `POST /guest/access-code/open` (público, rate-limited): corpo
  `{invitationToken, code}`. Resolve o convite como
  `GET /guest/invitations/:token` (inválido/expirado → 404 genérico
  «Convite inválido ou expirado.»). Encontra a senha ativa da unidade
  dentro da janela, verifica o hash scrypt em Node e despacha a
  abertura pelo **mesmo caminho** de `POST /gate/open`
  (`GateService.dispatchGuestAccessCodeCommand`, origem
  `guest_access_code`, registo em `gate_access_logs`, `last_used_at` /
  `use_count` atualizados). Sucesso 200: a mesma forma de
  `POST /gate/open` (`GateOpenResult`) mais `opened: true`.
  - `opened: true` significa «senha aceite e comando emitido». A
    abertura **física** só aconteceu quando `result` é `dispatched`:
    sem hardware ligado, `result` é `device_offline` e o portão **não**
    abriu, apesar de `opened: true`. O frontend tem de ler
    `result`/`status` para dizer ao hóspede se o portão abriu de
    facto. Sem módulo configurado no imóvel, responde 409 como
    `POST /gate/open`.
  - Senha errada, expirada ou revogada → 401 genérico «Código
    inválido ou expirado.», sem enumeração.

### Gestão pelo dono (painel do proprietário)

- `GET /admin/organizations/:id/access-codes` (dono global):
  `{codes: [AccessCodeView]}`.
- `POST /admin/organizations/:id/access-codes` (dono global, 201):
  corpo `{unitId?, label, kind, validFrom, validUntil}`; devolve
  `{...view, code}` — a senha em claro **só aqui**. Sem `unitId` e
  com exatamente uma unidade no imóvel, usa-a; senão, 400. A criação
  fica no Relatório (`admin_audit_log`, `access_code_created`).
- `DELETE /admin/organizations/:id/access-codes/:codeId` (dono
  global): 200 `{revoked: true}` (revogação lógica) e auditoria
  (`access_code_revoked`).

### Gestão no app

- `GET /mobile/access-codes`, `POST /mobile/access-codes` (201),
  `DELETE /mobile/access-codes/:codeId` (200 `{revoked: true}`):
  sessão de tenant, papéis `resident_owner`, `org_admin`, `syndic`
  apenas (os outros recebem 403). Sem `unitId`, usa a unidade da
  sessão; sem unidade na sessão, 400. Sem auditoria no Relatório: o
  `admin_audit_log` só aceita o âmbito `global_admin`.

### Convite fixo (painel do proprietário)

- `POST /admin/organizations` com `type: 'seasonal_house'` devolve
  a vista do imóvel mais `seasonalInvitation: {token, url} | null`
  (`url` é `/?convite=<token>` como path — o frontend prefixa a
  origem da página do visitante). Nos outros tipos,
  `seasonalInvitation: null`.
- `POST /admin/organizations/:id/seasonal-invitation` (dono global,
  201): cria ou renova o convite fixo da unidade única; devolve
  `{token, url}` com o token em claro uma vez. Noutro tipo de imóvel,
  responde 400.

`AccessCodeView`:

```json
{
  "id": "…",
  "organizationId": "…",
  "unitId": "…",
  "unitCode": "UNICA",
  "label": "Estadia 12–19 dez · Família Duarte",
  "kind": "guest",
  "status": "active",
  "validFrom": "2026-12-12T15:00:00.000Z",
  "validUntil": "2026-12-19T11:00:00.000Z",
  "createdAt": "…",
  "lastUsedAt": null,
  "useCount": 0
}
```

## Segurança

- **A senha em claro nunca é guardada.** É gerada no servidor (6
  dígitos numéricos, `crypto.randomInt`), nunca coincide com outra
  senha ativa da mesma unidade, e só é devolvida uma vez, na criação.
  Guardado fica só o hash scrypt no formato exato das senhas de login
  (`scrypt$v=1$N=16384$r=8$p=1$<salt>$<hash>` — reutiliza
  `backend/src/core/auth/password-hash.ts`). A verificação é feita em
  Node (`verifyPassword`, comparação em tempo constante), nunca em SQL.
- **Sem enumeração.** Senha errada, expirada e revogada respondem
  sempre o mesmo 401 genérico. Quando nenhuma senha ativa serve, o
  serviço gasta o mesmo custo de scrypt com um hash ausente, para não
  distinguir por tempo se a unidade tem senhas ou não.
- **Rate limit forte.** `POST /guest/access-code/open` aceita 5
  tentativas / 15 min **por IP e por convite** (hash SHA-256 do token
  como chave — o token em claro nunca fica guardado no limitador);
  exceder qualquer um dos dois responde 429
  (`AccessCodeRateLimiter`, em memória — ver o comentário na classe:
  em produção, o limite tem de ser distribuído, como o
  `GuestRateLimiter`).
- **Expiração e revogação.** A janela de validade é verificada em SQL
  (`valid_from <= now() <= valid_until`) e o estado (`status =
  'active'`) antes de qualquer verificação de hash. Revogar não apaga:
  o registo e o histórico de uso ficam.
- **Multi-tenant.** Todas as operações passam por RLS + GUCs como no
  resto do código: a abertura pública corre no pool global dedicado
  (`withGuestPublicOperation`, consultas parametrizadas pelo hash do
  convite); a gestão do dono corre sob o escopo `global_admin`
  (`withOwnerValidatedSession`); a gestão no app corre sob o tenant
  da sessão (`withNeonValidatedSession`) e filtra sempre pelo
  `tenant_id` da sessão.
- **O convite fixo não é uma senha.** É um `unit_invitations` normal
  (hash SHA-256 do token, `approved`, 5 anos): o token em claro nunca
  é guardado nem devolvido fora da criação/regeneração. O dono é o
  emissor do convite — o trigger da 0002 exige um vínculo ativo com
  papel `org_admin`/`syndic`/`resident_owner`, e o dono não tem
  vínculo por desenho; por isso a criação da casa de temporada cria
  um vínculo `org_admin` do dono **sem unidade** nesse imóvel. Esse
  vínculo não conta como morador (o papel não é de moradia), não tem
  unidade (não aparece na lista de moradores da unidade) e não dá ao
  dono acesso de tenant (o token do dono continua `global_admin`).
- **Auditoria.** Cada abertura por senha fica em `gate_access_logs`
  (origem `guest_access_code`, sem ator — o hóspede é anónimo) e cada
  criação/revogação pelo dono fica no Relatório (`admin_audit_log`).

## Ficheiros

- Migration: `infrastructure/postgres/migrations/0011_access_codes.sql`
- Módulo: `backend/src/core/access-codes/` (`access-code.module.ts`,
  `access-code.controller.ts`, `access-code.service.ts`,
  `access-code.types.ts`, `access-code-rate-limiter.ts`)
- Convite fixo: `backend/src/core/admin/admin.service.ts`
  (`createOrganization`, `createSeasonalInvitation`) e
  `backend/src/core/admin/admin.controller.ts`
- `organizationType` em `GET /guest/invitations/:token`:
  `backend/src/core/guest/guest.service.ts`
- Despacho partilhado: `backend/src/core/gate/gate.service.ts`
  (`dispatchGuestAccessCodeCommand`)
- Testes: `backend/test/access-codes.test.mjs`
