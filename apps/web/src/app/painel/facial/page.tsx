'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ApiError,
  createFacialEnrollment,
  createOwnerFacialEnrollment,
  facialEnrollmentStatusLabel,
  getOrganization,
  getSession,
  listFacialEnrollments,
  listOrganizationMembers,
  listOwnerFacialEnrollments,
  listTenantMembers,
  revokeFacialEnrollment,
  revokeOwnerFacialEnrollment,
  type FacialEnrollment,
  type SessionView,
  type TenantMember,
} from '@/lib/api';
import { clearSession, readToken } from '@/lib/auth';
import {
  FACIAL_CONSENT_VERSION,
  FACIAL_MODEL_VERSION,
  MIN_FACE_WIDTH_RATIO,
  MIN_SAMPLE_COSINE,
  averageTemplate,
  cosineSimilarity,
  loadFacialEngine,
  resetFacialEngine,
  type FacialEngine,
} from '@/lib/facial-embedding';
import { roleLabel, sessionPropertyLabel } from '@/lib/roles';
import {
  apiErrorMessage,
  formatDateTime,
} from '@/components/owner/owner-helpers';
import {
  ServerWakingNotice,
  useServerWaking,
} from '@/components/server-waking';

/**
 * Acesso facial — cadastro do rosto pelo site, no perfil do imóvel.
 *
 * O terminal da entrada só reconhece; quem cadastra é esta página:
 * a pessoa (ou a gestão, com a pessoa presente) captura 3 amostras
 * pela webcam, o template é gerado NO NAVEGADOR com o mesmo modelo do
 * terminal (`lib/facial-embedding.ts`) e só o vetor de números vai
 * para `POST /facial/enrollments`. Nenhuma foto é enviada ou guardada.
 *
 * Quem pode: a própria pessoa sempre; org_admin, síndico e morador
 * proprietário também cadastram/revogam as outras pessoas do imóvel e
 * veem a lista toda (os outros papéis só veem o próprio cadastro).
 * O backend impõe o mesmo limite. O proprietário chega aqui pelo
 * perfil de qualquer imóvel (`?imovel=<id>`) e gere os rostos dele.
 *
 * Consentimento: texto específico (LGPD, dado biométrico) + checkbox
 * marcado pela própria pessoa cadastrada, na frente da câmera. Trocar
 * a pessoa selecionada desmarca o checkbox e apaga as amostras.
 */

const MANAGE_ROLES: ReadonlySet<string> = new Set([
  'org_admin',
  'syndic',
  'resident_owner',
]);

const SAMPLE_STEPS = [
  {
    title: 'Olhe de frente para a câmera',
    hint: 'Rosto inteiro dentro da oval, sem óculos escuros nem boné, com boa luz.',
  },
  {
    title: 'Vire o rosto levemente para um lado',
    hint: 'Só um pouco — como quem olha para o lado da porta. Continue dentro da oval.',
  },
  {
    title: 'Vire o rosto levemente para o outro lado',
    hint: 'Última amostra. Depois é só confirmar o consentimento e enviar.',
  },
] as const;

interface PersonOption {
  readonly userId: string;
  readonly label: string;
  readonly isSelf: boolean;
}

function memberLabel(member: TenantMember): string {
  const unit =
    member.unitCode && member.unitCode.toUpperCase() !== 'UNICA'
      ? ` · Unidade ${member.unitCode}`
      : '';
  return `${member.fullName}${unit} (${roleLabel(member.role)})`;
}

export default function FacialPage() {
  const router = useRouter();
  const [session, setSession] = useState<SessionView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [enrollments, setEnrollments] = useState<
    readonly FacialEnrollment[] | null
  >(null);
  const [enrollmentsError, setEnrollmentsError] = useState<string | null>(
    null,
  );
  const [members, setMembers] = useState<readonly TenantMember[]>([]);
  const [membersError, setMembersError] = useState<string | null>(null);
  const [ownerOrgId, setOwnerOrgId] = useState<string | null>(null);
  const [ownerOrgName, setOwnerOrgName] = useState<string | null>(null);

  const [selectedUserId, setSelectedUserId] = useState<string>('');
  const [consentChecked, setConsentChecked] = useState(false);
  const [limitedValidity, setLimitedValidity] = useState(false);
  const [validFromLocal, setValidFromLocal] = useState('');
  const [validUntilLocal, setValidUntilLocal] = useState('');

  const [cameraOn, setCameraOn] = useState(false);
  const [cameraBusy, setCameraBusy] = useState(false);
  const [engine, setEngine] = useState<FacialEngine | null>(null);
  const [engineError, setEngineError] = useState<string | null>(null);
  const [samples, setSamples] = useState<readonly Float32Array[]>([]);
  const [captureBusy, setCaptureBusy] = useState(false);
  const [captureError, setCaptureError] = useState<string | null>(null);
  const [captureNotice, setCaptureNotice] = useState<string | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitNotice, setSubmitNotice] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  const waking = useServerWaking(loading);
  const canManage =
    session !== null &&
    (MANAGE_ROLES.has(session.role) || ownerOrgId !== null);
  const isOwnerSession = session?.role === 'global_admin';

  const stopCamera = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    setCameraOn(false);
  }, []);

  // Desliga a câmera ao sair da página — nunca fica ligada esquecida.
  useEffect(() => stopCamera, [stopCamera]);

  const loadEnrollments = useCallback(
    async (token: string, orgId?: string | null) => {
      try {
        setEnrollments(
          orgId
            ? await listOwnerFacialEnrollments(token, orgId)
            : await listFacialEnrollments(token),
        );
      setEnrollmentsError(null);
    } catch (err) {
        setEnrollmentsError(
          apiErrorMessage(
            err,
            'Não foi possível carregar os cadastros faciais. Tente novamente.',
          ),
        );
      }
    },
    [],
  );

  const load = useCallback(async () => {
    const token = readToken();
    if (!token) {
      router.replace('/login');
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const view = await getSession(token);
      setSession(view);
      setSelectedUserId(view.userId);
      const orgId = new URLSearchParams(window.location.search).get('imovel');
      if (view.role === 'global_admin' && orgId) {
        setOwnerOrgId(orgId);
        const [org, orgMembers] = await Promise.all([
          getOrganization(token, orgId),
          listOrganizationMembers(token, orgId),
        ]);
        setOwnerOrgName(org.name);
        const active = orgMembers.filter((m) => m.status === 'active');
        setMembers(active);
        if (active[0]) setSelectedUserId(active[0].userId);
        await loadEnrollments(token, orgId);
      } else if (view.role !== 'global_admin') {
        await loadEnrollments(token);
        if (MANAGE_ROLES.has(view.role)) {
          try {
            setMembers(await listTenantMembers(token));
            setMembersError(null);
          } catch (err) {
            // Sem a lista de moradores ainda dá para cadastrar a si
            // mesmo; o aviso deixa isso claro em vez de travar a tela.
            setMembers([]);
            setMembersError(
              apiErrorMessage(
                err,
                'Não foi possível carregar os moradores do imóvel — por agora só dá para cadastrar o seu próprio rosto.',
              ),
            );
          }
        }
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        clearSession();
        router.replace('/login');
        return;
      }
      setLoadError(
        'Não foi possível carregar os dados da sessão. O servidor pode estar acordando ou indisponível.',
      );
    } finally {
      setLoading(false);
    }
  }, [loadEnrollments, router]);

  useEffect(() => {
    void load();
  }, [load]);

  const people = useMemo<readonly PersonOption[]>(() => {
    if (!session) return [];
    if (isOwnerSession) {
      if (!ownerOrgId) return [];
      const seen = new Set<string>();
      const options: PersonOption[] = [];
      for (const member of members) {
        if (member.status !== 'active' || seen.has(member.userId)) continue;
        seen.add(member.userId);
        options.push({
          userId: member.userId,
          label: memberLabel(member),
          isSelf: member.userId === session.userId,
        });
      }
      return options;
    }
    const options: PersonOption[] = [
      {
        userId: session.userId,
        label: `${session.name?.trim() || 'Você'} (você)`,
        isSelf: true,
      },
    ];
    if (canManage) {
      const seen = new Set([session.userId]);
      for (const member of members) {
        if (member.status !== 'active' || seen.has(member.userId)) continue;
        seen.add(member.userId);
        options.push({
          userId: member.userId,
          label: memberLabel(member),
          isSelf: false,
        });
      }
    }
    return options;
  }, [canManage, isOwnerSession, members, ownerOrgId, session]);

  const selectedPerson =
    people.find((person) => person.userId === selectedUserId) ?? people[0];
  const selectedName = selectedPerson
    ? selectedPerson.label.replace(/ \(você\)$/, '')
    : 'a pessoa cadastrada';
  const activeEnrollmentForSelected = enrollments?.find(
    (enrollment) =>
      enrollment.userId === selectedPerson?.userId &&
      enrollment.status === 'active',
  );

  function resetCapture() {
    setSamples([]);
    setCaptureError(null);
    setCaptureNotice(null);
    setConsentChecked(false);
    setSubmitError(null);
  }

  function onSelectPerson(userId: string) {
    // Outra pessoa = outro consentimento e outras amostras. Nada do
    // cadastro anterior pode aproveitar-se por engano.
    setSelectedUserId(userId);
    resetCapture();
    setSubmitNotice(null);
  }

  async function startCamera() {
    setCaptureError(null);
    setEngineError(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setCaptureError(
        'Este navegador não dá acesso à câmera. Use um navegador atual, em conexão segura (https).',
      );
      return;
    }
    setCameraBusy(true);
    try {
      // Modelo e câmera em paralelo: o modelo demora a baixar/carregar
      // na primeira vez e a pessoa já se posiciona enquanto isso.
      const enginePromise = loadFacialEngine();
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: 'user',
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
        audio: false,
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => undefined);
      }
      setCameraOn(true);
      setEngine(await enginePromise);
    } catch (err) {
      stopCamera();
      const name = err instanceof DOMException ? err.name : '';
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        setCaptureError(
          'A câmera foi bloqueada. Permita o acesso à câmera nas configurações do navegador e tente de novo.',
        );
      } else if (name === 'NotFoundError' || name === 'OverconstrainedError') {
        setCaptureError('Nenhuma câmera encontrada neste aparelho.');
      } else {
        setEngineError(
          'Não foi possível preparar o cadastro facial neste navegador (o modelo de reconhecimento não carregou). Verifique a conexão e tente de novo.',
        );
      }
    } finally {
      setCameraBusy(false);
    }
  }

  /** Recarrega modelo+detector do zero (detector é obrigatório). */
  async function retryDetector() {
    setCaptureBusy(true);
    setCaptureError(null);
    try {
      resetFacialEngine();
      setEngine(await loadFacialEngine());
    } catch {
      setEngineError(
        'Não foi possível preparar o cadastro facial neste navegador (o modelo de reconhecimento não carregou). Verifique a conexão e tente de novo.',
      );
    } finally {
      setCaptureBusy(false);
    }
  }

  async function captureSample() {
    const video = videoRef.current;
    if (!video || !engine || samples.length >= SAMPLE_STEPS.length) return;
    setCaptureBusy(true);
    setCaptureError(null);
    setCaptureNotice(null);
    try {
      let box = null;
      const faces = engine.detectFaces(video);
      if (faces === null) {
        // Sem detector o recorte sai desalinhado e o terminal recusa
        // a pessoa cadastrada (aconteceu em 18/12/2026). Recusar a
        // amostra aqui, com caminho de retry, é o comportamento
        // honesto — nunca gravar template que não reconhece.
        setCaptureError(
          'O detector automático de rosto não carregou, e sem ele o cadastro não reconhece no terminal. Toque em “Tentar carregar o detector de novo” e capture com boa luz, rosto bem perto da câmera.',
        );
        return;
      }
      {
        if (faces.length === 0) {
          setCaptureError(
            'Nenhum rosto encontrado. Fique de frente para a câmera, com boa luz, e tente de novo.',
          );
          return;
        }
        if (faces.length > 1) {
          setCaptureError(
            'Há mais de um rosto na câmera. Só a pessoa cadastrada deve aparecer.',
          );
          return;
        }
        box = faces[0] ?? null;
        if (
          box &&
          video.videoWidth > 0 &&
          box.width / video.videoWidth < MIN_FACE_WIDTH_RATIO
        ) {
          setCaptureError(
            'Aproxime-se da câmera: o rosto precisa ocupar mais espaço na imagem.',
          );
          return;
        }
      }
      const embedding = await engine.embed(video, box);
      const first = samples[0];
      if (first && cosineSimilarity(first, embedding) < MIN_SAMPLE_COSINE) {
        setCaptureError(
          'Esta amostra ficou muito diferente da primeira — pode ser outra pessoa ou um recorte ruim. Reposicione o rosto e capture de novo.',
        );
        return;
      }
      const next = [...samples, embedding];
      setSamples(next);
      setCaptureNotice(
        next.length >= SAMPLE_STEPS.length
          ? 'Três amostras capturadas. Confira o consentimento e envie o cadastro.'
          : `Amostra ${next.length} de ${SAMPLE_STEPS.length} capturada.`,
      );
    } catch (err) {
      setCaptureError(
        err instanceof Error
          ? err.message
          : 'Não foi possível capturar a amostra. Tente de novo.',
      );
    } finally {
      setCaptureBusy(false);
    }
  }

  async function submitEnrollment() {
    const token = readToken();
    if (!token || !selectedPerson) return;
    setSubmitError(null);
    setSubmitNotice(null);

    let validFrom: string | undefined;
    let validUntil: string | undefined;
    if (limitedValidity) {
      if (!validFromLocal || !validUntilLocal) {
        setSubmitError(
          'Informe o início e o fim da validade, ou desmarque a validade limitada.',
        );
        return;
      }
      const from = new Date(validFromLocal);
      const until = new Date(validUntilLocal);
      if (
        Number.isNaN(from.getTime()) ||
        Number.isNaN(until.getTime()) ||
        until.getTime() <= from.getTime()
      ) {
        setSubmitError('O fim da validade precisa ser depois do início.');
        return;
      }
      validFrom = from.toISOString();
      validUntil = until.toISOString();
    }

    setSubmitting(true);
    try {
      const body = {
        userId: selectedPerson.userId,
        template: averageTemplate(samples),
        modelVersion: FACIAL_MODEL_VERSION,
        consentAccepted: true as const,
        consentVersion: FACIAL_CONSENT_VERSION,
        validFrom,
        validUntil,
      };
      const created = ownerOrgId
        ? await createOwnerFacialEnrollment(token, ownerOrgId, body)
        : await createFacialEnrollment(token, body);
      setSubmitNotice(
        `Rosto de ${created.displayName} cadastrado. No terminal da entrada, sincronize antes de testar (Admin + PIN → Sincronizar) — sem sincronizar ele continua com o cadastro antigo e recusa.`,
      );
      resetCapture();
      stopCamera();
      await loadEnrollments(token, ownerOrgId);
    } catch (err) {
      setSubmitError(
        apiErrorMessage(
          err,
          'Não foi possível enviar o cadastro. As amostras continuam aqui — tente de novo.',
        ),
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function revoke(enrollment: FacialEnrollment) {
    const token = readToken();
    if (!token) return;
    if (
      !window.confirm(
        `Revogar o acesso facial de ${enrollment.displayName}? O template do rosto é apagado e o terminal deixa de reconhecê-lo.`,
      )
    ) {
      return;
    }
    setRevokingId(enrollment.id);
    try {
      if (ownerOrgId) {
        await revokeOwnerFacialEnrollment(token, ownerOrgId, enrollment.id);
      } else {
        await revokeFacialEnrollment(token, enrollment.id);
      }
      setSubmitNotice(
        `Acesso facial de ${enrollment.displayName} revogado e template apagado.`,
      );
      await loadEnrollments(token, ownerOrgId);
    } catch (err) {
      setEnrollmentsError(
        apiErrorMessage(err, 'Não foi possível revogar agora. Tente novamente.'),
      );
    } finally {
      setRevokingId(null);
    }
  }

  const propertyLabel = session ? sessionPropertyLabel(session) : null;
  const currentStep = SAMPLE_STEPS[Math.min(samples.length, SAMPLE_STEPS.length - 1)];
  const readyToSubmit =
    samples.length >= SAMPLE_STEPS.length && consentChecked && !submitting;

  return (
    <div className="container">
      <div className="card">
        <p className="subtitle">
          {ownerOrgId ? (
            <Link href={`/painel/proprietario/${ownerOrgId}`}>
              ← Voltar ao imóvel
            </Link>
          ) : (
            <Link href="/painel">← Voltar ao painel</Link>
          )}
          {canManage ? (
            <>
              {' · '}
              <Link href="/painel/gestao">Gestão do imóvel</Link>
            </>
          ) : null}
        </p>
        <h1>Acesso facial</h1>
        <p className="subtitle">
          Cadastre o rosto para abrir o portão no terminal da entrada,
          sem chave nem senha. O cadastro é feito aqui pelo site; o
          terminal só reconhece.
        </p>

        {loading ? <p>Carregando…</p> : null}
        {loading && waking ? <ServerWakingNotice /> : null}

        {loadError ? (
          <>
            <div className="alert alert-error" role="alert">
              {loadError}
            </div>
            <div className="actions-row">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void load()}
                disabled={loading}
              >
                Tentar novamente
              </button>
            </div>
          </>
        ) : null}

        {session && isOwnerSession && !ownerOrgId ? (
          <div className="alert alert-info" role="status">
            O cadastro facial é por imóvel: abra o condomínio, a
            residência ou a casa de temporada no painel do proprietário
            e toque em “Cadastrar rosto” na seção Acesso facial.
          </div>
        ) : null}

        {session && (!isOwnerSession || ownerOrgId) ? (
          <>
            <ul className="session-list">
              <li>
                <span className="label">Imóvel</span>
                <span className="value">{propertyLabel ?? 'Imóvel'}</span>
              </li>
              <li>
                <span className="label">Seu papel</span>
                <span className="value">{roleLabel(session.role)}</span>
              </li>
            </ul>

            <h2>Cadastrar rosto</h2>
            <p className="subtitle">
              Nenhuma foto é enviada ou guardada: o vetor do rosto
              (template) é gerado neste navegador e só ele vai para o
              servidor, cifrado. Revogar apaga o template.
            </p>

            {membersError ? (
              <div className="alert alert-error" role="alert">
                {membersError}
              </div>
            ) : null}

            <div className="field">
              <label htmlFor="facial-person">Pessoa</label>
              <select
                id="facial-person"
                className="facial-select"
                value={selectedPerson?.userId ?? ''}
                onChange={(event) => onSelectPerson(event.target.value)}
                disabled={submitting}
              >
                {people.map((person) => (
                  <option key={person.userId} value={person.userId}>
                    {person.label}
                  </option>
                ))}
              </select>
              {canManage ? (
                <p className="subtitle">
                  Para cadastrar outra pessoa, ela precisa estar presente:
                  é ela quem aparece na câmera e marca o consentimento.
                </p>
              ) : null}
              {activeEnrollmentForSelected ? (
                <p className="subtitle">
                  {selectedName} já tem um cadastro ativo — enviar de novo
                  substitui o anterior (o template antigo é apagado).
                </p>
              ) : null}
            </div>

            <div className="field">
              <label className="facial-checkbox">
                <input
                  type="checkbox"
                  checked={limitedValidity}
                  onChange={(event) =>
                    setLimitedValidity(event.target.checked)
                  }
                  disabled={submitting}
                />
                <span>
                  Validade limitada (casa de temporada: só durante a
                  estadia)
                </span>
              </label>
              {limitedValidity ? (
                <div className="facial-validity">
                  <div className="field">
                    <label htmlFor="facial-valid-from">Válido a partir de</label>
                    <input
                      id="facial-valid-from"
                      type="datetime-local"
                      value={validFromLocal}
                      onChange={(event) =>
                        setValidFromLocal(event.target.value)
                      }
                      disabled={submitting}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="facial-valid-until">Válido até</label>
                    <input
                      id="facial-valid-until"
                      type="datetime-local"
                      value={validUntilLocal}
                      onChange={(event) =>
                        setValidUntilLocal(event.target.value)
                      }
                      disabled={submitting}
                    />
                  </div>
                </div>
              ) : null}
            </div>

            <div className="facial-consent">
              <h3>Consentimento para uso do rosto (LGPD)</h3>
              <p>
                O rosto é um dado biométrico. Ao marcar a caixa abaixo,{' '}
                <strong>{selectedName}</strong> autoriza o MoraVoz a
                guardar o template do seu rosto (um vetor de números
                gerado neste navegador — nenhuma foto é enviada ou
                guardada) com a única finalidade de reconhecer{' '}
                {selectedPerson?.isSelf ? 'você' : 'essa pessoa'} no
                terminal da entrada deste imóvel e abrir o portão. O
                template fica cifrado no servidor, vale só para este
                imóvel{limitedValidity ? ' e só dentro da validade acima' : ''},
                e pode ser revogado a qualquer momento nesta página —
                revogar apaga o template. Sem este consentimento, não há
                cadastro. Cadastro de menores de idade não é feito por
                esta página.
              </p>
              <label className="facial-checkbox">
                <input
                  type="checkbox"
                  checked={consentChecked}
                  onChange={(event) =>
                    setConsentChecked(event.target.checked)
                  }
                  disabled={submitting}
                />
                <span>
                  Eu, {selectedName}, li e autorizo o cadastro do meu
                  rosto para abrir o portão deste imóvel.
                </span>
              </label>
            </div>

            {engineError ? (
              <div className="alert alert-error" role="alert">
                {engineError}
              </div>
            ) : null}
            {captureError ? (
              <div className="alert alert-error" role="alert">
                {captureError}
              </div>
            ) : null}
            {captureNotice ? (
              <div className="alert alert-info" role="status">
                {captureNotice}
              </div>
            ) : null}
            {cameraOn && engine && engine.detector === null ? (
              <div className="alert alert-error" role="alert">
                O detector automático de rosto não carregou neste
                navegador, e sem ele o cadastro não reconhece no
                terminal. Verifique a conexão e tente carregar de novo
                antes de capturar.{' '}
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => void retryDetector()}
                  disabled={captureBusy}
                >
                  {captureBusy
                    ? 'Carregando detector…'
                    : 'Tentar carregar o detector de novo'}
                </button>
              </div>
            ) : null}

            <div className="facial-camera">
              {/* Vídeo espelhado só na exibição (como um espelho); o
                  recorte usa o quadro original da câmera. */}
              <video
                ref={videoRef}
                className="facial-video"
                playsInline
                muted
                autoPlay
              />
              <div className="facial-oval" aria-hidden="true" />
              {!cameraOn ? (
                <p className="facial-camera-placeholder">
                  A câmera só liga quando você tocar em “Ligar câmera” e
                  desliga ao enviar o cadastro ou sair da página.
                </p>
              ) : null}
            </div>

            <p className="subtitle" aria-live="polite">
              Amostras: {samples.length} de {SAMPLE_STEPS.length}
              {cameraOn && samples.length < SAMPLE_STEPS.length
                ? ` — ${currentStep?.title}. ${currentStep?.hint}`
                : ''}
            </p>

            <div className="actions-row">
              {!cameraOn ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void startCamera()}
                  disabled={cameraBusy || submitting}
                >
                  {cameraBusy ? 'Preparando câmera e modelo…' : 'Ligar câmera'}
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void captureSample()}
                    disabled={
                      captureBusy ||
                      !engine ||
                      samples.length >= SAMPLE_STEPS.length ||
                      submitting
                    }
                  >
                    {captureBusy
                      ? 'Capturando…'
                      : !engine
                        ? 'Carregando modelo…'
                        : samples.length >= SAMPLE_STEPS.length
                          ? 'Amostras completas'
                          : `Capturar amostra ${samples.length + 1} de ${SAMPLE_STEPS.length}`}
                  </button>
                  {samples.length > 0 ? (
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={resetCapture}
                      disabled={captureBusy || submitting}
                    >
                      Recomeçar amostras
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={stopCamera}
                    disabled={submitting}
                  >
                    Desligar câmera
                  </button>
                </>
              )}
            </div>

            {submitError ? (
              <div className="alert alert-error" role="alert">
                {submitError}
              </div>
            ) : null}
            {submitNotice ? (
              <div className="alert alert-info" role="status">
                {submitNotice}
              </div>
            ) : null}

            <div className="actions-row" style={{ marginTop: 16 }}>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void submitEnrollment()}
                disabled={!readyToSubmit}
              >
                {submitting ? 'Enviando cadastro…' : 'Enviar cadastro'}
              </button>
              {!consentChecked && samples.length >= SAMPLE_STEPS.length ? (
                <span className="subtitle">
                  Falta marcar o consentimento da própria pessoa.
                </span>
              ) : null}
            </div>

            <h2 style={{ marginTop: 32 }}>
              {canManage
                ? 'Rostos cadastrados neste imóvel'
                : 'Seu cadastro facial'}
              {enrollments ? ` · ${enrollments.length}` : ''}
            </h2>
            {enrollmentsError ? (
              <div className="alert alert-error" role="alert">
                {enrollmentsError}
              </div>
            ) : null}
            {enrollments === null && !enrollmentsError ? (
              <p>Carregando cadastros…</p>
            ) : null}
            {enrollments !== null && enrollments.length === 0 ? (
              <p className="subtitle">
                Nenhum rosto cadastrado ainda
                {canManage ? ' neste imóvel' : ''}.
              </p>
            ) : null}
            {enrollments !== null && enrollments.length > 0 ? (
              <ul className="session-list">
                {enrollments.map((enrollment) => (
                  <li key={enrollment.id}>
                    <span className="label">
                      {enrollment.displayName}
                      <br />
                      <span className="subtitle">{enrollment.email}</span>
                    </span>
                    <span className="value">
                      {facialEnrollmentStatusLabel(enrollment)}
                      {enrollment.validFrom || enrollment.validUntil ? (
                        <>
                          <br />
                          {enrollment.validFrom
                            ? `de ${formatDateTime(enrollment.validFrom)} `
                            : ''}
                          {enrollment.validUntil
                            ? `até ${formatDateTime(enrollment.validUntil)}`
                            : ''}
                        </>
                      ) : null}
                      <br />
                      <span className="subtitle">
                        Consentimento em{' '}
                        {formatDateTime(enrollment.consentedAt)}
                      </span>
                      {enrollment.status === 'active' ? (
                        <>
                          <br />
                          <button
                            type="button"
                            className="btn btn-secondary"
                            onClick={() => void revoke(enrollment)}
                            disabled={revokingId !== null}
                          >
                            {revokingId === enrollment.id
                              ? 'Revogando…'
                              : 'Revogar'}
                          </button>
                        </>
                      ) : null}
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  );
}
