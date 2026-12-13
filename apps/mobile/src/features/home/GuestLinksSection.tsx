// Tela "Visitante" do morador (condomínio/residência, interface 1).
//
// Formulário, por esta ordem: NOME do visitante, WHATSAPP (número
// do visitante), EMAIL do visitante (opcional) e PERÍODO de validade
// como intervalo de datas (Válido de / Válido até, escolhidas pelo
// morador), e o botão ENVIAR o link. Os presets (2h/8h/24h/3 dias)
// são só atalhos opcionais que preenchem as datas do período
// (início = agora, fim = agora + duração); o que vai ao backend são
// sempre as datas explícitas (`validFrom`/`validUntil` em ISO). O
// número de WhatsApp NÃO vai ao backend — só é usado no lado do
// cliente para compor o link wa.me na hora de enviar. O EMAIL, quando
// preenchido, vai ao backend como `visitorEmail`: o backend tenta
// enviar o link por email e responde `emailSent` — true quando o
// email foi mesmo enviado, false quando o serviço de email não está
// configurado (nesse caso o link tem de ser partilhado manualmente,
// como sem email).
//
// O visitante abre o link e toca em "Abrir Portão", sem chamada e
// sem instalar o app. A URL completa só vem na resposta da criação
// — vive apenas no estado deste ecrã (nunca é guardada em
// AsyncStorage) e desaparece quando o utilizador sai do ecrã ou
// toca em "Já enviei". O link pode ser enviado por WhatsApp (número
// do visitante, opcional) ou pela partilha do sistema.
//
// Papéis com acesso: resident, resident_owner, org_admin, syndic.
// Se a API responder 401/403 na listagem, a secção esconde-se sem
// rebentar. Não há biblioteca de clipboard no projeto, por isso o
// botão "Copiar link" abre a partilha do sistema com a URL (o texto
// da URL também é selecionável, para copiar com pressão longa).
import { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  Linking,
  Pressable,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  ApiError,
  createGuestLink,
  listGuestLinks,
  revokeGuestLink,
  type CreatedGuestLink,
  type GuestLinkView,
} from '../../services/api';
import { styles } from '../../app/styles';
import { GradientButton } from '../../app/GradientButton';

const PRESETS: readonly {
  readonly id: string;
  readonly label: string;
  readonly ms: number;
}[] = [
  { id: '2h', label: '2 horas', ms: 2 * 60 * 60 * 1000 },
  { id: '8h', label: '8 horas', ms: 8 * 60 * 60 * 1000 },
  { id: '24h', label: '24 horas', ms: 24 * 60 * 60 * 1000 },
  { id: '72h', label: '3 dias', ms: 72 * 60 * 60 * 1000 },
];

const DEFAULT_PRESET_ID = '8h';

// Estilo local (só desta tela): a URL do link em destaque. Os
// restantes estilos vêm de `app/styles` como nas outras telas.
const guestLinkStyles = StyleSheet.create({
  url: {
    fontSize: 14,
    color: '#FFFFFF',
    marginVertical: 8,
    textAlign: 'center',
  },
});

const DATETIME_PATTERN = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/;

// Validação simples de email no cliente (o backend valida de novo e
// responde 400 quando inválido): tem de ter algo antes e depois do
// "@" e um ponto no domínio.
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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

/**
 * Formata uma Date para "AAAA-MM-DD HH:mm" (hora local do aparelho),
 * o formato que os campos de período aceitam.
 */
function formatDateTimeInput(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

/**
 * Validade legível em pt-BR: "válido até hoje, 21:00" / "válido até
 * amanhã, 09:00" / "válido até 02/12, 20:40" ("expirou …" quando já
 * passou).
 */
function formatValidUntil(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  const now = new Date();
  const expired = date.getTime() < now.getTime();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const startOfDate = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
  );
  const diffDays = Math.round(
    (startOfDate.getTime() - startOfToday.getTime()) / 86_400_000,
  );
  const time = date.toLocaleTimeString('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
  });
  const prefix = expired ? 'expirou' : 'válido até';
  if (diffDays === 0) {
    return `${prefix} hoje, ${time}`;
  }
  if (diffDays === 1) {
    return `${prefix} amanhã, ${time}`;
  }
  if (diffDays === -1) {
    return `${prefix} ontem, ${time}`;
  }
  const dayMonth = date.toLocaleDateString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
  });
  return `${prefix} ${dayMonth}, ${time}`;
}

/**
 * Normaliza o WhatsApp do visitante para o formato que o wa.me
 * espera: só dígitos, com código do país (55) e sem "+" nem zero
 * de tronco. O morador escreve o número como costuma — "(84)
 * 98765-4321", "0 84 98765-4321", "+55 84 98765-4321" — e todos
 * viram "5584987654321".
 *
 * A decisão é pelo COMPRIMENTO, nunca só pelo prefixo, porque 55
 * também é um DDD válido (Santa Maria/RS): um número local de
 * 10/11 dígitos começado por 55 é DDD 55 e ganha o 55 do país na
 * frente; só 12/13 dígitos começados por 55 já trazem o país.
 * Um zero inicial é tronco ("0" + DDD + número, ou "0" + 55 +
 * número) e sai antes da regra do comprimento; "00" é o prefixo
 * de chamada internacional ("0055…") e também sai. Comprimentos
 * fora de 10–13 (número incompleto ou de outro país já com o
 * código) voltam como dígitos, sem inventar prefixo — o wa.me
 * recusa e a partilha cai para o sistema, como hoje. A forma com
 * código de operadora ("0 21 84 …") não é tratada: é ambígua com
 * o tronco simples e rara num campo de WhatsApp.
 */
export function normalizeWhatsAppNumber(raw: string): string {
  let digits = raw.replace(/\D/g, '');
  if (digits.startsWith('00')) {
    digits = digits.slice(2);
  } else if (digits.startsWith('0')) {
    digits = digits.slice(1);
  }
  if (digits.length === 10 || digits.length === 11) {
    // Local com DDD (inclui DDD 55): falta o código do país.
    return `55${digits}`;
  }
  // 12/13 começados por 55 já têm o país; o resto volta como está.
  return digits;
}

function shareMessage(link: CreatedGuestLink): string {
  return (
    `Olá! Aqui está o seu link de convidado do MoraVoz: ${link.url} ` +
    `(${formatValidUntil(link.validUntil)}). Abra o link e toque em ` +
    `"Abrir Portão".`
  );
}

interface GuestLinksSectionProps {
  readonly token: string;
}

export function GuestLinksSection({ token }: GuestLinksSectionProps) {
  const [links, setLinks] = useState<readonly GuestLinkView[]>([]);
  const [allowed, setAllowed] = useState(true);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [visitorName, setVisitorName] = useState('');
  const [phone, setPhone] = useState('');
  // Email do visitante (opcional): só vai ao backend quando
  // preenchido; vazio mantém o fluxo manual de hoje.
  const [visitorEmail, setVisitorEmail] = useState('');
  // Período de validade: datas explícitas (Válido de / Válido até).
  // Os presets são atalhos opcionais que preenchem as datas (início
  // = agora, fim = agora + duração); editar uma data à mão desmarca
  // o preset. O período nasce pré-preenchido com o preset de 8h.
  const [presetId, setPresetId] = useState<string | null>(DEFAULT_PRESET_ID);
  const [explicitFrom, setExplicitFrom] = useState(() =>
    formatDateTimeInput(new Date()),
  );
  const [explicitUntil, setExplicitUntil] = useState(() =>
    formatDateTimeInput(
      new Date(Date.now() + (PRESETS[1]?.ms ?? 8 * 60 * 60 * 1000)),
    ),
  );
  const [formError, setFormError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<CreatedGuestLink | null>(null);
  // Email que foi enviado com o link criado (null quando o link foi
  // criado sem email): serve só para o texto do resultado — o estado
  // do formulário é limpo na criação, como o nome.
  const [createdVisitorEmail, setCreatedVisitorEmail] = useState<
    string | null
  >(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const loadLinks = useCallback(async () => {
    try {
      const listed = await listGuestLinks(token);
      setLinks(listed);
      setListError(null);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        // Papel sem acesso aos links: esconde a secção.
        setAllowed(false);
        return;
      }
      setListError('Não foi possível carregar os links de convidado.');
    }
  }, [token]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void loadLinks().finally(() => {
      if (!cancelled) {
        setLoading(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [loadLinks]);

  async function createLink() {
    setFormError(null);
    setActionError(null);
    const name = visitorName.trim();
    if (!name) {
      setFormError('Escreva o nome do visitante.');
      return;
    }
    // Email opcional: vazio = fluxo manual de hoje; preenchido tem
    // de ter formato válido (o backend rejeita com 400 se não tiver).
    const email = visitorEmail.trim();
    if (email && !EMAIL_PATTERN.test(email)) {
      setFormError('O email do visitante é inválido.');
      return;
    }
    // O período é sempre explícito (Válido de / Válido até): os
    // presets só preenchem os campos, nunca substituem as datas.
    const explicitFromValue = explicitFrom.trim();
    const explicitUntilValue = explicitUntil.trim();
    if (!explicitFromValue || !explicitUntilValue) {
      setFormError(
        'Preencha o período de validade (Válido de e Válido até) ou escolha uma duração rápida.',
      );
      return;
    }
    const parsedFrom = parseDateTimeInput(explicitFromValue);
    if (!parsedFrom) {
      setFormError(
        'A data de início é inválida. Usa o formato AAAA-MM-DD HH:mm (ex.: 2026-12-05 15:00).',
      );
      return;
    }
    const parsedUntil = parseDateTimeInput(explicitUntilValue);
    if (!parsedUntil) {
      setFormError(
        'A data de fim é inválida. Usa o formato AAAA-MM-DD HH:mm (ex.: 2026-12-06 18:00).',
      );
      return;
    }
    const fromIso = parsedFrom;
    const untilIso = parsedUntil;
    if (new Date(untilIso).getTime() <= new Date(fromIso).getTime()) {
      setFormError('A data de fim precisa ser depois da data de início.');
      return;
    }
    setCreating(true);
    try {
      const createdLink = await createGuestLink(token, {
        visitorName: name,
        validFrom: fromIso,
        validUntil: untilIso,
        ...(email ? { visitorEmail: email } : {}),
      });
      setCreated(createdLink);
      setCreatedVisitorEmail(email || null);
      setVisitorName('');
      setVisitorEmail('');
      await loadLinks();
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        setAllowed(false);
        return;
      }
      setFormError('Não foi possível criar o link. Tente novamente.');
    } finally {
      setCreating(false);
    }
  }

  async function revokeLink(linkId: string) {
    setActionError(null);
    setRevokingId(linkId);
    try {
      await revokeGuestLink(token, linkId);
      await loadLinks();
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        setAllowed(false);
        return;
      }
      setActionError('Não foi possível revogar o link. Tente novamente.');
    } finally {
      setRevokingId(null);
    }
  }

  function confirmRevoke(link: GuestLinkView) {
    Alert.alert(
      'Revogar link',
      `Revogar o link de ${link.visitorName}? Depois de revogado, o link deixa de funcionar.`,
      [
        { text: 'Cancelar', style: 'cancel' },
        {
          text: 'Revogar',
          style: 'destructive',
          onPress: () => void revokeLink(link.id),
        },
      ],
    );
  }

  async function shareSystem(message: string) {
    try {
      await Share.share({ message });
    } catch {
      setActionError('Não foi possível abrir o compartilhamento.');
    }
  }

  async function shareViaWhatsApp() {
    if (!created) {
      return;
    }
    const message = shareMessage(created);
    // wa.me exige código do país: normaliza "(84) 98765-4321",
    // "0 84 …" e "+55 84 …" para o mesmo "5584…" (ver
    // normalizeWhatsAppNumber). Sem número, partilha do sistema.
    const digits = normalizeWhatsAppNumber(phone);
    if (!digits) {
      // Sem número do visitante: abre a partilha do sistema.
      await shareSystem(message);
      return;
    }
    const waUrl = `https://wa.me/${digits}?text=${encodeURIComponent(message)}`;
    try {
      const supported = await Linking.canOpenURL(waUrl);
      if (supported) {
        await Linking.openURL(waUrl);
      } else {
        await shareSystem(message);
      }
    } catch {
      await shareSystem(message);
    }
  }

  if (!allowed) {
    return (
      <Text style={styles.bodyText}>
        O seu papel não permite criar links de convidado.
      </Text>
    );
  }

  const activeLinks = links.filter((link) => link.status === 'active');

  return (
    <>
      <Text style={styles.sectionTitle}>Visitante</Text>
      <Text style={styles.bodyText}>
        Crie um link para o visitante abrir o portão sem chamada — ele
        abre o link e toca em “Abrir Portão”. O link só funciona dentro
        da validade. Se você preencher o email do visitante, o link é
        enviado por email; senão, compartilhe-o por WhatsApp ou pela
        compartilhamento do sistema.
      </Text>

      {created ? (
        <View style={styles.codeBox}>
          <Text style={styles.label}>
            Link de {created.visitorName} ({formatValidUntil(created.validUntil)})
          </Text>
          <Text style={guestLinkStyles.url} selectable>
            {created.url}
          </Text>
          {created.emailSent === true && createdVisitorEmail ? (
            <Text style={styles.infoText}>
              Link enviado por email para {createdVisitorEmail}.
            </Text>
          ) : null}
          {created.emailSent === false && createdVisitorEmail ? (
            <Text style={styles.warningText}>
              O email não está configurado — compartilhe o link manualmente.
            </Text>
          ) : null}
          <Text style={styles.warningText}>
            Envie este link agora — ele só aparece uma vez. Depois que
            você sair desta tela, ele não volta a aparecer.
          </Text>
          <GradientButton
            label="Enviar por WhatsApp"
            onPress={() => void shareViaWhatsApp()}
          />
          <Pressable
            style={styles.buttonSecondary}
            onPress={() => void shareSystem(created.url)}
          >
            <Text style={styles.buttonSecondaryText}>Copiar link</Text>
          </Pressable>
          <Pressable
            style={styles.buttonSecondary}
            onPress={() => void shareSystem(shareMessage(created))}
          >
            <Text style={styles.buttonSecondaryText}>Compartilhar</Text>
          </Pressable>
          <Pressable
            style={styles.buttonSecondary}
            onPress={() => {
              setCreated(null);
              setCreatedVisitorEmail(null);
            }}
          >
            <Text style={styles.buttonSecondaryText}>Já enviei</Text>
          </Pressable>
        </View>
      ) : null}

      <Text style={styles.label}>Nome do visitante</Text>
      <TextInput
        style={styles.input}
        value={visitorName}
        onChangeText={setVisitorName}
        placeholder="Ex.: Maria Silva"
        autoCapitalize="words"
      />
      <Text style={styles.label}>WhatsApp do visitante (opcional)</Text>
      <TextInput
        style={styles.input}
        value={phone}
        onChangeText={setPhone}
        placeholder="(11) 98765-4321"
        keyboardType="phone-pad"
        autoCapitalize="none"
        autoCorrect={false}
      />
      <Text style={styles.label}>Email do visitante (opcional)</Text>
      <TextInput
        style={styles.input}
        value={visitorEmail}
        onChangeText={setVisitorEmail}
        placeholder="exemplo@email.com"
        keyboardType="email-address"
        autoCapitalize="none"
        autoCorrect={false}
      />
      <Text style={styles.label}>Período</Text>
      <View style={styles.chipRow}>
        {PRESETS.map((option) => (
          <Pressable
            key={option.id}
            style={[
              styles.chip,
              presetId === option.id ? styles.chipSelected : null,
            ]}
            onPress={() => {
              // Atalho opcional: preenche as datas do período
              // (início = agora, fim = agora + duração).
              const now = new Date();
              setPresetId(option.id);
              setExplicitFrom(formatDateTimeInput(now));
              setExplicitUntil(
                formatDateTimeInput(new Date(now.getTime() + option.ms)),
              );
            }}
          >
            <Text
              style={[
                styles.chipText,
                presetId === option.id ? styles.chipTextSelected : null,
              ]}
            >
              {option.label}
            </Text>
          </Pressable>
        ))}
      </View>
      <Text style={styles.label}>Válido de</Text>
      <TextInput
        style={styles.input}
        value={explicitFrom}
        onChangeText={(value) => {
          setExplicitFrom(value);
          setPresetId(null);
        }}
        placeholder="AAAA-MM-DD HH:mm"
        autoCapitalize="none"
        autoCorrect={false}
      />
      <Text style={styles.label}>Válido até</Text>
      <TextInput
        style={styles.input}
        value={explicitUntil}
        onChangeText={(value) => {
          setExplicitUntil(value);
          setPresetId(null);
        }}
        placeholder="AAAA-MM-DD HH:mm"
        autoCapitalize="none"
        autoCorrect={false}
      />
      {formError ? (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{formError}</Text>
        </View>
      ) : null}
      <GradientButton
        label={creating ? 'Enviando…' : 'Enviar link'}
        onPress={() => void createLink()}
        disabled={creating}
      />

      {loading ? <Text>Carregando links de convidado…</Text> : null}
      {listError ? (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{listError}</Text>
        </View>
      ) : null}
      {actionError ? (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{actionError}</Text>
        </View>
      ) : null}
      {!loading && !listError && activeLinks.length === 0 ? (
        <Text style={styles.bodyText}>
          Nenhum link de convidado ativo.
        </Text>
      ) : null}
      {activeLinks.map((link) => (
        <View key={link.id} style={styles.codeItem}>
          <Text style={styles.codeItemTitle}>{link.visitorName}</Text>
          <Text style={styles.codeItemDetail}>
            {formatValidUntil(link.validUntil)}
          </Text>
          <Text style={styles.codeItemDetail}>
            {link.useCount === 0
              ? 'Ainda não usado'
              : `Usado ${link.useCount} vez${link.useCount === 1 ? '' : 'es'}`}
          </Text>
          <Pressable
            style={styles.revokeButton}
            onPress={() => confirmRevoke(link)}
            disabled={revokingId === link.id}
          >
            <Text style={styles.revokeButtonText}>
              {revokingId === link.id ? 'Revogando…' : 'Revogar'}
            </Text>
          </Pressable>
        </View>
      ))}
    </>
  );
}
