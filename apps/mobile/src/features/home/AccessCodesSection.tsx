// Tela "Senhas de acesso" do gestor da casa de temporada.
//
// O hóspede não recebe chamada: escaneia o QR fixo no portão, digita
// a senha na página que abre e o portão abre. Aqui o gestor cria
// senhas de hóspede/visitante com validade (presets rápidos ou
// datas personalizadas DD/MM/AAAA HH:mm com máscara — sem
// dependência nativa de date-picker), compartilha a senha criada
// pela partilha do sistema, edita/estende e revoga com confirmação.
// A senha gerada só vem na resposta da criação — vive apenas no
// estado deste ecrã (nunca é guardada em AsyncStorage) e desaparece
// quando o utilizador sai do ecrã ou toca em "Já anotei"; por isso o
// aviso honesto de que ela só aparece uma vez e o botão de
// compartilhar logo na criação.
//
// O estado de cada senha (Ativa agora / Agendada / Expirada /
// Revogada) calcula-se das datas (ver seasonal-helpers): o
// `status` do backend só distingue revogada das restantes, e uma
// senha expirada NÃO pode aparecer como ativa.
//
// Papéis com acesso (ACCESS_CODE_MANAGE_ROLES no backend):
// resident_owner, org_admin, syndic, technician. O HomeScreen só
// monta esta seção para esses papéis (e, quando o backend enviar
// `organizationType` no /auth/me, só em casa de temporada); se a
// API responder 401/403 na listagem, a seção se esconde sem quebrar.
//
// Unidade: o administrador da casa de temporada é org_admin SEM
// unidade na sessão, e o backend exige `unitId` no corpo da
// criação nesse caso. Por isso, sem `unitId` na prop, a seção
// busca GET /mobile/units e usa a unidade única "UNICA" (ou a
// única unidade do imóvel).
import { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  Pressable,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  ApiError,
  ApiTimeoutError,
  apiErrorCode,
  createAccessCode,
  listAccessCodes,
  listMobileUnits,
  revokeAccessCode,
  updateAccessCode,
  type AccessCodeKind,
  type AccessCodeView,
  type CreatedAccessCode,
} from '../../services/api';
import { styles } from '../../app/styles';
import { theme } from '../../app/theme';
import { GradientButton } from '../../app/GradientButton';
import {
  ACCESS_CODE_STATE_LABELS,
  VALIDITY_PRESETS,
  accessCodeState,
  formatDateTimePtBr,
  maskBrDateTimeInput,
  parseBrDateTimeInput,
  sortAccessCodes,
  toBrDateTimeInput,
  validityPresetRange,
  type AccessCodeState,
  type ValidityPresetId,
} from './seasonal-helpers';

const KIND_LABELS: Record<AccessCodeKind, string> = {
  guest: 'Hóspede',
  visitor: 'Visitante',
};

// Estilos locais (só desta tela): selos de estado, presets que
// quebram de linha e a linha de ações de cada senha. O resto vem
// de `app/styles`, como nas outras telas.
const local = StyleSheet.create({
  presetRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginBottom: 16,
  },
  presetChip: {
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.border,
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 9,
    marginRight: 8,
    marginBottom: 8,
  },
  presetChipSelected: {
    backgroundColor: theme.primary,
    borderColor: theme.primary,
  },
  presetChipText: {
    color: theme.text,
    fontSize: 14,
    fontWeight: '700',
  },
  presetChipTextSelected: {
    color: '#FFFFFF',
  },
  codeHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 4,
  },
  stateBadge: {
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 3,
    marginLeft: 8,
  },
  stateBadgeActive: {
    backgroundColor: '#0E3B2E',
  },
  stateBadgeUpcoming: {
    backgroundColor: theme.infoBackground,
  },
  stateBadgeExpired: {
    backgroundColor: '#1E293B',
  },
  stateBadgeRevoked: {
    backgroundColor: theme.errorBackground,
  },
  stateBadgeText: {
    fontSize: 12,
    fontWeight: '800',
  },
  stateTextActive: {
    color: theme.success,
  },
  stateTextUpcoming: {
    color: theme.infoText,
  },
  stateTextExpired: {
    color: theme.secondaryText,
  },
  stateTextRevoked: {
    color: theme.errorText,
  },
  actionsRow: {
    flexDirection: 'row',
    marginTop: 8,
  },
  actionButton: {
    flex: 1,
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.border,
    borderRadius: 8,
    paddingVertical: 8,
    alignItems: 'center',
    marginRight: 8,
  },
  actionButtonLast: {
    marginRight: 0,
  },
  actionButtonText: {
    color: theme.text,
    fontSize: 14,
    fontWeight: '700',
  },
  revokeActionButton: {
    borderColor: theme.danger,
  },
  revokeActionText: {
    color: '#F87171',
    fontSize: 14,
    fontWeight: '700',
  },
  editBox: {
    marginTop: 12,
    borderTopWidth: 1,
    borderTopColor: theme.border,
    paddingTop: 12,
  },
});

const STATE_BADGE_STYLES: Record<
  AccessCodeState,
  { readonly badge: object; readonly text: object }
> = {
  'active-now': { badge: local.stateBadgeActive, text: local.stateTextActive },
  upcoming: { badge: local.stateBadgeUpcoming, text: local.stateTextUpcoming },
  expired: { badge: local.stateBadgeExpired, text: local.stateTextExpired },
  revoked: { badge: local.stateBadgeRevoked, text: local.stateTextRevoked },
};

interface AccessCodesSectionProps {
  readonly token: string;
  /** Unidade da sessão (null para org_admin/syndic sem unidade). */
  readonly unitId: string | null;
  /** Nome da casa, para a mensagem de compartilhar a senha. */
  readonly organizationName?: string | null;
  /**
   * Aberta pela ação rápida "Nova senha": o foco vai direto para o
   * rótulo do formulário de criação.
   */
  readonly autoFocusCreate?: boolean;
}

export function AccessCodesSection({
  token,
  unitId,
  organizationName = null,
  autoFocusCreate = false,
}: AccessCodesSectionProps) {
  const [codes, setCodes] = useState<readonly AccessCodeView[]>([]);
  const [allowed, setAllowed] = useState(true);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [label, setLabel] = useState('');
  const [kind, setKind] = useState<AccessCodeKind>('guest');
  const [preset, setPreset] = useState<ValidityPresetId>('weekend');
  const [validFrom, setValidFrom] = useState(() => {
    const range = validityPresetRange('weekend');
    return range ? toBrDateTimeInput(range.from) : '';
  });
  const [validUntil, setValidUntil] = useState(() => {
    const range = validityPresetRange('weekend');
    return range ? toBrDateTimeInput(range.until) : '';
  });
  const [formError, setFormError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<CreatedAccessCode | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  // Edição inline de uma senha (rótulo/tipo/validade via PATCH).
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editLabel, setEditLabel] = useState('');
  const [editKind, setEditKind] = useState<AccessCodeKind>('guest');
  const [editFrom, setEditFrom] = useState('');
  const [editUntil, setEditUntil] = useState('');
  const [editError, setEditError] = useState<string | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);
  // Unidade efetiva da criação: a da sessão ou, para sessão sem
  // unidade (org_admin da casa de temporada), a unidade única
  // descoberta em GET /mobile/units. `unitLookupDone` distingue
  // "ainda buscando" de "não achou" para a mensagem de erro.
  const [resolvedUnitId, setResolvedUnitId] = useState<string | null>(unitId);
  const [unitLookupDone, setUnitLookupDone] = useState(unitId !== null);

  useEffect(() => {
    if (unitId !== null) {
      setResolvedUnitId(unitId);
      setUnitLookupDone(true);
      return;
    }
    let cancelled = false;
    void listMobileUnits(token)
      .then((units) => {
        if (cancelled) {
          return;
        }
        const unica = units.find((unit) => unit.code === 'UNICA');
        setResolvedUnitId(
          unica?.id ?? (units.length === 1 ? (units[0]?.id ?? null) : null),
        );
      })
      .catch(() => {
        // Sem a lista de unidades (ex.: papel sem acesso a
        // /mobile/units), a criação mostra o erro próprio abaixo —
        // a listagem de senhas continua funcionando.
        if (!cancelled) {
          setResolvedUnitId(null);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setUnitLookupDone(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [token, unitId]);

  const loadCodes = useCallback(async () => {
    try {
      const listed = await listAccessCodes(token);
      setCodes(sortAccessCodes(listed));
      setListError(null);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        // Papel sem acesso às senhas: esconde a secção.
        setAllowed(false);
        return;
      }
      setListError('Não foi possível carregar as senhas de acesso.');
    }
  }, [token]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void loadCodes().finally(() => {
      if (!cancelled) {
        setLoading(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [loadCodes]);

  /** Preset rápido: preenche início/fim; personalizado não mexe. */
  function applyPreset(next: ValidityPresetId) {
    setPreset(next);
    const range = validityPresetRange(next);
    if (range) {
      setValidFrom(toBrDateTimeInput(range.from));
      setValidUntil(toBrDateTimeInput(range.until));
    }
  }

  // Ajustar uma data à mão desmarca o preset: o que vale são os
  // campos, nunca um preset escondido por trás.
  function onValidFromChange(value: string) {
    setValidFrom(maskBrDateTimeInput(value));
    setPreset('custom');
  }

  function onValidUntilChange(value: string) {
    setValidUntil(maskBrDateTimeInput(value));
    setPreset('custom');
  }

  async function createCode() {
    setFormError(null);
    setActionError(null);
    const trimmedLabel = label.trim();
    if (!trimmedLabel) {
      setFormError('Escreva um rótulo para a senha (ex.: "Hóspede — João").');
      return;
    }
    const fromIso = parseBrDateTimeInput(validFrom);
    if (!fromIso) {
      setFormError(
        'A data de início é inválida. Use DD/MM/AAAA HH:mm (ex.: 20/12/2026 15:00).',
      );
      return;
    }
    const untilIso = parseBrDateTimeInput(validUntil);
    if (!untilIso) {
      setFormError(
        'A data de fim é inválida. Use DD/MM/AAAA HH:mm (ex.: 27/12/2026 11:00).',
      );
      return;
    }
    if (new Date(untilIso).getTime() <= new Date(fromIso).getTime()) {
      setFormError('A data de fim precisa ser depois da data de início.');
      return;
    }
    if (!resolvedUnitId) {
      setFormError(
        unitLookupDone
          ? 'Não foi possível identificar a unidade desta casa para criar a senha. Fale com o suporte MoraVoz.'
          : 'Aguarde um instante e tente novamente — ainda estamos identificando a unidade da casa.',
      );
      return;
    }
    setCreating(true);
    try {
      const createdCode = await createAccessCode(token, {
        unitId: resolvedUnitId,
        label: trimmedLabel,
        kind,
        validFrom: fromIso,
        validUntil: untilIso,
      });
      setCreated(createdCode);
      setLabel('');
      applyPreset('weekend');
      await loadCodes();
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        setAllowed(false);
        return;
      }
      if (err instanceof ApiTimeoutError) {
        // Sem resposta não dá para saber se a senha foi criada (a
        // senha só vem na resposta): recarrega a lista para a pessoa
        // conferir e, se ela estiver lá sem a senha, revogar e
        // criar outra.
        setFormError(
          'O servidor demorou demais para responder. A senha pode ter sido criada — confira a lista abaixo; se ela estiver lá e você não viu a senha, revogue e crie outra.',
        );
        await loadCodes();
        return;
      }
      if (err instanceof ApiError && err.status === 409) {
        // Conflito do servidor (ex.: casa sem módulo de portão
        // configurado): diz-se o que se sabe, sem fingir que a
        // senha foi criada.
        setFormError(
          'Não foi possível criar a senha: o servidor recusou o pedido (conflito). Confira se a casa tem um módulo de portão configurado e tente novamente.',
        );
        return;
      }
      setFormError('Não foi possível criar a senha. Tente novamente.');
    } finally {
      setCreating(false);
    }
  }

  /** Mensagem pronta para o hóspede (WhatsApp etc. via partilha). */
  function shareMessage(code: CreatedAccessCode): string {
    const houseName = organizationName?.trim();
    const lines = [
      houseName
        ? `Senha de acesso — ${houseName}`
        : 'Senha de acesso da casa de temporada',
      '',
      `Senha do portão: ${code.code}`,
      `Válida de ${formatDateTimePtBr(code.validFrom)} até ${formatDateTimePtBr(code.validUntil)}.`,
      '',
      'Ao chegar, escaneie o QR code no portão com a câmera do celular, digite esta senha na página que abrir e o portão abre. Não precisa instalar aplicativo.',
    ];
    return lines.join('\n');
  }

  async function shareCreated() {
    if (!created) {
      return;
    }
    try {
      await Share.share({
        title: 'Senha de acesso',
        message: shareMessage(created),
      });
    } catch {
      setActionError(
        'Não foi possível abrir o compartilhamento. Anote a senha e envie manualmente.',
      );
    }
  }

  function confirmRevoke(code: AccessCodeView) {
    Alert.alert(
      'Revogar senha?',
      `A senha “${code.label}” deixa de abrir o portão imediatamente. Quem já a recebeu não conseguirá mais entrar com ela.`,
      [
        { text: 'Cancelar', style: 'cancel' },
        {
          text: 'Revogar',
          style: 'destructive',
          onPress: () => void revokeCode(code.id),
        },
      ],
    );
  }

  async function revokeCode(codeId: string) {
    setActionError(null);
    setRevokingId(codeId);
    try {
      await revokeAccessCode(token, codeId);
      if (editingId === codeId) {
        setEditingId(null);
      }
      await loadCodes();
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        setAllowed(false);
        return;
      }
      setActionError('Não foi possível revogar a senha. Tente novamente.');
    } finally {
      setRevokingId(null);
    }
  }

  function startEdit(code: AccessCodeView) {
    setActionError(null);
    setEditError(null);
    setEditingId(code.id);
    setEditLabel(code.label);
    setEditKind(code.kind);
    setEditFrom(toBrDateTimeInput(new Date(code.validFrom)));
    setEditUntil(toBrDateTimeInput(new Date(code.validUntil)));
  }

  /** Estender rápido: soma dias ao fim atual (ou a agora, se já expirou). */
  function extendEditUntil(days: number) {
    const current = parseBrDateTimeInput(editUntil);
    const base = current ? new Date(current) : new Date();
    const start = base.getTime() > Date.now() ? base : new Date();
    start.setDate(start.getDate() + days);
    if (start.getTime() <= Date.now()) {
      start.setHours(11, 0, 0, 0);
    }
    setEditUntil(toBrDateTimeInput(start));
  }

  async function saveEdit(code: AccessCodeView) {
    setEditError(null);
    const trimmedLabel = editLabel.trim();
    if (!trimmedLabel) {
      setEditError('Escreva um rótulo para a senha.');
      return;
    }
    const fromIso = parseBrDateTimeInput(editFrom);
    if (!fromIso) {
      setEditError(
        'A data de início é inválida. Use DD/MM/AAAA HH:mm (ex.: 20/12/2026 15:00).',
      );
      return;
    }
    const untilIso = parseBrDateTimeInput(editUntil);
    if (!untilIso) {
      setEditError(
        'A data de fim é inválida. Use DD/MM/AAAA HH:mm (ex.: 27/12/2026 11:00).',
      );
      return;
    }
    if (new Date(untilIso).getTime() <= new Date(fromIso).getTime()) {
      setEditError('A data de fim precisa ser depois da data de início.');
      return;
    }
    setSavingEdit(true);
    try {
      await updateAccessCode(token, code.id, {
        label: trimmedLabel,
        kind: editKind,
        validFrom: fromIso,
        validUntil: untilIso,
      });
      setEditingId(null);
      await loadCodes();
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        setAllowed(false);
        return;
      }
      if (err instanceof ApiError && err.status === 409) {
        // Revogada entretanto (409 do contrato): recarrega para o
        // estado verdadeiro aparecer e diz o que aconteceu.
        setEditError(
          'Esta senha foi revogada e não pode mais ser editada. Crie uma nova senha se precisar.',
        );
        await loadCodes();
        return;
      }
      if (err instanceof ApiError && err.status === 404) {
        setEditError(
          'Esta senha já não existe neste imóvel. A lista foi atualizada.',
        );
        setEditingId(null);
        await loadCodes();
        return;
      }
      if (err instanceof ApiTimeoutError) {
        setEditError(
          'O servidor demorou demais para responder. Confira a lista abaixo para ver se a alteração foi salva.',
        );
        await loadCodes();
        return;
      }
      setEditError(
        apiErrorCode(err)
          ? 'Não foi possível salvar a alteração. Confira os dados e tente novamente.'
          : 'Não foi possível salvar a alteração. Tente novamente.',
      );
    } finally {
      setSavingEdit(false);
    }
  }

  if (!allowed) {
    return null;
  }

  const now = Date.now();

  return (
    <>
      <Text style={styles.sectionTitle}>Senhas de acesso</Text>
      <Text style={styles.bodyText}>
        Senhas para os hóspedes e visitantes abrirem o portão da casa de
        temporada sem chamada: escaneiam o QR no portão e digitam a senha.
      </Text>

      {created ? (
        <View style={styles.codeBox}>
          <Text style={styles.label}>Senha de “{created.label}”</Text>
          <Text style={styles.codeValue} selectable>
            {created.code}
          </Text>
          <Text style={styles.bodyText}>
            Válida de {formatDateTimePtBr(created.validFrom)} até{' '}
            {formatDateTimePtBr(created.validUntil)}.
          </Text>
          <Text style={styles.warningText}>
            Compartilhe ou anote esta senha agora — ela só aparece uma
            vez. Depois que você sair desta tela, ela não volta a
            aparecer (se perder, revogue e crie outra).
          </Text>
          <GradientButton
            label="Compartilhar senha"
            onPress={() => void shareCreated()}
          />
          <Pressable
            style={styles.buttonSecondary}
            onPress={() => setCreated(null)}
          >
            <Text style={styles.buttonSecondaryText}>Já anotei</Text>
          </Pressable>
        </View>
      ) : null}

      <Text style={styles.sectionTitle}>Nova senha</Text>
      <Text style={styles.label}>Rótulo</Text>
      <TextInput
        style={styles.input}
        value={label}
        onChangeText={setLabel}
        placeholder="Hóspede — João"
        autoCapitalize="sentences"
        autoFocus={autoFocusCreate}
      />
      <Text style={styles.label}>Tipo</Text>
      <View style={styles.chipRow}>
        {(['guest', 'visitor'] as const).map((option) => (
          <Pressable
            key={option}
            style={[
              styles.chip,
              kind === option ? styles.chipSelected : null,
            ]}
            onPress={() => setKind(option)}
          >
            <Text
              style={[
                styles.chipText,
                kind === option ? styles.chipTextSelected : null,
              ]}
            >
              {KIND_LABELS[option]}
            </Text>
          </Pressable>
        ))}
      </View>
      <Text style={styles.label}>Validade</Text>
      <View style={local.presetRow}>
        {VALIDITY_PRESETS.map((option) => (
          <Pressable
            key={option.id}
            style={[
              local.presetChip,
              preset === option.id ? local.presetChipSelected : null,
            ]}
            onPress={() => applyPreset(option.id)}
          >
            <Text
              style={[
                local.presetChipText,
                preset === option.id ? local.presetChipTextSelected : null,
              ]}
            >
              {option.label}
            </Text>
          </Pressable>
        ))}
      </View>
      <Text style={styles.label}>Válida de</Text>
      <TextInput
        style={styles.input}
        value={validFrom}
        onChangeText={onValidFromChange}
        placeholder="DD/MM/AAAA HH:mm"
        keyboardType="number-pad"
        autoCapitalize="none"
        autoCorrect={false}
      />
      <Text style={styles.label}>Válida até</Text>
      <TextInput
        style={styles.input}
        value={validUntil}
        onChangeText={onValidUntilChange}
        placeholder="DD/MM/AAAA HH:mm"
        keyboardType="number-pad"
        autoCapitalize="none"
        autoCorrect={false}
      />
      {formError ? (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{formError}</Text>
        </View>
      ) : null}
      <GradientButton
        label={creating ? 'Criando…' : 'Criar senha de acesso'}
        onPress={() => void createCode()}
        disabled={creating}
      />

      <Text style={styles.sectionTitle}>Senhas criadas</Text>
      {loading ? (
        <Text style={styles.bodyText}>Carregando senhas de acesso…</Text>
      ) : null}
      {listError ? (
        <>
          <View style={styles.errorBox}>
            <Text style={styles.errorText}>{listError}</Text>
          </View>
          <Pressable
            style={styles.buttonSecondary}
            onPress={() => {
              setLoading(true);
              void loadCodes().finally(() => setLoading(false));
            }}
            disabled={loading}
          >
            <Text style={styles.buttonSecondaryText}>Tentar novamente</Text>
          </Pressable>
        </>
      ) : null}
      {actionError ? (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{actionError}</Text>
        </View>
      ) : null}
      {!loading && !listError && codes.length === 0 ? (
        <Text style={styles.bodyText}>
          Nenhuma senha de acesso criada. Crie a primeira senha acima
          para o próximo hóspede.
        </Text>
      ) : null}
      {codes.map((code) => {
        const state = accessCodeState(code, now);
        const badge = STATE_BADGE_STYLES[state];
        const editing = editingId === code.id;
        return (
          <View key={code.id} style={styles.codeItem}>
            <View style={local.codeHeaderRow}>
              <Text style={[styles.codeItemTitle, { flex: 1 }]}>
                {code.label}
              </Text>
              <View style={[local.stateBadge, badge.badge]}>
                <Text style={[local.stateBadgeText, badge.text]}>
                  {ACCESS_CODE_STATE_LABELS[state]}
                </Text>
              </View>
            </View>
            <Text style={styles.codeItemDetail}>
              {KIND_LABELS[code.kind] ?? code.kind}
              {code.unitCode && code.unitCode !== 'UNICA'
                ? ` · Unidade ${code.unitCode}`
                : ''}
            </Text>
            <Text style={styles.codeItemDetail}>
              {formatDateTimePtBr(code.validFrom)} —{' '}
              {formatDateTimePtBr(code.validUntil)}
            </Text>
            <Text style={styles.codeItemDetail}>
              {code.useCount === 0
                ? 'Ainda não usada'
                : `Usada ${code.useCount} vez${code.useCount === 1 ? '' : 'es'}` +
                  (code.lastUsedAt
                    ? ` · último uso ${formatDateTimePtBr(code.lastUsedAt)}`
                    : '')}
            </Text>
            {state !== 'revoked' && !editing ? (
              <View style={local.actionsRow}>
                <Pressable
                  style={local.actionButton}
                  onPress={() => startEdit(code)}
                >
                  <Text style={local.actionButtonText}>
                    Editar / estender
                  </Text>
                </Pressable>
                <Pressable
                  style={[
                    local.actionButton,
                    local.actionButtonLast,
                    local.revokeActionButton,
                  ]}
                  onPress={() => confirmRevoke(code)}
                  disabled={revokingId === code.id}
                >
                  <Text style={local.revokeActionText}>
                    {revokingId === code.id ? 'Revogando…' : 'Revogar'}
                  </Text>
                </Pressable>
              </View>
            ) : null}
            {editing ? (
              <View style={local.editBox}>
                <Text style={styles.label}>Rótulo</Text>
                <TextInput
                  style={styles.input}
                  value={editLabel}
                  onChangeText={setEditLabel}
                  placeholder="Hóspede — João"
                  autoCapitalize="sentences"
                />
                <Text style={styles.label}>Tipo</Text>
                <View style={styles.chipRow}>
                  {(['guest', 'visitor'] as const).map((option) => (
                    <Pressable
                      key={option}
                      style={[
                        styles.chip,
                        editKind === option ? styles.chipSelected : null,
                      ]}
                      onPress={() => setEditKind(option)}
                    >
                      <Text
                        style={[
                          styles.chipText,
                          editKind === option
                            ? styles.chipTextSelected
                            : null,
                        ]}
                      >
                        {KIND_LABELS[option]}
                      </Text>
                    </Pressable>
                  ))}
                </View>
                <Text style={styles.label}>Válida de</Text>
                <TextInput
                  style={styles.input}
                  value={editFrom}
                  onChangeText={(value) =>
                    setEditFrom(maskBrDateTimeInput(value))
                  }
                  placeholder="DD/MM/AAAA HH:mm"
                  keyboardType="number-pad"
                  autoCapitalize="none"
                  autoCorrect={false}
                />
                <Text style={styles.label}>Válida até</Text>
                <TextInput
                  style={styles.input}
                  value={editUntil}
                  onChangeText={(value) =>
                    setEditUntil(maskBrDateTimeInput(value))
                  }
                  placeholder="DD/MM/AAAA HH:mm"
                  keyboardType="number-pad"
                  autoCapitalize="none"
                  autoCorrect={false}
                />
                <View style={local.presetRow}>
                  <Pressable
                    style={local.presetChip}
                    onPress={() => extendEditUntil(1)}
                  >
                    <Text style={local.presetChipText}>Estender +1 dia</Text>
                  </Pressable>
                  <Pressable
                    style={local.presetChip}
                    onPress={() => extendEditUntil(7)}
                  >
                    <Text style={local.presetChipText}>
                      Estender +7 dias
                    </Text>
                  </Pressable>
                </View>
                {editError ? (
                  <View style={styles.errorBox}>
                    <Text style={styles.errorText}>{editError}</Text>
                  </View>
                ) : null}
                <GradientButton
                  label={savingEdit ? 'Salvando…' : 'Salvar alteração'}
                  onPress={() => void saveEdit(code)}
                  disabled={savingEdit}
                />
                <Pressable
                  style={styles.buttonSecondary}
                  onPress={() => setEditingId(null)}
                  disabled={savingEdit}
                >
                  <Text style={styles.buttonSecondaryText}>Cancelar</Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        );
      })}
    </>
  );
}
