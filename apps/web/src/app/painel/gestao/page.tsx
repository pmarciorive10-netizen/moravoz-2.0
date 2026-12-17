'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import QRCode from 'qrcode';
import {
  ACCESS_CODE_KIND_LABELS,
  ACTIVATION_TYPE_LABELS,
  AUDIT_ACTION_LABELS,
  auditActorRoleLabel,
  ORGANIZATION_TYPE_LABELS,
  PLAN_LABELS,
  accessCodeStatusLabel,
  createMobileAccessCode,
  createTenantGateDevice,
  effectiveInvitationStatus,
  createMobileInvitation,
  generateTenantQrInvitation,
  getSession,
  getTenantOrganization,
  getTenantQrInvitation,
  invitationRoleRequiresUnit,
  invitationStatusLabel,
  listMobileAccessCodes,
  listMobileInvitations,
  listTenantAuditLog,
  listTenantGateDevices,
  listTenantMembers,
  listTenantQrPoints,
  listTenantRecentCalls,
  listTenantUnits,
  logoutFromServer,
  qrInvitationLink,
  removeTenantMember,
  revokeMobileAccessCode,
  resendMobileInvitation,
  revokeMobileInvitation,
  saveTenantQrInvitationImage,
  setTenantQrPointDefaultDevice,
  testTenantGateDevice,
  updateTenantGateDevice,
  updateTenantOrganization,
  type AccessCodeKind,
  type ActivationType,
  type AccessCodeView,
  type CreatedAccessCode,
  type CreatedInvitation,
  type InvitationRole,
  type InvitationView,
  type Organization,
  type QrInvitationStatus,
  type RecentCall,
  type SessionView,
  type TenantGateDevice,
  type TenantAuditLogEvent,
  type TenantMember,
  type TenantQrCallPoint,
  type UnitView,
} from '@/lib/api';
import { clearSession, readRefreshToken, readToken } from '@/lib/auth';
import AddressPicker, {
  EMPTY_ADDRESS_PARTS,
  parseAddress,
  type AddressParts,
} from '@/components/owner/address-picker';
import ImageUploadField from '@/components/owner/image-upload-field';
import { roleLabel } from '@/lib/roles';
import { RecentCallsList } from '@/components/recent-calls';
import {
  ListSearchEmpty,
  ListSearchInput,
  matchesSearch,
} from '@/components/list-search';
import { useAutoRefresh } from '@/components/use-auto-refresh';
import GateDeviceEditForm, {
  gateTestConfirmText,
  gateTestFeedback,
  type GateDeviceEditBody,
} from '@/components/gate-device-edit';
import {
  apiErrorMessage,
  formatDateTime,
  initials,
} from '@/components/owner/owner-helpers';
import {
  ServerWakingNotice,
  useServerWaking,
} from '@/components/server-waking';

/**
 * Gestão do imóvel (passo 3; passo 4: o técnico atribuído pelo dono
 * usa o mesmo painel): o painel do administrador/síndico/técnico de
 * UM imóvel — o dele — com moradores, módulos, QR e códigos.
 *
 * O imóvel nunca vem da URL: cada pedido usa só o token da sessão e
 * o backend tira o tenant da sessão validada (`/tenant/*`,
 * `/mobile/*`). Quem não é org_admin/syndic/technician do imóvel vê
 * a mensagem de sem-permissão — o backend impõe o mesmo limite
 * (403). O técnico só tem sessão nos imóveis que o dono lhe atribuiu.
 *
 * Remover morador: o botão em cada morador revoga o vínculo
 * (acesso cortado de imediato, histórico preservado; convidar o
 * mesmo email outra vez reativa). Só papéis de morador saem por
 * aqui — administrador, síndico, porteiro e técnico só o dono
 * remove, e ninguém remove o próprio acesso.
 *
 * Editar dados do imóvel: nome, endereço (estruturado, o mesmo
 * formulário do painel do dono) e foto da entrada editam-se aqui;
 * tipo, plano, estado e unidades continuam a ser do dono (o
 * backend responde 400 a qualquer outro campo).
 *
 * Registar módulo do portão: o técnico/instalador (e o
 * administrador/síndico) regista o módulo diretamente neste
 * imóvel, com os identificadores de hardware — Tuya (device id +
 * canal) ou ESP32/MQTT (identificador do hardware). Credenciais
 * nunca vão no formulário (as da Tuya são da plataforma). O
 * módulo nasce ativo, já funcionando (decisão do Marcio); a
 * ativação, a desativação e a remoção continuam a ser só do dono.
 * Os códigos de acesso só aparecem na casa de temporada, que é onde
 * a API os suporta.
 */

interface QrSectionProps {
  readonly title: string;
  readonly description: string;
  /** Link completo do QR, só em memória logo após a geração. */
  readonly link: string | null;
  readonly linkLabel: string;
  /** Texto quando não há link em memória (após recarregar a página). */
  readonly emptyText: string;
  /** Aviso mostrado com o link: gerar um novo invalida este. */
  readonly regenerateHint: string;
  /** Estado do QR já gerado (sem o token), ou `null` quando desconhecido. */
  readonly existsText: string | null;
  readonly generating: boolean;
  readonly generateButtonLabel: string;
  readonly onGenerate: () => void;
  /** Nome do imóvel, impresso por baixo do QR. */
  readonly qrCaption: string;
  readonly onCopy: (text: string, okMessage: string) => void;
  /**
   * Imagem do QR guardada na geração (vem de GET qr-invitation), ou
   * `null` quando ainda não foi guardada. Sem link em memória, é esta
   * imagem que se mostra e envia.
   */
  readonly savedQrImageDataUrl: string | null;
  /**
   * Chamado uma vez por cada QR novo, quando a imagem fica pronta —
   * o dono da secção guarda-a no servidor.
   */
  readonly onQrImageGenerated?: (dataUrl: string) => void;
}

/**
 * Secção "Link e QR" — a mesma lógica da secção do painel do dono
 * (gerar no navegador a partir do link, partilhar por WhatsApp com a
 * imagem em anexo, guardar a imagem no servidor), copiada para aqui
 * com as classes do painel do inquilino (tema claro), para a página
 * de gestão não depender do detalhe do imóvel do dono.
 */
function QrSection({
  title,
  description,
  link,
  linkLabel,
  emptyText,
  regenerateHint,
  existsText,
  generating,
  generateButtonLabel,
  onGenerate,
  qrCaption,
  onCopy,
  savedQrImageDataUrl,
  onQrImageGenerated,
}: QrSectionProps) {
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [qrError, setQrError] = useState<string | null>(null);
  const [shareNote, setShareNote] = useState<string | null>(null);
  /** Link cuja imagem já foi entregue a `onQrImageGenerated`. */
  const savedForLinkRef = useRef<string | null>(null);

  /**
   * Imagem a mostrar: com link em memória, só a imagem nova (a
   * guardada é do QR anterior e já não vale); sem link, a imagem
   * guardada na geração.
   */
  const qrImage = link ? qrDataUrl : savedQrImageDataUrl;

  useEffect(() => {
    if (!link) {
      setQrDataUrl(null);
      setQrError(null);
      return;
    }
    let cancelled = false;
    setQrDataUrl(null);
    setQrError(null);
    QRCode.toDataURL(link, {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 512,
    })
      .then((dataUrl) => {
        if (!cancelled) setQrDataUrl(dataUrl);
      })
      .catch(() => {
        if (!cancelled) {
          setQrError('Não foi possível gerar a imagem do QR — o link continua válido; copie-o.');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [link]);

  // Entrega a imagem do QR novo ao dono da secção, uma vez, para a
  // guardar no servidor (o painel passa a mostrá-la depois de recarregar).
  useEffect(() => {
    if (!link || !qrDataUrl || !onQrImageGenerated) return;
    if (savedForLinkRef.current === link) return;
    savedForLinkRef.current = link;
    onQrImageGenerated(qrDataUrl);
  }, [link, qrDataUrl, onQrImageGenerated]);

  /**
   * Envia o QR por WhatsApp. No telemóvel usa a partilha do sistema
   * com a imagem do QR em anexo (o utilizador escolhe o contacto no
   * WhatsApp); sem partilha com ficheiros, abre o WhatsApp com o link
   * do QR no texto quando há link, ou descarrega a imagem para anexar
   * à mão quando só há a imagem guardada. Cancelar a partilha não faz nada.
   */
  async function shareQrWhatsApp() {
    if (!qrImage) return;
    setShareNote(null);
    const slug =
      qrCaption
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'acesso';
    const fileName = `qr-${slug}.png`;
    const message = link
      ? `QR de acesso — ${qrCaption}. Aponte a câmera do celular para o QR ou abra o link: ${link}`
      : `QR de acesso — ${qrCaption}. Aponte a câmera do celular para o QR.`;
    try {
      const blob = await (await fetch(qrImage)).blob();
      const file = new File([blob], fileName, { type: 'image/png' });
      if (
        typeof navigator.share === 'function' &&
        typeof navigator.canShare === 'function' &&
        navigator.canShare({ files: [file] })
      ) {
        await navigator.share({
          files: [file],
          title: `QR de acesso — ${qrCaption}`,
          text: message,
        });
        return;
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        return;
      }
    }
    if (link) {
      window.open(
        `https://wa.me/?text=${encodeURIComponent(message)}`,
        '_blank',
        'noopener,noreferrer',
      );
      return;
    }
    // Sem partilha nem link: descarrega a imagem para anexar à mão.
    const anchor = document.createElement('a');
    anchor.href = qrImage;
    anchor.download = fileName;
    anchor.click();
    setShareNote('A imagem do QR foi baixada — anexe-a na conversa do WhatsApp.');
  }

  return (
    <>
      <h2>{title}</h2>
      <p>{description}</p>
      {link ? (
        <>
          <p className="subtitle">{linkLabel}</p>
          <p style={{ overflowWrap: 'anywhere' }}>
            <code>{link}</code>
          </p>
          <div className="actions-row">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => onCopy(link, 'Link copiado.')}
            >
              Copiar link
            </button>
          </div>
        </>
      ) : null}
      {qrError ? (
        <div className="alert alert-error" role="alert">
          {qrError}
        </div>
      ) : qrImage ? (
        <div style={{ marginTop: 12 }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={qrImage}
            alt={`QR de acesso a ${qrCaption}`}
            style={{
              width: 256,
              maxWidth: '100%',
              height: 'auto',
              display: 'block',
              background: '#fff',
              padding: 8,
              borderRadius: 8,
            }}
          />
          <p>
            <b>{qrCaption}</b>
            <br />
            <span className="subtitle">
              Aponte a câmera do celular para o QR.
            </span>
          </p>
        </div>
      ) : link ? (
        <p>Gerando a imagem do QR…</p>
      ) : (
        <>
          {existsText ? (
            <div className="alert alert-info" role="status">
              {existsText}
            </div>
          ) : null}
          <p>{emptyText}</p>
        </>
      )}
      {link || qrImage ? (
        <p className="subtitle">{regenerateHint}</p>
      ) : null}
      <div className="actions-row">
        <button
          type="button"
          className="btn btn-primary"
          onClick={onGenerate}
          disabled={generating}
        >
          {generating ? 'Gerando…' : generateButtonLabel}
        </button>
        {qrImage ? (
          <>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => window.print()}
            >
              Imprimir QR
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => void shareQrWhatsApp()}
            >
              Enviar por WhatsApp
            </button>
          </>
        ) : null}
      </div>
      {shareNote ? <p className="subtitle">{shareNote}</p> : null}
    </>
  );
}

/** Valor `YYYY-MM-DDTHH:mm` para um input datetime-local. */
function toDatetimeLocalValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function deviceStatusLabel(status: string): string {
  if (status === 'active') return 'Ativo';
  if (status === 'provisioning') return 'Em provisionamento';
  if (status === 'maintenance') return 'Em manutenção';
  if (status === 'disabled') return 'Desativado';
  return status;
}

function memberStatusLabel(status: string): string {
  if (status === 'active') return 'Ativo';
  if (status === 'invited') return 'Convite pendente';
  if (status === 'suspended') return 'Suspenso';
  if (status === 'revoked') return 'Revogado';
  return status;
}

export default function TenantPanelPage() {
  const router = useRouter();
  const [session, setSession] = useState<SessionView | null>(null);
  const [org, setOrg] = useState<Organization | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Editar dados do imóvel (nome, endereço, foto da entrada).
  const [editName, setEditName] = useState('');
  const [editAddressParts, setEditAddressParts] =
    useState<AddressParts>(EMPTY_ADDRESS_PARTS);
  const [editPhotoUrl, setEditPhotoUrl] = useState('');
  const [savingOrg, setSavingOrg] = useState(false);
  const [orgNotice, setOrgNotice] = useState<string | null>(null);
  const [orgError, setOrgError] = useState<string | null>(null);
  /** Imóvel para o qual o formulário já foi preenchido (uma vez). */
  const editFormOrgIdRef = useRef<string | null>(null);

  // Moradores e convites.
  const [members, setMembers] = useState<readonly TenantMember[]>([]);
  const [membersError, setMembersError] = useState<string | null>(null);
  const [memberBusyId, setMemberBusyId] = useState<string | null>(null);
  const [invitations, setInvitations] = useState<readonly InvitationView[]>([]);
  const [invitationsError, setInvitationsError] = useState<string | null>(null);
  const [invitationNotice, setInvitationNotice] = useState<string | null>(null);
  const [revealedInvitation, setRevealedInvitation] =
    useState<CreatedInvitation | null>(null);
  const [invitationBusyId, setInvitationBusyId] = useState<string | null>(null);
  const [resendBusyId, setResendBusyId] = useState<string | null>(null);
  // Erro do reenvio junto à lista de convites (não no topo).
  const [invitationActionError, setInvitationActionError] = useState<
    string | null
  >(null);
  // Busca client-side nas listas carregadas (Pacote 3).
  const [memberSearch, setMemberSearch] = useState('');
  const [invitationSearch, setInvitationSearch] = useState('');
  const [units, setUnits] = useState<readonly UnitView[]>([]);
  const [unitsError, setUnitsError] = useState<string | null>(null);
  const [invName, setInvName] = useState('');
  const [invEmail, setInvEmail] = useState('');
  const [invRole, setInvRole] = useState<InvitationRole>('resident');
  const [invUnitId, setInvUnitId] = useState('');
  const [savingInvitation, setSavingInvitation] = useState(false);

  // Módulos e pontos de chamada QR.
  const [devices, setDevices] = useState<readonly TenantGateDevice[]>([]);
  const [devicesError, setDevicesError] = useState<string | null>(null);
  // Registar módulo novo (técnico/instalador no local).
  const [devName, setDevName] = useState('');
  const [devProvider, setDevProvider] = useState<'mqtt' | 'tuya'>('tuya');
  const [devHardwareUid, setDevHardwareUid] = useState('');
  const [devTuyaDeviceId, setDevTuyaDeviceId] = useState('');
  const [devTuyaChannel, setDevTuyaChannel] = useState('switch_1');
  const [devActivation, setDevActivation] =
    useState<ActivationType>('dry_contact_pulse');
  const [devPulse, setDevPulse] = useState('1000');
  const [devWifi, setDevWifi] = useState('');
  const [savingDevice, setSavingDevice] = useState(false);
  // Editar/testar módulo já cadastrado (item 4).
  const [editingDeviceId, setEditingDeviceId] = useState<string | null>(null);
  const [deviceBusyId, setDeviceBusyId] = useState<string | null>(null);
  const [testFeedback, setTestFeedback] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);
  const [deviceNotice, setDeviceNotice] = useState<string | null>(null);
  const [deviceError, setDeviceError] = useState<string | null>(null);
  const [qrPoints, setQrPoints] = useState<readonly TenantQrCallPoint[]>([]);
  const [qrPointsError, setQrPointsError] = useState<string | null>(null);
  const [pointBusyId, setPointBusyId] = useState<string | null>(null);

  // QR fixo do imóvel.
  const [qrStatus, setQrStatus] = useState<QrInvitationStatus | null>(null);
  const [qrLink, setQrLink] = useState<string | null>(null);
  const [generatingQr, setGeneratingQr] = useState(false);

  // Códigos de acesso (só casa de temporada).
  const [codes, setCodes] = useState<readonly AccessCodeView[]>([]);
  const [codesError, setCodesError] = useState<string | null>(null);
  const [codeLabel, setCodeLabel] = useState('');
  const [codeKind, setCodeKind] = useState<AccessCodeKind>('guest');
  const [codeValidFrom, setCodeValidFrom] = useState(() =>
    toDatetimeLocalValue(new Date()),
  );
  const [codeValidUntil, setCodeValidUntil] = useState(() =>
    toDatetimeLocalValue(new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)),
  );
  const [savingCode, setSavingCode] = useState(false);
  const [codeBusyId, setCodeBusyId] = useState<string | null>(null);
  // Senha gerada, em claro SÓ aqui e SÓ nesta sessão — o backend não
  // a devolve de novo; sai da memória ao criar outro código ou sair.
  const [revealedCode, setRevealedCode] = useState<CreatedAccessCode | null>(null);

  // Atividade recente do imóvel (auditoria das ações de gestão).
  const [auditEvents, setAuditEvents] = useState<
    readonly TenantAuditLogEvent[]
  >([]);
  const [auditError, setAuditError] = useState<string | null>(null);

  // Chamadas recentes do imóvel, com a foto do visitante quando
  // existe (capturada na chamada atendida).
  const [recentCalls, setRecentCalls] = useState<readonly RecentCall[]>([]);
  const [recentCallsError, setRecentCallsError] = useState<string | null>(
    null,
  );

  const loadAll = useCallback(async () => {
    const token = readToken();
    if (!token) {
      setError('Sessão expirada. Entre novamente.');
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    setMembersError(null);
    setUnitsError(null);
    setDevicesError(null);
    setQrPointsError(null);
    setInvitationsError(null);
    setAuditError(null);
    setRecentCallsError(null);
    setCodesError(null);
    try {
      const sessionData = await getSession(token);
      setSession(sessionData);
      if (
        sessionData.role !== 'org_admin' &&
        sessionData.role !== 'syndic' &&
        sessionData.role !== 'technician'
      ) {
        setError(
          'Só o administrador, o síndico ou o técnico do imóvel pode gerenciar o imóvel.',
        );
        return;
      }
      const organization = await getTenantOrganization(token);
      setOrg(organization);
      try {
        setMembers(await listTenantMembers(token));
      } catch (err: unknown) {
        setMembersError(apiErrorMessage(err, 'Não foi possível listar os moradores.'));
      }
      try {
        setUnits(await listTenantUnits(token));
      } catch (err: unknown) {
        setUnitsError(apiErrorMessage(err, 'Não foi possível listar as unidades.'));
      }
      try {
        setDevices(await listTenantGateDevices(token));
      } catch (err: unknown) {
        setDevicesError(apiErrorMessage(err, 'Não foi possível listar os módulos.'));
      }
      try {
        setQrPoints(await listTenantQrPoints(token));
      } catch (err: unknown) {
        setQrPointsError(apiErrorMessage(err, 'Não foi possível listar os pontos de chamada.'));
      }
      try {
        setQrStatus(await getTenantQrInvitation(token));
      } catch (err: unknown) {
        setError(apiErrorMessage(err, 'Não foi possível ver o estado do QR.'));
      }
      try {
        setInvitations(await listMobileInvitations(token));
      } catch (err: unknown) {
        setInvitationsError(apiErrorMessage(err, 'Não foi possível listar os convites.'));
      }
      try {
        setAuditEvents(await listTenantAuditLog(token));
      } catch (err: unknown) {
        setAuditError(
          apiErrorMessage(err, 'Não foi possível carregar a atividade recente.'),
        );
      }
      try {
        setRecentCalls(await listTenantRecentCalls(token));
      } catch (err: unknown) {
        setRecentCallsError(
          apiErrorMessage(err, 'Não foi possível carregar as chamadas recentes.'),
        );
      }
      if (organization.type === 'seasonal_house') {
        try {
          setCodes(await listMobileAccessCodes(token));
        } catch (err: unknown) {
          setCodesError(apiErrorMessage(err, 'Não foi possível listar os códigos.'));
        }
      }
    } catch (err: unknown) {
      setError(apiErrorMessage(err, 'Não foi possível carregar o imóvel.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // Auto-refresh silencioso (~30s, separador visível): só secções de
  // leitura — estado dos módulos, chamadas recentes e atividade.
  // Não toca em formulários (editar imóvel, convite, módulo, código)
  // nem em moradores/convites/unidades; em erro mantém os dados
  // atuais. (Não há visitas pendentes nesta página.)
  useAutoRefresh(async () => {
    const token = readToken();
    if (!token || loading || !org) return;
    try {
      setDevices(await listTenantGateDevices(token));
      setDevicesError(null);
    } catch {
      // Silencioso: o estado atual dos módulos fica como está.
    }
    try {
      setRecentCalls(await listTenantRecentCalls(token));
      setRecentCallsError(null);
    } catch {
      // Silencioso: as chamadas atuais ficam como estão.
    }
    try {
      setAuditEvents(await listTenantAuditLog(token));
      setAuditError(null);
    } catch {
      // Silencioso: a atividade atual fica como está.
    }
  });

  const waking = useServerWaking(loading);
  // Alguma carga (principal ou de secção) falhou: oferece repetir
  // tudo sem recarregar a página. O Sair fica sempre no topo.
  const hasLoadError =
    error !== null ||
    membersError !== null ||
    unitsError !== null ||
    devicesError !== null ||
    qrPointsError !== null ||
    invitationsError !== null ||
    auditError !== null ||
    recentCallsError !== null ||
    codesError !== null;

  // Preenche o formulário de edição uma vez por imóvel, a partir do
  // resumo carregado. O endereço guardado é uma string composta —
  // `parseAddress` separa-a nas cinco partes (melhor esforço:
  // endereços antigos em texto livre caem na rua e corrigem-se à mão).
  useEffect(() => {
    if (!org || editFormOrgIdRef.current === org.id) return;
    editFormOrgIdRef.current = org.id;
    setEditName(org.name);
    setEditAddressParts(parseAddress(org.address ?? ''));
    setEditPhotoUrl(org.entrancePhotoUrl ?? '');
  }, [org]);

  async function onSaveOrganization(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const token = readToken();
    if (!token || !org) return;
    setOrgError(null);
    setOrgNotice(null);
    setSavingOrg(true);
    try {
      const updated = await updateTenantOrganization(token, {
        name: editName.trim(),
        addressParts: {
          street: editAddressParts.street.trim(),
          number: editAddressParts.number.trim(),
          neighborhood: editAddressParts.neighborhood.trim(),
          city: editAddressParts.city.trim(),
          state: editAddressParts.state.trim(),
        },
        entrancePhotoUrl: editPhotoUrl.trim() || null,
      });
      setOrg(updated);
      // O formulário passa a mostrar o que ficou gravado (o endereço
      // volta a ser separado da string composta guardada).
      setEditName(updated.name);
      setEditAddressParts(parseAddress(updated.address ?? ''));
      setEditPhotoUrl(updated.entrancePhotoUrl ?? '');
      setOrgNotice(
        'Dados do imóvel salvos. O nome e a foto já aparecem no app do morador e na página do visitante.',
      );
    } catch (err: unknown) {
      setOrgError(
        apiErrorMessage(err, 'Não foi possível salvar os dados do imóvel.'),
      );
    } finally {
      setSavingOrg(false);
    }
  }

  async function copyText(text: string, okMessage: string) {
    try {
      await navigator.clipboard.writeText(text);
      setNotice(okMessage);
    } catch {
      setError('Não foi possível copiar automaticamente — selecione o texto e copie manualmente.');
    }
  }

  async function copyInvitationLink() {
    if (!revealedInvitation) return;
    await copyText(revealedInvitation.invitationUrl, 'Link de convite copiado.');
  }

  async function onCreateInvitation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const token = readToken();
    if (!token) return;
    setError(null);
    setNotice(null);
    setInvitationNotice(null);
    setRevealedInvitation(null);
    setSavingInvitation(true);
    try {
      const created = await createMobileInvitation(token, {
        email: invEmail.trim(),
        fullName: invName.trim(),
        role: invRole,
        unitId: invUnitId === '' ? null : invUnitId,
      });
      setInvitations((current) => [created, ...current]);
      // O convite cria o vínculo com estado `invited` no servidor —
      // reler a lista em vez de adivinhar o id do utilizador.
      try {
        setMembers(await listTenantMembers(token));
      } catch {
        // A lista de moradores fica como estava; o convite já aparece acima.
      }
      if (!created.emailSent) {
        setRevealedInvitation(created);
      }
      setInvitationNotice(
        created.emailSent
          ? `Convite enviado para ${created.email}.`
          : `Convite criado para ${created.email} — compartilhe o link abaixo, porque o email não foi enviado.`,
      );
      setInvName('');
      setInvEmail('');
      setInvRole('resident');
      setInvUnitId('');
    } catch (err: unknown) {
      setError(apiErrorMessage(err, 'Não foi possível criar o convite.'));
    } finally {
      setSavingInvitation(false);
    }
  }

  async function onResendInvitation(invitation: InvitationView) {
    const token = readToken();
    if (!token) return;
    if (
      !window.confirm(
        `Reenviar o convite de “${invitation.fullName}” (${invitation.email})? É gerado um link novo e o link antigo deixa de funcionar.`,
      )
    ) {
      return;
    }
    setInvitationActionError(null);
    setInvitationNotice(null);
    setRevealedInvitation(null);
    setResendBusyId(invitation.id);
    try {
      const resent = await resendMobileInvitation(token, invitation.id);
      setInvitations((current) =>
        current.map((item) => (item.id === resent.id ? resent : item)),
      );
      if (!resent.emailSent) {
        setRevealedInvitation(resent);
      }
      setInvitationNotice(
        resent.emailSent
          ? `Convite reenviado por email para ${resent.email}. O link antigo deixou de funcionar.`
          : `Convite reenviado para ${resent.email} — compartilhe o link novo abaixo, porque o email não foi enviado. O link antigo deixou de funcionar.`,
      );
    } catch (err: unknown) {
      setInvitationActionError(
        apiErrorMessage(err, 'Não foi possível reenviar o convite.'),
      );
    } finally {
      setResendBusyId(null);
    }
  }

  async function onRevokeInvitation(invitation: InvitationView) {
    const token = readToken();
    if (!token) return;
    if (
      !window.confirm(
        `Revogar o convite de “${invitation.fullName}”? O link deixa de funcionar.`,
      )
    ) {
      return;
    }
    setError(null);
    setInvitationBusyId(invitation.id);
    try {
      await revokeMobileInvitation(token, invitation.id);
      setInvitations((current) =>
        current.map((item) =>
          item.id === invitation.id ? { ...item, status: 'revoked' } : item,
        ),
      );
      // Revogar o convite não apaga o vínculo `invited` no servidor
      // — reler a lista para mostrar o estado real.
      try {
        setMembers(await listTenantMembers(token));
      } catch {
        // A lista de moradores fica como estava.
      }
      setInvitationNotice(`Convite de “${invitation.fullName}” revogado.`);
    } catch (err: unknown) {
      setError(apiErrorMessage(err, 'Não foi possível revogar o convite.'));
    } finally {
      setInvitationBusyId(null);
    }
  }

  async function onRemoveMember(member: TenantMember) {
    const token = readToken();
    if (!token) return;
    if (
      !window.confirm(
        `Remover ${member.fullName} deste imóvel? O acesso é cortado imediatamente (app, chamadas e portão). O histórico de visitas e chamadas fica guardado, e convidar o mesmo email outra vez volta a dar acesso.`,
      )
    ) {
      return;
    }
    setError(null);
    setNotice(null);
    setMemberBusyId(member.membershipId);
    try {
      await removeTenantMember(token, member.membershipId);
      setMembers((current) =>
        current.filter((item) => item.membershipId !== member.membershipId),
      );
      setNotice(
        `${member.fullName} foi removido(a) do imóvel e já não tem acesso.`,
      );
      // A contagem de moradores do resumo muda — reler o imóvel.
      try {
        setOrg(await getTenantOrganization(token));
      } catch {
        // O resumo fica como estava; a remoção já aconteceu.
      }
    } catch (err: unknown) {
      setError(apiErrorMessage(err, 'Não foi possível remover o morador.'));
    } finally {
      setMemberBusyId(null);
    }
  }

  async function onChangeDefaultDevice(
    point: TenantQrCallPoint,
    deviceId: string,
  ) {
    const token = readToken();
    if (!token) return;
    setError(null);
    setNotice(null);
    setPointBusyId(point.id);
    try {
      const updated = await setTenantQrPointDefaultDevice(
        token,
        point.id,
        deviceId === '' ? null : deviceId,
      );
      setQrPoints((current) =>
        current.map((item) => (item.id === point.id ? updated : item)),
      );
      setNotice(
        updated.defaultGateDeviceId
          ? `O ponto “${point.label}” passa a abrir com o módulo “${updated.defaultGateDeviceName ?? ''}”.`
          : `O ponto “${point.label}” passa a usar o módulo mais antigo do imóvel.`,
      );
    } catch (err: unknown) {
      setError(apiErrorMessage(err, 'Não foi possível mudar o módulo do ponto.'));
    } finally {
      setPointBusyId(null);
    }
  }

  async function onCreateDevice(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const token = readToken();
    if (!token) return;
    setDeviceError(null);
    setDeviceNotice(null);
    setSavingDevice(true);
    try {
      const created = await createTenantGateDevice(token, {
        name: devName.trim(),
        provider: devProvider,
        hardwareUid:
          devProvider === 'mqtt' ? devHardwareUid.trim() : undefined,
        tuyaDeviceId:
          devProvider === 'tuya' ? devTuyaDeviceId.trim() : undefined,
        tuyaSwitchCode:
          devProvider === 'tuya' ? devTuyaChannel : undefined,
        activationType: devActivation,
        pulseDurationMs: Number(devPulse) || 1000,
        wifiSsid: devWifi.trim() || null,
      });
      setDevices((current) => [...current, created]);
      setDevName('');
      setDevHardwareUid('');
      setDevTuyaDeviceId('');
      setDevWifi('');
      setDeviceNotice(
        `Módulo “${created.name}” (${created.deviceCode}) cadastrado e já ativo. ` +
          'Já pode ser o módulo padrão de um ponto QR abaixo; a ativação é feita pelo dono do MoraVoz.',
      );
      // A contagem de módulos do resumo muda — reler o imóvel.
      try {
        setOrg(await getTenantOrganization(token));
      } catch {
        // O resumo fica como estava; o registo já aconteceu.
      }
    } catch (err: unknown) {
      setDeviceError(
        apiErrorMessage(err, 'Não foi possível cadastrar o módulo.'),
      );
    } finally {
      setSavingDevice(false);
    }
  }

  async function onSaveDeviceEdit(
    device: TenantGateDevice,
    body: GateDeviceEditBody,
  ) {
    const token = readToken();
    if (!token) return;
    setDeviceError(null);
    setDeviceNotice(null);
    setDeviceBusyId(device.id);
    try {
      const updated = await updateTenantGateDevice(token, device.id, body);
      setDevices((current) =>
        current.map((item) =>
          item.id === device.id ? { ...item, ...updated } : item,
        ),
      );
      setEditingDeviceId(null);
      setDeviceNotice(`Módulo “${updated.name}” atualizado.`);
    } catch (err: unknown) {
      setDeviceError(
        apiErrorMessage(err, 'Não foi possível editar o módulo.'),
      );
    } finally {
      setDeviceBusyId(null);
    }
  }

  async function onTestDevice(device: TenantGateDevice) {
    const token = readToken();
    if (!token || !org) return;
    if (!window.confirm(gateTestConfirmText(device.name, org.name))) {
      return;
    }
    setDeviceError(null);
    setTestFeedback(null);
    setDeviceBusyId(device.id);
    try {
      const result = await testTenantGateDevice(token, device.id);
      setTestFeedback(gateTestFeedback(result));
    } catch (err: unknown) {
      setTestFeedback({
        ok: false,
        text: apiErrorMessage(
          err,
          'Não foi possível testar o portão. Tente novamente.',
        ),
      });
    } finally {
      setDeviceBusyId(null);
    }
  }

  async function onGenerateQr() {
    const token = readToken();
    if (!token || !org) return;
    if (
      qrLink &&
      !window.confirm(
        'Gerar um novo QR? O QR atual deixa de funcionar e precisa imprimir um QR novo.',
      )
    ) {
      return;
    }
    setError(null);
    setNotice(null);
    setGeneratingQr(true);
    try {
      const invitation = await generateTenantQrInvitation(token, {});
      setQrLink(qrInvitationLink(invitation));
      setNotice(
        'Novo QR gerado. O QR anterior deixou de funcionar — atualize o QR impresso na entrada.',
      );
      try {
        setQrStatus(await getTenantQrInvitation(token));
      } catch {
        setQrStatus({ exists: true, expiresAt: null, qrImageDataUrl: null });
      }
    } catch (err: unknown) {
      setError(apiErrorMessage(err, 'Não foi possível gerar o QR.'));
    } finally {
      setGeneratingQr(false);
    }
  }

  /**
   * Guarda a imagem do QR novo no servidor, para o painel a mostrar
   * e enviar depois de recarregar. Se guardar falhar, o QR continua
   * válido nesta sessão — só não fica guardado para depois.
   */
  const onQrImageGenerated = useCallback(async (dataUrl: string) => {
    const token = readToken();
    if (!token) return;
    try {
      await saveTenantQrInvitationImage(token, dataUrl);
      setQrStatus((current) =>
        current
          ? { ...current, qrImageDataUrl: dataUrl }
          : { exists: true, expiresAt: null, qrImageDataUrl: dataUrl },
      );
    } catch {
      setError(
        'O QR foi gerado, mas não foi possível salvá-lo para enviar depois — gere um novo QR quando quiser enviá-lo.',
      );
    }
  }, []);

  async function onCreateCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const token = readToken();
    if (!token) return;
    // O endpoint /mobile/access-codes resolve a unidade da sessão;
    // a sessão do administrador não tem unidade, por isso a casa de
    // temporada (unidade única) passa a sua no corpo.
    const seasonalUnitId =
      units.length === 1 ? (units[0]?.id ?? null) : null;
    if (!seasonalUnitId) {
      setError('Não foi possível determinar a unidade da casa de temporada.');
      return;
    }
    setError(null);
    setNotice(null);
    setSavingCode(true);
    try {
      const created = await createMobileAccessCode(token, {
        unitId: seasonalUnitId,
        label: codeLabel.trim(),
        kind: codeKind,
        validFrom: new Date(codeValidFrom).toISOString(),
        validUntil: new Date(codeValidUntil).toISOString(),
      });
      setCodes((current) => [created, ...current]);
      setRevealedCode(created);
      setCodeLabel('');
      setCodeValidFrom(toDatetimeLocalValue(new Date()));
      setCodeValidUntil(
        toDatetimeLocalValue(new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)),
      );
      setNotice('Código de acesso criado.');
    } catch (err: unknown) {
      setError(apiErrorMessage(err, 'Não foi possível criar o código.'));
    } finally {
      setSavingCode(false);
    }
  }

  async function onRevokeCode(code: AccessCodeView) {
    const token = readToken();
    if (!token) return;
    if (
      !window.confirm(
        `Revogar o código "${code.label}"? Depois disto a senha deixa de abrir o portão.`,
      )
    ) {
      return;
    }
    setError(null);
    setCodeBusyId(code.id);
    try {
      await revokeMobileAccessCode(token, code.id);
      setCodes((current) =>
        current.map((c) => (c.id === code.id ? { ...c, status: 'revoked' } : c)),
      );
      setNotice(`Código "${code.label}" revogado.`);
    } catch (err: unknown) {
      setError(apiErrorMessage(err, 'Não foi possível revogar o código.'));
    } finally {
      setCodeBusyId(null);
    }
  }

  /** Módulos que podem ser o padrão de um ponto (ativos ou em provisionamento). */
  const selectableDevices = devices.filter(
    (device) => device.status === 'active' || device.status === 'provisioning',
  );
  const isSeasonal = org?.type === 'seasonal_house';
  const photoUrl = org?.entrancePhotoUrl ?? org?.logoUrl ?? null;

  async function onLogout() {
    // Mesmo logout do painel principal: revoga a sessão de refresh no
    // servidor (só este navegador) e limpa a sessão local na mesma,
    // mesmo sem rede — nunca fica preso logado.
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

  return (
    <div className="container">
      <div className="card">
        <div
          className="actions-row"
          style={{ justifyContent: 'space-between' }}
        >
          <Link href="/painel">← Voltar ao painel</Link>
          <Link href="/painel/facial" className="btn btn-secondary">
            Acesso facial
          </Link>
          <Link href="/painel/conta" className="btn btn-secondary">
            Minha conta
          </Link>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void onLogout()}
          >
            Sair
          </button>
        </div>
        <h1>Gestão do imóvel</h1>
        <p className="subtitle">
          Dados do imóvel, moradores, módulos, QR e códigos — só o
          seu imóvel, só para o administrador, o síndico e o técnico.
        </p>

        {loading ? <p>Carregando dados do imóvel…</p> : null}
        {loading && waking ? <ServerWakingNotice /> : null}

        {error ? (
          <div className="alert alert-error" role="alert">
            {error}
          </div>
        ) : null}
        {!loading && hasLoadError ? (
          <div className="actions-row">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => void loadAll()}
            >
              Tentar novamente
            </button>
          </div>
        ) : null}
        {notice ? (
          <div className="alert alert-info" role="status">
            {notice}
          </div>
        ) : null}

        {session ? (
          <ul className="session-list">
            <li>
              <span className="label">Papel</span>
              <span className="value">{roleLabel(session.role)}</span>
            </li>
          </ul>
        ) : null}

        {org ? (
          <>
            <h2>{org.name}</h2>
            <div style={{ display: 'flex', gap: 16, alignItems: 'flex-start' }}>
              {photoUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={photoUrl}
                  alt={`Foto de ${org.name}`}
                  style={{
                    width: 96,
                    height: 96,
                    objectFit: 'cover',
                    borderRadius: 8,
                    flexShrink: 0,
                  }}
                />
              ) : (
                <div
                  aria-hidden="true"
                  style={{
                    width: 96,
                    height: 96,
                    borderRadius: 8,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontSize: 32,
                    fontWeight: 700,
                    background: '#e5e7eb',
                    flexShrink: 0,
                  }}
                >
                  {initials(org.name)}
                </div>
              )}
              <ul className="session-list" style={{ flex: 1 }}>
                <li>
                  <span className="label">Tipo</span>
                  <span className="value">
                    {ORGANIZATION_TYPE_LABELS[org.type] ?? org.type}
                  </span>
                </li>
                {org.address ? (
                  <li>
                    <span className="label">Endereço</span>
                    <span className="value">{org.address}</span>
                  </li>
                ) : null}
                <li>
                  <span className="label">Plano</span>
                  <span className="value">{PLAN_LABELS[org.plan] ?? org.plan}</span>
                </li>
                <li>
                  <span className="label">Unidades</span>
                  <span className="value">{org.unitCount}</span>
                </li>
                <li>
                  <span className="label">Moradores</span>
                  <span className="value">{org.residentCount}</span>
                </li>
                <li>
                  <span className="label">Módulos</span>
                  <span className="value">
                    {org.deviceCount} ({org.onlineDeviceCount} online)
                  </span>
                </li>
              </ul>
            </div>
            <h2>Editar dados do imóvel</h2>
            <p>
              Nome, endereço e foto da entrada — é o que o morador vê
              no app e o visitante vê ao ler o QR. Tipo, plano e
              unidades continuam a ser tratados pelo dono do MoraVoz.
            </p>
            {orgError ? (
              <div className="alert alert-error" role="alert">
                {orgError}
              </div>
            ) : null}
            {orgNotice ? (
              <div className="alert alert-info" role="status">
                {orgNotice}
              </div>
            ) : null}
            <form className="tenant-edit-form" onSubmit={onSaveOrganization}>
              <div className="field">
                <label htmlFor="edit-nome">Nome do imóvel</label>
                <input
                  id="edit-nome"
                  type="text"
                  value={editName}
                  onChange={(event) => setEditName(event.target.value)}
                  required
                  minLength={2}
                  maxLength={160}
                  disabled={savingOrg}
                />
              </div>
              <AddressPicker
                parts={editAddressParts}
                onPartsChange={setEditAddressParts}
                disabled={savingOrg}
                idPrefix="edit"
                showMapsHint={false}
              />
              <ImageUploadField
                id="edit-foto"
                label="Foto da entrada"
                hint="aparece no app do morador"
                value={editPhotoUrl}
                onChange={setEditPhotoUrl}
                disabled={savingOrg}
              />
              <button
                type="submit"
                className="btn btn-primary"
                disabled={savingOrg}
              >
                {savingOrg ? 'Salvando…' : 'Salvar dados do imóvel'}
              </button>
            </form>

            <h2>Moradores · {members.length}</h2>
            <p>
              Quem vive no imóvel e quem já foi convidado. Remover um
              morador corta o acesso imediatamente e mantém o
              histórico; administrador, síndico, porteiro e técnico
              só o dono do MoraVoz remove.
            </p>
            {membersError ? (
              <div className="alert alert-error" role="alert">
                {membersError}
              </div>
            ) : null}
            {members.length > 0 ? (
              <ListSearchInput
                id="moradores-busca"
                label="Buscar moradores"
                placeholder="Nome, email ou unidade…"
                value={memberSearch}
                onChange={setMemberSearch}
              />
            ) : null}
            {members.length === 0 ? (
              <p>Ainda não há moradores neste imóvel.</p>
            ) : !members.some((member) =>
                matchesSearch(
                  memberSearch,
                  member.fullName,
                  member.email,
                  member.unitCode,
                ),
              ) ? (
              <ListSearchEmpty query={memberSearch} />
            ) : (
              <ul className="session-list">
                {members
                  .filter((member) =>
                    matchesSearch(
                      memberSearch,
                      member.fullName,
                      member.email,
                      member.unitCode,
                    ),
                  )
                  .map((member) => {
                  const removable =
                    (member.role === 'resident_owner' ||
                      member.role === 'resident' ||
                      member.role === 'dependent') &&
                    member.userId !== session?.userId;
                  return (
                    <li key={member.membershipId}>
                      <span className="label">
                        {member.fullName} · {roleLabel(member.role)}
                      </span>
                      <span className="value">
                        {member.email} · {memberStatusLabel(member.status)}
                        {member.unitCode ? ` · Unidade ${member.unitCode}` : ''}
                        {removable ? (
                          <>
                            {' '}
                            <button
                              type="button"
                              className="btn btn-secondary"
                              disabled={memberBusyId === member.membershipId}
                              onClick={() => void onRemoveMember(member)}
                            >
                              {memberBusyId === member.membershipId
                                ? 'Removendo…'
                                : 'Remover'}
                            </button>
                          </>
                        ) : null}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}

            {invitationsError ? (
              <div className="alert alert-error" role="alert">
                {invitationsError}
              </div>
            ) : null}
            {invitationActionError ? (
              <div className="alert alert-error" role="alert">
                {invitationActionError}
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
              <>
                <h3>Convites · {invitations.length}</h3>
                <ListSearchInput
                  id="convites-busca"
                  label="Buscar convites"
                  placeholder="Nome, email ou unidade…"
                  value={invitationSearch}
                  onChange={setInvitationSearch}
                />
                {!invitations.some((invitation) =>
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
                          ? units.find((item) => item.id === invitation.unitId)
                              ?.code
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
                          {unit ? ` · Unidade ${unit.code}` : ''}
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
              </>
            ) : null}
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
                        {unit.code}
                      </option>
                    ))}
                  </select>
                  {unitsError ? (
                    <p className="subtitle">{unitsError}</p>
                  ) : units.length === 0 ? (
                    <p className="subtitle">
                      Ainda não há unidades cadastradas neste imóvel — o
                      morador só pode ser convidado depois de cadastrar a
                      unidade.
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
            <p className="subtitle">
              Convidar outro administrador ou síndico continua sendo feito
              pelo dono do MoraVoz, no cadastro do imóvel.
            </p>

            <h2>Módulos · {devices.length}</h2>
            <p>
              Módulos do portão do imóvel. O técnico/instalador registra
              um módulo novo aqui, no local; ele já nasce ativo,
              funcionando imediatamente. Depois do cadastro dá para
              editar nome, canal, acionamento e pulso, e testar o
              portão pelo botão “Testar portão”.
            </p>
            {devicesError ? (
              <div className="alert alert-error" role="alert">
                {devicesError}
              </div>
            ) : null}
            {deviceError ? (
              <div className="alert alert-error" role="alert">
                {deviceError}
              </div>
            ) : null}
            {deviceNotice ? (
              <div className="alert alert-info" role="status">
                {deviceNotice}
              </div>
            ) : null}
            {testFeedback ? (
              <div
                className={`alert ${testFeedback.ok ? 'alert-info' : 'alert-error'}`}
                role={testFeedback.ok ? 'status' : 'alert'}
              >
                {testFeedback.text}
              </div>
            ) : null}
            {devices.length === 0 ? (
              <p>Ainda não há módulos neste imóvel.</p>
            ) : (
              <ul className="session-list">
                {devices.map((device) => {
                  const testable =
                    device.status === 'active' ||
                    device.status === 'provisioning';
                  const busy = deviceBusyId === device.id;
                  return (
                    <li key={device.id}>
                      <span className="label">
                        {device.name} · {device.deviceCode}
                      </span>
                      <span className="value">
                        {device.provider === 'tuya' ? 'Tuya' : 'MQTT'} ·{' '}
                        {deviceStatusLabel(device.status)} ·{' '}
                        {device.online
                          ? 'Online'
                          : device.onlineState === 'unknown'
                            ? 'Sem sinal'
                            : 'Offline'}
                        {device.pulseDurationMs
                          ? ` · pulso ${device.pulseDurationMs} ms`
                          : ''}
                      </span>
                      <span className="value">
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() =>
                            setEditingDeviceId(
                              editingDeviceId === device.id
                                ? null
                                : device.id,
                            )
                          }
                          disabled={busy}
                          aria-expanded={editingDeviceId === device.id}
                        >
                          Editar
                        </button>{' '}
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => void onTestDevice(device)}
                          disabled={busy || !testable}
                          title={
                            testable
                              ? undefined
                              : 'Só módulos ativos ou em provisionamento podem ser testados.'
                          }
                        >
                          {busy ? 'Testando…' : 'Testar portão'}
                        </button>
                      </span>
                      {editingDeviceId === device.id ? (
                        <GateDeviceEditForm
                          device={device}
                          variant="panel"
                          busy={busy}
                          onCancel={() => setEditingDeviceId(null)}
                          onSave={(body) =>
                            void onSaveDeviceEdit(device, body)
                          }
                        />
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
            <p className="subtitle">
              "Sem sinal" quer dizer que não foi possível confirmar o
              estado do módulo agora — não é o mesmo que Offline.
            </p>
            <h3>Cadastrar módulo</h3>
            <form onSubmit={onCreateDevice}>
              <div className="field">
                <label htmlFor="dev-nome">Nome do módulo</label>
                <input
                  id="dev-nome"
                  type="text"
                  placeholder="Ex.: Portão principal"
                  required
                  minLength={2}
                  maxLength={120}
                  value={devName}
                  onChange={(event) => setDevName(event.target.value)}
                  disabled={savingDevice}
                />
              </div>
              <div className="field">
                <label htmlFor="dev-provedor">Tipo de módulo</label>
                <select
                  id="dev-provedor"
                  value={devProvider}
                  onChange={(event) =>
                    setDevProvider(event.target.value as 'mqtt' | 'tuya')
                  }
                  disabled={savingDevice}
                >
                  <option value="tuya">Tuya / Intelbras (ex.: EWS 222)</option>
                  <option value="mqtt">ESP32 Wi-Fi (MQTT)</option>
                </select>
              </div>
              {devProvider === 'tuya' ? (
                <>
                  <div className="field">
                    <label htmlFor="dev-tuya-id">Device ID da Tuya</label>
                    <input
                      id="dev-tuya-id"
                      type="text"
                      placeholder="Ex.: eb6274a1014034516ampxd"
                      required
                      value={devTuyaDeviceId}
                      onChange={(event) =>
                        setDevTuyaDeviceId(event.target.value)
                      }
                      disabled={savingDevice}
                    />
                    <p className="subtitle">
                      Está nas informações do dispositivo no aplicativo
                      Smart Life / Intelbras (Izy/Mibo): abra o módulo,
                      toque no lápis de edição e copie o "ID do
                      dispositivo" (Virtual ID). Não é a senha nem a
                      chave da conta — credenciais nunca vão neste
                      formulário.
                    </p>
                  </div>
                  <div className="field">
                    <label htmlFor="dev-tuya-canal">Canal ligado ao portão</label>
                    <select
                      id="dev-tuya-canal"
                      value={devTuyaChannel}
                      onChange={(event) =>
                        setDevTuyaChannel(event.target.value)
                      }
                      disabled={savingDevice}
                    >
                      <option value="switch_1">Canal 1 (switch_1)</option>
                      <option value="switch_2">Canal 2 (switch_2)</option>
                    </select>
                  </div>
                </>
              ) : (
                <div className="field">
                  <label htmlFor="dev-uid">Identificador do hardware</label>
                  <input
                    id="dev-uid"
                    type="text"
                    placeholder="Ex.: AA:BB:CC:DD:EE:01"
                    required
                    value={devHardwareUid}
                    onChange={(event) =>
                      setDevHardwareUid(event.target.value)
                    }
                    disabled={savingDevice}
                  />
                  <p className="subtitle">
                    É o identificador único configurado no módulo ESP32
                    (o mesmo que está gravado na configuração/firmware
                    dele). Cada módulo tem o seu — um identificador já
                    cadastrado é recusado.
                  </p>
                </div>
              )}
              <div className="field">
                <label htmlFor="dev-acionamento">Tipo de acionamento</label>
                <select
                  id="dev-acionamento"
                  value={devActivation}
                  onChange={(event) =>
                    setDevActivation(event.target.value as ActivationType)
                  }
                  disabled={savingDevice}
                >
                  {(
                    Object.entries(ACTIVATION_TYPE_LABELS) as [
                      ActivationType,
                      string,
                    ][]
                  ).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="dev-pulso">Duração do pulso (ms)</label>
                <input
                  id="dev-pulso"
                  type="number"
                  min="100"
                  max="15000"
                  step="100"
                  value={devPulse}
                  onChange={(event) => setDevPulse(event.target.value)}
                  disabled={savingDevice}
                />
              </div>
              <div className="field">
                <label htmlFor="dev-wifi">
                  Rede Wi-Fi <small>(só o nome da rede, opcional)</small>
                </label>
                <input
                  id="dev-wifi"
                  type="text"
                  placeholder="Ex.: Portaria-2G"
                  value={devWifi}
                  onChange={(event) => setDevWifi(event.target.value)}
                  disabled={savingDevice}
                />
              </div>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={savingDevice}
              >
                {savingDevice ? 'Cadastrando…' : 'Cadastrar módulo'}
              </button>
            </form>

            <h2>Pontos de chamada QR · {qrPoints.length}</h2>
            <p>
              Cada ponto de chamada (portaria ou unidade) abre o portão
              pelo seu módulo padrão. Sem módulo padrão, abre pelo módulo
              mais antigo do imóvel.
            </p>
            {qrPointsError ? (
              <div className="alert alert-error" role="alert">
                {qrPointsError}
              </div>
            ) : null}
            {qrPoints.length === 0 ? (
              <p>
                Ainda não há pontos de chamada neste imóvel — gere o QR
                abaixo para criar o primeiro.
              </p>
            ) : (
              qrPoints.map((point) => {
                const currentDefault = point.defaultGateDeviceId
                  ? devices.find((d) => d.id === point.defaultGateDeviceId)
                  : undefined;
                const showCurrentAsUnavailable =
                  currentDefault !== undefined &&
                  !selectableDevices.some((d) => d.id === currentDefault.id);
                return (
                  <div className="field" key={point.id}>
                    <label htmlFor={`point-${point.id}`}>
                      {point.label}
                      {point.unitCode ? ` · Unidade ${point.unitCode}` : ''}
                    </label>
                    <select
                      id={`point-${point.id}`}
                      value={point.defaultGateDeviceId ?? ''}
                      onChange={(event) =>
                        void onChangeDefaultDevice(point, event.target.value)
                      }
                      disabled={
                        pointBusyId === point.id || selectableDevices.length === 0
                      }
                    >
                      <option value="">Automático (módulo mais antigo)</option>
                      {showCurrentAsUnavailable && currentDefault ? (
                        <option value={currentDefault.id} disabled>
                          {currentDefault.name} (indisponível)
                        </option>
                      ) : null}
                      {selectableDevices.map((device) => (
                        <option key={device.id} value={device.id}>
                          {device.name}
                          {device.online
                            ? ''
                            : device.onlineState === 'unknown'
                              ? ' (sem sinal)'
                              : ' (offline)'}
                        </option>
                      ))}
                    </select>
                  </div>
                );
              })
            )}

            <QrSection
              title="Link e QR do imóvel"
              description={
                isSeasonal
                  ? 'O QR da casa de temporada dá acesso à senha da estadia — o hóspede lê o QR e digita a senha.'
                  : 'O QR fixo do imóvel: o visitante lê o QR na entrada e a chamada toca para o morador.'
              }
              link={qrLink}
              linkLabel="Link do QR (só nesta sessão)"
              emptyText="Ainda não há QR gerado para este imóvel. Gere o QR para imprimir e colocar na entrada."
              regenerateHint="Gerar um novo QR invalida o QR atual — o QR impresso na entrada deixa de funcionar."
              existsText={
                qrStatus?.exists
                  ? qrStatus.expiresAt
                    ? `QR atual válido até ${formatDateTime(qrStatus.expiresAt)}.`
                    : 'Já existe um QR gerado para este imóvel.'
                  : null
              }
              generating={generatingQr}
              generateButtonLabel={
                qrStatus?.exists || qrLink ? 'Gerar novo QR' : 'Gerar QR'
              }
              onGenerate={() => void onGenerateQr()}
              qrCaption={org.name}
              onCopy={(text, okMessage) => void copyText(text, okMessage)}
              savedQrImageDataUrl={qrStatus?.qrImageDataUrl ?? null}
              onQrImageGenerated={onQrImageGenerated}
            />

            {isSeasonal ? (
              <>
                <h2>Códigos de acesso · {codes.length}</h2>
                <p>
                  Senhas de 6 dígitos para abrir o portão sem chamada —
                  hóspedes e visitantes da estadia.
                </p>
                {codesError ? (
                  <div className="alert alert-error" role="alert">
                    {codesError}
                  </div>
                ) : null}
                {revealedCode ? (
                  <div className="alert alert-info" role="status">
                    <div>
                      <b>Senha de “{revealedCode.label}” — guarde-a agora</b>
                      <br />
                      Esta senha só aparece uma vez. Depois de sair desta
                      página já não é possível vê-la: se a perder, revogue o
                      código e crie outro.
                    </div>
                    <p style={{ fontSize: 28, letterSpacing: 4, margin: '8px 0' }}>
                      <code>{revealedCode.code}</code>
                    </p>
                    <div className="actions-row">
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => void copyText(revealedCode.code, 'Senha copiada.')}
                      >
                        Copiar senha
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => setRevealedCode(null)}
                      >
                        Esconder
                      </button>
                    </div>
                  </div>
                ) : null}
                {codes.length === 0 ? (
                  <p>Ainda não há códigos de acesso neste imóvel.</p>
                ) : (
                  <ul className="session-list">
                    {codes.map((code) => (
                      <li key={code.id}>
                        <span className="label">
                          {code.label} · {accessCodeStatusLabel(code.status)}
                        </span>
                        <span className="value">
                          {ACCESS_CODE_KIND_LABELS[code.kind]}
                          {code.unitCode ? ` · ${code.unitCode}` : ''}
                          {` · válido de ${formatDateTime(code.validFrom)} até ${formatDateTime(code.validUntil)}`}
                          {` · ${code.useCount} ${code.useCount === 1 ? 'uso' : 'usos'}`}
                          {code.lastUsedAt
                            ? ` · último uso ${formatDateTime(code.lastUsedAt)}`
                            : ' · nunca usado'}
                          {code.status === 'active' ? (
                            <>
                              {' · '}
                              <button
                                type="button"
                                className="btn btn-secondary"
                                onClick={() => void onRevokeCode(code)}
                                disabled={codeBusyId === code.id}
                              >
                                Revogar
                              </button>
                            </>
                          ) : null}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
                <form onSubmit={onCreateCode}>
                  <div className="field">
                    <label htmlFor="code-rotulo">Rótulo</label>
                    <input
                      id="code-rotulo"
                      type="text"
                      placeholder="Ex.: Estadia 12–19 dez · Família Silva"
                      value={codeLabel}
                      onChange={(event) => setCodeLabel(event.target.value)}
                      required
                      disabled={savingCode}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="code-tipo">Tipo</label>
                    <select
                      id="code-tipo"
                      value={codeKind}
                      onChange={(event) =>
                        setCodeKind(event.target.value as AccessCodeKind)
                      }
                      disabled={savingCode}
                    >
                      <option value="guest">Hóspede</option>
                      <option value="visitor">Visitante</option>
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="code-de">Válido de</label>
                    <input
                      id="code-de"
                      type="datetime-local"
                      value={codeValidFrom}
                      onChange={(event) => setCodeValidFrom(event.target.value)}
                      required
                      disabled={savingCode}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="code-ate">Válido até</label>
                    <input
                      id="code-ate"
                      type="datetime-local"
                      value={codeValidUntil}
                      onChange={(event) => setCodeValidUntil(event.target.value)}
                      required
                      disabled={savingCode}
                    />
                  </div>
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={savingCode || units.length !== 1}
                  >
                    {savingCode ? 'Criando…' : 'Criar código'}
                  </button>
                  {units.length !== 1 ? (
                    <p className="subtitle">
                      A casa de temporada precisa ter uma única unidade para
                      criar códigos.
                    </p>
                  ) : null}
                </form>
              </>
            ) : null}

            <h2>Chamadas recentes</h2>
            <p>
              As últimas chamadas dos visitantes às unidades, com quem
              atendeu. Quando a chamada é atendida, uma foto do
              visitante fica guardada no registro — toque na foto para
              ampliar.
            </p>
            <RecentCallsList calls={recentCalls} error={recentCallsError} />

            <h2>Atividade recente</h2>
            <p>
              As últimas ações de gestão neste imóvel — convites,
              remoções, QR, códigos e edições — com quem fez e
              quando. O registro é permanente.
            </p>
            {auditError ? (
              <div className="alert alert-error" role="alert">
                {auditError}
              </div>
            ) : auditEvents.length === 0 ? (
              <p className="subtitle">Ainda não há atividade registrada.</p>
            ) : (
              <ul className="session-list">
                {auditEvents.map((event) => (
                  <li key={event.id}>
                    <span className="label">
                      {AUDIT_ACTION_LABELS[event.action] ?? event.action}
                    </span>
                    <span className="value">
                      {event.entityName}
                      {event.details ? ` · ${event.details}` : ''}
                      {' · '}
                      {event.actorName} (
                      {auditActorRoleLabel(event.actorRole)}) ·{' '}
                      {formatDateTime(event.createdAt)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : null}
      </div>
    </div>
  );
}
