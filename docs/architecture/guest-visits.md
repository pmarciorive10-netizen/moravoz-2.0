# Visitas de convidados (fluxo guest) — MoraVoz 2.0

## O que existe nesta etapa

A página do visitante (`apps/guest`) abre com o link do QR da portaria
(`<url-do-site>/?convite=<token>`) ou com o código digitado à mão. O
visitante vê o condomínio e — conforme o convite — a unidade ou a
lista de unidades: no QR ao nível do imóvel o visitante escolhe
primeiro a unidade e só depois vê os moradores dela; no convite ao
nível da unidade (ou da residência de unidade única) a unidade já vem
fixa e a página mostra logo os moradores. Escolhido o morador, o
visitante confirma: o pedido de visita é registado com o nome
genérico "Visitante" (o visitante já não digita o nome) e a chamada
começa logo, dirigida a esse morador (ver
`docs/architecture/live-call.md`). O pedido fica `pending` e aparece
na secção "Visitas pendentes" do painel web
(`apps/web/src/app/painel`). O QR de cada imóvel é gerado na sua
própria página de detalhe no painel do proprietário
(`apps/web/src/app/painel/proprietario/[id]`), secção "Link e QR" —
um QR por imóvel, impresso e colocado na entrada.

A chamada de voz/vídeo ao morador e a abertura do portão **não**
existem nesta etapa e não são simuladas: a confirmação ao visitante
diz com clareza que o pedido foi enviado e que o morador será avisado.

## Convites

- A origem do convite é `moravoz_core.unit_invitations` (migration
  0002): o token que o visitante recebe é validado pelo hash SHA-256
  em hexadecimal (64 caracteres) guardado em `activation_token_hash`.
  O token puro nunca é armazenado nem devolvido pela API.
- Formato aceite: 16 a 128 caracteres base64url. Um convite só pode
  originar um pedido quando está `approved` e dentro da validade
  (`expires_at`); qualquer outro caso responde 404 com a mesma
  mensagem genérica ("Convite inválido ou expirado."), sem revelar o
  motivo nem o hash.
- Pedidos de visita vivem em `moravoz_core.guest_visit_requests`
  (migration 0004), com FK composta `(tenant_id, invitation_id)` para
  o convite, RLS por tenant e `DELETE` só para o escopo global — o
  mesmo padrão das tabelas anteriores.

## Endpoints

- `GET /guest/invitations/:token` (público): devolve só condomínio
  (`organizationName`, `organizationSlug`, `organizationType` —
  `'condominium' | 'residence' | 'seasonal_house'`; a página do
  visitante usa-o para decidir o fluxo: `seasonal_house` abre a
  página de senha da estadia, ver `docs/architecture/access-codes.md`),
  unidade (`unitId`, `unitCode`, `unitBlock` — os três `null` no
  convite ao nível do imóvel) e `requiresUnitChoice` (`true` no
  convite ao nível do imóvel: o visitante escolhe a unidade na
  página; `false` no convite ao nível da unidade), `status:
  'approved'` e `expiresAt`.
- `GET /guest/invitations/:token/units` (público): unidades do
  convite ao nível do imóvel — `{units: [{id, code, block}]}`
  ordenadas; só faz sentido com `requiresUnitChoice: true`.
- `GET /guest/invitations/:token/units/:unitId/residents` (público):
  quem pode atender uma chamada da unidade escolhida — a mesma forma
  de `GET .../residents` (`{userId, fullName, role}`), só dessa
  unidade.
- `GET /guest/invitations/:token/residents` (público): lista quem pode
  atender uma chamada da unidade do convite — vínculos ativos com a
  unidade, só `{userId, fullName, role}` (moradores primeiro, depois
  gestão vinculada à unidade). Mesmo 404 genérico quando o convite
  não serve; nunca devolve e-mail, telefone ou dados de outras
  unidades. Usado só pelo convite ao nível da unidade.
- `POST /guest/visits` (público): corpo `{token, visitorName,
  unitId?}` (nome com 2 a 80 caracteres). O `unitId` é obrigatório
  no convite ao nível do imóvel e tem de coincidir com a unidade do
  convite ao nível da unidade. Cria o pedido e devolve
  `{visitRequestId, status: 'pending', visitorName, organizationName,
  unitCode, createdAt}` com HTTP 201. A página do visitante usa o
  nome genérico "Visitante".
- `POST /guest/calls` (público): corpo `{token, visitorName,
  residentUserId?, unitId?}` — o `unitId` segue a mesma regra do
  pedido de visita: obrigatório no convite ao nível do imóvel, tem
  de coincidir com a unidade do convite ao nível da unidade.
- `GET /guest/visits` (autenticado, guard JWT): lista os pedidos
  `pending` do condomínio do utilizador autenticado, ordenados do mais
  recente para o mais antigo.

## QR do imóvel (painel do proprietário)

- `POST /admin/organizations/:id/units` (dono): cria uma unidade —
  corpo `{code, block_label?, floor_label?, unit_type?}`, 201
  `{unit: {id, code, block}}`; 400 inválido, 404 imóvel, 409 código
  duplicado. A casa de temporada não cria unidades (unidade única
  UNICA por desenho).
- `POST /admin/organizations/:id/qr-invitation` (dono): cria/renova
  o QR de chamada do imóvel — corpo `{unitId?}`, 201 `{token, url}`
  com `url = "/?convite=<token>"` (token em claro, uma só vez).
  Sem `unitId`: condomínio recebe um QR ao nível do imóvel (o
  visitante escolhe a unidade na página); residência resolve para a
  sua unidade única. Com `unitId`, o QR vale só para essa unidade.
  Casa de temporada responde 400 — usa o convite da casa de
  temporada (`POST .../seasonal-invitation`). Gerar um novo QR
  invalida o anterior.
- `GET /admin/organizations/:id/qr-invitation` (dono): `{exists:
  boolean, expiresAt: string | null}` — nunca devolve o token; é o
  que a página de detalhe mostra depois de recarregar (o link e a
  imagem do QR só existem em memória logo após a geração).

## Segurança

- Os endpoints públicos correm sem tenant nem token, por isso usam o
  pool global dedicado através de
  `DatabaseAccessService.withGuestPublicOperation` — o mesmo padrão do
  `withCredentialLookup` do login: consultas parametrizadas pelo hash
  do token (único por convite) e escrita de um único pedido vinculado
  ao tenant daquele convite.
- Rate-limit simples em memória por IP nos endpoints públicos
  (`GuestRateLimiter`, 60 pedidos / 15 min por IP, 429 a seguir).
  Não é proteção de produção (ver o comentário na classe).
- A listagem autenticada reutiliza a validação de sessão compatível
  com o Neon (`AuthSessionService.withNeonValidatedSession`), igual a
  `GET /auth/me`: assinatura verificada localmente, vínculo ativo
  confirmado no banco e isolamento por RLS. O caminho
  `withAuthenticatedTenantTransaction` (pg_session_jwt dentro do banco)
  continua indisponível no Neon — ver a limitação documentada em
  `auth-jwt-ed25519.md`, secção "Limitação no Neon".
