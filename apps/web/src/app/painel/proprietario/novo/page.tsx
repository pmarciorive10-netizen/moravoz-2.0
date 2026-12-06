'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState, type FormEvent } from 'react';
import AddressPicker from '@/components/owner/address-picker';
import {
  ORGANIZATION_TYPE_LABELS,
  createOrganization,
  seasonalInvitationLink,
  type OrganizationType,
  type Plan,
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
 * do imóvel criado. O logótipo e a foto da entrada são URLs — o
 * envio de ficheiros ainda não existe.
 *
 * O tipo pode vir pré-selecionado na URL (`?tipo=residence`): os
 * botões "Cadastrar …" de cada página de tipo usam-no, e nesse caso
 * o seletor de tipo não aparece — o imóvel nasce já com esse tipo.
 * Sem `tipo` (ex.: o botão "+ Cadastrar imóvel" do topo), o seletor
 * aparece como antes. Um `tipo` inválido ignora-se e mostra-se o
 * seletor.
 *
 * O endereço pode ser escolhido no mapa (Google Maps): o seletor
 * vive em `components/owner/address-picker.tsx` e só carrega a API
 * do Google quando `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY` está
 * configurada; sem a chave, o campo é só texto, como antes.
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
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const [latitude, setLatitude] = useState('');
  const [longitude, setLongitude] = useState('');
  const [declaredUnitCount, setDeclaredUnitCount] = useState('');
  const [plan, setPlan] = useState<Plan>('professional');
  const [logoUrl, setLogoUrl] = useState('');
  const [entrancePhotoUrl, setEntrancePhotoUrl] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Casa de temporada criada: o link do QR só existe em claro nesta
  // resposta — mostra-se aqui antes de navegar, senão perde-se.
  const [createdInvitation, setCreatedInvitation] = useState<{
    orgId: string;
    link: string;
  } | null>(null);
  const [copied, setCopied] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const token = readToken();
    if (!token) {
      router.replace('/login');
      return;
    }
    setError(null);
    setLoading(true);
    try {
      const created = await createOrganization(token, {
        name: name.trim(),
        type,
        plan,
        address: address.trim() || null,
        latitude: latitude.trim() === '' ? null : Number(latitude),
        longitude: longitude.trim() === '' ? null : Number(longitude),
        declaredUnitCount:
          declaredUnitCount.trim() === '' ? null : Number(declaredUnitCount),
        logoUrl: logoUrl.trim() || null,
        entrancePhotoUrl: entrancePhotoUrl.trim() || null,
      });
      if (created.seasonalInvitation) {
        setCreatedInvitation({
          orgId: created.id,
          link: seasonalInvitationLink(created.seasonalInvitation),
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

  async function onCopyLink() {
    if (!createdInvitation) return;
    try {
      await navigator.clipboard.writeText(createdInvitation.link);
      setCopied(true);
    } catch {
      setError(
        'Não foi possível copiar automaticamente — selecione o link e copie manualmente.',
      );
    }
  }

  if (createdInvitation) {
    return (
      <>
        <div className="owner-section-head">
          <div>
            <h2>Casa de temporada cadastrada</h2>
            <p>
              Guarde o link do QR agora — o token só aparece neste momento
              e não é possível recuperá-lo depois.
            </p>
          </div>
        </div>
        <div className="owner-panel">
          <div className="owner-link-label">
            Link do QR — imprima-o no QR instalado na entrada
          </div>
          <div className="owner-link-box">
            <code>{createdInvitation.link}</code>
            <button
              type="button"
              className="owner-btn owner-btn-ghost"
              onClick={() => void onCopyLink()}
            >
              {copied ? 'Copiado!' : 'Copiar link'}
            </button>
          </div>
          <p className="owner-hint">
            O hóspede lê o QR, digita a senha da estadia e o portão abre.
            As senhas criam-se no detalhe do imóvel, em “Códigos de
            acesso”.
          </p>
          <div
            className="owner-form-actions"
            style={{ justifyContent: 'flex-start', marginTop: 16 }}
          >
            <button
              type="button"
              className="owner-btn owner-btn-primary"
              onClick={() =>
                router.push(`/painel/proprietario/${createdInvitation.orgId}`)
              }
            >
              Abrir detalhe do imóvel
            </button>
          </div>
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

          <div className="owner-field full">
            <label htmlFor="novo-logo">
              Logótipo <small>(URL da imagem — aparece na página do visitante)</small>
            </label>
            <input
              id="novo-logo"
              type="url"
              placeholder="https://…/logo.png"
              value={logoUrl}
              onChange={(event) => setLogoUrl(event.target.value)}
              disabled={loading}
            />
          </div>

          <AddressPicker
            address={address}
            latitude={latitude}
            longitude={longitude}
            disabled={loading}
            onAddressChange={setAddress}
            onLatitudeChange={setLatitude}
            onLongitudeChange={setLongitude}
          />

          <div className="owner-field">
            <label htmlFor="novo-lat">Latitude <small>(GPS)</small></label>
            <input
              id="novo-lat"
              type="number"
              step="any"
              min="-90"
              max="90"
              placeholder="-23.5614"
              value={latitude}
              onChange={(event) => setLatitude(event.target.value)}
              disabled={loading}
            />
          </div>
          <div className="owner-field">
            <label htmlFor="novo-lon">Longitude <small>(GPS)</small></label>
            <input
              id="novo-lon"
              type="number"
              step="any"
              min="-180"
              max="180"
              placeholder="-46.6559"
              value={longitude}
              onChange={(event) => setLongitude(event.target.value)}
              disabled={loading}
            />
          </div>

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

          <div className="owner-field full">
            <label htmlFor="novo-foto">
              Fotografia da entrada <small>(URL da imagem)</small>
            </label>
            <input
              id="novo-foto"
              type="url"
              placeholder="https://…/entrada.jpg"
              value={entrancePhotoUrl}
              onChange={(event) => setEntrancePhotoUrl(event.target.value)}
              disabled={loading}
            />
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
