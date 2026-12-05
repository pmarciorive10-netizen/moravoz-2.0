# Visitas de convidados (fluxo guest) — MoraVoz 2.0

## O que existe nesta etapa

A página do visitante (`apps/guest`) abre com o link do QR da portaria
(`<url-do-site>/?convite=<token>`) ou com o código digitado à mão. O
visitante vê o condomínio e a unidade do convite, escolhe o morador
para quem quer ligar e confirma: o pedido de visita é registado com o
nome genérico "Visitante" (o visitante já não digita o nome) e a
chamada começa logo, dirigida a esse morador (ver
`docs/architecture/live-call.md`). O pedido fica `pending` e aparece
na secção "Visitas pendentes" do painel web
(`apps/web/src/app/painel`).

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
  unidade (`unitCode`, `unitBlock`), `status: 'approved'` e `expiresAt`.
- `GET /guest/invitations/:token/residents` (público): lista quem pode
  atender uma chamada da unidade do convite — vínculos ativos com a
  unidade, só `{userId, fullName, role}` (moradores primeiro, depois
  gestão vinculada à unidade). Mesmo 404 genérico quando o convite
  não serve; nunca devolve e-mail, telefone ou dados de outras
  unidades.
- `POST /guest/visits` (público): corpo `{token, visitorName}` (nome
  com 2 a 80 caracteres). Cria o pedido e devolve
  `{visitRequestId, status: 'pending', visitorName, organizationName,
  unitCode, createdAt}` com HTTP 201. A página do visitante usa o
  nome genérico "Visitante".
- `GET /guest/visits` (autenticado, guard JWT): lista os pedidos
  `pending` do condomínio do utilizador autenticado, ordenados do mais
  recente para o mais antigo.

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
