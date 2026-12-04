# Autenticação JWT Ed25519 com pg_session_jwt — MoraVoz 2.0

> Estado: validado no banco na branch de testes `moravoz-auth-ed25519-test`
> (04/12/2026, `pg_session_jwt` 0.5.0, Neon PostgreSQL 18.7). Integração
> NestJS implementada; login por e-mail/senha implementado na Etapa 4.3
> (ver secção «Login» abaixo). A migration 0003 está pronta mas ainda
> não foi aplicada no Neon (falta a ligação com a role adequada — ver
> «Pré-requisitos Neon»).

## O problema que isto resolve

Antes, `SELECT auth.init()` falhava com `Missing runtime parameter:
pg_session_jwt.jwk`: a extensão estava instalada, mas a JWK pública não
chegava ao PostgreSQL. A JWK não é uma variável de sessão normal — tem
de ser entregue no **startup da conexão** (PGOPTIONS / `options` do `pg`).

## Fluxo completo (por pedido autenticado)

```text
Cliente --Bearer JWT--> JwtAuthGuard --verifica assinatura/claims localmente-->
AuthSessionService --> DatabaseAccessService.withAuthenticatedTenantTransaction
  1. verifica o token localmente (AuthTokenService, node:crypto, EdDSA)
  2. BEGIN; SELECT auth.init(); SELECT auth.jwt_session_init($1)
     -> o PostgreSQL volta a verificar assinatura + exp com a JWK do startup
  3. SELECT auth.user_id(), auth.session()
     -> sub / tenant_id / role / iss / aud / jti têm de coincidir com as
        claims verificadas localmente; qualquer divergência -> ROLLBACK
  4. SET LOCAL app.current_tenant_id / app.current_access_scope='tenant'
     (só agora o RLS do tenant passa a aplicar-se)
  5. consulta a moravoz_core.organization_memberships (+ organizations +
     users): vínculo tem de estar `active`, organização `active`, usuário
     `active`, e unit_id coerente com o vínculo
  6. executa a operação dentro do contexto de tenant + sessão verificados
  COMMIT (ou ROLLBACK em qualquer falha); DISCARD ALL antes de devolver
  a conexão ao pool
```

## Porque a assinatura, sozinha, não basta

Um JWT com assinatura válida prova apenas que quem tem a chave privada o
assinou. Não prova que:

- o usuário tem vínculo **ativo** com aquela empresa (pode ter sido
  suspenso/revogado depois da emissão);
- a empresa está **ativa** (pode ter sido suspensa/arquivada);
- o `role` e o `unit_id` do token correspondem ao vínculo real;
- o token não foi emitido para outro `tenant_id`.

Por isso a validação é em duas camadas (assinatura local + sessão no
banco + vínculo ativo) e o RLS continua a ser a última linha de defesa:
mesmo que a aplicação falhasse, o banco só devolve linhas do tenant
definido em `app.current_tenant_id`.

## Claims do token

| Claim | Origem / regra |
|---|---|
| `sub` | UUID do usuário (`moravoz_core.users.id`) |
| `tenant_id` | UUID da organização |
| `role` | um dos papéis de `organization_memberships` (`org_admin`, `syndic`, `doorman`, `technician`, `resident_owner`, `resident`, `dependent`) |
| `unit_id` | opcional; obrigatório para papéis de moradia, ausente para gestão/operação |
| `iss` / `aud` | `AUTH_JWT_ISSUER` / `AUTH_JWT_AUDIENCE` (padrão `moravoz`) |
| `iat` / `nbf` / `exp` | TTL curto (padrão 900 s) |
| `jti` | inteiro estritamente crescente por processo (época em segundos + contador); o `pg_session_jwt` exige `jti` crescente dentro de cada sessão — como cada transação autenticada usa uma sessão limpa (`DISCARD ALL`), um `jti` por token é suficiente |
| `kid` (header) | `kid` da JWK pública configurada; rotação = nova JWK com novo `kid` |

## Conexão direta vs. pooling (Neon)

A JWK vai em `PoolConfig.options: '-c pg_session_jwt.jwk=<JSON compacto
sem espaços>'` (ver `buildPgPoolConfig`). Isto **só funciona com a
conexão direta do Neon** (host sem `-pooler`): o endpoint com pooling
(PgBouncer) rejeita o parâmetro de startup e a extensão fica sem chave.
Sem JWK no startup, qualquer transação autenticada falha (fail-closed)
com `AuthConfigurationError`.

## Chaves e rotação

- **Privada (Ed25519 PKCS#8 PEM)**: só no servidor (`AUTH_JWT_PRIVATE_KEY_PEM`),
  só para assinar após verificação de credencial. Nunca em repo, log ou banco.
- **Pública (JWK)**: `AUTH_JWT_PUBLIC_JWK` — JSON compacto, `kty: OKP`,
  `crv: Ed25519`, com `x` e `kid`, **sem** o campo `d`. O boot rejeita
  JWK com `d` e rejeita chave privada cuja parte pública não coincida
  com o `x` da JWK (evita assinar com uma chave que o banco não verifica).
- **Rotação**: gerar novo par, publicar a nova JWK com novo `kid`,
  manter a antiga durante o TTL máximo dos tokens já emitidos, depois
  remover. Tokens antigos expiram sozinhos (TTL curto).

## Ficheiros

- `backend/src/core/auth/` — `AuthTokenService` (assina/verifica, só
  `node:crypto`), `JwtAuthGuard`, `AuthContextService`,
  `AuthSessionService`, `AuthController` (`GET /auth/me`,
  `POST /auth/login`), `AuthLoginService`, `LoginRateLimiter`,
  `password-hash.ts` (scrypt)
- `backend/src/core/database/database-access.service.ts` —
  `withAuthenticatedTenantTransaction` e `withCredentialLookup`
  (login, pool global dedicado)
- `backend/src/core/database/postgres-pool.service.ts` — JWK no startup
- `backend/src/config/` — vars `AUTH_JWT_*` validadas em `env.validation.ts`
- `infrastructure/postgres/migrations/0003_pg_session_jwt.sql`
- `backend/test/auth-jwt-ed25519.test.mjs`

## Login por e-mail e senha (`POST /auth/login`) — Etapa 4.3

Implementado em `backend/src/core/auth/` (`AuthLoginService`,
`LoginRateLimiter`, `password-hash.ts`) e exposto em `AuthController`.

### Pedido e respostas

```http
POST /auth/login
Content-Type: application/json

{"email": "teste@moravoz.local", "password": "…", "tenantId": "<uuid opcional>"}
```

| Caso | Resposta |
|---|---|
| Sucesso | `200` com `{token, tokenType: "Bearer", expiresInSeconds: 900, user: {id, tenantId, role, unitId}}` |
| Corpo malformado (e-mail inválido, senha ausente, `tenantId` não-UUID) | `400` |
| E-mail inexistente, senha errada, conta suspensa, sem vínculo ativo, ou `tenantId` pedido sem vínculo ativo | `401` com a **mesma** mensagem genérica (`Credenciais inválidas.`) — sem enumeração de utilizador |
| Vários vínculos ativos e nenhum `tenantId` pedido | `409` com `{message, memberships: [{tenantId, role, unitId}]}` (sem token) — o cliente escolhe e repete o login com `tenantId` |
| > 5 falhas por e-mail+IP em 15 min | `429` |
| Sem pool global dedicado, ou sem chave privada configurada | `503` (login indisponível — não é falha de credencial) |

### Formato do hash de senha (scrypt)

`moravoz_core.users.password_hash` guarda (nunca a senha em claro):

```text
scrypt$v=1$N=16384$r=8$p=1$<salt em base64url>$<hash em base64url>
```

- `scrypt` via `node:crypto` (sem dependências novas), chave derivada
  de 64 bytes, salt aleatório de 16 bytes por senha;
- **não é bcrypt nem argon2** — o repo nunca tinha definido um formato;
  este é o formato canónico a partir da Etapa 4.3;
- verificação em tempo constante (`timingSafeEqual`); hash ausente ou
  malformado gasta o mesmo custo de scrypt com um hash sintético (não
  revela por tempo se a conta existe ou tem senha);
- utilitário: `backend/scripts/hash-password.mjs` (lê a senha do stdin,
  imprime só o hash).

### Por que a consulta de credencial usa o pool global

O login acontece **antes** de haver token ou tenant — por isso NÃO usa
`withAuthenticatedTenantTransaction` (que exige token) nem
`withTenantTransaction` (que exige contexto de tenant). E não pode usar
o pool comum `moravoz_app`: a política RLS de `moravoz_core.users` só
deixa `moravoz_app` ver usuários com vínculo no tenant ativo, por isso
uma consulta por e-mail sem tenant devolveria sempre 0 linhas; o
`UPDATE users.last_login_at` também é restrito a `global_admin`.

A consulta corre em `DatabaseAccessService.withCredentialLookup`, que
usa **exclusivamente o pool dedicado `moravoz_global_admin`** (fail-closed
sem ele), com consultas parametrizadas por e-mail. A senha é verificada
em Node, nunca em SQL. Só são lidos o usuário do e-mail pedido e os
SEUS vínculos ativos — nunca dados de outros tenants. Depois de
verificado, o token é assinado e `last_login_at` é atualizado numa
operação separada (se essa escrita falhar, o login já emitido continua
válido; a validação no primeiro uso volta a confirmar o vínculo).

### Rate-limit (proteção básica, não de produção)

Em memória, por chave `e-mail|IP`: 5 falhas em 15 min -> 429, com
atraso de 100 ms por falha; sucesso limpa o contador. O estado
perde-se a cada reinício e não é partilhado entre réplicas — em
produção, usar limite distribuído (ex.: Redis) + CAPTCHA/bloqueio.

### Seed de utilizador de teste

`backend/scripts/seed-test-user.mjs` (só branch de testes, recusa
`NODE_ENV=production` e qualquer host que não seja o da branch de
testes): cria organização + utilizador + vínculo ativo (idempotente),
com senha gerada na hora e mostrada uma só vez na saída. Correr
depois de `pnpm build`, como `moravoz_global_admin` (o RLS bloqueia
INSERTs em `users`/`organizations` para outras roles).

## Pré-requisitos Neon (branch de testes)

Antes do e2e real na branch `moravoz-auth-ed25519-test`:

1. Fundação `00-multi-tenant-foundation.sql` aplicada (cria as roles
   `moravoz_migrator`, `moravoz_app`, `moravoz_global_admin`) e
   credenciais LOGIN definidas para elas;
2. Migrations `0001` e `0002` aplicadas (tabelas `moravoz_core`);
3. Migration `0003` aplicada **como `moravoz_migrator`**
   (`~/workspace/moravoz-auth-test/apply-migration-0003.mjs`, com
   `DATABASE_URL` da branch de testes; a migration recusa-se como
   `neondb_owner` — ver o erro exato no cabeçalho do script);
4. `.env` do backend com host **direto** (sem `-pooler`),
   `DATABASE_USER=moravoz_app`, `GLOBAL_ADMIN_DATABASE_*` e as
   `AUTH_JWT_*` das chaves de teste em
   `~/workspace/moravoz-auth-test/keys/README.md`.

Nota: a extensão já foi comprovada como instalada nesta branch em
04/12/2026 (`auth.init()` funcionou no teste `pg_session_jwt`), por
isso o passo 3 deve ser um no-op de confirmação.

## Limitação no Neon: `auth.*` não pode ser chamado pelas roles de runtime

Verificado em 04/12/2026 na branch de testes, com a extensão instalada
e as tabelas criadas:

- O schema `auth` pertence a `cloud_admin`. `GRANT USAGE ON SCHEMA auth
  TO moravoz_app, moravoz_global_admin` executado como `neondb_owner`
  (direto e via SQL Editor do console) devolve "Statement executed
  successfully" com o aviso "No privileges were granted" e não altera
  nada: `has_schema_privilege('moravoz_app','auth','USAGE')` continua
  `false`. Só o dono do schema (`cloud_admin`, inacessível) pode conceder.
- `moravoz_app`/`moravoz_global_admin` chamam `auth.init()` e recebem
  `permission denied for schema auth`. Só `neondb_owner` e
  `moravoz_migrator` (membro de `neon_superuser`) têm USAGE em `auth`.
- Wrappers `SECURITY DEFINER` em `moravoz_core` (dono `moravoz_migrator`)
  também não servem: dentro deles `current_setting('pg_session_jwt.jwk')`
  está presente, mas `auth.init()` falha com "Missing runtime parameter:
  pg_session_jwt.jwk".
- A fundação original também não corre tal como escrita no Neon:
  `ALTER ROLE ... NOSUPERUSER` exige superusuário e os `REVOKE`s de roles
  exigem ADMIN sobre a role — na branch de testes correu-se uma versão
  adaptada (bloco de roles e `REVOKE`s omitidos; as roles já existiam sem
  herança entre si), com `GRANT CREATE ON DATABASE` feito pelo dono.

Consequência: `GET /auth/me` usa `validateSessionInDbNeon` — verificação
Ed25519 local + vínculo ativo no banco + RLS — em vez de
`withAuthenticatedTenantTransaction` (pg_session_jwt no banco). A
assinatura continua a ser verificada com a mesma JWK pública, e o vínculo
é confirmado no banco; o que se perde é apenas a revalidação da assinatura
*dentro* do banco, que no Neon só seria possível com as roles que já têm
USAGE em `auth`. `withAuthenticatedTenantTransaction` mantém-se no código
para Postgres auto-hospedado, onde o GRANT sobre `auth` é possível.

## O que ainda falta (Etapa 4.3)

- Recuperação/redefinição de senha e confirmação de e-mail.
- Revogação antes do `exp` (ex.: lista de `jti` revogados ou versão de
  sessão por usuário) — hoje a revogação é via suspensão do vínculo
  (o passo 5 do fluxo passa a rejeitar o token).
- Rotação automática de chaves em produção e gestão do segredo
  (secret manager, não `.env` em disco).
- Rate-limit distribuído para produção (ver secção Login).
