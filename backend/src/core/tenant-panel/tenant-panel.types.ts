import { BadRequestException } from '@nestjs/common';
import type { MembershipRole } from '../auth/auth.types';
import type { OrganizationView } from '../admin/admin.types';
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
  readonly userId: string;
  readonly fullName: string;
  readonly email: string;
  readonly role: MembershipRole;
  readonly unitId: string | null;
  readonly unitCode: string | null;
  /** `active` (membro) ou `invited` (convite pendente). */
  readonly status: string;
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
    throw new BadRequestException('O corpo do pedido tem de ser um objeto JSON.');
  }
  const deviceId = (body as Record<string, unknown>).deviceId;
  if (deviceId === undefined || deviceId === null) {
    return { deviceId: null };
  }
  if (typeof deviceId !== 'string') {
    throw new BadRequestException(
      'O campo "deviceId" tem de ser um identificador de módulo.',
    );
  }
  const trimmed = deviceId.trim();
  if (trimmed.length === 0) {
    return { deviceId: null };
  }
  if (!STANDARD_UUID_REGEX.test(trimmed)) {
    throw new BadRequestException(
      'O campo "deviceId" tem de ser um identificador de módulo válido.',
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
    throw new BadRequestException('O corpo do pedido tem de ser um objeto JSON.');
  }
  const dataUrl = (body as Record<string, unknown>).qrImageDataUrl;
  if (typeof dataUrl !== 'string' || dataUrl.length === 0) {
    throw new BadRequestException('O campo "qrImageDataUrl" é obrigatório.');
  }
  const prefix = 'data:image/png;base64,';
  if (!dataUrl.startsWith(prefix)) {
    throw new BadRequestException(
      'O campo "qrImageDataUrl" tem de ser uma imagem PNG em data URL.',
    );
  }
  if (dataUrl.length > QR_IMAGE_DATA_URL_MAX_LENGTH) {
    throw new BadRequestException('A imagem do QR é demasiado grande para guardar.');
  }
  const payload = dataUrl.slice(prefix.length);
  if (
    payload.length === 0 ||
    payload.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(payload)
  ) {
    throw new BadRequestException(
      'O campo "qrImageDataUrl" tem de ser uma imagem PNG em base64 válida.',
    );
  }
  return dataUrl;
}
