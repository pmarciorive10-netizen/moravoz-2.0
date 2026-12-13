import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { MembershipRole } from '../auth/auth.types';
import {
  optionalImageUrl,
  requiredTrimmedString,
  validateCreateGateDeviceInput,
  validateUpdateGateDeviceInput,
  type ActivationType,
  type CreateGateDeviceInput,
  type GateDeviceProvider,
  type OrganizationView,
  type UpdateGateDeviceInput,
} from '../admin/admin.types';
import type { GateOnlineState } from '../gate/tuya-presence.service';
import { STANDARD_UUID_REGEX } from '../tenancy/tenancy.constants';

/**
 * Painel de gestão por imóvel do administrador do imóvel (passo 3).
 *
 * O painel é SEMPRE do imóvel da sessão (`org_admin`/`syndic`):
 * nenhum endpoint recebe o imóvel na URL, no corpo nem na query —
 * o tenant vem da sessão validada (`withTenantAdminSession`).
 */

// ---------------------------------------------------------------------------
// Moradores (vínculos do imóvel)
// ---------------------------------------------------------------------------

/** Um vínculo do imóvel, com o nome/email da conta e a unidade. */
export interface TenantMemberView {
  /**
   * Id do VÍNCULO (não da conta): a mesma conta pode ter vários
   * vínculos no imóvel (ex.: morador no app e administrador na
   * web), e remover atua sobre um vínculo concreto.
   */
  readonly membershipId: string;
  readonly userId: string;
  readonly fullName: string;
  readonly email: string;
  readonly role: MembershipRole;
  readonly unitId: string | null;
  readonly unitCode: string | null;
  /** `active` (membro) ou `invited` (convite pendente). */
  readonly status: string;
}

// ---------------------------------------------------------------------------
// Remover morador (vínculo -> `revoked`, nunca apagado)
// ---------------------------------------------------------------------------

/**
 * Papéis que o administrador/síndico/técnico do imóvel pode
 * remover pelo painel de gestão: só moradores. Remover
 * administrador, síndico, porteiro ou técnico é do dono do
 * MoraVoz (painel do proprietário) — por este caminho o imóvel
 * nunca fica sem `org_admin`.
 */
export const REMOVABLE_MEMBER_ROLES = [
  'resident_owner',
  'resident',
  'dependent',
] as const;

export function isRemovableMemberRole(role: string): boolean {
  return (REMOVABLE_MEMBER_ROLES as readonly string[]).includes(role);
}

/** Resultado de remover um morador (idempotente). */
export interface RemoveMemberResult {
  readonly removed: true;
  /** `true` quando o vínculo já estava revogado (pedido repetido). */
  readonly alreadyRemoved: boolean;
  readonly membershipId: string;
  readonly userId: string;
  readonly fullName: string;
  readonly role: MembershipRole;
}

/**
 * Id de vínculo vindo do caminho: malformado responde 404 (como
 * inexistente ou de outro imóvel), nunca 500 — um id não-UUID
 * nunca chega à coluna UUID.
 */
export function requireMemberPathId(value: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!STANDARD_UUID_REGEX.test(trimmed)) {
    throw new NotFoundException('Morador não encontrado.');
  }
  return trimmed.toLowerCase();
}

/** Resumo do imóvel do painel (a mesma forma do painel do dono). */
export type TenantOrganizationView = OrganizationView;

// ---------------------------------------------------------------------------
// Pontos de chamada QR (pontos de entrada do imóvel)
// ---------------------------------------------------------------------------

/** Um ponto de chamada QR com o módulo padrão atual, se houver. */
export interface QrCallPointView {
  readonly id: string;
  readonly label: string;
  /** `condominium_entrance` (portaria) ou `unit_direct` (unidade). */
  readonly pointScope: 'condominium_entrance' | 'unit_direct';
  readonly unitId: string | null;
  readonly unitCode: string | null;
  /** Módulo padrão do ponto (`null` = o mais antigo do imóvel). */
  readonly defaultGateDeviceId: string | null;
  readonly defaultGateDeviceName: string | null;
  readonly status: string;
}

/**
 * Corpo de `PATCH /tenant/qr-points/:pointId/default-device`.
 * `deviceId: null` limpa o padrão do ponto (o portão passa a usar
 * o módulo mais antigo do imóvel, como antes).
 */
export function validateSetQrPointDefaultDeviceInput(
  body: unknown,
): { deviceId: string | null } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestException('O corpo do pedido precisa ser um objeto JSON.');
  }
  const deviceId = (body as Record<string, unknown>).deviceId;
  if (deviceId === undefined || deviceId === null) {
    return { deviceId: null };
  }
  if (typeof deviceId !== 'string') {
    throw new BadRequestException(
      'O campo "deviceId" precisa ser um identificador de módulo.',
    );
  }
  const trimmed = deviceId.trim();
  if (trimmed.length === 0) {
    return { deviceId: null };
  }
  if (!STANDARD_UUID_REGEX.test(trimmed)) {
    throw new BadRequestException(
      'O campo "deviceId" precisa ser um identificador de módulo válido.',
    );
  }
  return { deviceId: trimmed.toLowerCase() };
}

// ---------------------------------------------------------------------------
// QR fixo do imóvel (imagem guardada)
// ---------------------------------------------------------------------------

/** Tamanho máximo aceite da imagem do QR fixo (data URL PNG). */
export const QR_IMAGE_DATA_URL_MAX_LENGTH = 300_000;

/**
 * Imagem do QR fixo (`qrImageDataUrl`): tem de ser um data URL PNG
 * em base64, com payload base64 válido e dentro do tamanho máximo —
 * senão 400. As mesmas regras do painel do dono
 * (`AdminService.parseQrImageDataUrl`).
 */
export function validateSaveQrImageInput(body: unknown): string {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestException('O corpo do pedido precisa ser um objeto JSON.');
  }
  const dataUrl = (body as Record<string, unknown>).qrImageDataUrl;
  if (typeof dataUrl !== 'string' || dataUrl.length === 0) {
    throw new BadRequestException('O campo "qrImageDataUrl" é obrigatório.');
  }
  const prefix = 'data:image/png;base64,';
  if (!dataUrl.startsWith(prefix)) {
    throw new BadRequestException(
      'O campo "qrImageDataUrl" precisa ser uma imagem PNG em data URL.',
    );
  }
  if (dataUrl.length > QR_IMAGE_DATA_URL_MAX_LENGTH) {
    throw new BadRequestException('A imagem do QR é grande demais para salvar.');
  }
  const payload = dataUrl.slice(prefix.length);
  if (
    payload.length === 0 ||
    payload.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(payload)
  ) {
    throw new BadRequestException(
      'O campo "qrImageDataUrl" precisa ser uma imagem PNG em base64 válida.',
    );
  }
  return dataUrl;
}

// ---------------------------------------------------------------------------
// Editar dados do imóvel (nome, endereço, foto da entrada)
// ---------------------------------------------------------------------------

/**
 * O administrador do imóvel (`org_admin`/`syndic`) e o técnico
 * atribuído pelo dono editam SÓ nome, endereço e foto da entrada
 * (`entrance_photo_url`, a foto que o app do morador mostra; o
 * logótipo continua a ser do dono). Tipo, plano, estado, slug,
 * fuso, coordenadas e estrutura de unidades NÃO são editáveis por
 * este caminho: qualquer campo fora da lista aceite responde 400
 * (nunca é ignorado em silêncio), para um pedido malformado não
 * parecer que resultou.
 *
 * O endereço chega estruturado (`addressParts`: rua, número,
 * bairro, cidade, UF — o mesmo formulário do painel do dono) e é
 * composto aqui na mesma string de sempre
 * ("Rua, Número - Bairro, Cidade - UF", partes vazias omitidas),
 * gravada em `organizations.address` (máx. 500). Partes todas
 * vazias limpam o endereço (`null`). A UF, quando vem, tem de ser
 * uma das 27 — o formulário do dono só oferece essas.
 *
 * A foto reutiliza a validação do painel do dono
 * (`optionalImageUrl`): URL http/https ou data URL
 * JPEG/PNG/WebP/GIF até 300 000 caracteres (o painel comprime no
 * navegador); `null`/vazio remove a foto. Sem serviço de
 * armazenamento novo: a imagem continua embutida na coluna.
 */

/** UFs brasileiras aceites no endereço estruturado. */
export const BRAZILIAN_UFS = [
  'AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT',
  'MS', 'MG', 'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO',
  'RR', 'SC', 'SP', 'SE', 'TO',
] as const;

/** Endereço estruturado do formulário (partes opcionais). */
export interface TenantAddressPartsInput {
  readonly street?: string | null;
  readonly number?: string | null;
  readonly neighborhood?: string | null;
  readonly city?: string | null;
  readonly state?: string | null;
}

/** Edição validada do imóvel (só os campos presentes mudam). */
export interface UpdateTenantOrganizationInput {
  readonly name?: string;
  /** Endereço já composto; `null` limpa. */
  readonly address?: string | null;
  /** Foto da entrada; `null` remove. */
  readonly entrancePhotoUrl?: string | null;
}

const EDITABLE_ORGANIZATION_FIELDS = [
  'name',
  'addressParts',
  'entrancePhotoUrl',
] as const;

const ADDRESS_PART_LIMITS: Readonly<Record<string, number>> = {
  street: 200,
  number: 20,
  neighborhood: 120,
  city: 120,
};

const ADDRESS_PART_LABELS: Readonly<Record<string, string>> = {
  street: 'rua',
  number: 'número',
  neighborhood: 'bairro',
  city: 'cidade',
  state: 'estado (UF)',
};

/**
 * Compõe o endereço estruturado na string gravada — o mesmo
 * formato do `composeAddress` do painel do dono
 * ("Rua, Número - Bairro, Cidade - UF", omitindo vazios).
 * Devolve `null` quando está tudo vazio.
 */
export function composeTenantAddress(
  parts: Required<{ [K in keyof TenantAddressPartsInput]: string }>,
): string | null {
  let out = parts.street;
  if (parts.number) out += out ? `, ${parts.number}` : parts.number;
  if (parts.neighborhood) {
    out += out ? ` - ${parts.neighborhood}` : parts.neighborhood;
  }
  if (parts.city) out += out ? `, ${parts.city}` : parts.city;
  if (parts.state) out += out ? ` - ${parts.state}` : parts.state;
  return out.length > 0 ? out : null;
}

function parseAddressParts(value: unknown): string | null {
  if (value === null) {
    return null;
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new BadRequestException(
      'O campo "endereço" precisa ser um objeto com rua, número, bairro, cidade e estado (UF).',
    );
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!(key in ADDRESS_PART_LABELS)) {
      throw new BadRequestException(
        `O campo "${key}" não faz parte do endereço.`,
      );
    }
  }
  const parts = {
    street: '',
    number: '',
    neighborhood: '',
    city: '',
    state: '',
  };
  for (const key of Object.keys(parts) as (keyof typeof parts)[]) {
    const raw = record[key];
    if (raw === undefined || raw === null) {
      continue;
    }
    if (typeof raw !== 'string') {
      throw new BadRequestException(
        `O campo "${ADDRESS_PART_LABELS[key]}" do endereço precisa ser texto.`,
      );
    }
    const trimmed = raw.trim();
    if (key === 'state') {
      const uf = trimmed.toUpperCase();
      if (
        uf.length > 0 &&
        !(BRAZILIAN_UFS as readonly string[]).includes(uf)
      ) {
        throw new BadRequestException(
          'O campo "estado (UF)" do endereço precisa ser uma UF válida (ex.: RN).',
        );
      }
      parts.state = uf;
      continue;
    }
    const limit = ADDRESS_PART_LIMITS[key] as number;
    if (trimmed.length > limit) {
      throw new BadRequestException(
        `O campo "${ADDRESS_PART_LABELS[key]}" do endereço é longo demais (máx. ${limit}).`,
      );
    }
    parts[key] = trimmed;
  }
  const composed = composeTenantAddress(parts);
  if (composed !== null && composed.length > 500) {
    throw new BadRequestException(
      'O endereço é longo demais (máx. 500 caracteres).',
    );
  }
  return composed;
}

/**
 * Corpo de `PATCH /tenant/organization`. Só `name`,
 * `addressParts` e `entrancePhotoUrl` são aceites — tipo, plano,
 * estado e qualquer outro campo respondem 400 sem tocar no
 * imóvel. Pelo menos um campo tem de vir.
 */
export function validateUpdateTenantOrganizationInput(
  body: unknown,
): UpdateTenantOrganizationInput {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestException('O corpo do pedido precisa ser um objeto JSON.');
  }
  const record = body as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!(EDITABLE_ORGANIZATION_FIELDS as readonly string[]).includes(key)) {
      throw new BadRequestException(
        `O campo "${key}" não pode ser alterado pelo administrador do imóvel. Só nome, endereço e foto da entrada são editáveis aqui; o resto é do dono do MoraVoz.`,
      );
    }
  }
  const patch: {
    name?: string;
    address?: string | null;
    entrancePhotoUrl?: string | null;
  } = {};
  if (record.name !== undefined) {
    patch.name = requiredTrimmedString(record.name, 'nome', 2, 160);
  }
  if (record.addressParts !== undefined) {
    patch.address = parseAddressParts(record.addressParts);
  }
  if (record.entrancePhotoUrl !== undefined) {
    patch.entrancePhotoUrl = optionalImageUrl(
      record.entrancePhotoUrl,
      'foto da entrada',
    );
  }
  if (Object.keys(patch).length === 0) {
    throw new BadRequestException(
      'Nada para atualizar: indique nome, endereço ou foto da entrada.',
    );
  }
  return patch;
}

// ---------------------------------------------------------------------------
// Registar módulo do portão pelo painel do imóvel
// ---------------------------------------------------------------------------

/**
 * O técnico/instalador (e o administrador/síndico, a mesma
 * superfície de gestão) regista um módulo do portão diretamente no
 * imóvel que atende — até aqui só o dono registava, e o passo 3
 * deixou isto de fora porque o formulário não tinha os campos de
 * hardware. A validação é EXATAMENTE a do caminho do dono
 * (`validateCreateGateDeviceInput`, partilhada, nunca duplicada):
 * nome, identificador de hardware, provedor (`mqtt` = ESP32,
 * `tuya` = EWS 222), device id + canal Tuya com a coerência
 * canal↔relé, acionamento e pulso.
 *
 * Diferenças deliberadas face ao corpo do dono:
 * - Lista branca de campos: qualquer campo fora dela responde 400
 *   (nunca ignorado em silêncio). Em particular, credenciais nunca
 *   são aceites aqui — as credenciais Tuya são da plataforma
 *   (variáveis de ambiente do backend), nunca por módulo nem por
 *   formulário; e nenhum campo pode indicar outro imóvel (o
 *   tenant vem sempre da sessão).
 * - Num módulo Tuya sem `hardwareUid` explícito, o identificador
 *   de hardware é o próprio device id da Tuya. É o que faz a
 *   unicidade global de `hardware_uid` (migration 0001) impedir o
 *   mesmo aparelho Tuya registado em dois imóveis — a coluna
 *   `tuya_device_id` não tem unicidade própria e o RLS não deixa
 *   um tenant ver módulos de outro para verificar à mão.
 * - Num módulo Tuya sem `relayChannel`, o canal do relé deriva do
 *   canal Tuya (`switch_2` → canal 2), que é a coerência que o
 *   validador partilhado exige de qualquer forma.
 *
 * O módulo nasce em `provisioning`, como no registo pelo dono:
 * aparece na lista do imóvel, pode ser o módulo padrão de um
 * ponto QR, e a ativação continua a ser do dono no painel do
 * proprietário. Remover/desativar módulos continua a ser só do
 * dono (a especificação: o instalador adiciona, não apaga).
 */

/** Um módulo do portão na vista do painel do imóvel (criação/edição). */
export interface TenantGateDeviceView {
  readonly id: string;
  readonly name: string;
  readonly deviceCode: string;
  readonly provider: GateDeviceProvider;
  readonly status: string;
  readonly online: boolean;
  readonly onlineState: GateOnlineState;
  readonly lastSeenAt: string | null;
  /** Campos editáveis pelo painel do imóvel (item 4). */
  readonly tuyaSwitchCode: string | null;
  readonly activationType: ActivationType;
  readonly relayChannel: number;
  readonly pulseDurationMs: number;
  readonly wifiSsid: string | null;
}

/**
 * Edição de módulo pelo painel do imóvel (item 4): só os campos
 * seguros de instalação — nome, canal (Tuya `switch_1`/`switch_2`
 * ou canal do relé MQTT), tipo de acionamento, duração do pulso e
 * rede Wi-Fi (nome). A identidade do hardware NÃO se edita aqui
 * (provedor, device id da Tuya, identificador de hardware, código
 * do módulo): a unicidade global de `hardware_uid` e a coerência
 * provedor↔aparelho só são garantidas no registo, por isso trocar
 * de aparelho é registar um módulo novo (e o dono remove o
 * antigo). Estado (ativar/desativar/remover) continua só do dono.
 */
export type UpdateTenantGateDeviceInput = Pick<
  UpdateGateDeviceInput,
  | 'name'
  | 'tuyaSwitchCode'
  | 'activationType'
  | 'relayChannel'
  | 'pulseDurationMs'
  | 'wifiSsid'
>;

const UPDATE_TENANT_GATE_DEVICE_FIELDS = [
  'name',
  'tuyaSwitchCode',
  'activationType',
  'relayChannel',
  'pulseDurationMs',
  'wifiSsid',
] as const;

/**
 * Valida o corpo de `PATCH /tenant/gate-devices/:deviceId`: lista
 * branca estrita (qualquer outro campo — identidade de hardware,
 * estado, credenciais, tenant — responde 400) e depois a
 * validação partilhada do caminho do dono, sem alterações. Num
 * canal Tuya sem `relayChannel`, o canal do relé deriva do canal
 * (`switch_2` → 2), a coerência que o serviço confirma sobre a
 * linha fundida.
 */
export function validateUpdateTenantGateDeviceInput(
  body: unknown,
): UpdateTenantGateDeviceInput {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestException('O corpo do pedido precisa ser um objeto JSON.');
  }
  const record = { ...(body as Record<string, unknown>) };
  for (const key of Object.keys(record)) {
    if (!(UPDATE_TENANT_GATE_DEVICE_FIELDS as readonly string[]).includes(key)) {
      throw new BadRequestException(
        `O campo "${key}" não é aceito na edição de módulo pelo painel do imóvel. ` +
          'A identidade do hardware e o estado do módulo não se editam aqui — ' +
          'para trocar de aparelho, cadastre um módulo novo.',
      );
    }
  }
  if (
    (record.relayChannel === undefined || record.relayChannel === null) &&
    typeof record.tuyaSwitchCode === 'string'
  ) {
    const match = /^switch_([1-9][0-9]?)$/.exec(record.tuyaSwitchCode.trim());
    if (match) {
      record.relayChannel = Number(match[1]);
    }
  }
  return validateUpdateGateDeviceInput(record);
}

const CREATE_GATE_DEVICE_FIELDS = [
  'name',
  'deviceCode',
  'hardwareUid',
  'deviceType',
  'provider',
  'tuyaDeviceId',
  'tuyaSwitchCode',
  'activationType',
  'relayChannel',
  'pulseDurationMs',
  'wifiSsid',
  'firmwareVersion',
] as const;

/**
 * Valida o corpo de `POST /tenant/gate-devices`: lista branca de
 * campos + predefinições do formulário do imóvel, e depois a
 * validação partilhada do caminho do dono, sem alterações.
 */
export function validateCreateTenantGateDeviceInput(
  body: unknown,
): CreateGateDeviceInput {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestException('O corpo do pedido precisa ser um objeto JSON.');
  }
  const record = { ...(body as Record<string, unknown>) };
  for (const key of Object.keys(record)) {
    if (!(CREATE_GATE_DEVICE_FIELDS as readonly string[]).includes(key)) {
      throw new BadRequestException(
        `O campo "${key}" não é aceito no cadastro de módulo pelo painel do imóvel. ` +
          'Credenciais nunca vão no formulário (são da plataforma) e o imóvel vem sempre da sessão.',
      );
    }
  }
  if (record.provider === 'tuya') {
    const hardwareUid =
      typeof record.hardwareUid === 'string' ? record.hardwareUid.trim() : '';
    const tuyaDeviceId =
      typeof record.tuyaDeviceId === 'string' ? record.tuyaDeviceId.trim() : '';
    if (hardwareUid.length === 0 && tuyaDeviceId.length > 0) {
      record.hardwareUid = tuyaDeviceId;
    }
    if (
      (record.relayChannel === undefined || record.relayChannel === null) &&
      typeof record.tuyaSwitchCode === 'string'
    ) {
      const match = /^switch_([1-9][0-9]?)$/.exec(record.tuyaSwitchCode.trim());
      if (match) {
        record.relayChannel = Number(match[1]);
      }
    }
  }
  return validateCreateGateDeviceInput(record);
}
