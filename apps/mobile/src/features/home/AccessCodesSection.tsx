// Secção "Códigos de acesso" do proprietário (casa de temporada).
//
// O hóspede não recebe chamada: digita uma senha na página do
// convite e o portão abre. Aqui o proprietário cria senhas de
// hóspede/visitante com validade, lista-as e revoga-as. A senha
// gerada só vem na resposta da criação — vive apenas no estado
// deste ecrã (nunca é guardada em AsyncStorage) e desaparece quando
// o utilizador sai do ecrã ou toca em "Já anotei".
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
import { Pressable, Text, TextInput, View } from 'react-native';
import {
  ApiError,
  ApiTimeoutError,
  createAccessCode,
  listAccessCodes,
  listMobileUnits,
  revokeAccessCode,
  type AccessCodeKind,
  type AccessCodeView,
  type CreatedAccessCode,
} from '../../services/api';
import { styles } from '../../app/styles';

const KIND_LABELS: Record<AccessCodeKind, string> = {
  guest: 'Hóspede',
  visitor: 'Visitante',
};

const DATETIME_PATTERN = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/;

/**
 * Valida "AAAA-MM-DD HH:mm" e converte para ISO (hora local do
 * aparelho). Devolve null quando o formato ou a data são inválidos.
 */
function parseDateTimeInput(value: string): string | null {
  const match = DATETIME_PATTERN.exec(value.trim());
  if (!match) {
    return null;
  }
  const [, year, month, day, hour, minute] = match;
  const date = new Date(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
  );
  if (
    Number.isNaN(date.getTime()) ||
    date.getFullYear() !== Number(year) ||
    date.getMonth() !== Number(month) - 1 ||
    date.getDate() !== Number(day) ||
    date.getHours() !== Number(hour) ||
    date.getMinutes() !== Number(minute)
  ) {
    return null;
  }
  return date.toISOString();
}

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

function statusLabel(code: AccessCodeView): string {
  return code.status === 'revoked' ? 'Revogada' : 'Ativa';
}

interface AccessCodesSectionProps {
  readonly token: string;
  /** Unidade da sessão (null para org_admin/syndic sem unidade). */
  readonly unitId: string | null;
}

export function AccessCodesSection({ token, unitId }: AccessCodesSectionProps) {
  const [codes, setCodes] = useState<readonly AccessCodeView[]>([]);
  const [allowed, setAllowed] = useState(true);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [label, setLabel] = useState('');
  const [kind, setKind] = useState<AccessCodeKind>('guest');
  const [validFrom, setValidFrom] = useState('');
  const [validUntil, setValidUntil] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<CreatedAccessCode | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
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
        // a listagem de códigos continua funcionando.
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
      setCodes(listed);
      setListError(null);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        // Papel sem acesso aos códigos: esconde a secção.
        setAllowed(false);
        return;
      }
      setListError('Não foi possível carregar os códigos de acesso.');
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

  async function createCode() {
    setFormError(null);
    setActionError(null);
    const trimmedLabel = label.trim();
    if (!trimmedLabel) {
      setFormError('Escreva um rótulo para o código (ex.: "Hóspede — João").');
      return;
    }
    const fromIso = parseDateTimeInput(validFrom);
    if (!fromIso) {
      setFormError(
        'A data de início é inválida. Use o formato AAAA-MM-DD HH:mm (ex.: 2026-12-20 15:00).',
      );
      return;
    }
    const untilIso = parseDateTimeInput(validUntil);
    if (!untilIso) {
      setFormError(
        'A data de fim é inválida. Use o formato AAAA-MM-DD HH:mm (ex.: 2026-12-27 11:00).',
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
          ? 'Não foi possível identificar a unidade desta casa para criar o código. Fale com o suporte MoraVoz.'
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
      setValidFrom('');
      setValidUntil('');
      await loadCodes();
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        setAllowed(false);
        return;
      }
      if (err instanceof ApiTimeoutError) {
        // Sem resposta não dá para saber se o código foi criado (a
        // senha só vem na resposta): recarrega a lista para a pessoa
        // conferir e, se ele estiver lá sem a senha, revogar e
        // criar outro.
        setFormError(
          'O servidor demorou demais para responder. O código pode ter sido criado — confira a lista abaixo; se ele estiver lá e você não viu a senha, revogue e crie outro.',
        );
        await loadCodes();
        return;
      }
      setFormError('Não foi possível criar o código. Tente novamente.');
    } finally {
      setCreating(false);
    }
  }

  async function revokeCode(codeId: string) {
    setActionError(null);
    setRevokingId(codeId);
    try {
      await revokeAccessCode(token, codeId);
      await loadCodes();
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        setAllowed(false);
        return;
      }
      setActionError('Não foi possível revogar o código. Tente novamente.');
    } finally {
      setRevokingId(null);
    }
  }

  if (!allowed) {
    return null;
  }

  return (
    <>
      <Text style={styles.sectionTitle}>Códigos de acesso</Text>
      <Text style={styles.bodyText}>
        Senhas para os hóspedes e visitantes abrirem o portão da casa de
        temporada sem chamada — digitam a senha na página do portão.
      </Text>

      {created ? (
        <View style={styles.codeBox}>
          <Text style={styles.label}>Senha do código “{created.label}”</Text>
          <Text style={styles.codeValue}>{created.code}</Text>
          <Text style={styles.warningText}>
            Anote esta senha — ela só aparece uma vez. Depois que você
            sair desta tela, ela não volta a aparecer.
          </Text>
          <Pressable
            style={styles.buttonSecondary}
            onPress={() => setCreated(null)}
          >
            <Text style={styles.buttonSecondaryText}>Já anotei</Text>
          </Pressable>
        </View>
      ) : null}

      <Text style={styles.label}>Rótulo</Text>
      <TextInput
        style={styles.input}
        value={label}
        onChangeText={setLabel}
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
      <Text style={styles.label}>Válido de</Text>
      <TextInput
        style={styles.input}
        value={validFrom}
        onChangeText={setValidFrom}
        placeholder="AAAA-MM-DD HH:mm"
        autoCapitalize="none"
        autoCorrect={false}
      />
      <Text style={styles.label}>Válido até</Text>
      <TextInput
        style={styles.input}
        value={validUntil}
        onChangeText={setValidUntil}
        placeholder="AAAA-MM-DD HH:mm"
        autoCapitalize="none"
        autoCorrect={false}
      />
      {formError ? (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{formError}</Text>
        </View>
      ) : null}
      <Pressable
        style={styles.buttonPrimary}
        onPress={() => void createCode()}
        disabled={creating}
      >
        <Text style={styles.buttonPrimaryText}>
          {creating ? 'Criando…' : 'Criar código de acesso'}
        </Text>
      </Pressable>

      {loading ? <Text>Carregando códigos de acesso…</Text> : null}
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
        <Text style={styles.bodyText}>Nenhum código de acesso criado.</Text>
      ) : null}
      {codes.map((code) => (
        <View key={code.id} style={styles.codeItem}>
          <Text style={styles.codeItemTitle}>{code.label}</Text>
          <Text style={styles.codeItemDetail}>
            {KIND_LABELS[code.kind] ?? code.kind} · {statusLabel(code)}
            {code.unitCode ? ` · Unidade ${code.unitCode}` : ''}
          </Text>
          <Text style={styles.codeItemDetail}>
            {formatDateTime(code.validFrom)} — {formatDateTime(code.validUntil)}
          </Text>
          <Text style={styles.codeItemDetail}>
            {code.useCount === 0
              ? 'Ainda não usada'
              : `Usada ${code.useCount} vez${code.useCount === 1 ? '' : 'es'}` +
                (code.lastUsedAt
                  ? ` · último uso ${formatDateTime(code.lastUsedAt)}`
                  : '')}
          </Text>
          {code.status !== 'revoked' ? (
            <Pressable
              style={styles.revokeButton}
              onPress={() => void revokeCode(code.id)}
              disabled={revokingId === code.id}
            >
              <Text style={styles.revokeButtonText}>
                {revokingId === code.id ? 'Revogando…' : 'Revogar'}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ))}
    </>
  );
}
