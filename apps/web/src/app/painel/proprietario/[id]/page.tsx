'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import QRCode from 'qrcode';
import {
  ACCESS_CODE_KIND_LABELS,
  ACTIVATION_TYPE_LABELS,
  ORGANIZATION_TYPE_LABELS,
  PLAN_LABELS,
  accessCodeStatusLabel,
  createAccessCode,
  createAdminInvitation,
  createGateDevice,
  createOrganizationUnit,
  deleteGateDevice,
  deleteOrganization,
  effectiveInvitationStatus,
  generateQrInvitation,
  generateSeasonalInvitation,
  getOrganization,
  getQrInvitation,
  invitationRoleRequiresUnit,
  invitationStatusLabel,
  listAccessCodes,
  listAdminInvitations,
  listGateDevices,
  listOrganizationMembers,
  listOrganizationRecentCalls,
  listOrganizationUnits,
  qrInvitationLink,
  removeOrganizationMember,
  revokeAccessCode,
  resendAdminInvitation,
  revokeAdminInvitation,
  saveQrInvitationImage,
  seasonalInvitationLink,
  testGateDevice,
  unitLabel,
  updateGateDevice,
  updateOrganization,
  type AccessCodeKind,
  type AccessCodeView,
  type ActivationType,
  type CreatedAccessCode,
  type CreatedInvitation,
  type GateDevice,
  type InvitationRole,
  type InvitationView,
  type Organization,
  type Plan,
  type QrInvitationStatus,
  type RecentCall,
  type TenantMember,
  type UnitView,
} from '@/lib/api';
import { readToken } from '@/lib/auth';
import { roleLabel } from '@/lib/roles';
import { apiErrorMessage, formatDateTime, initials } from '@/components/owner/owner-helpers';
import {
  ServerWakingNotice,
  useServerWaking,
} from '@/components/server-waking';
import AddressPicker, {
  composeAddress,
  parseAddress,
  EMPTY_ADDRESS_PARTS,
  type AddressParts,
} from '@/components/owner/address-picker';
import ImageUploadField from '@/components/owner/image-upload-field';
import GateDeviceEditForm, {
  gateTestConfirmText,
  gateTestFeedback,
  type GateDeviceEditBody,
} from '@/components/gate-device-edit';
import { RecentCallsList } from '@/components/recent-calls';
import {
  ListSearchEmpty,
  ListSearchInput,
  matchesSearch,
} from '@/components/list-search';
import { useAutoRefresh } from '@/components/use-auto-refresh';

/** Valor `YYYY-MM-DDTHH:mm` para um input datetime-local. */
function toDatetimeLocalValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Rótulo da unidade de um convite, quando conhecida (nulo sem unidade). */
function invitationUnitLabel(
  invitation: InvitationView,
  units: readonly UnitView[],
): string | null {
  if (!invitation.unitId) return null;
  const unit = units.find((item) => item.id === invitation.unitId);
  return unit ? unitLabel(unit) : null;
}

const TYPE_LIST_HREF: Record<Organization['type'], string> = {
  condominium: '/painel/proprietario/condominios',
  residence: '/painel/proprietario/residencias',
  seasonal_house: '/painel/proprietario/temporadas',
};

const TYPE_LIST_LABEL: Record<Organization['type'], string> = {
  condominium: 'Condomínios',
  residence: 'Residências',
  seasonal_house: 'Casas de temporada',
};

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
   * imagem que se mostra e envia. A casa de temporada não a usa.
   */
  readonly savedQrImageDataUrl: string | null;
  /**
   * Chamado uma vez por cada QR novo, quando a imagem fica pronta —
   * o dono da secção guarda-a no servidor.
   */
  readonly onQrImageGenerated?: (dataUrl: string) => void;
}

/**
 * Secção "Link e QR" de um imóvel — a mesma para condomínio,
 * residência e casa de temporada; só mudam os textos e a origem do
 * link. O QR é gerado no navegador a partir do link (o token só
 * existe em claro logo após a geração) e "Imprimir QR" imprime só
 * o cartão do QR (ver `@media print` em owner.css). "Enviar por
 * WhatsApp" partilha a imagem do QR (Web Share API, no telemóvel);
 * sem partilha com ficheiros, abre o WhatsApp com o link do QR no
 * texto (quando há link) ou descarrega a imagem para anexar à mão
 * (quando só há a imagem guardada). A imagem do QR fixo fica
 * guardada na geração, por isso o QR atual mostra-se e envia-se
 * mesmo depois de recarregar a página.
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
      <div className="owner-section-head" style={{ marginTop: 28 }}>
        <div>
          <h2>{title}</h2>
          <p>{description}</p>
        </div>
      </div>
      <div className="owner-panel">
        {link ? (
          <>
            <div className="owner-link-label">{linkLabel}</div>
            <div className="owner-link-box">
              <code>{link}</code>
              <button
                type="button"
                className="owner-btn owner-btn-ghost"
                onClick={() => onCopy(link, 'Link copiado.')}
              >
                Copiar link
              </button>
            </div>
          </>
        ) : null}
        {qrError ? (
          <div className="owner-alert owner-alert-error" role="alert">
            {qrError}
          </div>
        ) : qrImage ? (
          <div className="owner-qr-card owner-qr-print">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              className="owner-qr-img"
              src={qrImage}
              alt={`QR de acesso a ${qrCaption}`}
            />
            <div className="owner-qr-caption">
              <b>{qrCaption}</b>
              <span>Aponte a câmera do celular para o QR.</span>
            </div>
          </div>
        ) : link ? (
          <p className="owner-empty">Gerando a imagem do QR…</p>
        ) : (
          <>
            {existsText ? (
              <div className="owner-alert owner-alert-info" role="status">
                {existsText}
              </div>
            ) : null}
            <p className="owner-empty">{emptyText}</p>
          </>
        )}
        {link || qrImage ? (
          <p className="owner-hint">{regenerateHint}</p>
        ) : null}
        <div
          className="owner-form-actions"
          style={{ justifyContent: 'flex-start', marginTop: 16 }}
        >
          <button
            type="button"
            className="owner-btn owner-btn-primary"
            onClick={onGenerate}
            disabled={generating}
          >
            {generating ? 'Gerando…' : generateButtonLabel}
          </button>
          {qrImage ? (
            <>
              <button
                type="button"
                className="owner-btn owner-btn-ghost"
                onClick={() => window.print()}
              >
                Imprimir QR
              </button>
              <button
                type="button"
                className="owner-btn owner-btn-ghost"
                onClick={() => void shareQrWhatsApp()}
              >
                Enviar por WhatsApp
              </button>
            </>
          ) : null}
        </div>
        {shareNote ? <p className="owner-hint">{shareNote}</p> : null}
      </div>
    </>
  );
}

/**
 * Detalhe do imóvel: resumo, edição dos dados e módulos Wi-Fi do
 * portão (listar, registar, alterar o acionamento, desativar,
 * remover). Tudo grava na base; nada aqui é demonstração.
 */
export default function ImovelDetailPage() {
  const params = useParams();
  const router = useRouter();
  const id = typeof params.id === 'string' ? params.id : '';

  const [org, setOrg] = useState<Organization | null>(null);
  const [devices, setDevices] = useState<readonly GateDevice[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Formulário de edição do imóvel.
  const [editName, setEditName] = useState('');
  // Endereço estruturado (rua, número, bairro, cidade, estado). Sem
  // latitude/longitude no formulário: o GPS antigo, se existir, fica
  // guardado mas não se mostra nem se edita.
  const [editAddressParts, setEditAddressParts] =
    useState<AddressParts>(EMPTY_ADDRESS_PARTS);
  const [editUnits, setEditUnits] = useState('');
  const [editPlan, setEditPlan] = useState<Plan>('basic');
  const [editLogoUrl, setEditLogoUrl] = useState('');
  const [editPhotoUrl, setEditPhotoUrl] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);

  // Pessoas novas a convidar na edição (passo 2): só emails novos
  // disparam convite — um email já convidado ou já membro é ignorado
  // (o servidor devolve-o em `invitationsSkipped`). No condomínio,
  // cada morador novo indica a unidade (seletor das unidades do
  // imóvel); na residência / casa de temporada, a unidade é a única.
  const [editAdminEmail, setEditAdminEmail] = useState('');
  const [editAdminName, setEditAdminName] = useState('');
  // Começa com uma linha de morador visível: sem isto, quem abre a
  // edição só vê os campos do administrador e o rótulo "Moradores
  // novos", sem campo para preencher (reclamação de 2026-12-18).
  const [editResidents, setEditResidents] = useState<
    { email: string; name: string; unitId: string }[]
  >([{ email: '', name: '', unitId: '' }]);
  // Retorno junto ao formulário de edição / de convite: o aviso do
  // topo fica longe demais numa página longa no celular — salvar e
  // não ver nada acontecer parecia "não adicionou".
  const [editFeedback, setEditFeedback] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);
  const [inviteFeedback, setInviteFeedback] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);

  // Formulário de novo módulo.
  const [devName, setDevName] = useState('');
  const [devHardwareUid, setDevHardwareUid] = useState('');
  const [devCode, setDevCode] = useState('');
  const [devActivation, setDevActivation] = useState<ActivationType>('dry_contact_pulse');
  const [devPulse, setDevPulse] = useState('1000');
  const [devWifi, setDevWifi] = useState('');
  const [savingDevice, setSavingDevice] = useState(false);
  const [deviceBusyId, setDeviceBusyId] = useState<string | null>(null);
  // Editar/testar módulo já cadastrado (item 4).
  const [editingDeviceId, setEditingDeviceId] = useState<string | null>(null);
  const [testFeedback, setTestFeedback] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);

  // Códigos de acesso (casa de temporada e outros imóveis).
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

  // Link/QR da casa de temporada: o token só existe em claro na
  // criação do imóvel ou ao gerar um novo link, por isso o detalhe
  // nunca recupera o link antigo — guarda-se só em memória.
  const [seasonalLink, setSeasonalLink] = useState<string | null>(null);
  const [generatingLink, setGeneratingLink] = useState(false);

  // Unidades do imóvel (condomínio e residência): listar + criar.
  // A casa de temporada tem uma única unidade (UNICA) e não cria mais.
  const [unitCode, setUnitCode] = useState('');
  const [unitBlock, setUnitBlock] = useState('');
  const [savingUnit, setSavingUnit] = useState(false);

  // QR de chamada (condomínio e residência): o token só existe em
  // claro na geração, por isso o link fica só em memória — tal como
  // o link da casa de temporada. A imagem do QR fica guardada no
  // servidor na geração e volta em GET qr-invitation, por isso o QR
  // atual mostra-se e envia-se depois de recarregar; o link em texto
  // continua a só aparecer no momento da geração.
  const [qrLink, setQrLink] = useState<string | null>(null);
  const [generatingQr, setGeneratingQr] = useState(false);
  const [qrStatus, setQrStatus] = useState<QrInvitationStatus | null>(null);

  // Convites de moradores/síndicos (item 2). Os links dos convites só
  // existem em claro na criação — ficam em memória nesta sessão e
  // mostram-se uma vez quando o email não foi enviado.
  const [invitations, setInvitations] = useState<readonly InvitationView[]>([]);
  const [invitationsError, setInvitationsError] = useState<string | null>(null);
  // Membros do imóvel (vínculos): o dono remove qualquer papel —
  // é aqui que saem administrador/síndico/porteiro/técnico, que o
  // painel de gestão do imóvel não pode remover.
  const [members, setMembers] = useState<readonly TenantMember[]>([]);
  const [membersError, setMembersError] = useState<string | null>(null);
  const [memberBusyId, setMemberBusyId] = useState<string | null>(null);
  // Chamadas recentes do imóvel, com a foto do visitante quando
  // existe (capturada na chamada atendida).
  const [recentCalls, setRecentCalls] = useState<readonly RecentCall[]>([]);
  const [recentCallsError, setRecentCallsError] = useState<string | null>(
    null,
  );
  const [units, setUnits] = useState<readonly UnitView[]>([]);
  const [unitsError, setUnitsError] = useState<string | null>(null);
  const [invName, setInvName] = useState('');
  const [invEmail, setInvEmail] = useState('');
  const [invRole, setInvRole] = useState<InvitationRole>('resident');
  const [invUnitId, setInvUnitId] = useState('');
  const [savingInvitation, setSavingInvitation] = useState(false);
  const [invitationBusyId, setInvitationBusyId] = useState<string | null>(null);
  // Links de convite sem email enviado, para partilha manual — um ou
  // vários (a edição pode criar vários convites de uma vez).
  const [revealedInvitations, setRevealedInvitations] = useState<
    readonly CreatedInvitation[]
  >([]);
  const [resendBusyId, setResendBusyId] = useState<string | null>(null);
  // Feedback do reenvio junto à lista de convites (não no topo).
  const [invitationActionNotice, setInvitationActionNotice] = useState<
    string | null
  >(null);
  const [invitationActionError, setInvitationActionError] = useState<
    string | null
  >(null);
  // Busca client-side nas listas carregadas (Pacote 3).
  const [unitSearch, setUnitSearch] = useState('');
  const [memberSearch, setMemberSearch] = useState('');
  const [invitationSearch, setInvitationSearch] = useState('');

  // Residência e casa de temporada são de unidade única por desenho
  // (a unidade cria-se sozinha no servidor): o detalhe não mostra
  // gestão de unidades — nem o cartão, nem a secção, nem a
  // quantidade nos formulários.
  const isSingleUnit =
    org?.type === 'residence' || org?.type === 'seasonal_house';

  const load = useCallback(async () => {
    const token = readToken();
    if (!token || !id) return;
    setLoading(true);
    try {
      const [orgResult, devicesResult] = await Promise.all([
        getOrganization(token, id),
        listGateDevices(token, id),
      ]);
      setOrg(orgResult);
      setDevices(devicesResult);
      setEditName(orgResult.name);
      setEditAddressParts(parseAddress(orgResult.address ?? ''));
      setEditUnits(orgResult.declaredUnitCount !== null ? String(orgResult.declaredUnitCount) : '');
      setEditPlan(orgResult.plan);
      setEditLogoUrl(orgResult.logoUrl ?? '');
      setEditPhotoUrl(orgResult.entrancePhotoUrl ?? '');
      setError(null);
      // Os códigos carregam à parte: se o backend ainda não tiver a
      // rota, o resto do detalhe continua a funcionar.
      try {
        setCodes(await listAccessCodes(token, id));
        setCodesError(null);
      } catch (err: unknown) {
        setCodes([]);
        setCodesError(apiErrorMessage(err, 'Não foi possível carregar os códigos de acesso.'));
      }
      // Os convites carregam à parte, pelo mesmo motivo.
      try {
        setInvitations(await listAdminInvitations(token, id));
        setInvitationsError(null);
      } catch (err: unknown) {
        setInvitations([]);
        setInvitationsError(apiErrorMessage(err, 'Não foi possível carregar os convites.'));
      }
      // Os membros carregam à parte, pelo mesmo motivo.
      try {
        setMembers(await listOrganizationMembers(token, id));
        setMembersError(null);
      } catch (err: unknown) {
        setMembers([]);
        setMembersError(apiErrorMessage(err, 'Não foi possível carregar os membros.'));
      }
      // As chamadas recentes carregam à parte, pelo mesmo motivo.
      try {
        setRecentCalls(await listOrganizationRecentCalls(token, id));
        setRecentCallsError(null);
      } catch (err: unknown) {
        setRecentCalls([]);
        setRecentCallsError(
          apiErrorMessage(err, 'Não foi possível carregar as chamadas recentes.'),
        );
      }
      // As unidades carregam à parte, pelo mesmo motivo — alimentam o
      // seletor do formulário de convite (papéis de moradia exigem unidade).
      try {
        const loadedUnits = await listOrganizationUnits(token, id);
        setUnits(loadedUnits);
        setUnitsError(null);
        // Unidade única (residência / casa de temporada): o convite
        // usa-a sem o dono ter de a escolher.
        if (
          (orgResult.type === 'residence' ||
            orgResult.type === 'seasonal_house') &&
          loadedUnits.length === 1
        ) {
          const single = loadedUnits[0];
          if (single) setInvUnitId(single.id);
        }
      } catch (err: unknown) {
        setUnits([]);
        setUnitsError(apiErrorMessage(err, 'Não foi possível carregar as unidades.'));
      }
      // O estado do QR de chamada (existe / válido até) carrega à
      // parte, pelo mesmo motivo — a casa de temporada não usa este
      // QR (usa o convite da casa) e não o consulta. Sem a rota no
      // backend, o detalhe continua a funcionar e o QR gera-se na
      // mesma; só não se sabe se já existe um.
      if (orgResult.type !== 'seasonal_house') {
        try {
          setQrStatus(await getQrInvitation(token, id));
        } catch {
          setQrStatus(null);
        }
      } else {
        setQrStatus(null);
      }
    } catch (err: unknown) {
      setError(apiErrorMessage(err, 'Não foi possível carregar o imóvel.'));
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  // Auto-refresh silencioso (~30s, separador visível): só secções de
  // leitura — estado dos módulos e chamadas recentes. Não toca no
  // formulário de edição nem nas outras listas; em erro mantém os
  // dados atuais. (Não há visitas pendentes nesta página.)
  useAutoRefresh(async () => {
    const token = readToken();
    if (!token || !id || loading) return;
    try {
      setDevices(await listGateDevices(token, id));
    } catch {
      // Silencioso: o estado atual dos módulos fica como está.
    }
    try {
      setRecentCalls(await listOrganizationRecentCalls(token, id));
      setRecentCallsError(null);
    } catch {
      // Silencioso: as chamadas atuais ficam como estão.
    }
  });

  const waking = useServerWaking(loading);

  async function onSaveEdit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const token = readToken();
    if (!token || !org) return;
    // No condomínio cada morador novo precisa da unidade.
    if (
      org.type === 'condominium' &&
      editResidents.some((r) => r.email.trim() !== '' && r.unitId === '')
    ) {
      setError('Indique a unidade de cada morador novo.');
      setEditFeedback({
        ok: false,
        text: 'Indique a unidade de cada morador novo.',
      });
      return;
    }
    setError(null);
    setNotice(null);
    setEditFeedback(null);
    setSavingEdit(true);
    try {
      const updated = await updateOrganization(token, org.id, {
        name: editName.trim(),
        address: composeAddress(editAddressParts) || null,
        declaredUnitCount: isSingleUnit
          ? 1
          : editUnits.trim() === ''
            ? null
            : Number(editUnits),
        plan: editPlan,
        logoUrl: editLogoUrl.trim() || null,
        entrancePhotoUrl: editPhotoUrl.trim() || null,
        // Pessoas novas a convidar (passo 2): só emails novos disparam
        // convite — o servidor ignora os já convidados/membros.
        newAdminContact: editAdminEmail.trim()
          ? {
              email: editAdminEmail.trim(),
              fullName: editAdminName.trim() || undefined,
            }
          : null,
        newResidentContacts: editResidents
          .filter((r) => r.email.trim() !== '')
          .map((r) => ({
            email: r.email.trim(),
            fullName: r.name.trim() || undefined,
            // No condomínio, o código da unidade escolhida; na
            // residência / casa de temporada, a unidade é a única e o
            // servidor ignora o campo.
            unitCode: isSingleUnit
              ? undefined
              : units.find((u) => u.id === r.unitId)?.code,
          })),
      });
      setOrg(updated);
      const created = updated.invitationsCreated;
      const skipped = updated.invitationsSkipped;
      if (created.length > 0) {
        setInvitations((current) => [...created, ...current]);
        setEditAdminEmail('');
        setEditAdminName('');
        setEditResidents([{ email: '', name: '', unitId: '' }]);
        // As unidades podem ter sido criadas automaticamente (morador
        // novo de condomínio sem unidade registada) — recarregar.
        try {
          setUnits(await listOrganizationUnits(token, org.id));
        } catch {
          // O detalhe continua a funcionar sem a lista atualizada.
        }
        const manual = created.filter((i) => !i.emailSent);
        if (manual.length > 0) {
          setRevealedInvitations(manual);
        }
        const parts: string[] = [];
        if (created.length > 0) {
          parts.push(
            `${created.length} ${created.length === 1 ? 'convite criado' : 'convites criados'}`,
          );
        }
        if (skipped.length > 0) {
          parts.push(
            `${skipped.length} ${skipped.length === 1 ? 'email ignorado' : 'emails ignorados'} (já convidado ou já membro)`,
          );
        }
        if (manual.length > 0) {
          parts.push('compartilhe os links abaixo — o email não foi enviado');
        }
        const text = `Dados do imóvel atualizados. ${parts.join('; ')}.`;
        setNotice(text);
        setEditFeedback({ ok: true, text });
      } else if (skipped.length > 0) {
        const text =
          'Dados do imóvel atualizados. Os emails indicados já tinham convite ou já eram membros — nenhum convite novo.';
        setNotice(text);
        setEditFeedback({ ok: false, text });
      } else {
        setNotice('Dados do imóvel atualizados.');
        setEditFeedback({ ok: true, text: 'Dados do imóvel atualizados.' });
      }
      // Moradores/convites novos têm de aparecer já na lista de
      // membros e na contagem, sem recarregar a página.
      try {
        setMembers(await listOrganizationMembers(token, org.id));
        setMembersError(null);
      } catch {
        // A lista atual fica como está; o convite já foi criado.
      }
    } catch (err: unknown) {
      const text = apiErrorMessage(err, 'Não foi possível atualizar o imóvel.');
      setError(text);
      setEditFeedback({ ok: false, text });
    } finally {
      setSavingEdit(false);
    }
  }

  async function onAddDevice(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const token = readToken();
    if (!token || !org) return;
    setError(null);
    setNotice(null);
    setSavingDevice(true);
    try {
      const created = await createGateDevice(token, org.id, {
        name: devName.trim(),
        hardwareUid: devHardwareUid.trim(),
        deviceCode: devCode.trim() || null,
        activationType: devActivation,
        pulseDurationMs: Number(devPulse),
        wifiSsid: devWifi.trim() || null,
      });
      setDevices((current) => [created, ...current]);
      setDevName('');
      setDevHardwareUid('');
      setDevCode('');
      setDevWifi('');
      setNotice(`Módulo ${created.deviceCode} cadastrado.`);
      const refreshed = await getOrganization(token, org.id);
      setOrg(refreshed);
    } catch (err: unknown) {
      setError(apiErrorMessage(err, 'Não foi possível cadastrar o módulo.'));
    } finally {
      setSavingDevice(false);
    }
  }

  async function onToggleDevice(device: GateDevice) {
    const token = readToken();
    if (!token || !org) return;
    // Em provisionamento (ex.: registado pelo técnico no painel do
    // imóvel) o botão ativa; ativo desativa; desativado/manutenção
    // volta a ativar.
    const nextStatus = device.status === 'active' ? 'disabled' : 'active';
    setError(null);
    setDeviceBusyId(device.id);
    try {
      const updated = await updateGateDevice(token, org.id, device.id, {
        status: nextStatus,
      });
      setDevices((current) =>
        current.map((d) => (d.id === device.id ? updated : d)),
      );
      setNotice(
        nextStatus === 'disabled'
          ? `Módulo ${device.deviceCode} desativado.`
          : `Módulo ${device.deviceCode} ativado.`,
      );
    } catch (err: unknown) {
      setError(apiErrorMessage(err, 'Não foi possível alterar o módulo.'));
    } finally {
      setDeviceBusyId(null);
    }
  }

  async function onSaveDeviceEdit(
    device: GateDevice,
    body: GateDeviceEditBody,
  ) {
    const token = readToken();
    if (!token || !org) return;
    setError(null);
    setDeviceBusyId(device.id);
    try {
      const updated = await updateGateDevice(token, org.id, device.id, body);
      setDevices((current) =>
        current.map((d) => (d.id === device.id ? updated : d)),
      );
      setEditingDeviceId(null);
      setNotice(`Módulo “${updated.name}” atualizado.`);
    } catch (err: unknown) {
      setError(apiErrorMessage(err, 'Não foi possível editar o módulo.'));
    } finally {
      setDeviceBusyId(null);
    }
  }

  async function onTestDevice(device: GateDevice) {
    const token = readToken();
    if (!token || !org) return;
    if (!window.confirm(gateTestConfirmText(device.name, org.name))) {
      return;
    }
    setError(null);
    setTestFeedback(null);
    setDeviceBusyId(device.id);
    try {
      const result = await testGateDevice(token, org.id, device.id);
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

  async function onRemoveDevice(device: GateDevice) {
    const token = readToken();
    if (!token || !org) return;
    if (
      !window.confirm(
        `Remover o módulo "${device.name}" (${device.deviceCode})? O módulo fica revogado e deixa de aparecer na lista.`,
      )
    ) {
      return;
    }
    setError(null);
    setDeviceBusyId(device.id);
    try {
      await deleteGateDevice(token, org.id, device.id);
      setDevices((current) => current.filter((d) => d.id !== device.id));
      setNotice(`Módulo ${device.deviceCode} removido.`);
      const refreshed = await getOrganization(token, org.id);
      setOrg(refreshed);
    } catch (err: unknown) {
      setError(apiErrorMessage(err, 'Não foi possível remover o módulo.'));
    } finally {
      setDeviceBusyId(null);
    }
  }

  async function onArchive() {
    const token = readToken();
    if (!token || !org) return;
    if (
      !window.confirm(
        `Remover "${org.name}"? O imóvel fica arquivado (deixa de aparecer nas listas) e a remoção fica registrada no Relatório.`,
      )
    ) {
      return;
    }
    setError(null);
    try {
      await deleteOrganization(token, org.id);
      router.push(TYPE_LIST_HREF[org.type]);
    } catch (err: unknown) {
      setError(apiErrorMessage(err, 'Não foi possível remover o imóvel.'));
    }
  }

  async function copyText(text: string, okMessage: string) {
    setError(null);
    try {
      await navigator.clipboard.writeText(text);
      setNotice(okMessage);
    } catch {
      setError(
        'Não foi possível copiar automaticamente — selecione o texto e copie manualmente.',
      );
    }
  }

  async function onGenerateSeasonalLink() {
    const token = readToken();
    if (!token || !org) return;
    if (
      seasonalLink &&
      !window.confirm(
        'Gerar um novo link? O link atual deixa de funcionar e precisa imprimir um QR novo.',
      )
    ) {
      return;
    }
    setError(null);
    setNotice(null);
    setGeneratingLink(true);
    try {
      const invitation = await generateSeasonalInvitation(token, org.id);
      setSeasonalLink(seasonalInvitationLink(invitation));
      setNotice(
        'Novo link gerado. O link anterior deixou de funcionar — atualize o QR impresso na entrada.',
      );
    } catch (err: unknown) {
      setError(apiErrorMessage(err, 'Não foi possível gerar o link.'));
    } finally {
      setGeneratingLink(false);
    }
  }

  async function onCreateUnit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const token = readToken();
    if (!token || !org) return;
    const code = unitCode.trim();
    if (!code) {
      setError('Digite o código da unidade.');
      return;
    }
    setError(null);
    setNotice(null);
    setSavingUnit(true);
    try {
      const created = await createOrganizationUnit(token, org.id, {
        code,
        block_label: unitBlock.trim() || undefined,
      });
      setUnits((current) => [created, ...current]);
      setUnitCode('');
      setUnitBlock('');
      setNotice(`Unidade ${unitLabel(created)} cadastrada.`);
    } catch (err: unknown) {
      setError(
        apiErrorMessage(err, 'Não foi possível cadastrar a unidade.'),
      );
    } finally {
      setSavingUnit(false);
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
      // Sem unitId: o QR do condomínio vale para o imóvel todo (o
      // visitante escolhe a unidade na página) e o da residência
      // resolve para a sua unidade única.
      const invitation = await generateQrInvitation(token, org.id);
      setQrLink(qrInvitationLink(invitation));
      setNotice(
        'Novo QR gerado. O QR anterior deixou de funcionar — atualize o QR impresso na entrada.',
      );
      // A validade do QR novo vem do estado (o POST só devolve o token).
      try {
        setQrStatus(await getQrInvitation(token, org.id));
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
  const onQrImageGenerated = useCallback(
    async (dataUrl: string) => {
      const token = readToken();
      if (!token || !id) return;
      try {
        await saveQrInvitationImage(token, id, dataUrl);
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
    },
    [id],
  );

  async function onCreateCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const token = readToken();
    if (!token || !org) return;
    setError(null);
    setNotice(null);
    setSavingCode(true);
    try {
      const created = await createAccessCode(token, org.id, {
        unitId: null,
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
    if (!token || !org) return;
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
      await revokeAccessCode(token, org.id, code.id);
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

  async function onCreateInvitation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const token = readToken();
    if (!token || !org) return;
    setError(null);
    setNotice(null);
    setInviteFeedback(null);
    setRevealedInvitations([]);
    setSavingInvitation(true);
    try {
      const created = await createAdminInvitation(token, org.id, {
        email: invEmail.trim(),
        fullName: invName.trim(),
        role: invRole,
        // Papéis de moradia exigem unidade (o backend responde 400 sem
        // ela); os outros papéis não levam `unitId`. Na unidade única
        // (residência / casa de temporada) a unidade vai sozinha: com
        // uma unidade carregada usa-se essa; sem nenhuma, manda-se
        // `null` e o servidor cria a unidade única ao convidar.
        unitId: invitationRoleRequiresUnit(invRole) ? invUnitId || null : null,
      });
      setInvitations((current) => [created, ...current]);
      setInvName('');
      setInvEmail('');
      setInvUnitId('');
      try {
        setMembers(await listOrganizationMembers(token, org.id));
        setMembersError(null);
      } catch {
        // A lista atual fica como está; o convite já foi criado.
      }
      if (created.emailSent) {
        const text = `Convite enviado por email para ${created.email}.`;
        setNotice(text);
        setInviteFeedback({ ok: true, text });
      } else {
        // Sem serviço de email configurado, o link é a única via: mostra-se
        // uma vez, nesta sessão, para partilhar manualmente.
        setRevealedInvitations([created]);
        const text =
          'Convite criado. O email não foi enviado — compartilhe o link abaixo.';
        setNotice(text);
        setInviteFeedback({ ok: true, text });
      }
    } catch (err: unknown) {
      const text = apiErrorMessage(err, 'Não foi possível criar o convite.');
      setError(text);
      setInviteFeedback({ ok: false, text });
    } finally {
      setSavingInvitation(false);
    }
  }

  async function onRemoveMember(member: TenantMember) {
    const token = readToken();
    if (!token || !org) return;
    if (
      !window.confirm(
        `Remover ${member.fullName} (${roleLabel(member.role)}) deste imóvel? O acesso é cortado imediatamente. O histórico fica guardado, e convidar o mesmo email outra vez volta a dar acesso.`,
      )
    ) {
      return;
    }
    setError(null);
    setNotice(null);
    setMemberBusyId(member.membershipId);
    try {
      await removeOrganizationMember(token, org.id, member.membershipId);
      setMembers((current) =>
        current.filter((item) => item.membershipId !== member.membershipId),
      );
      setNotice(
        `${member.fullName} foi removido(a) do imóvel e já não tem acesso.`,
      );
      // Contagens do resumo podem mudar — reler o imóvel.
      try {
        setOrg(await getOrganization(token, org.id));
      } catch {
        // O resumo fica como estava; a remoção já aconteceu.
      }
    } catch (err: unknown) {
      setError(apiErrorMessage(err, 'Não foi possível remover o membro.'));
    } finally {
      setMemberBusyId(null);
    }
  }

  async function onResendInvitation(invitation: InvitationView) {
    const token = readToken();
    if (!token || !org) return;
    if (
      !window.confirm(
        `Reenviar o convite de "${invitation.fullName}" (${invitation.email})? É gerado um link novo e o link antigo deixa de funcionar.`,
      )
    ) {
      return;
    }
    setInvitationActionError(null);
    setInvitationActionNotice(null);
    setResendBusyId(invitation.id);
    try {
      const resent = await resendAdminInvitation(token, org.id, invitation.id);
      setInvitations((current) =>
        current.map((item) => (item.id === resent.id ? resent : item)),
      );
      if (resent.emailSent) {
        setInvitationActionNotice(
          `Convite reenviado por email para ${resent.email}. O link antigo deixou de funcionar.`,
        );
      } else {
        // Sem email enviado, o link novo mostra-se uma vez para
        // partilha manual — como na criação do convite.
        setRevealedInvitations([resent]);
        setInvitationActionNotice(
          'Convite reenviado. O email não foi enviado — compartilhe o link novo abaixo. O link antigo deixou de funcionar.',
        );
      }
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
    if (!token || !org) return;
    if (
      !window.confirm(
        `Revogar o convite de "${invitation.fullName}" (${invitation.email})? O link deixa de funcionar.`,
      )
    ) {
      return;
    }
    setError(null);
    setInvitationBusyId(invitation.id);
    try {
      await revokeAdminInvitation(token, org.id, invitation.id);
      setInvitations((current) =>
        current.map((item) =>
          item.id === invitation.id ? { ...item, status: 'revoked' } : item,
        ),
      );
      setNotice(`Convite de "${invitation.fullName}" revogado.`);
    } catch (err: unknown) {
      setError(apiErrorMessage(err, 'Não foi possível revogar o convite.'));
    } finally {
      setInvitationBusyId(null);
    }
  }

  if (loading) {
    return (
      <>
        <p>Carregando imóvel…</p>
        {waking ? <ServerWakingNotice variant="owner" /> : null}
      </>
    );
  }

  if (error && !org) {
    return (
      <>
        <div className="owner-alert owner-alert-error" role="alert">
          {error}
        </div>
        <div style={{ marginTop: 12 }}>
          <button
            type="button"
            className="owner-btn owner-btn-primary"
            onClick={() => void load()}
          >
            Tentar novamente
          </button>
        </div>
      </>
    );
  }

  if (!org) {
    return <p className="owner-empty">Imóvel não encontrado.</p>;
  }

  const onlineCount = devices.filter((d) => d.online).length;

  // Texto do QR já gerado (sem o token): só existe depois do
  // carregamento do estado — `null` quando não há QR ou o backend
  // ainda não devolve o estado.
  const qrExistsText =
    qrStatus?.exists
      ? qrStatus.expiresAt
        ? `Já existe um QR gerado para este imóvel, válido até ${formatDateTime(qrStatus.expiresAt)}.`
        : 'Já existe um QR gerado para este imóvel.'
      : null;

  return (
    <>
      <Link className="owner-back-btn" href={TYPE_LIST_HREF[org.type]}>
        ← Voltar a {TYPE_LIST_LABEL[org.type]}
      </Link>

      {error ? (
        <div className="owner-alert owner-alert-error" role="alert">
          {error}
        </div>
      ) : null}
      {notice ? (
        <div className="owner-alert owner-alert-info" role="status">
          {notice}
        </div>
      ) : null}

      <div className="owner-detail-hero">
        {org.entrancePhotoUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={org.entrancePhotoUrl} alt={`Entrada de ${org.name}`} />
        ) : null}
        <div className="shade" />
        <div className="hero-txt">
          <div>
            <h2>{org.name}</h2>
            {org.address ? <div className="addr">{org.address}</div> : null}
          </div>
          <span className="owner-pill on">{PLAN_LABELS[org.plan]}</span>
        </div>
      </div>

      <div className="owner-kv-grid">
        <div className="owner-kv">
          <span>Tipo</span>
          <b>{ORGANIZATION_TYPE_LABELS[org.type]}</b>
        </div>
        {isSingleUnit ? null : (
          <div className="owner-kv">
            <span>Unidades</span>
            <b>
              {org.declaredUnitCount !== null
                ? `${org.declaredUnitCount} declaradas`
                : '—'}
              {` · ${org.unitCount} cadastradas`}
            </b>
          </div>
        )}
        <div className="owner-kv">
          <span>Moradores</span>
          <b>{org.residentCount} cadastrados</b>
        </div>
        <div className="owner-kv">
          <span>Plano</span>
          <b>{PLAN_LABELS[org.plan]}</b>
        </div>
        <div className="owner-kv">
          <span>QR Code</span>
          <b>Fixo · instalado na entrada</b>
        </div>
        <div className="owner-kv">
          <span>Módulos WiFi</span>
          <b>
            {devices.length} · {onlineCount} online, {devices.length - onlineCount} offline
          </b>
        </div>
        <div className="owner-kv">
          <span>Estado</span>
          <b>{org.status === 'active' ? 'Ativo' : org.status}</b>
        </div>
      </div>

      <div className="owner-section-head" style={{ marginTop: 28 }}>
        <div>
          <h2>Acesso facial</h2>
          <p>
            Cadastre os rostos deste imóvel pelo site. O terminal da
            entrada só reconhece e abre o portão pelo módulo cadastrado.
          </p>
        </div>
        <Link
          className="owner-btn owner-btn-primary"
          href={`/painel/facial?imovel=${org.id}`}
        >
          Cadastrar rosto
        </Link>
      </div>

      {isSingleUnit ? null : (
        <>
      <div className="owner-section-head" style={{ marginTop: 28 }}>
        <div>
          <h2>Unidades · {units.length}</h2>
          <p>
            Cada unidade aparece na lista do visitante quando ele lê o QR.
          </p>
        </div>
      </div>
      {unitsError ? (
        <div className="owner-alert owner-alert-error" role="alert">
          {unitsError}
        </div>
      ) : null}
      {units.length > 0 ? (
        <ListSearchInput
          id="unidades-busca"
          label="Buscar unidades"
          placeholder="Código ou bloco da unidade…"
          value={unitSearch}
          onChange={setUnitSearch}
          variant="owner"
        />
      ) : null}
      <div className="owner-rows">
        {units.length === 0 ? (
          <p className="owner-empty">
            Ainda não há unidades cadastradas neste imóvel.
          </p>
        ) : !units.some((unit) =>
            matchesSearch(unitSearch, unit.code, unit.block, unitLabel(unit)),
          ) ? (
          <ListSearchEmpty query={unitSearch} variant="owner" />
        ) : (
          units
            .filter((unit) =>
              matchesSearch(unitSearch, unit.code, unit.block, unitLabel(unit)),
            )
            .map((unit) => (
            <div key={unit.id} className="owner-device-row">
              <div className="owner-device-ic" aria-hidden="true">
                UN
              </div>
              <div>
                <div className="owner-d-name">{unitLabel(unit)}</div>
                <div className="owner-d-meta">
                  {unit.block ? `Bloco ${unit.block}` : 'Sem bloco'}
                </div>
              </div>
            </div>
          ))
        )}
      </div>
      <>
          <div className="owner-section-head" style={{ marginTop: 20 }}>
            <div>
              <h2>Cadastrar unidade</h2>
              <p>
                O morador só pode ser convidado depois de a unidade
                existir.
              </p>
            </div>
          </div>
          <form className="owner-form-card" onSubmit={onCreateUnit}>
            <div className="owner-form-grid">
              <div className="owner-field">
                <label htmlFor="unit-codigo">Código da unidade</label>
                <input
                  id="unit-codigo"
                  type="text"
                  placeholder="Ex.: 101"
                  value={unitCode}
                  onChange={(event) => setUnitCode(event.target.value)}
                  required
                  disabled={savingUnit}
                />
              </div>
              <div className="owner-field">
                <label htmlFor="unit-bloco">Bloco <small>(opcional)</small></label>
                <input
                  id="unit-bloco"
                  type="text"
                  placeholder="Ex.: A"
                  value={unitBlock}
                  onChange={(event) => setUnitBlock(event.target.value)}
                  disabled={savingUnit}
                />
              </div>
            </div>
            <div className="owner-form-actions">
              <button
                type="submit"
                className="owner-btn owner-btn-primary"
                disabled={savingUnit}
              >
                {savingUnit ? 'Cadastrando…' : 'Cadastrar unidade'}
              </button>
            </div>
          </form>
        </>
        </>
      )}

      {org.type === 'seasonal_house' ? (
        <QrSection
          title="Link e QR da casa de temporada"
          description="O hóspede lê o QR na entrada, digita a senha da estadia e o portão abre — sem chamada para ninguém."
          link={seasonalLink}
          linkLabel="Link do QR — imprima e coloque na entrada"
          emptyText="O link do QR só aparece no momento da criação do imóvel ou ao gerar um novo link: por segurança, o token não fica guardado, então não é possível recuperar o link antigo aqui."
          regenerateHint="Gerar um novo link invalida este — o QR impresso deixa de funcionar até ser substituído."
          existsText={null}
          generating={generatingLink}
          generateButtonLabel={seasonalLink ? 'Gerar novo link' : 'Gerar link'}
          onGenerate={() => void onGenerateSeasonalLink()}
          qrCaption={org.name}
          onCopy={(text, message) => void copyText(text, message)}
          savedQrImageDataUrl={null}
        />
      ) : (
        <QrSection
          title={
            org.type === 'condominium'
              ? 'Link e QR do condomínio'
              : 'Link e QR da residência'
          }
          description={
            org.type === 'condominium'
              ? 'O visitante escaneia o QR na entrada, escolhe a unidade e a chamada toca para todos os moradores dela.'
              : 'O visitante escaneia o QR em frente à casa e chama o morador direto.'
          }
          link={qrLink}
          linkLabel="Link do QR — imprima e coloque na entrada"
          emptyText={
            qrStatus?.exists
              ? 'O link do QR só aparece no momento da geração: por segurança, o token não fica guardado. A imagem do QR fica guardada para enviar quando quiser — se este QR foi gerado antes dessa opção existir, gere um novo QR para salvar a imagem.'
              : 'Ainda não há QR neste imóvel. Gere o QR para obter o link e a imagem para imprimir e colocar na entrada.'
          }
          regenerateHint="Gerar um novo QR invalida este — o QR impresso deixa de funcionar até ser substituído."
          existsText={qrExistsText}
          generating={generatingQr}
          generateButtonLabel={
            qrLink || qrStatus?.exists ? 'Gerar novo QR' : 'Gerar QR'
          }
          onGenerate={() => void onGenerateQr()}
          qrCaption={org.name}
          onCopy={(text, message) => void copyText(text, message)}
          savedQrImageDataUrl={qrStatus?.qrImageDataUrl ?? null}
          onQrImageGenerated={onQrImageGenerated}
        />
      )}

      <div className="owner-section-head" style={{ marginTop: 28 }}>
        <div>
          <h2>Editar dados do imóvel</h2>
          <p>As alterações ficam registradas no Relatório.</p>
        </div>
      </div>
      <form className="owner-form-card" onSubmit={onSaveEdit}>
        <div className="owner-form-grid">
          <div className="owner-field full">
            <label htmlFor="edit-nome">Nome do imóvel</label>
            <input
              id="edit-nome"
              type="text"
              value={editName}
              onChange={(event) => setEditName(event.target.value)}
              required
              disabled={savingEdit}
            />
          </div>
          <AddressPicker
            parts={editAddressParts}
            onPartsChange={setEditAddressParts}
            disabled={savingEdit}
            idPrefix="edit"
          />
          {isSingleUnit ? null : (
            <div className="owner-field">
              <label htmlFor="edit-unidades">Quantidade de unidades</label>
              <input
                id="edit-unidades"
                type="number"
                min="1"
                value={editUnits}
                onChange={(event) => setEditUnits(event.target.value)}
                disabled={savingEdit}
              />
            </div>
          )}
          <div className="owner-field">
            <label htmlFor="edit-plano">Plano</label>
            <select
              id="edit-plano"
              value={editPlan}
              onChange={(event) => setEditPlan(event.target.value as Plan)}
              disabled={savingEdit}
            >
              <option value="basic">Básico</option>
              <option value="professional">Profissional</option>
              <option value="business">Empresarial</option>
            </select>
          </div>
          <ImageUploadField
            id="edit-logo"
            label="Logotipo"
            hint="aparece na página do visitante"
            value={editLogoUrl}
            onChange={setEditLogoUrl}
            disabled={savingEdit}
          />
          <ImageUploadField
            id="edit-foto"
            label="Foto da entrada"
            value={editPhotoUrl}
            onChange={setEditPhotoUrl}
            disabled={savingEdit}
          />
        </div>

        <div style={{ marginTop: 24 }}>
          <h3 style={{ margin: '0 0 4px' }}>Adicionar pessoas</h3>
          <p className="owner-hint" style={{ margin: '0 0 12px' }}>
            Só emails novos recebem convite — quem já foi convidado ou já é
            membro deste imóvel é ignorado, sem novo convite. Os convites
            já enviados aparecem na seção “Convidar morador / síndico”
            abaixo.
          </p>
          <div className="owner-form-grid">
            <div className="owner-field">
              <label htmlFor="edit-admin-email">
                Administrador novo (email)
              </label>
              <input
                id="edit-admin-email"
                type="email"
                placeholder="Ex.: sindico@exemplo.com"
                value={editAdminEmail}
                onChange={(event) => setEditAdminEmail(event.target.value)}
                disabled={savingEdit}
              />
              <p className="owner-hint">
                Gerencia só este imóvel, na página web.
              </p>
            </div>
            <div className="owner-field">
              <label htmlFor="edit-admin-nome">Nome do administrador</label>
              <input
                id="edit-admin-nome"
                type="text"
                placeholder="Opcional — usa-se o email se ficar vazio"
                value={editAdminName}
                onChange={(event) => setEditAdminName(event.target.value)}
                disabled={savingEdit}
              />
            </div>
          </div>
          <div style={{ marginTop: 12 }}>
            <label style={{ display: 'block', fontWeight: 600, marginBottom: 6 }}>
              {org?.type === 'seasonal_house'
                ? 'Gestores novos da casa'
                : 'Moradores novos'}
            </label>
            <p className="owner-hint" style={{ margin: '0 0 8px' }}>
              {org?.type === 'seasonal_house'
                ? 'Quem gerencia a casa e as senhas dos hóspedes — não recebem chamadas.'
                : org?.type === 'condominium'
                  ? 'Indique a unidade de cada morador novo.'
                  : 'Quem mora na residência — cada um recebe o convite para entrar no aplicativo.'}
            </p>
            {editResidents.map((resident, index) => (
              <div
                key={index}
                className="owner-form-grid"
                style={{ marginBottom: 8 }}
              >
                <div className="owner-field">
                  <label htmlFor={`edit-morador-email-${index}`}>Email</label>
                  <input
                    id={`edit-morador-email-${index}`}
                    type="email"
                    placeholder="Ex.: maria@exemplo.com"
                    value={resident.email}
                    onChange={(event) =>
                      setEditResidents((rows) =>
                        rows.map((row, i) =>
                          i === index
                            ? { ...row, email: event.target.value }
                            : row,
                        ),
                      )
                    }
                    disabled={savingEdit}
                  />
                </div>
                <div className="owner-field">
                  <label htmlFor={`edit-morador-nome-${index}`}>Nome</label>
                  <input
                    id={`edit-morador-nome-${index}`}
                    type="text"
                    placeholder="Opcional"
                    value={resident.name}
                    onChange={(event) =>
                      setEditResidents((rows) =>
                        rows.map((row, i) =>
                          i === index
                            ? { ...row, name: event.target.value }
                            : row,
                        ),
                      )
                    }
                    disabled={savingEdit}
                  />
                </div>
                {org?.type === 'condominium' ? (
                  <div className="owner-field">
                    <label htmlFor={`edit-morador-unidade-${index}`}>
                      Unidade
                    </label>
                    <select
                      id={`edit-morador-unidade-${index}`}
                      value={resident.unitId}
                      onChange={(event) =>
                        setEditResidents((rows) =>
                          rows.map((row, i) =>
                            i === index
                              ? { ...row, unitId: event.target.value }
                              : row,
                          ),
                        )
                      }
                      disabled={savingEdit}
                    >
                      <option value="">Escolha a unidade…</option>
                      {units.map((unit) => (
                        <option key={unit.id} value={unit.id}>
                          {unitLabel(unit)}
                        </option>
                      ))}
                    </select>
                  </div>
                ) : null}
                <div
                  className="owner-field"
                  style={{ display: 'flex', alignItems: 'flex-end' }}
                >
                  <button
                    type="button"
                    className="owner-btn owner-btn-ghost"
                    onClick={() =>
                      setEditResidents((rows) =>
                        rows.filter((_, i) => i !== index),
                      )
                    }
                    disabled={savingEdit}
                  >
                    Remover
                  </button>
                </div>
              </div>
            ))}
            <button
              type="button"
              className="owner-btn owner-btn-ghost"
              onClick={() =>
                setEditResidents((rows) => [
                  ...rows,
                  { email: '', name: '', unitId: '' },
                ])
              }
              disabled={savingEdit}
            >
              + Adicionar outro{' '}
              {org?.type === 'seasonal_house' ? 'gestor' : 'morador'}
            </button>
            <p className="owner-hint" style={{ marginTop: 8 }}>
              Se um email já tiver conta MoraVoz noutro imóvel, o convite só
              vincula este imóvel à conta — a senha continua a mesma.
            </p>
          </div>
        </div>

        {editFeedback ? (
          <div
            className={`owner-alert ${editFeedback.ok ? 'owner-alert-info' : 'owner-alert-error'}`}
            role={editFeedback.ok ? 'status' : 'alert'}
            style={{ marginTop: 16 }}
          >
            {editFeedback.text}
          </div>
        ) : null}
        <div className="owner-form-actions">
          <button
            type="button"
            className="owner-btn owner-btn-danger"
            onClick={() => void onArchive()}
            disabled={savingEdit}
          >
            Remover imóvel
          </button>
          <button
            type="submit"
            className="owner-btn owner-btn-primary"
            disabled={savingEdit}
          >
            {savingEdit ? 'Salvando…' : 'Salvar alterações'}
          </button>
        </div>
      </form>

      <div className="owner-section-head" style={{ marginTop: 28 }}>
        <div>
          <h2>Códigos de acesso · {codes.length}</h2>
          <p>
            Senhas de 6 dígitos para abrir o portão sem chamada — hóspedes
            e visitantes da estadia.
          </p>
        </div>
      </div>
      {codesError ? (
        <div className="owner-alert owner-alert-error" role="alert">
          {codesError}
        </div>
      ) : null}
      {revealedCode ? (
        <div className="owner-code-reveal" role="status">
          <div>
            <b>Senha de “{revealedCode.label}” — guarde-a agora</b>
            <p>
              Esta senha só aparece uma vez. Depois de sair desta página já
              não é possível vê-la: se a perder, revogue o código e crie
              outro.
            </p>
          </div>
          <div className="owner-code-digits">{revealedCode.code}</div>
          <div className="owner-code-reveal-actions">
            <button
              type="button"
              className="owner-btn owner-btn-ghost"
              onClick={() => void copyText(revealedCode.code, 'Senha copiada.')}
            >
              Copiar senha
            </button>
            <button
              type="button"
              className="owner-link-btn"
              onClick={() => setRevealedCode(null)}
            >
              Esconder
            </button>
          </div>
        </div>
      ) : null}
      <div className="owner-rows">
        {codes.length === 0 ? (
          <p className="owner-empty">
            Ainda não há códigos de acesso neste imóvel.
          </p>
        ) : (
          codes.map((code) => (
            <div key={code.id} className="owner-device-row">
              <div className="owner-device-ic" aria-hidden="true">
                PIN
              </div>
              <div>
                <div className="owner-d-name">{code.label}</div>
                <div className="owner-d-meta">
                  {ACCESS_CODE_KIND_LABELS[code.kind]}
                  {code.unitCode ? ` · ${code.unitCode}` : ''}
                  {` · válido de ${formatDateTime(code.validFrom)} até ${formatDateTime(code.validUntil)}`}
                  {` · ${code.useCount} ${code.useCount === 1 ? 'uso' : 'usos'}`}
                  {code.lastUsedAt
                    ? ` · último uso ${formatDateTime(code.lastUsedAt)}`
                    : ' · nunca usado'}
                </div>
              </div>
              <div className="owner-d-right">
                <span
                  className={`owner-pill ${
                    code.status === 'active'
                      ? 'on'
                      : code.status === 'revoked' || code.status === 'expired'
                        ? 'off'
                        : 'plain'
                  }`}
                >
                  {accessCodeStatusLabel(code.status)}
                </span>
                {code.status === 'active' ? (
                  <button
                    type="button"
                    className="owner-btn owner-btn-danger"
                    onClick={() => void onRevokeCode(code)}
                    disabled={codeBusyId === code.id}
                  >
                    Revogar
                  </button>
                ) : null}
              </div>
            </div>
          ))
        )}
      </div>

      <div className="owner-section-head" style={{ marginTop: 20 }}>
        <div>
          <h2>Criar código de acesso</h2>
          <p>
            A senha de 6 dígitos é gerada pelo servidor e mostrada uma
            única vez.
          </p>
        </div>
      </div>
      <form className="owner-form-card" onSubmit={onCreateCode}>
        <div className="owner-form-grid">
          <div className="owner-field full">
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
          <div className="owner-field">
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
          <div className="owner-field">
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
          <div className="owner-field">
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
          <div className="owner-field full">
            <p className="owner-hint">
              O código vale para o imóvel todo — a escolha de unidade
              ainda não existe no painel.
            </p>
          </div>
        </div>
        <div className="owner-form-actions">
          <button
            type="submit"
            className="owner-btn owner-btn-primary"
            disabled={savingCode}
          >
            {savingCode ? 'Criando…' : 'Criar código'}
          </button>
        </div>
      </form>

      <div className="owner-section-head" style={{ marginTop: 28 }}>
        <div>
          <h2>Membros · {members.length}</h2>
          <p>
            Quem tem acesso a este imóvel. Remover corta o acesso de
            imediato e mantém o histórico — convidar o mesmo email
            outra vez volta a dar acesso. O último administrador
            ativo não pode ser removido.
          </p>
        </div>
      </div>
      {membersError ? (
        <div className="owner-alert owner-alert-error" role="alert">
          {membersError}
        </div>
      ) : null}
      {members.length > 0 ? (
        <ListSearchInput
          id="membros-busca"
          label="Buscar membros"
          placeholder="Nome, email ou unidade…"
          value={memberSearch}
          onChange={setMemberSearch}
          variant="owner"
        />
      ) : null}
      <div className="owner-rows">
        {members.length === 0 ? (
          <p className="owner-empty">Ainda não há membros neste imóvel.</p>
        ) : !members.some((member) =>
            matchesSearch(
              memberSearch,
              member.fullName,
              member.email,
              member.unitCode,
            ),
          ) ? (
          <ListSearchEmpty query={memberSearch} variant="owner" />
        ) : (
          members
            .filter((member) =>
              matchesSearch(
                memberSearch,
                member.fullName,
                member.email,
                member.unitCode,
              ),
            )
            .map((member) => (
            <div key={member.membershipId} className="owner-device-row">
              <div className="owner-device-ic" aria-hidden="true">
                {initials(member.fullName)}
              </div>
              <div>
                <div className="owner-d-name">{member.fullName}</div>
                <div className="owner-d-meta">
                  {member.email}
                  {` · ${roleLabel(member.role)}`}
                  {member.unitCode ? ` · Unidade ${member.unitCode}` : ''}
                </div>
              </div>
              <div className="owner-d-right">
                <span
                  className={`owner-pill ${member.status === 'active' ? 'on' : 'plain'}`}
                >
                  {member.status === 'active'
                    ? 'Ativo'
                    : member.status === 'invited'
                      ? 'Convite pendente'
                      : member.status}
                </span>
                <button
                  type="button"
                  className="owner-btn owner-btn-danger"
                  onClick={() => void onRemoveMember(member)}
                  disabled={memberBusyId === member.membershipId}
                >
                  {memberBusyId === member.membershipId
                    ? 'Removendo…'
                    : 'Remover'}
                </button>
              </div>
            </div>
          ))
        )}
      </div>

      <div className="owner-section-head" style={{ marginTop: 28 }}>
        <div>
          <h2>Chamadas recentes</h2>
          <p>
            As últimas chamadas dos visitantes às unidades, com quem
            atendeu.
          </p>
        </div>
      </div>
      <RecentCallsList calls={recentCalls} error={recentCallsError} />

      <div className="owner-section-head" style={{ marginTop: 28 }}>
        <div>
          <h2>Convidar morador / síndico · {invitations.length}</h2>
          <p>
            O convidado recebe o link de primeiro acesso e define a
            própria senha — ninguém se cadastra sozinho.
          </p>
        </div>
      </div>
      {invitationsError ? (
        <div className="owner-alert owner-alert-error" role="alert">
          {invitationsError}
        </div>
      ) : null}
      {invitationActionError ? (
        <div className="owner-alert owner-alert-error" role="alert">
          {invitationActionError}
        </div>
      ) : null}
      {invitationActionNotice ? (
        <div className="owner-alert owner-alert-info" role="status">
          {invitationActionNotice}
        </div>
      ) : null}
      {revealedInvitations.length > 0 ? (
        <div className="owner-code-reveal" role="status">
          <div>
            <b>
              {revealedInvitations.length === 1
                ? `Link de convite de “${revealedInvitations[0]?.fullName}” — compartilhe-o agora`
                : 'Links de convite — compartilhe-os agora'}
            </b>
            <p>
              O email não foi enviado (serviço de email não configurado).
              Estes links só aparecem uma vez: depois de sair desta página
              já não é possível vê-los — se os perder, revogue os convites
              e crie outros.
            </p>
          </div>
          {revealedInvitations.map((invitation) => (
            <div key={invitation.id} style={{ marginTop: 14 }}>
              <div className="owner-link-label">
                {invitation.fullName} ({invitation.email})
              </div>
              <div className="owner-link-box">
                <code>{invitation.invitationUrl}</code>
                <button
                  type="button"
                  className="owner-btn owner-btn-ghost"
                  onClick={() =>
                    void copyText(invitation.invitationUrl, 'Link de convite copiado.')
                  }
                >
                  Copiar link
                </button>
              </div>
            </div>
          ))}
          <div className="owner-code-reveal-actions" style={{ marginTop: 12 }}>
            <button
              type="button"
              className="owner-link-btn"
              onClick={() => setRevealedInvitations([])}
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
          variant="owner"
        />
      ) : null}
      <div className="owner-rows">
        {invitations.length === 0 ? (
          <p className="owner-empty">
            Ainda não há convites neste imóvel.
          </p>
        ) : !invitations.some((invitation) =>
            matchesSearch(
              invitationSearch,
              invitation.fullName,
              invitation.email,
              invitationUnitLabel(invitation, units),
            ),
          ) ? (
          <ListSearchEmpty query={invitationSearch} variant="owner" />
        ) : (
          invitations
            .filter((invitation) =>
              matchesSearch(
                invitationSearch,
                invitation.fullName,
                invitation.email,
                invitationUnitLabel(invitation, units),
              ),
            )
            .map((invitation) => {
            const unitText = invitationUnitLabel(invitation, units);
            const status = effectiveInvitationStatus(invitation);
            return (
              <div key={invitation.id} className="owner-device-row">
                <div className="owner-device-ic" aria-hidden="true">
                  {initials(invitation.fullName)}
                </div>
                <div>
                  <div className="owner-d-name">{invitation.fullName}</div>
                  <div className="owner-d-meta">
                    {invitation.email}
                    {` · ${roleLabel(invitation.role)}`}
                    {unitText ? ` · Unidade ${unitText}` : ''}
                    {` · válido até ${formatDateTime(invitation.validUntil)}`}
                  </div>
                </div>
              <div className="owner-d-right">
                <span
                  className={`owner-pill ${
                    status === 'pending'
                      ? 'plain'
                      : status === 'accepted'
                        ? 'on'
                        : 'off'
                  }`}
                >
                  {invitationStatusLabel(status)}
                </span>
                {status === 'pending' || status === 'expired' ? (
                  <button
                    type="button"
                    className="owner-btn owner-btn-ghost"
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
                ) : null}
                {status === 'pending' ? (
                  <button
                    type="button"
                    className="owner-btn owner-btn-danger"
                    onClick={() => void onRevokeInvitation(invitation)}
                    disabled={
                      invitationBusyId === invitation.id ||
                      resendBusyId === invitation.id
                    }
                  >
                    Revogar
                  </button>
                ) : null}
                </div>
              </div>
            );
          })
        )}
      </div>

      <div className="owner-section-head" style={{ marginTop: 20 }}>
        <div>
          <h2>Criar convite</h2>
          <p>
            O convidado define a senha na página de primeiro acesso, se
            ainda não tiver conta; quem já tem conta só vincula o imóvel
            à conta que já usa. O convite expira se não for aceito a tempo.
          </p>
        </div>
      </div>
      <form className="owner-form-card" onSubmit={onCreateInvitation}>
        <div className="owner-form-grid">
          <div className="owner-field full">
            <label htmlFor="inv-nome">Nome completo</label>
            <input
              id="inv-nome"
              type="text"
              placeholder="Ex.: Maria Silva"
              value={invName}
              onChange={(event) => setInvName(event.target.value)}
              required
              disabled={savingInvitation}
            />
          </div>
          <div className="owner-field">
            <label htmlFor="inv-email">Email</label>
            <input
              id="inv-email"
              type="email"
              placeholder="Ex.: maria@email.com"
              value={invEmail}
              onChange={(event) => setInvEmail(event.target.value)}
              required
              disabled={savingInvitation}
            />
          </div>
          <div className="owner-field">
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
              <option value="syndic">Síndico</option>
              <option value="org_admin">Administrador da organização</option>
            </select>
          </div>
          {invitationRoleRequiresUnit(invRole) ? (
            isSingleUnit ? (
              <div className="owner-field">
                <div>
                  <b>Unidade</b>
                </div>
                <p className="owner-hint">
                  {units.length === 1
                    ? 'Unidade única — o convite usa-a automaticamente.'
                    : 'A unidade única será criada automaticamente ao convidar.'}
                </p>
                {unitsError ? (
                  <p className="owner-hint">{unitsError}</p>
                ) : null}
              </div>
            ) : (
              <div className="owner-field">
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
                  <p className="owner-hint">{unitsError}</p>
                ) : units.length === 0 ? (
                  <p className="owner-hint">
                    Ainda não há unidades cadastradas neste imóvel — o
                    morador só pode ser convidado depois de cadastrar a
                    unidade.
                  </p>
                ) : null}
              </div>
            )
          ) : (
            <div className="owner-field full">
              <p className="owner-hint">
                Este papel não pertence a uma unidade — o convite não
                precisa de unidade.
              </p>
            </div>
          )}
        </div>
        {inviteFeedback ? (
          <div
            className={`owner-alert ${inviteFeedback.ok ? 'owner-alert-info' : 'owner-alert-error'}`}
            role={inviteFeedback.ok ? 'status' : 'alert'}
            style={{ marginTop: 16 }}
          >
            {inviteFeedback.text}
          </div>
        ) : null}
        <div className="owner-form-actions">
          <button
            type="submit"
            className="owner-btn owner-btn-primary"
            disabled={savingInvitation}
          >
            {savingInvitation ? 'Convidando…' : 'Convidar'}
          </button>
        </div>
      </form>

      <div className="owner-section-head" style={{ marginTop: 28 }}>
        <div>
          <h2>Módulos do portão · {devices.length}</h2>
          <p>
            Módulos ligados a este imóvel. Sem hardware ligado, ficam
            offline. Depois do cadastro dá para editar nome, canal,
            acionamento e pulso, e testar o portão pelo botão “Testar
            portão”.
          </p>
        </div>
      </div>
      {testFeedback ? (
        <div
          className={`alert ${testFeedback.ok ? 'alert-info' : 'alert-error'}`}
          role={testFeedback.ok ? 'status' : 'alert'}
        >
          {testFeedback.text}
        </div>
      ) : null}
      <div className="owner-rows">
        {devices.length === 0 ? (
          <p className="owner-empty">
            Ainda não há módulos cadastrados neste imóvel.
          </p>
        ) : (
          devices.map((device) => (
            <div key={device.id}>
            <div className="owner-device-row">
              <div className="owner-device-ic" aria-hidden="true">
                ESP
              </div>
              <div>
                <div className="owner-d-name">{device.name}</div>
                <div className="owner-d-meta">
                  {device.provider === 'tuya' ? 'Tuya' : 'MQTT'} ·{' '}
                  {device.deviceCode} · {device.hardwareUid}
                  {device.wifiSsid ? ` · WiFi “${device.wifiSsid}”` : ''}
                  {device.lastSeenAt
                    ? ` · visto pela última vez ${new Date(device.lastSeenAt).toLocaleString('pt-BR')}`
                    : ' · nunca visto'}
                </div>
              </div>
              <div className="owner-d-right">
                <span className="owner-spec">
                  {ACTIVATION_TYPE_LABELS[device.activationType]} · {device.pulseDurationMs} ms
                </span>
                <span className={`owner-pill ${device.online ? 'on' : 'off'}`}>
                  {device.online
                    ? 'Online'
                    : device.onlineState === 'unknown'
                      ? 'Sem sinal'
                      : 'Offline'}
                </span>
                <button
                  type="button"
                  className="owner-btn owner-btn-ghost"
                  onClick={() =>
                    setEditingDeviceId(
                      editingDeviceId === device.id ? null : device.id,
                    )
                  }
                  disabled={deviceBusyId === device.id}
                  aria-expanded={editingDeviceId === device.id}
                >
                  Editar
                </button>
                <button
                  type="button"
                  className="owner-btn owner-btn-ghost"
                  onClick={() => void onTestDevice(device)}
                  disabled={
                    deviceBusyId === device.id ||
                    (device.status !== 'active' &&
                      device.status !== 'provisioning')
                  }
                  title={
                    device.status === 'active' ||
                    device.status === 'provisioning'
                      ? undefined
                      : 'Só módulos ativos ou em provisionamento podem ser testados.'
                  }
                >
                  {deviceBusyId === device.id ? 'Testando…' : 'Testar portão'}
                </button>
                <button
                  type="button"
                  className="owner-btn owner-btn-ghost"
                  onClick={() => void onToggleDevice(device)}
                  disabled={deviceBusyId === device.id}
                >
                  {device.status === 'active' ? 'Desativar' : 'Ativar'}
                </button>
                <button
                  type="button"
                  className="owner-btn owner-btn-danger"
                  onClick={() => void onRemoveDevice(device)}
                  disabled={deviceBusyId === device.id}
                >
                  Remover
                </button>
              </div>
            </div>
            {editingDeviceId === device.id ? (
              <div className="owner-form-card">
                <GateDeviceEditForm
                  device={{
                    ...device,
                    provider: device.provider ?? 'mqtt',
                  }}
                  variant="owner"
                  busy={deviceBusyId === device.id}
                  onCancel={() => setEditingDeviceId(null)}
                  onSave={(body) => void onSaveDeviceEdit(device, body)}
                />
              </div>
            ) : null}
            </div>
          ))
        )}
      </div>

      <div className="owner-section-head" style={{ marginTop: 20 }}>
        <div>
          <h2>Cadastrar módulo</h2>
          <p>O módulo é identificado no registro e fica ligado a este imóvel.</p>
        </div>
      </div>
      <form className="owner-form-card" onSubmit={onAddDevice}>
        <div className="owner-form-grid">
          <div className="owner-field full">
            <label htmlFor="dev-nome">Nome do módulo</label>
            <input
              id="dev-nome"
              type="text"
              placeholder="Ex.: Portão principal · ESP32"
              value={devName}
              onChange={(event) => setDevName(event.target.value)}
              required
              disabled={savingDevice}
            />
          </div>
          <div className="owner-field">
            <label htmlFor="dev-uid">Identificador do hardware</label>
            <input
              id="dev-uid"
              type="text"
              placeholder="Ex.: AA:BB:CC:DD:EE:01"
              value={devHardwareUid}
              onChange={(event) => setDevHardwareUid(event.target.value)}
              required
              disabled={savingDevice}
            />
          </div>
          <div className="owner-field">
            <label htmlFor="dev-codigo">
              Código do módulo <small>(vazio: gerado automaticamente)</small>
            </label>
            <input
              id="dev-codigo"
              type="text"
              placeholder="Ex.: MV-ESP32-0142"
              value={devCode}
              onChange={(event) => setDevCode(event.target.value)}
              disabled={savingDevice}
            />
          </div>
          <div className="owner-field">
            <label htmlFor="dev-acionamento">Tipo de acionamento</label>
            <select
              id="dev-acionamento"
              value={devActivation}
              onChange={(event) => setDevActivation(event.target.value as ActivationType)}
              disabled={savingDevice}
            >
              <option value="dry_contact_pulse">Pulso contato seco</option>
              <option value="active_pulse">Pulso ativo · eletroímã</option>
              <option value="ppa_motor">Motor PPA</option>
            </select>
          </div>
          <div className="owner-field">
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
          <div className="owner-field full">
            <label htmlFor="dev-wifi">Rede Wi-Fi <small>(nome da rede)</small></label>
            <input
              id="dev-wifi"
              type="text"
              placeholder="Ex.: VistaAlegre-Portaria"
              value={devWifi}
              onChange={(event) => setDevWifi(event.target.value)}
              disabled={savingDevice}
            />
          </div>
        </div>
        <div className="owner-form-actions">
          <button
            type="submit"
            className="owner-btn owner-btn-primary"
            disabled={savingDevice}
          >
            {savingDevice ? 'Cadastrando…' : 'Cadastrar módulo'}
          </button>
        </div>
      </form>
    </>
  );
}
