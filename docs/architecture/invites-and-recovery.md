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
- **Aceitação**: o convidado abre o link e define a senha. A conta e o
  vínculo passam a `active` e o email fica marcado como verificado (o
  link só chegou a quem tem acesso à caixa de entrada). **Sem
  auto-login**: depois de aceitar, o utilizador faz login normal.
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
| `POST /auth/accept-invite` | público, rate-limited | `{token, password}` → 200 `{accepted: true, email}` |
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
`GET /mobile/units` (org_admin/síndico, tenant da sessão) devolvem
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

- **Dono global** pode convidar: `org_admin`, `syndic`,
  `resident_owner`, `resident`, `dependent`.
- **Org_admin / síndico** (no próprio condomínio) só podem convidar:
  `resident`, `resident_owner`, `dependent`. Um síndico **não** cria
  outro síndico nem `org_admin` — os papéis de gestão são concedidos
  só pelo dono global. Morador e porteiro **não** convidam ninguém.
- **Doorman / technician não são convidáveis por aqui** (decisão de
  produto): o pessoal operacional é registado pelo dono noutro fluxo,
  não por convite de morador. Tentar convidá-los responde 403.
- Papéis de moradia (`resident_owner`, `resident`, `dependent`)
  **exigem** `unitId`; `org_admin` / `syndic` podem não ter unidade.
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
login); aceitar um convite ou redefinir a senha revoga todas as
sessões de refresh do utilizador (na mesma transação da troca da
senha — se a revogação falhar, a senha também não muda).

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

`POST /auth/accept-invite`, `POST /auth/forgot-password` e
`POST /auth/reset-password`: **5 tentativas / 15 min por IP e por
endpoint** (`PublicAuthRateLimiter`, em memória — ver a nota no
`GuestRateLimiter`: em produção o limite tem de ser distribuído).
O limite conta antes de qualquer validação do token. O login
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
- **Doorman/technician** não entram por convite (ver § Papéis);
  o registo do pessoal operacional fica para outro fluxo.
- **Sem confirmação de email separada**: aceitar o convite marca
  o email como verificado; não há fluxo próprio de "confirmar
  email" para contas criadas por seed.
- **Sem expiração automática em lote**: convites expirados só
  passam a `expired` quando são apresentados; os `pending` fora
  de validade continuam listados como `pending` até lá (a validade
  é sempre reavaliada contra `valid_until`).
- **Rate-limit em memória**: ver § Rate-limit público.
