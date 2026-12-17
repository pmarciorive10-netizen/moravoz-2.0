'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ApiError, createMobileInvitation, effectiveInvitationStatus, getSession, invitationRoleRequiresUnit, invitationStatusLabel, listMobileInvitations, listPendingVisits, listTenantGateDevices, listTenantUnits, logoutFromServer, onAccessTokenRefreshed, openGate, resendMobileInvitation, revokeMobileInvitation, unitLabel, type CreatedInvitation, type GateOpenResult, type InvitationRole, type InvitationView, type PendingVisit, type SessionView, type TenantGateDevice, type UnitView } from '@/lib/api';
import { clearSession, readRefreshToken, readToken, readTokenExpiresAt } from '@/lib/auth';
import { roleLabel, sessionPropertyLabel } from '@/lib/roles';
import {
  ServerWakingNotice,
  useServerWaking,
} from '@/components/server-waking';
import {
  ListSearchEmpty,
  ListSearchInput,
  matchesSearch,
} from '@/components/list-search';
import { useAutoRefresh } from '@/components/use-auto-refresh';

/**
 * Painel do síndico/porteiro (web).
 *
 * Mostra a sessão validada, as visitas pendentes e um botão "Abrir
 * portão" para testar no desktop. A chamada de voz/vídeo com o
 * visitante NÃO chega a este painel: o morador recebe a chamada no
 * aplicativo móvel (apps/mobile). O botão do portão aqui usa a origem
 * `web_admin`, sem chamada associada.
 */
function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function visitUnitLabel(visit: PendingVisit): string {
  return visit.unitBlock
    ? `Unidade ${visit.unitCode} — Bloco ${visit.unitBlock}`
    : `Unidade ${visit.unitCode}`;
}

const GATE_ALLOWED_ROLES = ['resident_owner', 'resident', 'syndic', 'doorman'];

export default function PainelPage() {
  const router = useRouter();
  const [session, setSession] = useState<SessionView | null>(null);
  const [expiresAt, setExpiresAt] = useState<number | null>(null);
  const [visits, setVisits] = useState<readonly PendingVisit[]>([]);
  const [visitsError, setVisitsError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [gateResult, setGateResult] = useState<GateOpenResult | null>(null);
  const [gateError, setGateError] = useState<string | null>(null);
  const [gateLoading, setGateLoading] = useState(false);
  // Seletor multi-portão: módulos ativos do imóvel (2+ mostram a
  // lista ao tocar em "Abrir portão"; 0/1 abrem como sempre) e o
  // último escolhido neste imóvel (localStorage, só marca visual).
  const [gateDevices, setGateDevices] = useState<readonly TenantGateDevice[]>([]);
  const [gatePickerOpen, setGatePickerOpen] = useState(false);
  const [lastGateDeviceId, setLastGateDeviceId] = useState<string | null>(null);
  const [chosenGateName, setChosenGateName] = useState<string | null>(null);

  // Convites de moradores (síndico / org_admin / técnico). O link do convite só
  // existe em claro na criação — fica em memória nesta sessão e
  // mostra-se uma vez quando o email não foi enviado.
  const [invitations, setInvitations] = useState<readonly InvitationView[]>([]);
  const [invitationsError, setInvitationsError] = useState<string | null>(null);
  const [units, setUnits] = useState<readonly UnitView[]>([]);
  const [unitsError, setUnitsError] = useState<string | null>(null);
  const [invName, setInvName] = useState('');
  const [invEmail, setInvEmail] = useState('');
  const [invRole, setInvRole] = useState<InvitationRole>('resident');
  const [invUnitId, setInvUnitId] = useState('');
  const [savingInvitation, setSavingInvitation] = useState(false);
  const [invitationBusyId, setInvitationBusyId] = useState<string | null>(null);
  const [invitationNotice, setInvitationNotice] = useState<string | null>(null);
  const [revealedInvitation, setRevealedInvitation] = useState<CreatedInvitation | null>(null);
  const [resendBusyId, setResendBusyId] = useState<string | null>(null);
  const [invitationSearch, setInvitationSearch] = useState('');

  // Carga principal do painel, repetível pelo "Tentar novamente"
  // quando o servidor estava a dormir/em baixo na primeira tentativa.
  const loadPanel = useCallback(() => {
    const token = readToken();
    if (!token) {
      router.replace('/login');
      return;
    }
    setLoading(true);
    setError(null);
    setExpiresAt(readTokenExpiresAt());
    getSession(token)
      .then(async (view) => {
        // O dono não usa o painel do condomínio: vai para o painel do
        // proprietário (resumo + atalhos para Condomínios, Residências,
        // Casas de temporada e Relatório).
        if (view.role === 'global_admin') {
          router.replace('/painel/proprietario');
          return;
        }
        setSession(view);
        setError(null);
        // Módulos para o seletor multi-portão (só quem pode abrir).
        // Best-effort: falhar aqui deixa o botão no caminho de sempre.
        if (GATE_ALLOWED_ROLES.includes(view.role)) {
          if (view.tenantId) {
            try {
              setLastGateDeviceId(
                window.localStorage.getItem(
                  `moravoz:lastGateDevice:${view.tenantId}`,
                ),
              );
            } catch {
              // Sem localStorage, sem marca de último usado.
            }
          }
          listTenantGateDevices(token)
            .then(setGateDevices)
            .catch(() => setGateDevices([]));
        }
        try {
          const pending = await listPendingVisits(token);
          setVisits(pending);
          setVisitsError(null);
        } catch (visitError: unknown) {
          if (visitError instanceof ApiError && visitError.status === 401) {
            clearSession();
            router.replace('/login');
            return;
          }
          setVisitsError('Não foi possível carregar as visitas pendentes.');
        }
        // Os convites só existem para quem pode convidar (síndico /
        // org_admin / técnico do imóvel, passo 4); se o backend ainda
        // não tiver a rota, o resto do painel continua a funcionar.
        if (
          view.role === 'syndic' ||
          view.role === 'org_admin' ||
          view.role === 'technician'
        ) {
          try {
            setInvitations(await listMobileInvitations(token));
            setInvitationsError(null);
          } catch (invitationError: unknown) {
            if (invitationError instanceof ApiError && invitationError.status === 401) {
              clearSession();
              router.replace('/login');
              return;
            }
            setInvitationsError('Não foi possível carregar os convites de moradores.');
          }
          // As unidades alimentam o seletor do formulário de convite
          // (papéis de moradia exigem unidade); falham à parte, pelo
          // mesmo motivo.
          try {
            setUnits(await listTenantUnits(token));
            setUnitsError(null);
          } catch (unitsError: unknown) {
            if (unitsError instanceof ApiError && unitsError.status === 401) {
              clearSession();
              router.replace('/login');
              return;
            }
            setUnitsError('Não foi possível carregar as unidades do condomínio.');
          }
        }
      })
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 401) {
          clearSession();
          router.replace('/login');
          return;
        }
        setError('Não foi possível carregar os dados da sessão.');
      })
      .finally(() => setLoading(false));
  }, [router]);

  useEffect(() => {
    // Quando o access token é renovado (401 + refresh), a hora de
    // validade mostrada atualiza-se.
    const unsubscribe = onAccessTokenRefreshed(() => {
      setExpiresAt(readTokenExpiresAt());
    });
    void loadPanel();
    return unsubscribe;
  }, [loadPanel]);

  // Auto-refresh silencioso (~30s, separador visível): só as visitas
  // pendentes (leitura). Não toca no formulário de convite nem no
  // seletor de portões; em erro mantém a lista atual.
  useAutoRefresh(async () => {
    const token = readToken();
    if (!token || loading || !session) return;
    try {
      setVisits(await listPendingVisits(token));
      setVisitsError(null);
    } catch {
      // Silencioso: as visitas atuais ficam como estão.
    }
  });

  const waking = useServerWaking(loading);

  async function onLogout() {
    // O logout no servidor revoga a sessão de refresh (só este
    // navegador — o refresh token guardado vai no corpo). Best-effort:
    // a sessão local é limpa na mesma, mesmo sem rede ou com 503.
    const token = readToken();
    if (token) {
      try {
        await logoutFromServer(token, readRefreshToken() ?? undefined);
      } catch {
        // O logout local nunca falha por isto.
      }
    }
    clearSession();
    router.push('/login');
  }

  const activeGateDevices = gateDevices.filter(
    (device) => device.status === 'active',
  );

  async function openGateNow(device?: TenantGateDevice) {
    const token = readToken();
    if (!token) {
      router.replace('/login');
      return;
    }
    setGateError(null);
    setGateResult(null);
    setChosenGateName(device?.name ?? null);
    setGatePickerOpen(false);
    setGateLoading(true);
    try {
      const result = await openGate(
        token,
        device ? { gateDeviceId: device.id } : {},
      );
      setGateResult(result);
      if (device && session?.tenantId) {
        setLastGateDeviceId(device.id);
        try {
          window.localStorage.setItem(
            `moravoz:lastGateDevice:${session.tenantId}`,
            device.id,
          );
        } catch {
          // A marca de último usado é um extra.
        }
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) {
        setGateError('O seu papel não permite abrir o portão.');
      } else if (err instanceof ApiError && err.status === 409) {
        setGateError(
          device
            ? `Não foi possível abrir ${device.name}: o módulo pode já não estar ativo.`
            : 'Não foi possível abrir o portão: nenhum dispositivo configurado para este condomínio.',
        );
      } else if (err instanceof ApiError && err.status === 404 && device) {
        setGateError(
          `Não foi possível abrir ${device.name}: o módulo já não existe neste imóvel.`,
        );
      } else {
        setGateError('Não foi possível enviar o comando de abertura do portão.');
      }
    } finally {
      setGateLoading(false);
    }
  }

  // Botão do portão: 2+ módulos ativos mostram o seletor; caso
  // contrário abre como sempre.
  function onOpenGatePress() {
    if (activeGateDevices.length >= 2) {
      setGatePickerOpen((open) => !open);
      return;
    }
    void openGateNow();
  }

  const expiresText =
    expiresAt !== null
      ? new Date(expiresAt).toLocaleTimeString('pt-BR', {
          hour: '2-digit',
          minute: '2-digit',
        })
      : null;

  const canOpenGate = session !== null && GATE_ALLOWED_ROLES.includes(session.role);
  // Quem gere o imóvel (síndico, org_admin ou o técnico que o dono
  // atribuiu a este imóvel, passo 4): vê o link de gestão e os
  // convites de moradores. Abrir o portão continua vedado ao técnico
  // e ao org_admin (GATE_ALLOWED_ROLES, igual ao backend).
  const canInvite =
    session !== null &&
    (session.role === 'syndic' ||
      session.role === 'org_admin' ||
      session.role === 'technician');

  async function onCreateInvitation(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const token = readToken();
    if (!token) {
      router.replace('/login');
      return;
    }
    setInvitationsError(null);
    setInvitationNotice(null);
    setRevealedInvitation(null);
    setSavingInvitation(true);
    try {
      const created = await createMobileInvitation(token, {
        email: invEmail.trim(),
        fullName: invName.trim(),
        role: invRole,
        // Papéis de moradia exigem unidade (o backend responde 400 sem
        // ela); os outros papéis não levam `unitId`.
        unitId: invitationRoleRequiresUnit(invRole) ? invUnitId : null,
      });
      setInvitations((current) => [created, ...current]);
      setInvName('');
      setInvEmail('');
      setInvUnitId('');
      if (created.emailSent) {
        setInvitationNotice(`Convite enviado por email para ${created.email}.`);
      } else {
        // Sem serviço de email configurado, o link é a única via: mostra-se
        // uma vez, nesta sessão, para partilhar manualmente.
        setRevealedInvitation(created);
        setInvitationNotice('Convite criado. O email não foi enviado — compartilhe o link abaixo.');
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        clearSession();
        router.replace('/login');
        return;
      }
      if (err instanceof ApiError && err.status === 403) {
        setInvitationsError('O seu papel não permite convidar moradores.');
      } else {
        setInvitationsError('Não foi possível criar o convite.');
      }
    } finally {
      setSavingInvitation(false);
    }
  }

  async function onResendInvitation(invitation: InvitationView) {
    const token = readToken();
    if (!token) {
      router.replace('/login');
      return;
    }
    if (
      !window.confirm(
        `Reenviar o convite de "${invitation.fullName}" (${invitation.email})? É gerado um link novo e o link antigo deixa de funcionar.`,
      )
    ) {
      return;
    }
    setInvitationsError(null);
    setInvitationNotice(null);
    setRevealedInvitation(null);
    setResendBusyId(invitation.id);
    try {
      const resent = await resendMobileInvitation(token, invitation.id);
      setInvitations((current) =>
        current.map((item) => (item.id === resent.id ? resent : item)),
      );
      if (resent.emailSent) {
        setInvitationNotice(
          `Convite reenviado por email para ${resent.email}. O link antigo deixou de funcionar.`,
        );
      } else {
        setRevealedInvitation(resent);
        setInvitationNotice(
          'Convite reenviado. O email não foi enviado — compartilhe o link novo abaixo. O link antigo deixou de funcionar.',
        );
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        clearSession();
        router.replace('/login');
        return;
      }
      setInvitationsError('Não foi possível reenviar o convite.');
    } finally {
      setResendBusyId(null);
    }
  }

  async function onRevokeInvitation(invitation: InvitationView) {
    const token = readToken();
    if (!token) {
      router.replace('/login');
      return;
    }
    if (
      !window.confirm(
        `Revogar o convite de "${invitation.fullName}" (${invitation.email})? O link deixa de funcionar.`,
      )
    ) {
      return;
    }
    setInvitationsError(null);
    setInvitationBusyId(invitation.id);
    try {
      await revokeMobileInvitation(token, invitation.id);
      setInvitations((current) =>
        current.map((item) =>
          item.id === invitation.id ? { ...item, status: 'revoked' } : item,
        ),
      );
      setInvitationNotice(`Convite de "${invitation.fullName}" revogado.`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        clearSession();
        router.replace('/login');
        return;
      }
      setInvitationsError('Não foi possível revogar o convite.');
    } finally {
      setInvitationBusyId(null);
    }
  }

  async function copyInvitationLink() {
    if (!revealedInvitation) return;
    try {
      await navigator.clipboard.writeText(revealedInvitation.invitationUrl);
      setInvitationNotice('Link de convite copiado.');
    } catch {
      setInvitationsError(
        'Não foi possível copiar automaticamente — selecione o texto e copie manualmente.',
      );
    }
  }

  return (
    <div className="container">
      <div className="card">
        <h1>Painel</h1>
        <p className="subtitle">
          Sessão validada com o backend do MoraVoz.
        </p>

        {loading ? <p>Carregando dados da sessão…</p> : null}
        {loading && waking ? <ServerWakingNotice /> : null}

        {error ? (
          <>
            <div className="alert alert-error" role="alert">
              {error}
            </div>
            {!session ? (
              <div className="actions-row">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void loadPanel()}
                  disabled={loading}
                >
                  Tentar novamente
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => void onLogout()}
                >
                  Sair
                </button>
              </div>
            ) : null}
          </>
        ) : null}

        {session ? (
          <>
            {/* Nome, email e imóvel — nunca códigos internos (UUIDs).
                Backend antigo sem os campos de perfil cai nos
                genéricos. */}
            <ul className="session-list">
              <li>
                <span className="label">Usuário</span>
                <span className="value">
                  {session.name?.trim() || 'Sua conta'}
                </span>
              </li>
              {session.email?.trim() ? (
                <li>
                  <span className="label">Email</span>
                  <span className="value">{session.email.trim()}</span>
                </li>
              ) : null}
              <li>
                <span className="label">Imóvel</span>
                <span className="value">
                  {sessionPropertyLabel(session) ?? 'Imóvel'}
                </span>
              </li>
              <li>
                <span className="label">Papel</span>
                <span className="value">{roleLabel(session.role)}</span>
              </li>
              {expiresText ? (
                <li>
                  <span className="label">Sessão válida até</span>
                  <span className="value">{expiresText}</span>
                </li>
              ) : null}
            </ul>
            <div className="actions-row">
              {canInvite ? (
                <Link href="/painel/gestao" className="btn btn-secondary">
                  Gerenciar o imóvel (moradores, módulos, QR e códigos)
                </Link>
              ) : null}
              <Link href="/painel/facial" className="btn btn-secondary">
                Acesso facial
              </Link>
              <Link href="/painel/conta" className="btn btn-secondary">
                Minha conta
              </Link>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={onLogout}
              >
                Sair
              </button>
            </div>

            <h2>Portão</h2>
            {canOpenGate ? (
              <>
                <p>
                  A chamada de voz e vídeo com o visitante chega no
                  aplicativo do morador. Este botão serve para testar a
                  abertura do portão no desktop.
                </p>
                <div className="actions-row">
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={onOpenGatePress}
                    disabled={gateLoading}
                  >
                    {gateLoading ? 'Enviando…' : 'Abrir portão'}
                  </button>
                </div>
                {gatePickerOpen ? (
                  <div className="gate-picker">
                    <p className="subtitle">
                      Qual portão abrir? Este imóvel tem{' '}
                      {activeGateDevices.length} módulos de portão.
                    </p>
                    <ul className="session-list">
                      {activeGateDevices.map((device) => {
                        const state =
                          device.onlineState ??
                          (device.online ? 'online' : 'offline');
                        const stateLabel =
                          state === 'online'
                            ? 'Online'
                            : state === 'unknown'
                              ? 'Sem sinal'
                              : 'Offline';
                        return (
                          <li key={device.id}>
                            <span className="label">
                              {device.name}
                              {device.id === lastGateDeviceId
                                ? ' (último usado)'
                                : ''}
                            </span>
                            <span className="value">{stateLabel}</span>
                            <button
                              type="button"
                              className="btn btn-secondary"
                              onClick={() => void openGateNow(device)}
                              disabled={gateLoading}
                            >
                              Abrir
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                    <div className="actions-row">
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => setGatePickerOpen(false)}
                      >
                        Cancelar
                      </button>
                    </div>
                  </div>
                ) : null}
                {gateResult ? (
                  <div className="alert alert-info" role="status">
                    {chosenGateName
                      ? `${gateResult.deviceName ?? chosenGateName}: ${gateResult.message}`
                      : gateResult.message}
                  </div>
                ) : null}
                {gateError ? (
                  <div className="alert alert-error" role="alert">
                    {gateError}
                  </div>
                ) : null}
              </>
            ) : (
              <p>
                O seu papel não permite abrir o portão. A chamada de voz
                e vídeo com o visitante chega no aplicativo do morador.
              </p>
            )}

            <h2>Visitas pendentes</h2>
            {visitsError ? (
              <>
                <div className="alert alert-error" role="alert">
                  {visitsError}
                </div>
                <div className="actions-row">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => void loadPanel()}
                    disabled={loading}
                  >
                    Tentar novamente
                  </button>
                </div>
              </>
            ) : visits.length === 0 ? (
              <p>Nenhum pedido de visita pendente.</p>
            ) : (
              <ul className="session-list">
                {visits.map((visit) => (
                  <li key={visit.id}>
                    <span className="label">{visit.visitorName}</span>
                    <span className="value">
                      {visitUnitLabel(visit)} — {formatDateTime(visit.createdAt)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <p className="subtitle">
              Os pedidos chegam aqui quando um visitante chama uma
              unidade pelo QR da entrada. O morador atende a chamada no
              aplicativo do celular.
            </p>

            {canInvite ? (
              <>
                <h2>Moradores</h2>
                <p>
                  Convide moradores para o condomínio. O convidado recebe
                  o link de primeiro acesso e define a própria senha.
                </p>
                {invitationsError ? (
                  <div className="alert alert-error" role="alert">
                    {invitationsError}
                  </div>
                ) : null}
                {invitationNotice ? (
                  <div className="alert alert-info" role="status">
                    {invitationNotice}
                  </div>
                ) : null}
                {revealedInvitation ? (
                  <div className="alert alert-info" role="status">
                    <div>
                      <b>
                        Link de convite de “{revealedInvitation.fullName}”
                      </b>
                      <br />
                      O email não foi enviado (serviço de email não
                      configurado). Este link só aparece uma vez — compartilhe-o
                      agora.
                    </div>
                    <p style={{ overflowWrap: 'anywhere' }}>
                      <code>{revealedInvitation.invitationUrl}</code>
                    </p>
                    <div className="actions-row">
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => void copyInvitationLink()}
                      >
                        Copiar link
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => setRevealedInvitation(null)}
                      >
                        Esconder
                      </button>
                    </div>
                  </div>
                ) : null}
                {invitations.length > 0 ? (
                  <ListSearchInput
                    id="convites-busca"
                    label="Buscar convites"
                    placeholder="Nome, email ou unidade…"
                    value={invitationSearch}
                    onChange={setInvitationSearch}
                  />
                ) : null}
                {invitations.length === 0 ? (
                  <p>Ainda não há convites neste condomínio.</p>
                ) : !invitations.some((invitation) =>
                    matchesSearch(
                      invitationSearch,
                      invitation.fullName,
                      invitation.email,
                      invitation.unitId
                        ? units.find((item) => item.id === invitation.unitId)
                            ?.code
                        : null,
                    ),
                  ) ? (
                  <ListSearchEmpty query={invitationSearch} />
                ) : (
                  <ul className="session-list">
                    {invitations
                      .filter((invitation) =>
                        matchesSearch(
                          invitationSearch,
                          invitation.fullName,
                          invitation.email,
                          invitation.unitId
                            ? units.find(
                                (item) => item.id === invitation.unitId,
                              )?.code
                            : null,
                        ),
                      )
                      .map((invitation) => {
                      const unit = invitation.unitId
                        ? units.find((item) => item.id === invitation.unitId)
                        : undefined;
                      const status = effectiveInvitationStatus(invitation);
                      return (
                        <li key={invitation.id}>
                          <span className="label">
                            {invitation.fullName} · {roleLabel(invitation.role)}
                          </span>
                          <span className="value">
                            {invitation.email} ·{' '}
                            {invitationStatusLabel(status)} · válido
                            até {formatDateTime(invitation.validUntil)}
                            {unit ? ` · Unidade ${unitLabel(unit)}` : ''}
                            {status === 'pending' || status === 'expired' ? (
                              <>
                                {' · '}
                                <button
                                  type="button"
                                  className="btn btn-secondary"
                                  onClick={() => void onResendInvitation(invitation)}
                                  disabled={
                                    resendBusyId === invitation.id ||
                                    invitationBusyId === invitation.id
                                  }
                                >
                                  {resendBusyId === invitation.id
                                    ? 'Reenviando…'
                                    : 'Reenviar'}
                                </button>
                              </>
                            ) : null}
                            {status === 'pending' ? (
                              <>
                                {' · '}
                                <button
                                  type="button"
                                  className="btn btn-secondary"
                                  onClick={() => void onRevokeInvitation(invitation)}
                                  disabled={
                                    invitationBusyId === invitation.id ||
                                    resendBusyId === invitation.id
                                  }
                                >
                                  Revogar
                                </button>
                              </>
                            ) : null}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                )}
                <form onSubmit={onCreateInvitation}>
                  <div className="field">
                    <label htmlFor="inv-nome">Nome completo</label>
                    <input
                      id="inv-nome"
                      type="text"
                      placeholder="Ex.: Maria Silva"
                      required
                      value={invName}
                      onChange={(event) => setInvName(event.target.value)}
                      disabled={savingInvitation}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="inv-email">Email</label>
                    <input
                      id="inv-email"
                      type="email"
                      placeholder="Ex.: maria@email.com"
                      required
                      value={invEmail}
                      onChange={(event) => setInvEmail(event.target.value)}
                      disabled={savingInvitation}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="inv-papel">Papel</label>
                    <select
                      id="inv-papel"
                      value={invRole}
                      onChange={(event) =>
                        setInvRole(event.target.value as InvitationRole)
                      }
                      disabled={savingInvitation}
                    >
                      <option value="resident">Morador</option>
                      <option value="resident_owner">Morador proprietário</option>
                      <option value="dependent">Dependente</option>
                    </select>
                  </div>
                  {invitationRoleRequiresUnit(invRole) ? (
                    <div className="field">
                      <label htmlFor="inv-unidade">Unidade</label>
                      <select
                        id="inv-unidade"
                        value={invUnitId}
                        onChange={(event) => setInvUnitId(event.target.value)}
                        required
                        disabled={savingInvitation || units.length === 0}
                      >
                        <option value="">Escolha a unidade…</option>
                        {units.map((unit) => (
                          <option key={unit.id} value={unit.id}>
                            {unitLabel(unit)}
                          </option>
                        ))}
                      </select>
                      {unitsError ? (
                        <p className="subtitle">{unitsError}</p>
                      ) : units.length === 0 ? (
                        <p className="subtitle">
                          Ainda não há unidades cadastradas neste condomínio
                          — o morador só pode ser convidado depois de
                          cadastrar a unidade.
                        </p>
                      ) : null}
                    </div>
                  ) : (
                    <p className="subtitle">
                      Este papel não pertence a uma unidade — o convite não
                      precisa de unidade.
                    </p>
                  )}
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={savingInvitation}
                  >
                    {savingInvitation ? 'Convidando…' : 'Convidar morador'}
                  </button>
                </form>
              </>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  );
}
