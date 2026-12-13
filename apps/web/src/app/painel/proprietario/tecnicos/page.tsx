'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  ORGANIZATION_TYPE_LABELS,
  assignTechnicianProperties,
  listOrganizations,
  listTechnicians,
  registerTechnician,
  unassignTechnicianProperty,
  type Organization,
  type Technician,
  type TechnicianAssignmentResult,
} from '@/lib/api';
import { readToken } from '@/lib/auth';
import { apiErrorMessage, initials } from '@/components/owner/owner-helpers';
import {
  ServerWakingNotice,
  useServerWaking,
} from '@/components/server-waking';
import {
  ListSearchEmpty,
  ListSearchInput,
  matchesSearch,
} from '@/components/list-search';

/**
 * Técnicos (passo 4): só o proprietário regista técnicos e lhes
 * atribui imóveis. O técnico só vê os imóveis atribuídos aqui e
 * gere-os no painel por imóvel (moradores, módulos, QR e códigos)
 * — a mesma superfície do administrador do imóvel, sem excluir
 * imóveis, moradores nem histórico, e sem abrir o portão.
 *
 * Conta que já existe ganha o acesso de imediato, sem email e sem
 * mudar a senha. Email novo recebe UM convite de primeiro acesso
 * (tenha 1 ou vários imóveis); ao aceitar e definir a senha, todos
 * os imóveis atribuídos ficam acessíveis. Desatribuir um imóvel
 * corta o acesso de imediato.
 */

function technicianStatusLabel(status: string): { label: string; pill: string } {
  if (status === 'active') return { label: 'Ativo', pill: 'on' };
  if (status === 'invited') return { label: 'Aguardando primeiro acesso', pill: 'warn' };
  if (status === 'suspended') return { label: 'Suspenso', pill: 'off' };
  if (status === 'revoked') return { label: 'Revogado', pill: 'off' };
  return { label: status, pill: 'plain' };
}

function assignmentStatusSuffix(membershipStatus: string): string | null {
  if (membershipStatus === 'invited') return 'convite pendente';
  if (membershipStatus === 'suspended') return 'suspenso';
  return null;
}

export default function TecnicosPage() {
  const [technicians, setTechnicians] = useState<readonly Technician[]>([]);
  const [organizations, setOrganizations] = useState<readonly Organization[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [revealedLink, setRevealedLink] = useState<string | null>(null);
  const [search, setSearch] = useState('');

  // Formulário de registo.
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [saving, setSaving] = useState(false);

  // Atribuir mais imóveis a um técnico existente.
  const [assigningUserId, setAssigningUserId] = useState<string | null>(null);
  const [assignSelected, setAssignSelected] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    const token = readToken();
    if (!token) return;
    setLoading(true);
    try {
      const [techs, orgs] = await Promise.all([
        listTechnicians(token),
        listOrganizations(token),
      ]);
      setTechnicians(techs);
      setOrganizations(orgs.filter((org) => org.status === 'active'));
      setError(null);
    } catch (err: unknown) {
      setError(apiErrorMessage(err, 'Não foi possível carregar os técnicos.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const waking = useServerWaking(loading);

  function toggle(setter: typeof setSelected, id: string) {
    setter((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function describeResult(result: TechnicianAssignmentResult): string {
    const assignedCount = result.assignedOrganizationIds.length;
    const alreadyCount = result.alreadyAssignedOrganizationIds.length;
    const parts: string[] = [];
    if (result.existingAccount) {
      parts.push(
        assignedCount > 0
          ? `Acesso ativo imediatamente em ${assignedCount} ${assignedCount === 1 ? 'imóvel' : 'imóveis'} (a conta já existia — sem email, a senha continua a mesma).`
          : 'Este técnico já tinha acesso aos imóveis indicados.',
      );
    } else if (result.invitationPending) {
      parts.push(
        'Já havia um convite de primeiro acesso pendente para este email — não foi enviado outro. Ao aceitar, todos os imóveis atribuídos ficam acessíveis.',
      );
    } else if (result.emailSent) {
      parts.push(
        'Convite de primeiro acesso enviado por email (um só email, mesmo com vários imóveis). Ao aceitar e definir a senha, todos os imóveis atribuídos ficam acessíveis.',
      );
    } else {
      parts.push(
        'Convite criado, mas o email não foi enviado — compartilhe o link abaixo.',
      );
    }
    if (alreadyCount > 0 && assignedCount > 0) {
      parts.push(
        `${alreadyCount} ${alreadyCount === 1 ? 'imóvel já estava atribuído' : 'imóveis já estavam atribuídos'}.`,
      );
    }
    return parts.join(' ');
  }

  async function onRegister(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const token = readToken();
    if (!token) return;
    setError(null);
    setNotice(null);
    setRevealedLink(null);
    if (selected.size === 0) {
      setError('Escolha pelo menos um imóvel para atribuir ao técnico.');
      return;
    }
    setSaving(true);
    try {
      const result = await registerTechnician(token, {
        email: email.trim(),
        fullName: name.trim() === '' ? undefined : name.trim(),
        organizationIds: [...selected],
      });
      setNotice(describeResult(result));
      if (result.invitationUrl && !result.emailSent) {
        setRevealedLink(result.invitationUrl);
      }
      setName('');
      setEmail('');
      setSelected(new Set());
      await loadAll();
    } catch (err: unknown) {
      setError(apiErrorMessage(err, 'Não foi possível cadastrar o técnico.'));
    } finally {
      setSaving(false);
    }
  }

  async function onAssign(technician: Technician) {
    const token = readToken();
    if (!token) return;
    if (assignSelected.size === 0) {
      setError('Escolha pelo menos um imóvel para atribuir.');
      return;
    }
    setError(null);
    setNotice(null);
    setRevealedLink(null);
    setBusyKey(`assign:${technician.userId}`);
    try {
      const result = await assignTechnicianProperties(token, technician.userId, [
        ...assignSelected,
      ]);
      setNotice(describeResult(result));
      if (result.invitationUrl && !result.emailSent) {
        setRevealedLink(result.invitationUrl);
      }
      setAssigningUserId(null);
      setAssignSelected(new Set());
      await loadAll();
    } catch (err: unknown) {
      setError(apiErrorMessage(err, 'Não foi possível atribuir os imóveis.'));
    } finally {
      setBusyKey(null);
    }
  }

  async function onUnassign(
    technician: Technician,
    organizationId: string,
    organizationName: string,
  ) {
    const token = readToken();
    if (!token) return;
    if (
      !window.confirm(
        `Remover ${technician.fullName} de ${organizationName}? O acesso a este imóvel é cortado imediatamente.`,
      )
    ) {
      return;
    }
    setError(null);
    setNotice(null);
    setBusyKey(`unassign:${technician.userId}:${organizationId}`);
    try {
      const result = await unassignTechnicianProperty(
        token,
        technician.userId,
        organizationId,
      );
      setNotice(
        result.needsNewInvitation
          ? `${technician.fullName} foi removido de ${organizationName}. Atenção: ainda não fez o primeiro acesso e ficou sem convite pendente — atribua um imóvel para gerar um convite novo.`
          : `${technician.fullName} foi removido de ${organizationName}. O acesso foi cortado imediatamente.`,
      );
      await loadAll();
    } catch (err: unknown) {
      setError(apiErrorMessage(err, 'Não foi possível remover o acesso.'));
    } finally {
      setBusyKey(null);
    }
  }

  async function copyLink() {
    if (!revealedLink) return;
    try {
      await navigator.clipboard.writeText(revealedLink);
      setNotice('Link de primeiro acesso copiado.');
    } catch {
      setError('Não foi possível copiar automaticamente — selecione o link e copie manualmente.');
    }
  }

  return (
    <>
      <div className="owner-section-head">
        <div>
          <h2>Técnicos</h2>
          <p>
            O técnico só vê os imóveis que lhe atribuir aqui. Em cada imóvel
            gerencia moradores, módulos, QR e códigos — sem excluir imóveis,
            moradores nem histórico, e sem abrir o portão.
          </p>
        </div>
      </div>

      {error ? (
        <>
          <div className="owner-alert owner-alert-error" role="alert">
            {error}
          </div>
          {!loading && technicians.length === 0 ? (
            <div style={{ marginTop: 12, marginBottom: 12 }}>
              <button
                type="button"
                className="owner-btn owner-btn-primary"
                onClick={() => void loadAll()}
              >
                Tentar novamente
              </button>
            </div>
          ) : null}
        </>
      ) : null}
      {notice ? (
        <div className="owner-alert owner-alert-info" role="status">
          {notice}
        </div>
      ) : null}
      {revealedLink ? (
        <div className="owner-link-box" style={{ marginBottom: 16 }}>
          <code>{revealedLink}</code>
          <button
            type="button"
            className="owner-btn owner-btn-primary"
            onClick={() => void copyLink()}
          >
            Copiar link
          </button>
        </div>
      ) : null}

      <form className="owner-form-card" onSubmit={(event) => void onRegister(event)}>
        <div className="owner-panel-head">
          <div>
            <h2>Cadastrar técnico</h2>
            <p>
              Conta que já existe ganha o acesso imediatamente, sem email e sem
              mudar a senha. Email novo recebe um só convite de primeiro acesso.
            </p>
          </div>
        </div>
        <div className="owner-form-grid">
          <div className="owner-field">
            <label htmlFor="tech-name">
              Nome <small>(opcional)</small>
            </label>
            <input
              id="tech-name"
              type="text"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Nome do técnico"
              autoComplete="off"
            />
          </div>
          <div className="owner-field">
            <label htmlFor="tech-email">Email</label>
            <input
              id="tech-email"
              type="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              placeholder="tecnico@exemplo.com"
              autoComplete="off"
              required
            />
          </div>
          <div className="owner-field full">
            <label>Imóveis atribuídos</label>
            {organizations.length === 0 ? (
              <p className="owner-hint">
                Ainda não há imóveis ativos para atribuir. Cadastre um imóvel
                primeiro.
              </p>
            ) : (
              <div className="owner-check-list">
                {organizations.map((org) => (
                  <label key={org.id} className="owner-check-item">
                    <input
                      type="checkbox"
                      checked={selected.has(org.id)}
                      onChange={() => toggle(setSelected, org.id)}
                    />
                    <span>
                      {org.name}{' '}
                      <small>· {ORGANIZATION_TYPE_LABELS[org.type]}</small>
                    </span>
                  </label>
                ))}
              </div>
            )}
          </div>
        </div>
        <div className="owner-form-actions">
          <button
            type="submit"
            className="owner-btn owner-btn-primary"
            disabled={saving || organizations.length === 0}
          >
            {saving ? 'Cadastrando…' : 'Cadastrar técnico'}
          </button>
        </div>
      </form>

      <div className="owner-section-head" style={{ marginTop: 28 }}>
        <div>
          <h2>Técnicos cadastrados</h2>
          <p>Quem tem acesso, a que imóveis, e o estado da conta.</p>
        </div>
      </div>

      {loading ? <p>Carregando técnicos…</p> : null}
      {loading && waking ? <ServerWakingNotice variant="owner" /> : null}

      {!loading && technicians.length === 0 ? (
        <p className="owner-empty">
          Ainda não há técnicos cadastrados. Cadastre o primeiro no formulário
          acima.
        </p>
      ) : null}

      {technicians.length > 0 ? (
        <ListSearchInput
          id="tecnicos-busca"
          label="Buscar técnicos"
          placeholder="Nome, email ou imóvel atribuído…"
          value={search}
          onChange={setSearch}
          variant="owner"
        />
      ) : null}
      {technicians.length > 0 &&
      !technicians.some((technician) =>
        matchesSearch(
          search,
          technician.fullName,
          technician.email,
          ...technician.assignments.map((a) => a.organizationName),
        ),
      ) ? (
        <ListSearchEmpty query={search} variant="owner" />
      ) : null}

      <div className="owner-simple-list">
        {technicians
          .filter((technician) =>
            matchesSearch(
              search,
              technician.fullName,
              technician.email,
              ...technician.assignments.map((a) => a.organizationName),
            ),
          )
          .map((technician) => {
          const status = technicianStatusLabel(technician.status);
          const assignedIds = new Set(
            technician.assignments.map((a) => a.organizationId),
          );
          const available = organizations.filter(
            (org) => !assignedIds.has(org.id),
          );
          const assigning = assigningUserId === technician.userId;
          return (
            <section key={technician.userId} className="owner-panel">
              <div className="owner-panel-head" style={{ marginBottom: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                  <span className="owner-avatar" aria-hidden="true">
                    {initials(technician.fullName)}
                  </span>
                  <div>
                    <h2>{technician.fullName}</h2>
                    <p>{technician.email}</p>
                  </div>
                  <span className={`owner-pill ${status.pill}`}>
                    {status.label}
                  </span>
                </div>
                {available.length > 0 ? (
                  <button
                    type="button"
                    className="owner-btn owner-btn-ghost"
                    onClick={() => {
                      setAssigningUserId(assigning ? null : technician.userId);
                      setAssignSelected(new Set());
                    }}
                  >
                    {assigning ? 'Cancelar' : 'Atribuir imóveis'}
                  </button>
                ) : null}
              </div>

              {technician.assignments.length === 0 ? (
                <p className="owner-hint">Sem imóveis atribuídos.</p>
              ) : (
                <div className="owner-assign-list">
                  {technician.assignments.map((assignment) => {
                    const suffix = assignmentStatusSuffix(
                      assignment.membershipStatus,
                    );
                    const busy =
                      busyKey ===
                      `unassign:${technician.userId}:${assignment.organizationId}`;
                    return (
                      <span
                        key={assignment.organizationId}
                        className="owner-assign-chip"
                      >
                        {assignment.organizationName}
                        {suffix ? <small>· {suffix}</small> : null}
                        <button
                          type="button"
                          aria-label={`Remover ${technician.fullName} de ${assignment.organizationName}`}
                          title="Remover acesso a este imóvel"
                          disabled={busy}
                          onClick={() =>
                            void onUnassign(
                              technician,
                              assignment.organizationId,
                              assignment.organizationName,
                            )
                          }
                        >
                          ×
                        </button>
                      </span>
                    );
                  })}
                </div>
              )}

              {assigning ? (
                <div style={{ marginTop: 16 }}>
                  <div className="owner-check-list">
                    {available.map((org) => (
                      <label key={org.id} className="owner-check-item">
                        <input
                          type="checkbox"
                          checked={assignSelected.has(org.id)}
                          onChange={() => toggle(setAssignSelected, org.id)}
                        />
                        <span>
                          {org.name}{' '}
                          <small>· {ORGANIZATION_TYPE_LABELS[org.type]}</small>
                        </span>
                      </label>
                    ))}
                  </div>
                  <div className="owner-form-actions">
                    <button
                      type="button"
                      className="owner-btn owner-btn-primary"
                      disabled={busyKey === `assign:${technician.userId}`}
                      onClick={() => void onAssign(technician)}
                    >
                      {busyKey === `assign:${technician.userId}`
                        ? 'Atribuindo…'
                        : 'Atribuir selecionados'}
                    </button>
                  </div>
                </div>
              ) : null}
            </section>
          );
        })}
      </div>
    </>
  );
}
