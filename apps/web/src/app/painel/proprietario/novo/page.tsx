'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState, type FormEvent } from 'react';
import AddressPicker, {
  composeAddress,
  EMPTY_ADDRESS_PARTS,
  type AddressParts,
} from '@/components/owner/address-picker';
import ImageUploadField from '@/components/owner/image-upload-field';
import {
  ORGANIZATION_TYPE_LABELS,
  createOrganization,
  seasonalInvitationLink,
  type CreatedInvitation,
  type OrganizationType,
  type Plan,
  type SkippedRegistrationInvitation,
} from '@/lib/api';
import { readToken } from '@/lib/auth';
import { apiErrorMessage } from '@/components/owner/owner-helpers';

const TYPES: readonly OrganizationType[] = [
  'condominium',
  'residence',
  'seasonal_house',
];

/**
 * Cadastro de imóvel (condomínio, residência ou casa de temporada).
 * Grava mesmo na base (`POST /admin/organizations`) e abre o detalhe
 * do imóvel criado. O logótipo e a foto da entrada são
 * carregados do dispositivo (comprimidos no navegador).
 *
 * O tipo pode vir pré-selecionado na URL (`?tipo=residence`): os
 * botões "Cadastrar …" de cada página de tipo usam-no, e nesse caso
 * o seletor de tipo não aparece — o imóvel nasce já com esse tipo.
 * Sem `tipo` (ex.: o botão "+ Cadastrar imóvel" do topo), o seletor
 * aparece como antes. Um `tipo` inválido ignora-se e mostra-se o
 * seletor.
 *
 * O endereço é estruturado (rua, número, bairro, cidade, estado) e
 * pode ser escolhido no mapa (Google Maps): o seletor vive em
 * `components/owner/address-picker.tsx` e só carrega a API do Google
 * quando `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY` está configurada; sem a
 * chave, os campos são só texto, como antes. Não há latitude nem
 * longitude — o GPS não é pedido nem guardado; o endereço é composto
 * a partir das partes e gravado como uma só string.
 */
function NovoImovelForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const presetRaw = searchParams.get('tipo');
  const presetType: OrganizationType | null =
    presetRaw !== null &&
    (TYPES as readonly string[]).includes(presetRaw)
      ? (presetRaw as OrganizationType)
      : null;
  const typeLocked = presetType !== null;
  const [type, setType] = useState<OrganizationType>(
    presetType ?? 'condominium',
  );
  // Residência e casa de temporada são de unidade única por desenho
  // (a unidade cria-se sozinha no servidor): não se pergunta a
  // quantidade — nasce sempre 1.
  const isSingleUnit = type === 'residence' || type === 'seasonal_house';
  const [name, setName] = useState('');
  // Endereço estruturado (rua, número, bairro, cidade, estado). Sem
  // latitude/longitude: o GPS não é pedido nem guardado.
  const [addressParts, setAddressParts] = useState<AddressParts>({
    ...EMPTY_ADDRESS_PARTS,
    state: 'RN',
  });
  const [declaredUnitCount, setDeclaredUnitCount] = useState('');
  const [plan, setPlan] = useState<Plan>('professional');
  const [logoUrl, setLogoUrl] = useState('');
  const [entrancePhotoUrl, setEntrancePhotoUrl] = useState('');
  // Pessoas a convidar na criação (passo 2): administrador (um
  // email; gere só este imóvel) + moradores (lista de emails). Na
  // casa de temporada, a lista são os gestores da casa (org_admin,
  // sem chamadas). Tudo opcional: em branco, o dono gere o imóvel e
  // os moradores podem ser adicionados depois, na edição.
  const [adminEmail, setAdminEmail] = useState('');
  const [adminName, setAdminName] = useState('');
  const [residents, setResidents] = useState<
    { email: string; name: string; unitCode: string }[]
  >([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Imóvel criado: o link do QR da casa de temporada só existe em
  // claro nesta resposta, e os links dos convites sem email também
  // — mostram-se aqui antes de navegar, senão perdem-se.
  const [createdResult, setCreatedResult] = useState<{
    orgId: string;
    seasonalLink: string | null;
    invitations: readonly CreatedInvitation[];
    skipped: readonly SkippedRegistrationInvitation[];
  } | null>(null);
  const [copiedLink, setCopiedLink] = useState<string | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const token = readToken();
    if (!token) {
      router.replace('/login');
      return;
    }
    // No condomínio cada morador precisa da unidade.
    if (
      type === 'condominium' &&
      residents.some((r) => r.email.trim() !== '' && r.unitCode.trim() === '')
    ) {
      setError('Indique a unidade de cada morador.');
      return;
    }
    setError(null);
    setLoading(true);
    try {
      const created = await createOrganization(token, {
        name: name.trim(),
        type,
        plan,
        address: composeAddress(addressParts) || null,
        latitude: null,
        longitude: null,
        declaredUnitCount: isSingleUnit
          ? 1
          : declaredUnitCount.trim() === ''
            ? null
            : Number(declaredUnitCount),
        logoUrl: logoUrl.trim() || null,
        entrancePhotoUrl: entrancePhotoUrl.trim() || null,
        adminContact: adminEmail.trim()
          ? {
              email: adminEmail.trim(),
              fullName: adminName.trim() || undefined,
            }
          : null,
        residentContacts: residents
          .filter((r) => r.email.trim() !== '')
          .map((r) => ({
            email: r.email.trim(),
            fullName: r.name.trim() || undefined,
            unitCode:
              type === 'condominium' ? r.unitCode.trim() : undefined,
          })),
      });
      if (
        created.seasonalInvitation ||
        created.invitationsCreated.length > 0 ||
        created.invitationsSkipped.length > 0
      ) {
        setCreatedResult({
          orgId: created.id,
          seasonalLink: created.seasonalInvitation
            ? seasonalInvitationLink(created.seasonalInvitation)
            : null,
          invitations: created.invitationsCreated,
          skipped: created.invitationsSkipped,
        });
      } else {
        router.push(`/painel/proprietario/${created.id}`);
      }
    } catch (err: unknown) {
      setError(apiErrorMessage(err, 'Não foi possível cadastrar o imóvel.'));
    } finally {
      setLoading(false);
    }
  }

  async function onCopyLink(link: string) {
    try {
      await navigator.clipboard.writeText(link);
      setCopiedLink(link);
    } catch {
      setError(
        'Não foi possível copiar automaticamente — selecione o link e copie manualmente.',
      );
    }
  }

  if (createdResult) {
    return (
      <>
        <div className="owner-section-head">
          <div>
            <h2>Imóvel cadastrado</h2>
            <p>
              {createdResult.seasonalLink
                ? 'Guarde o link do QR agora — o token só aparece neste momento e não é possível recuperá-lo depois.'
                : 'Os convites foram criados.'}
            </p>
          </div>
        </div>
        {createdResult.seasonalLink ? (
          <div className="owner-panel">
            <div className="owner-link-label">
              Link do QR — imprima-o no QR instalado na entrada
            </div>
            <div className="owner-link-box">
              <code>{createdResult.seasonalLink}</code>
              <button
                type="button"
                className="owner-btn owner-btn-ghost"
                onClick={() => void onCopyLink(createdResult.seasonalLink!)}
              >
                {copiedLink === createdResult.seasonalLink
                  ? 'Copiado!'
                  : 'Copiar link'}
              </button>
            </div>
            <p className="owner-hint">
              O hóspede lê o QR, digita a senha da estadia e o portão abre.
              As senhas criam-se no detalhe do imóvel, em “Códigos de
              acesso”.
            </p>
          </div>
        ) : null}
        {createdResult.invitations.length > 0 ? (
          <div className="owner-panel" style={{ marginTop: 16 }}>
            <div className="owner-link-label">Convites criados</div>
            <ul style={{ margin: '8px 0', paddingLeft: 18 }}>
              {createdResult.invitations.map((invitation) => (
                <li key={invitation.id} style={{ marginBottom: 12 }}>
                  <strong>{invitation.fullName}</strong> ({invitation.email})
                  {' — '}
                  {invitation.role === 'org_admin'
                    ? 'Administrador'
                    : 'Morador'}
                  {invitation.emailSent ? (
                    <span> — convite enviado por email.</span>
                  ) : (
                    <>
                      <span>
                        {' — o email não foi enviado; partilhe o link agora (só aparece aqui):'}
                      </span>
                      <div className="owner-link-box" style={{ marginTop: 6 }}>
                        <code>{invitation.invitationUrl}</code>
                        <button
                          type="button"
                          className="owner-btn owner-btn-ghost"
                          onClick={() =>
                            void onCopyLink(invitation.invitationUrl)
                          }
                        >
                          {copiedLink === invitation.invitationUrl
                            ? 'Copiado!'
                            : 'Copiar link'}
                        </button>
                      </div>
                    </>
                  )}
                </li>
              ))}
            </ul>
            <p className="owner-hint">
              Cada convidado recebe o link de primeiro acesso (válido por 7
              dias): quem ainda não tem conta cria a senha; quem já tem
              conta só vincula este imóvel à conta que já usa. Depois entra
              no aplicativo como morador — ou na página web como
              administrador, no caso do administrador.
            </p>
          </div>
        ) : null}
        {createdResult.skipped.length > 0 ? (
          <div className="owner-panel" style={{ marginTop: 16 }}>
            <p className="owner-hint" style={{ margin: 0 }}>
              Não convidados novamente:{' '}
              {createdResult.skipped
                .map((s) => s.email)
                .join(', ')}
              {' — '}
              já tinham convite ou já eram membros deste imóvel.
            </p>
          </div>
        ) : null}
        <div
          className="owner-form-actions"
          style={{ justifyContent: 'flex-start', marginTop: 16 }}
        >
          <button
            type="button"
            className="owner-btn owner-btn-primary"
            onClick={() =>
              router.push(`/painel/proprietario/${createdResult.orgId}`)
            }
          >
            Abrir detalhe do imóvel
          </button>
        </div>
      </>
    );
  }

  return (
    <>
      <div className="owner-section-head">
        <div>
          <h2>
            {typeLocked
              ? `Cadastrar ${ORGANIZATION_TYPE_LABELS[type].toLowerCase()}`
              : 'Cadastrar imóvel'}
          </h2>
          <p>Os dados do imóvel, a localização e a fotografia da entrada.</p>
        </div>
      </div>

      {error ? (
        <div className="owner-alert owner-alert-error" role="alert">
          {error}
        </div>
      ) : null}

      <form className="owner-form-card" onSubmit={onSubmit}>
        <div className="owner-form-grid">
          <div className="owner-field full">
            <label htmlFor="novo-nome">Nome do imóvel</label>
            <input
              id="novo-nome"
              type="text"
              placeholder="Ex.: Residencial Vista Alegre"
              value={name}
              onChange={(event) => setName(event.target.value)}
              required
              disabled={loading}
            />
          </div>

          {typeLocked ? (
            <div className="owner-field full">
              <label>Tipo</label>
              <p style={{ margin: 0 }}>
                <strong>{ORGANIZATION_TYPE_LABELS[type]}</strong>
              </p>
            </div>
          ) : (
            <div className="owner-field full">
              <label>Tipo</label>
              <div className="owner-seg" role="group" aria-label="Tipo de imóvel">
                {TYPES.map((candidate) => (
                  <button
                    key={candidate}
                    type="button"
                    className={type === candidate ? 'active' : ''}
                    aria-pressed={type === candidate}
                    onClick={() => setType(candidate)}
                    disabled={loading}
                  >
                    {ORGANIZATION_TYPE_LABELS[candidate]}
                  </button>
                ))}
              </div>
            </div>
          )}

          <ImageUploadField
            id="novo-logo"
            label="Logótipo"
            hint="aparece na página do visitante"
            value={logoUrl}
            onChange={setLogoUrl}
            disabled={loading}
          />

          <AddressPicker
            parts={addressParts}
            onPartsChange={setAddressParts}
            disabled={loading}
            idPrefix="novo"
          />

          {isSingleUnit ? null : (
            <div className="owner-field">
              <label htmlFor="novo-unidades">Quantidade de unidades</label>
              <input
                id="novo-unidades"
                type="number"
                min="1"
                placeholder="Ex.: 48"
                value={declaredUnitCount}
                onChange={(event) => setDeclaredUnitCount(event.target.value)}
                disabled={loading}
              />
            </div>
          )}
          <div className="owner-field">
            <label htmlFor="novo-plano">Plano</label>
            <select
              id="novo-plano"
              value={plan}
              onChange={(event) => setPlan(event.target.value as Plan)}
              disabled={loading}
            >
              <option value="basic">Básico</option>
              <option value="professional">Profissional</option>
              <option value="business">Empresarial</option>
            </select>
          </div>

          <ImageUploadField
            id="novo-foto"
            label="Fotografia da entrada"
            value={entrancePhotoUrl}
            onChange={setEntrancePhotoUrl}
            disabled={loading}
          />
        </div>

        <div style={{ marginTop: 24 }}>
          <h3 style={{ margin: '0 0 4px' }}>Administrador e moradores</h3>
          <p className="owner-hint" style={{ margin: '0 0 12px' }}>
            Opcional — em branco, o dono gere o imóvel e os moradores podem
            ser adicionados depois, na edição. Cada email recebe um convite
            (válido por 7 dias): quem ainda não tem conta cria a senha; quem
            já tem conta só vincula este imóvel à conta que já usa.
          </p>
          <div className="owner-form-grid">
            <div className="owner-field">
              <label htmlFor="novo-admin-email">Administrador (email)</label>
              <input
                id="novo-admin-email"
                type="email"
                placeholder="Ex.: sindico@exemplo.com"
                value={adminEmail}
                onChange={(event) => setAdminEmail(event.target.value)}
                disabled={loading}
              />
              <p className="owner-hint">
                Gere só este imóvel, na página web.
              </p>
            </div>
            <div className="owner-field">
              <label htmlFor="novo-admin-nome">Nome do administrador</label>
              <input
                id="novo-admin-nome"
                type="text"
                placeholder="Opcional — usa-se o email se ficar vazio"
                value={adminName}
                onChange={(event) => setAdminName(event.target.value)}
                disabled={loading}
              />
            </div>
          </div>
          <div style={{ marginTop: 12 }}>
            <label style={{ display: 'block', fontWeight: 600, marginBottom: 6 }}>
              {type === 'seasonal_house'
                ? 'Gestores da casa'
                : 'Moradores'}
            </label>
            <p className="owner-hint" style={{ margin: '0 0 8px' }}>
              {type === 'seasonal_house'
                ? 'Quem gere a casa e as senhas dos hóspedes — não recebem chamadas.'
                : type === 'condominium'
                  ? 'Um por unidade — indique o código da unidade de cada morador. A unidade é criada automaticamente se ainda não existir.'
                  : 'Quem mora na residência — cada um recebe o convite para entrar no aplicativo.'}
            </p>
            {residents.map((resident, index) => (
              <div
                key={index}
                className="owner-form-grid"
                style={{ marginBottom: 8 }}
              >
                <div className="owner-field">
                  <label htmlFor={`novo-morador-email-${index}`}>Email</label>
                  <input
                    id={`novo-morador-email-${index}`}
                    type="email"
                    placeholder="Ex.: maria@exemplo.com"
                    value={resident.email}
                    onChange={(event) =>
                      setResidents((rows) =>
                        rows.map((row, i) =>
                          i === index
                            ? { ...row, email: event.target.value }
                            : row,
                        ),
                      )
                    }
                    disabled={loading}
                  />
                </div>
                <div className="owner-field">
                  <label htmlFor={`novo-morador-nome-${index}`}>Nome</label>
                  <input
                    id={`novo-morador-nome-${index}`}
                    type="text"
                    placeholder="Opcional"
                    value={resident.name}
                    onChange={(event) =>
                      setResidents((rows) =>
                        rows.map((row, i) =>
                          i === index
                            ? { ...row, name: event.target.value }
                            : row,
                        ),
                      )
                    }
                    disabled={loading}
                  />
                </div>
                {type === 'condominium' ? (
                  <div className="owner-field">
                    <label htmlFor={`novo-morador-unidade-${index}`}>
                      Unidade
                    </label>
                    <input
                      id={`novo-morador-unidade-${index}`}
                      type="text"
                      placeholder="Ex.: 101"
                      value={resident.unitCode}
                      onChange={(event) =>
                        setResidents((rows) =>
                          rows.map((row, i) =>
                            i === index
                              ? { ...row, unitCode: event.target.value }
                              : row,
                          ),
                        )
                      }
                      disabled={loading}
                    />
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
                      setResidents((rows) =>
                        rows.filter((_, i) => i !== index),
                      )
                    }
                    disabled={loading}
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
                setResidents((rows) => [
                  ...rows,
                  { email: '', name: '', unitCode: '' },
                ])
              }
              disabled={loading}
            >
              + Adicionar{' '}
              {type === 'seasonal_house' ? 'gestor' : 'morador'}
            </button>
            <p className="owner-hint" style={{ marginTop: 8 }}>
              Se um email já tiver conta MoraVoz noutro imóvel, o convite só
              vincula este imóvel à conta — a senha continua a mesma.
            </p>
          </div>
        </div>

        <div className="owner-form-actions">
          <button
            type="button"
            className="owner-btn owner-btn-ghost"
            onClick={() => router.back()}
            disabled={loading}
          >
            Cancelar
          </button>
          <button type="submit" className="owner-btn owner-btn-primary" disabled={loading}>
            {loading ? 'Cadastrando…' : 'Cadastrar imóvel'}
          </button>
        </div>
      </form>
    </>
  );
}

export default function NovoImovelPage() {
  return (
    <Suspense>
      <NovoImovelForm />
    </Suspense>
  );
}
