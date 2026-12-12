# Convites de moradores/síndicos e recuperação de senha — MoraVoz 2.0

## O modelo de produto

O morador regista-se com **NOME + EMAIL** (o email é o identificador;
o telefone **não** é obrigatório), ligado a organização + unidade, e no
primeiro acesso recebe um convite automático por email para criar a
senha. O mesmo mecanismo dá acesso ao painel ao síndico / dono do
imóvel. Até aqui as contas só existiam via seed.

- **Criação**: quem convida indica `{email, fullName, role, unitId?}`.
  O backend cria o utilizador em estado `invited` (sem senha válida) +
  o vínculo (`organization_memberships`, estado `invited`) + o convite.
  Devolve 201 com a URL completa de primeiro acesso
  (`${WEB_APP_URL}/primeiro-acesso?token=<token>`) **uma única vez**,
  mais `emailSent` — a listagem nunca devolve a URL nem o token.
- **Aceitação**: o convidado abre o link e o convite é aceite. Conta
  nova: define a senha; a conta e o vínculo passam a `active` e o
  email fica marcado como verificado (o link só chegou a quem tem
  acesso à caixa de entrada). Conta que JÁ EXISTE e está ativa: o
  convite só vincula o novo imóvel à conta — **a senha NÃO muda e
  as sessões NÃO são revogadas**; a pessoa continua a entrar em
  todos os imóveis com a senha que já tem. **Sem auto-login**:
  depois de aceitar, o utilizador faz login normal.
- **Recuperação de senha**: `forgot-password` responde sempre 200
  (nunca revela se o email existe); `reset-password` define a nova
  senha e revoga **todas** as sessões de refresh do utilizador.

## Endpoints

| Endpoint | Quem | Corpo / resposta |
| --- | --- | --- |
| `POST /admin/organizations/:id/invitations` | dono global | `{email, fullName, role, unitId?}` → 201 `InvitationCreatedView` |
| `GET /admin/organizations/:id/invitations` | dono global | 200 `{invitations}` |
| `DELETE /admin/organizations/:id/invitations/:invitationId` | dono global | 200 `{revoked: true}` (idempotente) |
| `GET /admin/organizations/:id/units` | dono global | 200 `{units: [{id, code, block}]}` — só ativas |
| `GET /mobile/units` | `org_admin` / `syndic` | 200 `{units: [{id, code, block}]}` — só ativas, só do próprio condomínio |
| `POST /mobile/invitations` | `org_admin` / `syndic` | idem, só no próprio condomínio → 201 |
| `GET /mobile/invitations` | `org_admin` / `syndic` | 200 `{invitations}` |
| `DELETE /mobile/invitations/:id` | `org_admin` / `syndic` | 200 `{revoked: true}` (idempotente) |
| `POST /auth/accept-invite` | público, rate-limited | `{token, password?}` → 200 `{accepted: true, email, existingAccount}` — conta nova define a senha; conta existente só vincula (sem senha) |
| `POST /auth/invite-lookup` | público, rate-limited | `{token}` → 200 `{email, organizationName, role, unitCode, validUntil, hasAccount}` — para a página de primeiro acesso saber se pede senha |
| `POST /auth/forgot-password` | público, rate-limited | `{email}` → **sempre** 200 `{requested: true}` |
| `POST /auth/reset-password` | público, rate-limited | `{token, password}` → 200 `{reset: true}` |

Erros: corpo inválido 400; convite pendente duplicado ou email já
membro ativo 409; papel fora da lista de quem convida 403; convite ou
organização/unidade inexistente 404; token inválido, expirado,
revogado ou já usado **sempre o mesmo 401 genérico**
(`Convite inválido ou expirado.` / `Link de recuperação inválido ou
expirado.`); endpoints públicos esgotados 429.

## Listagem de unidades (seletor de convites)

Papéis de moradia exigem `unitId` no convite, mas não havia como
listar as unidades — o painel/síndico não tinha seletor. As rotas
`GET /admin/organizations/:id/units` (dono global) e
`GET /mobile/units` (org_admin/síndico/técnico, tenant da sessão) devolvem
`{units: [{id, code, block}]}` (`block` = `block_label`, null quando
a unidade não tem bloco), só unidades `active`, ordenadas por bloco
(sem bloco por último) e código. Organização inexistente/inativa
responde 404 no caminho do dono; no caminho de tenant o `tenantId`
vem da sessão, por isso outro condomínio nunca aparece. Morador e
porteiro respondem 403. Sem migration nova: a tabela
`moravoz_core.units` existe desde a 0001. A listagem de convites do
dono continua a devolver `[]` para organização inexistente (lacuna
conhecida, fora deste endpoint).

## Papéis

- **Dono global** pode convidar: `org_admin`, `syndic`, `technician`
  (passo 4, 2026-12-11 — ver «Técnicos» em `admin-panel.md`),
  `resident_owner`, `resident`, `dependent`.
- **Org_admin / síndico / técnico** (no próprio condomínio) só podem
  convidar: `resident`, `resident_owner`, `dependent`. Um síndico
  **não** cria outro síndico nem `org_admin`, e ninguém do imóvel
  convida técnicos — os papéis de gestão e o técnico são concedidos
  só pelo dono global. Morador e porteiro **não** convidam ninguém.
- **Doorman não é convidável por aqui** (decisão de produto): o
  porteiro é registado pelo dono noutro fluxo, não por convite.
  Tentar convidá-lo responde 403.
- Papéis de moradia (`resident_owner`, `resident`, `dependent`)
  **exigem** `unitId`; `org_admin` / `syndic` / `technician` não têm
  unidade.
- Um email pode ter vínculos em vários condomínios; convidar um email
  que já existe noutro condomínio reutiliza a conta e cria só o
  vínculo + convite novos.

## Validades

| Token | Validade |
| --- | --- |
| Convite de primeiro acesso | **7 dias** |
| Recuperação de senha | **1 hora**, uso único |

Um pedido novo de `forgot-password` revoga os tokens de reset
pendentes anteriores do utilizador. Um token apresentado fora de
validade é marcado como `expired` na base e responde 401. A senha
tem de ter entre 8 e 256 caracteres (scrypt, o mesmo formato do
login); **redefinir a senha revoga todas as sessões** de refresh do
utilizador (na mesma transação da troca da senha — se a revogação
falhar, a senha também não muda). Aceitar um convite só revoga
sessões no caminho de conta nova (não havia sessão antes do primeiro
acesso — revogam-se só refresh tokens órfãos); **aceitar um convite
numa conta existente NÃO revoga nada**.

## Aceitar um convite quando o email já tem conta (correção 2026-12-11)

A senha é da **conta**, não do vínculo: um email + uma senha só.
Aceitar um convite de um email que já tem conta ativa **só adiciona
o vínculo** (tenant + papel + unidade) — `password_hash` não é
tocado e os refresh tokens não são revogados. A pessoa continua a
entrar em todos os imóveis com a senha que já tem.

- **Como a página sabe**: `POST /auth/invite-lookup` com o token
  devolve `{email, organizationName, role, unitCode, validUntil,
  hasAccount}`. Só quem tem o token consegue consultar — e o token
  só chegou à caixa de entrada desse email — por isso revelar
  `hasAccount` a quem o apresenta não vaza nada a mais; sem o token,
  a resposta é sempre o mesmo 401 genérico. A página mostra o
  formulário de senha só quando `hasAccount` é falso; quando é
  verdadeiro, mostra "Você já tem uma conta MoraVoz" e um botão
  "Vincular à minha conta" (o POST vai só com `{token}`).
- **Email**: na criação, o serviço sabe se a conta já existe e
  ativa (`existingAccount`) e o email usa o texto certo — conta
  existente: "a sua senha continua a mesma; este link só vincula o
  imóvel à sua conta"; conta nova: "crie a sua senha".
- **Conta suspensa/arquivada**: aceitar responde 401 genérico e
  nada muda (nem senha, nem vínculo, nem convite). A consulta
  devolve `hasAccount: false` (não revela o motivo); o aceite é
  que falha com o 401 genérico.
- **Conta ativa sem senha** (estado degenerado, não deve existir):
  trata-se como conta nova — exige senha e define-a.
- **Email do dono convidado como morador**: aceitar é inofensivo —
  o vínculo é criado sem tocar na senha, e o login do dono ignora
  vínculos (devolve sempre `global_admin` sem tenant), por isso o
  login do dono não muda.
- **Corrida**: dois pedidos ao mesmo tempo com o mesmo token — só
  um marca o convite como aceite (UPDATE condicional); o outro
  responde 401 genérico, como antes.
- **Rate-limit**: `invite-lookup` conta como os outros endpoints
  públicos (5/15 min por IP).
- **O que NÃO mudou**: recuperação de senha (continua a trocar a
  senha e a revogar todas as sessões), login, rotação de refresh
  tokens. A correção é só `acceptInvite` + página de primeiro
  acesso + texto do email de convite.

## Dados (`moravoz_core.user_invitations`, `moravoz_core.password_reset_tokens`, migration 0013)

| Coluna | Regra |
| --- | --- |
| `user_invitations.tenant_id`, `unit_id` | FK composta anti-cross-tenant para `units (tenant_id, id)`; `unit_id` NULL só para `org_admin`/`syndic` |
| `user_invitations.user_id` | Utilizador criado (ou reutilizado) pelo convite |
| `user_invitations.email`, `full_name` | Email normalizado (minúsculas); nome 2–160 caracteres |
| `user_invitations.role` | CHECK em `org_admin`, `syndic`, `resident_owner`, `resident`, `dependent` |
| `user_invitations.token_hash` | Hash SHA-256 (hex, 64 caracteres) do token, **o único valor guardado**; único na tabela |
| `user_invitations.valid_until` | 7 dias após a criação (`valid_until > created_at`) |
| `user_invitations.status` | `pending` / `accepted` / `revoked` / `expired`; `accepted_at` só quando aceite |
| `user_invitations` (índice único parcial) | Um só convite `pending` por `(tenant_id, email, role)` |
| `password_reset_tokens.user_id` | Utilizador da conta (identidade global — a senha é da conta, não do vínculo) |
| `password_reset_tokens.token_hash` | Hash SHA-256 do token, único; o token em claro nunca é guardado |
| `password_reset_tokens.valid_until` | 1 hora após a criação |
| `password_reset_tokens.status` | `pending` / `used` / `revoked` / `expired`; `used_at` só quando usado |

RLS forçado nas duas tabelas; `moravoz_app` não tem `DELETE` em
nenhuma (a revogação é transição de estado). `password_reset_tokens`
não tem tenant nem GRANTs para `moravoz_app` — só o pool global a
toca.

## Porque tudo corre pelo pool global

Escrever em `moravoz_core.users` (criar a conta, definir a senha)
só é permitido com escopo `global_admin` — o RLS recusa-o ao pool
comum `moravoz_app`. Por isso o `InvitationService` usa o método
novo `DatabaseAccessService.withInvitationOperation` (pool dedicado
`moravoz_global_admin`, mesmo padrão de `withCredentialLookup` /
`withGuestPublicOperation`): convites de tenant confirmam em SQL,
dentro da transação, que quem convida tem vínculo ativo no
condomínio com papel `org_admin`/`syndic`; operações públicas só
resolvem pelo hash SHA-256 do token. O caminho do dono usa
`AuthSessionService.withOwnerValidatedSession`, como o painel.

## Email

`EmailService` (`backend/src/core/email/email.service.ts`) com
implementação **Resend** via API HTTPS (sem dependências novas).
Variáveis de ambiente (lidas a cada envio):

| Variável | Significado |
| --- | --- |
| `EMAIL_PROVIDER` | `resend` (omissão quando há chave) |
| `EMAIL_API_KEY` | API key do Resend |
| `EMAIL_FROM` | Remetente verificado (ex.: `MoraVoz <ola@moravoz.app>`) |
| `WEB_APP_URL` | Origem do painel web; omissão: `https://moravoz-web.onrender.com` |

**Sem `EMAIL_API_KEY` + `EMAIL_FROM`, o convite/reset é criado na
mesma** e a resposta traz `emailSent: false` com a URL completa para
partilha manual — nunca se diz que o email saiu quando não saiu. O
email do convite indica o nome do condomínio, quem convidou, o papel
e a validade (7 dias); o de reset indica a validade (1 hora) e que o
link só serve uma vez. O token nunca vai para logs.

**Guarda de cota (2026-12-12)**: destinatários de teste — domínio
`local` ou terminado em `.local` (ex.: `@moravoz.local`,
`@teste.moravoz.local`) — nunca chegam ao Resend, em nenhum ambiente.
Teste e produção partilham a mesma conta/cota gratuita do Resend
(100 emails/dia) e os convites dos testes E2E consumiram 81 envios
num só dia. Como `.local` é um domínio especial não encaminhável
(nunca uma caixa de correio real), o envio é silenciado no ponto
único `EmailService.send`: regista-se uma linha de log
(`email_suppressed_test_recipient`, só o domínio) e a resposta é a
mesma forma de sucesso `{sent: true}`, para os fluxos se
comportarem igual nos testes. Endereços reais enviam normalmente
nos dois ambientes.

O que o Marcio tem de criar para o email sair de facto (nada foi
criado aqui — não há conta nem chave inventadas):

1. Conta em **resend.com** (plano gratuito);
2. Uma **API key** no painel do Resend → `EMAIL_API_KEY` no Render
   (backend de teste e de produção);
3. Um **domínio remetente verificado** no Resend (ex.:
   `moravoz.app`) e o endereço correspondente em `EMAIL_FROM`
   (ex.: `MoraVoz <ola@moravoz.app>`);
4. `WEB_APP_URL` já tem fallback para o web de teste; confirmar o
   valor quando o web de produção tiver domínio próprio.

## Rate-limit público

`POST /auth/accept-invite`, `POST /auth/invite-lookup`,
`POST /auth/forgot-password` e `POST /auth/reset-password`:
**5 tentativas / 15 min por IP e por endpoint** (`PublicAuthRateLimiter`,
em memória — ver a nota no `GuestRateLimiter`: em produção o limite
tem de ser distribuído). O limite conta antes de qualquer validação
do token. O login
continua com o seu próprio limitador.

## Isolamento multi-tenant

- Um convite pertence sempre a um condomínio; a listagem e a
  revogação de tenant só veem o próprio condomínio (o `tenantId`
  vem da sessão verificada, não do corpo); revogar o convite de
  outro condomínio responde 404.
- O token do convite é a capacidade: aceitá-lo ativa o vínculo
  daquele condomínio — mas o vínculo só existe se o convite foi
  criado lá, e o login depois exige o vínculo ativo desse tenant.
- `password_reset_tokens` não tem tenant porque a senha é da conta
  global; redefinir a senha revoga as sessões de **todos** os
  condomínios do utilizador.

## Limitações e próximos passos

- **Frontend**: as páginas `/primeiro-acesso?token=...`,
  `/recuperar-senha?token=...` e `/esqueci-senha` já existem no web
  (commit irmão do item 2) — falta confirmar em teste real, depois
  do deploy, que o link do email abre a página certa e o fluxo
  completo funciona no web de testes. O app mobile também ainda
  não tem ecrã de convites (o `POST /mobile/invitations` está
  pronto no backend).
- **Email por configurar**: sem conta Resend, os convites dependem
  de partilha manual do link (`emailSent: false`) — ver § Email.
- **Doorman** não entra por convite; **technician** só pelo dono
  (passo 4, ver § Papéis);
  o registo do pessoal operacional fica para outro fluxo.
- **Sem confirmação de email separada**: aceitar o convite marca
  o email como verificado; não há fluxo próprio de "confirmar
  email" para contas criadas por seed.
- **Sem expiração automática em lote**: convites expirados só
  passam a `expired` quando são apresentados; os `pending` fora
  de validade continuam listados como `pending` até lá (a validade
  é sempre reavaliada contra `valid_until`).
- **Rate-limit em memória**: ver § Rate-limit público.

## Convites do cadastro do imóvel (passo 2, 2026-12-11)

O formulário de cadastro do imóvel (web, painel do proprietário)
tem os campos **Administrador** (um email) e **Moradores** (lista
de emails). Na criação — e na edição, só para emails novos — o
servidor cria os convites na MESMA transação do imóvel (ou o imóvel
nasce com os convites, ou não nasce) e os emails saem DEPOIS do
commit (só convites confirmados recebem email).

- Administrador → convite `org_admin` desse imóvel (gere só esse
  imóvel, na web). Moradores → convite `resident` (na unidade
  indicada, no condomínio; na unidade única, na residência).
  Gestores da casa de temporada → convite `org_admin` (sem vínculo
  de morador — gerem a casa e as senhas dos hóspedes e NÃO recebem
  chamadas).
- No condomínio, cada morador indica o código da unidade; o
  servidor reutiliza a unidade ativa com esse código ou cria-a
  (tipo `apartment`, sem bloco) na mesma transação — o dono não
  precisa de registar a unidade à mão primeiro.
- Na edição, um email já convidado (pendente) ou já membro ativo
  com esse papel/unidade é ignorado — devolvido em
  `invitationsSkipped` (`pending_invite` / `active_member`), sem
  erro e sem novo convite. É o que permite reenviar o formulário
  sem re-convidar ninguém.
- Sem migration nova: organizações + convites já existem. O nome do
  convidado, quando o formulário só dá o email, deriva-se da parte
  local do email (`maria.silva@…` → `Maria Silva`) — é só um
  palpite; o formulário tem campo de nome opcional por pessoa.
- A criação/edição devolve `invitationsCreated` (com
  `invitationUrl` + `emailSent`) e `invitationsSkipped`; a
  auditoria regista os convites no detalhe da entrada
  `organization_created` / `organization_updated` — não há ação
  própria, porque o CHECK de `admin_audit_log.action` (migration
  0014) só aceita as dez ações existentes e uma ação nova exigiria
  uma migration só para isso. O detalhe é cortado a 900 caracteres
  (CHECK de `details`: 1000).

**Convidar um email que já tem conta — RESOLVIDO (2026-12-11).**
O convite é criado para a conta existente (o utilizador é
reutilizado, não se cria outro) e **aceitar o convite NÃO troca a
senha**: só vincula o novo imóvel à conta — ver § "Aceitar um
convite quando o email já tem conta". O aviso antigo do formulário
("aceitar o convite redefine a senha") foi substituído pelo texto
novo ("o convite só vincula este imóvel à conta — a senha continua
a mesma").
