'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  ACTIVATION_TYPE_LABELS,
  ORGANIZATION_TYPE_LABELS,
  PLAN_LABELS,
  createGateDevice,
  deleteGateDevice,
  deleteOrganization,
  getOrganization,
  listGateDevices,
  updateGateDevice,
  updateOrganization,
  type ActivationType,
  type GateDevice,
  type Organization,
  type Plan,
} from '@/lib/api';
import { readToken } from '@/lib/auth';
import { apiErrorMessage } from '@/components/owner/owner-helpers';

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
  const [editAddress, setEditAddress] = useState('');
  const [editLatitude, setEditLatitude] = useState('');
  const [editLongitude, setEditLongitude] = useState('');
  const [editUnits, setEditUnits] = useState('');
  const [editPlan, setEditPlan] = useState<Plan>('basic');
  const [editLogoUrl, setEditLogoUrl] = useState('');
  const [editPhotoUrl, setEditPhotoUrl] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);

  // Formulário de novo módulo.
  const [devName, setDevName] = useState('');
  const [devHardwareUid, setDevHardwareUid] = useState('');
  const [devCode, setDevCode] = useState('');
  const [devActivation, setDevActivation] = useState<ActivationType>('dry_contact_pulse');
  const [devPulse, setDevPulse] = useState('1000');
  const [devWifi, setDevWifi] = useState('');
  const [savingDevice, setSavingDevice] = useState(false);
  const [deviceBusyId, setDeviceBusyId] = useState<string | null>(null);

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
      setEditAddress(orgResult.address ?? '');
      setEditLatitude(orgResult.latitude !== null ? String(orgResult.latitude) : '');
      setEditLongitude(orgResult.longitude !== null ? String(orgResult.longitude) : '');
      setEditUnits(orgResult.declaredUnitCount !== null ? String(orgResult.declaredUnitCount) : '');
      setEditPlan(orgResult.plan);
      setEditLogoUrl(orgResult.logoUrl ?? '');
      setEditPhotoUrl(orgResult.entrancePhotoUrl ?? '');
      setError(null);
    } catch (err: unknown) {
      setError(apiErrorMessage(err, 'Não foi possível carregar o imóvel.'));
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  async function onSaveEdit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const token = readToken();
    if (!token || !org) return;
    setError(null);
    setNotice(null);
    setSavingEdit(true);
    try {
      const updated = await updateOrganization(token, org.id, {
        name: editName.trim(),
        address: editAddress.trim() || null,
        latitude: editLatitude.trim() === '' ? null : Number(editLatitude),
        longitude: editLongitude.trim() === '' ? null : Number(editLongitude),
        declaredUnitCount: editUnits.trim() === '' ? null : Number(editUnits),
        plan: editPlan,
        logoUrl: editLogoUrl.trim() || null,
        entrancePhotoUrl: editPhotoUrl.trim() || null,
      });
      setOrg(updated);
      setNotice('Dados do imóvel atualizados.');
    } catch (err: unknown) {
      setError(apiErrorMessage(err, 'Não foi possível atualizar o imóvel.'));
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
      setNotice(`Módulo ${created.deviceCode} registado.`);
      const refreshed = await getOrganization(token, org.id);
      setOrg(refreshed);
    } catch (err: unknown) {
      setError(apiErrorMessage(err, 'Não foi possível registar o módulo.'));
    } finally {
      setSavingDevice(false);
    }
  }

  async function onToggleDevice(device: GateDevice) {
    const token = readToken();
    if (!token || !org) return;
    const nextStatus = device.status === 'disabled' ? 'active' : 'disabled';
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
        `Remover "${org.name}"? O imóvel fica arquivado (deixa de aparecer nas listas) e a remoção fica registada no Relatório.`,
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

  if (loading) {
    return <p>Carregando imóvel…</p>;
  }

  if (error && !org) {
    return (
      <div className="owner-alert owner-alert-error" role="alert">
        {error}
      </div>
    );
  }

  if (!org) {
    return <p className="owner-empty">Imóvel não encontrado.</p>;
  }

  const onlineCount = devices.filter((d) => d.online).length;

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
        <div className="owner-kv">
          <span>Unidades</span>
          <b>
            {org.declaredUnitCount !== null
              ? `${org.declaredUnitCount} declaradas`
              : '—'}
            {` · ${org.unitCount} registadas`}
          </b>
        </div>
        <div className="owner-kv">
          <span>Moradores</span>
          <b>{org.residentCount} cadastrados</b>
        </div>
        <div className="owner-kv">
          <span>Plano</span>
          <b>{PLAN_LABELS[org.plan]}</b>
        </div>
        <div className="owner-kv">
          <span>Localização (GPS)</span>
          <b>
            {org.latitude !== null && org.longitude !== null
              ? `${org.latitude}, ${org.longitude}`
              : 'Não marcada'}
          </b>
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
          <h2>Editar dados do imóvel</h2>
          <p>As alterações ficam registadas no Relatório.</p>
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
          <div className="owner-field full">
            <label htmlFor="edit-endereco">Endereço</label>
            <input
              id="edit-endereco"
              type="text"
              value={editAddress}
              onChange={(event) => setEditAddress(event.target.value)}
              disabled={savingEdit}
            />
          </div>
          <div className="owner-field">
            <label htmlFor="edit-lat">Latitude</label>
            <input
              id="edit-lat"
              type="number"
              step="any"
              min="-90"
              max="90"
              value={editLatitude}
              onChange={(event) => setEditLatitude(event.target.value)}
              disabled={savingEdit}
            />
          </div>
          <div className="owner-field">
            <label htmlFor="edit-lon">Longitude</label>
            <input
              id="edit-lon"
              type="number"
              step="any"
              min="-180"
              max="180"
              value={editLongitude}
              onChange={(event) => setEditLongitude(event.target.value)}
              disabled={savingEdit}
            />
          </div>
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
          <div className="owner-field full">
            <label htmlFor="edit-logo">Logótipo (URL da imagem)</label>
            <input
              id="edit-logo"
              type="url"
              value={editLogoUrl}
              onChange={(event) => setEditLogoUrl(event.target.value)}
              disabled={savingEdit}
            />
          </div>
          <div className="owner-field full">
            <label htmlFor="edit-foto">Fotografia da entrada (URL da imagem)</label>
            <input
              id="edit-foto"
              type="url"
              value={editPhotoUrl}
              onChange={(event) => setEditPhotoUrl(event.target.value)}
              disabled={savingEdit}
            />
          </div>
        </div>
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
            {savingEdit ? 'Guardando…' : 'Guardar alterações'}
          </button>
        </div>
      </form>

      <div className="owner-section-head" style={{ marginTop: 28 }}>
        <div>
          <h2>Módulos do portão · {devices.length}</h2>
          <p>ESP32 Wi-Fi ligados a este imóvel. Sem hardware ligado, ficam offline.</p>
        </div>
      </div>
      <div className="owner-rows">
        {devices.length === 0 ? (
          <p className="owner-empty">
            Ainda não há módulos registados neste imóvel.
          </p>
        ) : (
          devices.map((device) => (
            <div key={device.id} className="owner-device-row">
              <div className="owner-device-ic" aria-hidden="true">
                ESP
              </div>
              <div>
                <div className="owner-d-name">{device.name}</div>
                <div className="owner-d-meta">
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
                  {device.online ? 'Online' : 'Offline'}
                </span>
                <button
                  type="button"
                  className="owner-btn owner-btn-ghost"
                  onClick={() => void onToggleDevice(device)}
                  disabled={deviceBusyId === device.id}
                >
                  {device.status === 'disabled' ? 'Ativar' : 'Desativar'}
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
          ))
        )}
      </div>

      <div className="owner-section-head" style={{ marginTop: 20 }}>
        <div>
          <h2>Registar módulo</h2>
          <p>O módulo é identificado no registo e fica ligado a este imóvel.</p>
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
            {savingDevice ? 'Registando…' : 'Registar módulo'}
          </button>
        </div>
      </form>
    </>
  );
}
