import { BadRequestException } from '@nestjs/common';

/**
 * Tipos de imóvel do painel do proprietário (`organizations.organization_type`).
 * Só estes três são usados pelo painel; os outros três valores do CHECK
 * (`residential_complex`, `commercial_building`, `enterprise`) são herança
 * da migration 0001 e não aparecem no cadastro do dono.
 */
export const ORGANIZATION_TYPES = [
  'condominium',
  'residence',
  'seasonal_house',
] as const;

export type OrganizationType = (typeof ORGANIZATION_TYPES)[number];

export const ORGANIZATION_TYPE_LABELS: Record<OrganizationType, string> = {
  condominium: 'Condomínio',
  residence: 'Residência',
  seasonal_house: 'Casa de temporada',
};

export function isOrganizationType(value: unknown): value is OrganizationType {
  return (
    typeof value === 'string' &&
    (ORGANIZATION_TYPES as readonly string[]).includes(value)
  );
}

/** Planos comerciais (`organizations.plan`). Limites e preços ainda por formalizar. */
export const PLANS = ['basic', 'professional', 'business'] as const;

export type Plan = (typeof PLANS)[number];

export const PLAN_LABELS: Record<Plan, string> = {
  basic: 'Básico',
  professional: 'Profissional',
  business: 'Empresarial',
};

export function isPlan(value: unknown): value is Plan {
  return (
    typeof value === 'string' && (PLANS as readonly string[]).includes(value)
  );
}

/** Tipos de acionamento do portão (`gate_devices.activation_type`). */
export const ACTIVATION_TYPES = [
  'dry_contact_pulse',
  'active_pulse',
  'ppa_motor',
] as const;

export type ActivationType = (typeof ACTIVATION_TYPES)[number];

export const ACTIVATION_TYPE_LABELS: Record<ActivationType, string> = {
  dry_contact_pulse: 'Pulso contato seco',
  active_pulse: 'Pulso ativo · eletroímã',
  ppa_motor: 'Motor PPA',
};

export function isActivationType(value: unknown): value is ActivationType {
  return (
    typeof value === 'string' &&
    (ACTIVATION_TYPES as readonly string[]).includes(value)
  );
}

/** Tipos de hardware (`gate_devices.device_type`, valores da 0001 + 0016). */
export const DEVICE_TYPES = [
  'esp32_relay',
  'esp32_intercom_bridge',
  'access_controller',
  'tuya_switch',
] as const;

export type DeviceType = (typeof DEVICE_TYPES)[number];

export function isDeviceType(value: unknown): value is DeviceType {
  return (
    typeof value === 'string' &&
    (DEVICE_TYPES as readonly string[]).includes(value)
  );
}

/**
 * Provedores de comando do portão (`gate_devices.provider`, migration
 * 0016): `mqtt` = módulo ESP32 pelo broker MQTT; `tuya` = Intelbras
 * EWS 222 pela Tuya Cloud API.
 */
export const GATE_DEVICE_PROVIDERS = ['mqtt', 'tuya'] as const;

export type GateDeviceProvider = (typeof GATE_DEVICE_PROVIDERS)[number];

export function isGateDeviceProvider(
  value: unknown,
): value is GateDeviceProvider {
  return (
    typeof value === 'string' &&
    (GATE_DEVICE_PROVIDERS as readonly string[]).includes(value)
  );
}

/** Código de canal Tuya (`gate_devices.tuya_switch_code`). */
export const TUYA_SWITCH_CODE_PATTERN = /^switch_[1-9][0-9]?$/;

export function isTuyaSwitchCode(value: unknown): value is string {
  return typeof value === 'string' && TUYA_SWITCH_CODE_PATTERN.test(value);
}

/**
 * Estados de módulo que o dono pode definir por PATCH. `revoked` NÃO
 * está aqui: a remoção é `DELETE /admin/.../devices/:id`, que revoga.
 */
export const EDITABLE_DEVICE_STATUSES = [
  'provisioning',
  'active',
  'maintenance',
  'disabled',
] as const;

export type EditableDeviceStatus = (typeof EDITABLE_DEVICE_STATUSES)[number];

export function isEditableDeviceStatus(
  value: unknown,
): value is EditableDeviceStatus {
  return (
    typeof value === 'string' &&
    (EDITABLE_DEVICE_STATUSES as readonly string[]).includes(value)
  );
}

/** Categorias do Relatório (`admin_audit_log.category`). */
export const AUDIT_CATEGORIES = ['add', 'edit', 'remove'] as const;

export type AuditCategory = (typeof AUDIT_CATEGORIES)[number];

export function isAuditCategory(value: unknown): value is AuditCategory {
  return (
    typeof value === 'string' &&
    (AUDIT_CATEGORIES as readonly string[]).includes(value)
  );
}

// ---------------------------------------------------------------------------
// Vistas públicas (o que a API devolve)
// ---------------------------------------------------------------------------

export interface OrganizationView {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly type: OrganizationType;
  readonly status: string;
  readonly timezone: string;
  readonly logoUrl: string | null;
  readonly address: string | null;
  readonly latitude: number | null;
  readonly longitude: number | null;
  readonly plan: Plan;
  readonly entrancePhotoUrl: string | null;
  readonly declaredUnitCount: number | null;
  /** Nº real de unidades registadas (`units`); `null` quando não há nenhuma. */
  readonly unitCount: number;
  readonly residentCount: number;
  readonly deviceCount: number;
  readonly onlineDeviceCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface GateDeviceView {
  readonly id: string;
  readonly organizationId: string;
  readonly name: string;
  readonly deviceCode: string;
  readonly hardwareUid: string;
  readonly deviceType: DeviceType;
  /** Provedor de comando (`mqtt` = ESP32; `tuya` = EWS 222). */
  readonly provider: GateDeviceProvider;
  /** Device id da Tuya (`tuya` apenas; `null` quando `mqtt`). */
  readonly tuyaDeviceId: string | null;
  /** Canal Tuya (`switch_1`/`switch_2`; `null` quando `mqtt`). */
  readonly tuyaSwitchCode: string | null;
  readonly activationType: ActivationType;
  readonly relayChannel: number;
  readonly pulseDurationMs: number;
  readonly wifiSsid: string | null;
  readonly firmwareVersion: string | null;
  readonly status: string;
  /**
   * Online = `status = 'active'` E visto nos últimos 5 minutos
   * (`last_seen_at`). Sem hardware ligado, os módulos ficam offline —
   * a resposta diz isso com honestidade, nunca inventa online.
   */
  readonly online: boolean;
  readonly lastSeenAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AdminAuditLogEntry {
  readonly id: string;
  readonly category: AuditCategory;
  readonly action: string;
  readonly entityType: 'organization' | 'gate_device' | 'access_code';
  readonly entityId: string | null;
  readonly entityName: string;
  readonly details: string | null;
  readonly actorUserId: string;
  readonly actorName: string;
  readonly actorRole: string;
  readonly createdAt: string;
}

/**
 * Convite QR fixo do imóvel (o que a emissão devolve): o token em
 * claro UMA ÚNICA VEZ e o URL da página do visitante
 * (`/?convite=<token>` como path — o frontend prefixa a origem da
 * página do visitante). O token nunca é guardado — só o hash SHA-256
 * fica em `unit_invitations`. Mesmo formato do convite fixo da casa
 * de temporada (`SeasonalInvitation`).
 */
export interface SeasonalInvitation {
  readonly token: string;
  readonly url: string;
}

/** Convite QR fixo do imóvel — mesmo formato do convite fixo da casa de temporada. */
export type QrInvitation = SeasonalInvitation;

/** Estado do convite QR fixo do imóvel (o token nunca é devolvido aqui). */
export interface QrInvitationStatus {
  readonly exists: boolean;
  readonly expiresAt: string | null;
  /**
   * Imagem do QR fixo (PNG em data URL) guardada na geração, ou `null`
   * quando ainda não foi guardada (QR gerado antes da 0017). O painel
   * mostra-a e envia-a sem gerar um QR novo; o token em claro continua
   * sem nunca ser devolvido.
   */
  readonly qrImageDataUrl: string | null;
}

/** Tipos de unidade (`units.unit_type`, valores da 0001). */
export const UNIT_TYPES = [
  'apartment',
  'house',
  'lot',
  'commercial_room',
  'common_area',
] as const;

export type UnitType = (typeof UNIT_TYPES)[number];

export function isUnitType(value: unknown): value is UnitType {
  return (
    typeof value === 'string' &&
    (UNIT_TYPES as readonly string[]).includes(value)
  );
}

export interface CreateUnitInput {
  readonly code: string;
  readonly blockLabel: string | null;
  readonly floorLabel: string | null;
  readonly unitType: UnitType;
}

export interface AdminSummary {
  readonly condominiums: number;
  readonly residences: number;
  readonly seasonalHouses: number;
  readonly totalOrganizations: number;
  readonly devicesOnline: number;
  readonly devicesOffline: number;
  readonly devicesTotal: number;
  /** Eventos de auditoria do dia de hoje (America/Sao_Paulo). */
  readonly auditEventsToday: number;
}

// ---------------------------------------------------------------------------
// Entradas validadas
// ---------------------------------------------------------------------------

export interface CreateOrganizationInput {
  readonly name: string;
  readonly type: OrganizationType;
  readonly plan: Plan;
  readonly logoUrl: string | null;
  readonly address: string | null;
  readonly latitude: number | null;
  readonly longitude: number | null;
  readonly entrancePhotoUrl: string | null;
  readonly declaredUnitCount: number | null;
  readonly documentNumber: string | null;
  readonly timezone: string;
}

export interface UpdateOrganizationInput {
  readonly name?: string;
  readonly plan?: Plan;
  readonly logoUrl?: string | null;
  readonly address?: string | null;
  readonly latitude?: number | null;
  readonly longitude?: number | null;
  readonly entrancePhotoUrl?: string | null;
  readonly declaredUnitCount?: number | null;
  readonly status?: 'active' | 'suspended';
}

export interface CreateGateDeviceInput {
  readonly name: string;
  readonly deviceCode: string | null;
  readonly hardwareUid: string;
  readonly deviceType: DeviceType;
  readonly provider: GateDeviceProvider;
  readonly tuyaDeviceId: string | null;
  readonly tuyaSwitchCode: string | null;
  readonly activationType: ActivationType;
  readonly relayChannel: number;
  readonly pulseDurationMs: number;
  readonly wifiSsid: string | null;
  readonly firmwareVersion: string | null;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

export interface UpdateGateDeviceInput {
  readonly name?: string;
  readonly provider?: GateDeviceProvider;
  readonly tuyaDeviceId?: string | null;
  readonly tuyaSwitchCode?: string | null;
  readonly activationType?: ActivationType;
  readonly relayChannel?: number;
  readonly pulseDurationMs?: number;
  readonly wifiSsid?: string | null;
  readonly firmwareVersion?: string | null;
  readonly status?: EditableDeviceStatus;
}

// ---------------------------------------------------------------------------
// Validação de entrada (400 com mensagem legível; nunca vaza SQL)
// ---------------------------------------------------------------------------

function badRequest(message: string): BadRequestException {
  return new BadRequestException(message);
}

function optionalTrimmedString(
  value: unknown,
  field: string,
  maxLength: number,
): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw badRequest(`O campo "${field}" tem de ser texto.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length > maxLength) {
    throw badRequest(`O campo "${field}" é demasiado longo (máx. ${maxLength}).`);
  }
  return trimmed;
}

/**
 * Tamanho máximo de uma imagem do imóvel (logótipo / foto da entrada):
 * o painel comprime no navegador até a data URL ficar abaixo de ~300 KB;
 * o CHECK do banco (migration 0019) aceita até 400 000 caracteres, com
 * folga para o prefixo `data:image/…;base64,`.
 */
export const IMAGE_URL_MAX_LENGTH = 300000;

/** Data URLs de imagem aceites (`data:image/jpeg|png|webp|gif;base64,…`). */
const IMAGE_DATA_URL_PATTERN = /^data:image\/(jpeg|png|webp|gif);base64,/;

/**
 * URL de imagem do imóvel: URL http/https ou imagem embutida
 * (`data:image/…;base64,…`, do upload do dispositivo). Qualquer outro
 * esquema (ex.: `ftp:`, `javascript:`, `data:text/…`) é rejeitado —
 * nunca gravar texto arbitrário nestas colunas.
 */
function optionalImageUrl(value: unknown, field: string): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw badRequest(`O campo "${field}" tem de ser texto.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length > IMAGE_URL_MAX_LENGTH) {
    throw badRequest(
      `O campo "${field}" é demasiado longo (máx. ${IMAGE_URL_MAX_LENGTH}).`,
    );
  }
  if (
    !trimmed.startsWith('http://') &&
    !trimmed.startsWith('https://') &&
    !IMAGE_DATA_URL_PATTERN.test(trimmed)
  ) {
    throw badRequest(
      `O campo "${field}" tem de ser um URL (http/https) ou uma imagem embutida (JPEG, PNG, WebP ou GIF).`,
    );
  }
  return trimmed;
}

function requiredTrimmedString(
  value: unknown,
  field: string,
  minLength: number,
  maxLength: number,
): string {
  if (typeof value !== 'string') {
    throw badRequest(`O campo "${field}" é obrigatório.`);
  }
  const trimmed = value.trim();
  if (trimmed.length < minLength || trimmed.length > maxLength) {
    throw badRequest(
      `O campo "${field}" tem de ter entre ${minLength} e ${maxLength} caracteres.`,
    );
  }
  return trimmed;
}

function optionalNumber(
  value: unknown,
  field: string,
  min: number,
  max: number,
): number | null {
  if (value === undefined || value === null || value === '') {
    return null;
  }
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw badRequest(`O campo "${field}" tem de ser um número entre ${min} e ${max}.`);
  }
  return parsed;
}

function optionalInteger(
  value: unknown,
  field: string,
  min: number,
  max: number,
): number | null {
  if (value === undefined || value === null || value === '') {
    return null;
  }
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw badRequest(`O campo "${field}" tem de ser um inteiro entre ${min} e ${max}.`);
  }
  return parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Identificador legível do imóvel a partir do nome (para a coluna
 * `slug`, única). Remove acentos, passa a minúsculas e troca o resto
 * por hífens, no mesmo formato do CHECK da 0001.
 */
export function slugifyOrganizationName(name: string): string {
  const slug = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/g, '');
  if (slug.length < 2) {
    throw badRequest(
      'O nome do imóvel tem de ter pelo menos 2 letras ou números para gerar um identificador.',
    );
  }
  return slug;
}

export function validateCreateOrganizationInput(
  body: unknown,
): CreateOrganizationInput {
  if (!isRecord(body)) {
    throw badRequest('O corpo do pedido tem de ser um objeto JSON.');
  }
  const name = requiredTrimmedString(body.name, 'nome', 2, 160);
  if (!isOrganizationType(body.type)) {
    throw badRequest(
      'O campo "tipo" tem de ser "condominium", "residence" ou "seasonal_house".',
    );
  }
  let plan: Plan = 'basic';
  if (body.plan !== undefined && body.plan !== null) {
    if (!isPlan(body.plan)) {
      throw badRequest('O campo "plano" tem de ser "basic", "professional" ou "business".');
    }
    plan = body.plan;
  }
  const latitude = optionalNumber(body.latitude, 'latitude', -90, 90);
  const longitude = optionalNumber(body.longitude, 'longitude', -180, 180);
  if ((latitude === null) !== (longitude === null)) {
    throw badRequest('A latitude e a longitude têm de ser informadas juntas.');
  }
  const documentNumber = optionalTrimmedString(body.documentNumber, 'documento', 32);
  if (
    documentNumber !== null &&
    !/^[0-9A-Za-z.-]{8,32}$/.test(documentNumber)
  ) {
    throw badRequest('O campo "documento" tem de ter 8 a 32 caracteres (letras, números, "." ou "-").');
  }
  const timezone = optionalTrimmedString(body.timezone, 'fuso horário', 64) ?? 'America/Sao_Paulo';
  return {
    name,
    type: body.type,
    plan,
    logoUrl: optionalImageUrl(body.logoUrl, 'logótipo'),
    address: optionalTrimmedString(body.address, 'endereço', 500),
    latitude,
    longitude,
    entrancePhotoUrl: optionalImageUrl(body.entrancePhotoUrl, 'foto da entrada'),
    declaredUnitCount: optionalInteger(body.declaredUnitCount, 'nº de unidades', 1, 100000),
    documentNumber,
    timezone,
  };
}

export function validateUpdateOrganizationInput(
  body: unknown,
): UpdateOrganizationInput {
  if (!isRecord(body)) {
    throw badRequest('O corpo do pedido tem de ser um objeto JSON.');
  }
  const patch: Mutable<UpdateOrganizationInput> = {};
  if (body.name !== undefined) {
    patch.name = requiredTrimmedString(body.name, 'nome', 2, 160);
  }
  if (body.plan !== undefined) {
    if (!isPlan(body.plan)) {
      throw badRequest('O campo "plano" tem de ser "basic", "professional" ou "business".');
    }
    patch.plan = body.plan;
  }
  if (body.logoUrl !== undefined) {
    patch.logoUrl = optionalImageUrl(body.logoUrl, 'logótipo');
  }
  if (body.address !== undefined) {
    patch.address = optionalTrimmedString(body.address, 'endereço', 500);
  }
  if (body.latitude !== undefined) {
    patch.latitude = optionalNumber(body.latitude, 'latitude', -90, 90);
  }
  if (body.longitude !== undefined) {
    patch.longitude = optionalNumber(body.longitude, 'longitude', -180, 180);
  }
  if (body.entrancePhotoUrl !== undefined) {
    patch.entrancePhotoUrl = optionalImageUrl(body.entrancePhotoUrl, 'foto da entrada');
  }
  if (body.declaredUnitCount !== undefined) {
    patch.declaredUnitCount = optionalInteger(body.declaredUnitCount, 'nº de unidades', 1, 100000);
  }
  if (body.status !== undefined) {
    if (body.status !== 'active' && body.status !== 'suspended') {
      throw badRequest('O campo "estado" tem de ser "active" ou "suspended".');
    }
    patch.status = body.status;
  }
  if (Object.keys(patch).length === 0) {
    throw badRequest('Nada para atualizar: indique pelo menos um campo.');
  }
  return patch;
}

/**
 * Coerência provedor <-> campos Tuya de um módulo (a mesma regra do
 * CHECK `chk_gate_devices_tuya_fields` da migration 0016, validada
 * antes de chegar ao banco): um módulo `tuya` é sempre
 * `tuya_switch` com device id + canal, e o canal corresponde ao
 * canal do relé (`switch_1` ↔ canal 1); um módulo `mqtt` nunca tem
 * campos Tuya. Usada na criação e, no serviço, sobre a linha fundida
 * na atualização.
 */
export function assertGateDeviceTuyaCoherence(input: {
  provider: GateDeviceProvider;
  deviceType: DeviceType;
  relayChannel: number;
  tuyaDeviceId: string | null;
  tuyaSwitchCode: string | null;
}): void {
  // Tolerante a `undefined` (linhas de teste sem as colunas novas):
  // "ausente" é `null`, nunca `undefined`.
  const tuyaDeviceId = input.tuyaDeviceId ?? null;
  const tuyaSwitchCode = input.tuyaSwitchCode ?? null;
  if (input.provider === 'tuya') {
    if (input.deviceType !== 'tuya_switch') {
      throw badRequest('Um módulo "tuya" tem de ter o tipo "tuya_switch".');
    }
    if (!tuyaDeviceId) {
      throw badRequest(
        'Um módulo "tuya" tem de ter o "device id" da Tuya.',
      );
    }
    if (!tuyaSwitchCode) {
      throw badRequest(
        'Um módulo "tuya" tem de ter o canal Tuya ("switch_1" ou "switch_2").',
      );
    }
    if (tuyaSwitchCode !== `switch_${input.relayChannel}`) {
      throw badRequest(
        'O canal Tuya tem de corresponder ao canal do relé (ex.: canal 1 → "switch_1").',
      );
    }
    return;
  }
  if (input.deviceType === 'tuya_switch') {
    throw badRequest('O tipo "tuya_switch" exige o provedor "tuya".');
  }
  if (tuyaDeviceId !== null || tuyaSwitchCode !== null) {
    throw badRequest(
      'Os campos da Tuya só podem ser informados com o provedor "tuya".',
    );
  }
}

export function validateCreateGateDeviceInput(
  body: unknown,
): CreateGateDeviceInput {
  if (!isRecord(body)) {
    throw badRequest('O corpo do pedido tem de ser um objeto JSON.');
  }
  const name = requiredTrimmedString(body.name, 'nome', 2, 120);
  const hardwareUid = requiredTrimmedString(body.hardwareUid, 'identificador do hardware', 6, 64);
  if (!/^[A-Za-z0-9:_-]{6,64}$/.test(hardwareUid)) {
    throw badRequest(
      'O campo "identificador do hardware" só aceita letras, números, ":" "_" e "-" (6 a 64 caracteres).',
    );
  }
  let deviceCode: string | null = null;
  if (body.deviceCode !== undefined && body.deviceCode !== null && String(body.deviceCode).trim() !== '') {
    deviceCode = requiredTrimmedString(body.deviceCode, 'código do módulo', 3, 64);
    if (!/^[a-zA-Z0-9._-]{3,64}$/.test(deviceCode)) {
      throw badRequest(
        'O campo "código do módulo" só aceita letras, números, "." "_" e "-" (3 a 64 caracteres).',
      );
    }
  }
  if (!isActivationType(body.activationType)) {
    throw badRequest(
      'O campo "tipo de acionamento" tem de ser "dry_contact_pulse", "active_pulse" ou "ppa_motor".',
    );
  }
  let provider: GateDeviceProvider = 'mqtt';
  if (body.provider !== undefined && body.provider !== null) {
    if (!isGateDeviceProvider(body.provider)) {
      throw badRequest(
        'O campo "provedor" tem de ser "mqtt" ou "tuya".',
      );
    }
    provider = body.provider;
  }
  let deviceType: DeviceType = 'esp32_relay';
  if (body.deviceType !== undefined && body.deviceType !== null) {
    if (!isDeviceType(body.deviceType)) {
      throw badRequest(
        'O campo "tipo de módulo" tem de ser "esp32_relay", "esp32_intercom_bridge", "access_controller" ou "tuya_switch".',
      );
    }
    deviceType = body.deviceType;
  }
  if (
    provider === 'tuya' &&
    (body.deviceType === undefined || body.deviceType === null)
  ) {
    // Sem tipo explícito, um módulo Tuya é sempre `tuya_switch`.
    deviceType = 'tuya_switch';
  }
  const relayChannel = optionalInteger(body.relayChannel, 'canal do relé', 1, 16) ?? 1;
  const pulseDurationMs =
    optionalInteger(body.pulseDurationMs, 'duração do pulso (ms)', 100, 15000) ?? 1000;
  const tuyaDeviceId = optionalTrimmedString(body.tuyaDeviceId, 'device id da Tuya', 64);
  if (tuyaDeviceId !== null && !/^[A-Za-z0-9]{6,64}$/.test(tuyaDeviceId)) {
    throw badRequest(
      'O campo "device id da Tuya" só aceita letras e números (6 a 64 caracteres).',
    );
  }
  const tuyaSwitchCode = optionalTrimmedString(body.tuyaSwitchCode, 'canal Tuya', 16);
  if (tuyaSwitchCode !== null && !isTuyaSwitchCode(tuyaSwitchCode)) {
    throw badRequest(
      'O campo "canal Tuya" tem de ser "switch_1", "switch_2" (ou outro "switch_N").',
    );
  }
  assertGateDeviceTuyaCoherence({
    provider,
    deviceType,
    relayChannel,
    tuyaDeviceId,
    tuyaSwitchCode,
  });
  return {
    name,
    deviceCode,
    hardwareUid,
    deviceType,
    provider,
    tuyaDeviceId,
    tuyaSwitchCode,
    activationType: body.activationType,
    relayChannel,
    pulseDurationMs,
    wifiSsid: optionalTrimmedString(body.wifiSsid, 'rede Wi-Fi', 64),
    firmwareVersion: optionalTrimmedString(body.firmwareVersion, 'versão do firmware', 40),
  };
}

export function validateUpdateGateDeviceInput(
  body: unknown,
): UpdateGateDeviceInput {
  if (!isRecord(body)) {
    throw badRequest('O corpo do pedido tem de ser um objeto JSON.');
  }
  const patch: Mutable<UpdateGateDeviceInput> = {};
  if (body.name !== undefined) {
    patch.name = requiredTrimmedString(body.name, 'nome', 2, 120);
  }
  if (body.provider !== undefined) {
    if (!isGateDeviceProvider(body.provider)) {
      throw badRequest(
        'O campo "provedor" tem de ser "mqtt" ou "tuya".',
      );
    }
    patch.provider = body.provider;
  }
  if (body.tuyaDeviceId !== undefined) {
    const tuyaDeviceId = optionalTrimmedString(body.tuyaDeviceId, 'device id da Tuya', 64);
    if (tuyaDeviceId !== null && !/^[A-Za-z0-9]{6,64}$/.test(tuyaDeviceId)) {
      throw badRequest(
        'O campo "device id da Tuya" só aceita letras e números (6 a 64 caracteres).',
      );
    }
    patch.tuyaDeviceId = tuyaDeviceId;
  }
  if (body.tuyaSwitchCode !== undefined) {
    const tuyaSwitchCode = optionalTrimmedString(body.tuyaSwitchCode, 'canal Tuya', 16);
    if (tuyaSwitchCode !== null && !isTuyaSwitchCode(tuyaSwitchCode)) {
      throw badRequest(
        'O campo "canal Tuya" tem de ser "switch_1", "switch_2" (ou outro "switch_N").',
      );
    }
    patch.tuyaSwitchCode = tuyaSwitchCode;
  }
  if (body.activationType !== undefined) {
    if (!isActivationType(body.activationType)) {
      throw badRequest(
        'O campo "tipo de acionamento" tem de ser "dry_contact_pulse", "active_pulse" ou "ppa_motor".',
      );
    }
    patch.activationType = body.activationType;
  }
  if (body.relayChannel !== undefined) {
    patch.relayChannel = optionalInteger(body.relayChannel, 'canal do relé', 1, 16) ?? 1;
  }
  if (body.pulseDurationMs !== undefined) {
    patch.pulseDurationMs =
      optionalInteger(body.pulseDurationMs, 'duração do pulso (ms)', 100, 15000) ?? 1000;
  }
  if (body.wifiSsid !== undefined) {
    patch.wifiSsid = optionalTrimmedString(body.wifiSsid, 'rede Wi-Fi', 64);
  }
  if (body.firmwareVersion !== undefined) {
    patch.firmwareVersion = optionalTrimmedString(body.firmwareVersion, 'versão do firmware', 40);
  }
  if (body.status !== undefined) {
    if (!isEditableDeviceStatus(body.status)) {
      throw badRequest(
        'O campo "estado" tem de ser "provisioning", "active", "maintenance" ou "disabled".',
      );
    }
    patch.status = body.status;
  }
  if (Object.keys(patch).length === 0) {
    throw badRequest('Nada para atualizar: indique pelo menos um campo.');
  }
  return patch;
}

export function validateCreateUnitInput(body: unknown): CreateUnitInput {
  if (!isRecord(body)) {
    throw badRequest('O corpo do pedido tem de ser um objeto JSON.');
  }
  const code = requiredTrimmedString(body.code, 'código da unidade', 1, 40);
  let unitType: UnitType = 'apartment';
  if (body.unitType !== undefined && body.unitType !== null) {
    if (!isUnitType(body.unitType)) {
      throw badRequest(
        'O campo "tipo de unidade" tem de ser "apartment", "house", "lot", "commercial_room" ou "common_area".',
      );
    }
    unitType = body.unitType;
  }
  return {
    code,
    blockLabel: optionalTrimmedString(body.blockLabel, 'bloco', 40),
    floorLabel: optionalTrimmedString(body.floorLabel, 'andar', 20),
    unitType,
  };
}
