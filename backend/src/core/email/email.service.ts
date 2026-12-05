import { Injectable } from '@nestjs/common';

/**
 * Resultado de um envio de email. `sent: false` significa que o email
 * NÃO saiu — o chamador (convite / reset) continua na mesma e devolve
 * o link a quem o pediu, com `emailSent: false`, para partilha manual.
 * Nunca se diz que um email foi enviado quando não foi.
 */
export interface EmailSendResult {
  readonly sent: boolean;
  /** Motivo legível da falha (sem segredos); ausente quando enviado. */
  readonly reason?: string;
}

export interface InvitationEmailInput {
  /** Email do convidado (destinatário). */
  readonly toEmail: string;
  /** Nome completo do convidado. */
  readonly toFullName: string;
  /** Nome do condomínio / imóvel. */
  readonly organizationName: string;
  /** Nome de quem convidou (dono ou utilizador do condomínio). */
  readonly invitedByName: string;
  /** Papel que o convite concede. */
  readonly role: string;
  /** URL completa de primeiro acesso (com o token, uma só vez). */
  readonly invitationUrl: string;
  /** Validade do convite em dias (7). */
  readonly validDays: number;
}

export interface PasswordResetEmailInput {
  /** Email do utilizador (destinatário). */
  readonly toEmail: string;
  /** Nome completo do utilizador. */
  readonly toFullName: string;
  /** URL completa de redefinição (com o token, uma só vez). */
  readonly resetUrl: string;
  /** Validade do token em minutos (60). */
  readonly validMinutes: number;
}

/**
 * Envio de email transacional (convites + recuperação de senha).
 *
 * Implementação preferida: **Resend** (`EMAIL_PROVIDER=resend`, a
 * omissão quando há `EMAIL_API_KEY`), via a sua API HTTPS — sem
 * dependências novas (usa o `fetch` global do Node 22).
 *
 * Sem chave configurada, o envio é um no-op honesto: devolve
 * `{sent: false, reason: 'email_not_configured'}` e o convite/reset
 * é criado na mesma, com o link devolvido a quem convidou para
 * partilha manual. O serviço NUNCA lança por falha de email (a
 * criação do convite não pode depender do envio) e NUNCA regista o
 * token nem a chave — o URL só existe no corpo do email enviado.
 *
 * O que o Marcio tem de criar para o email sair de facto (ver
 * `docs/architecture/invites-and-recovery.md`):
 * - conta em resend.com e uma API key (`EMAIL_API_KEY`);
 * - um domínio remetente verificado no Resend e o endereço
 *   correspondente em `EMAIL_FROM` (ex.: `MoraVoz <ola@moravoz.app>`).
 */
@Injectable()
export class EmailService {
  async sendInvitation(input: InvitationEmailInput): Promise<EmailSendResult> {
    const subject = `Convite para ${input.organizationName} — MoraVoz`;
    const text =
      `Olá ${input.toFullName},\n\n` +
      `${input.invitedByName} convidou você para ${input.organizationName} no MoraVoz ` +
      `(papel: ${input.role}).\n\n` +
      `Para criar a sua senha e ativar o acesso, abra este link:\n${input.invitationUrl}\n\n` +
      `O link é válido por ${input.validDays} dias. Depois disso, peça um novo convite.\n\n` +
      `Se não estava à espera deste convite, ignore este email.\n\nMoraVoz — Sua casa sempre ao seu alcance.`;
    const html =
      `<p>Olá ${escapeHtml(input.toFullName)},</p>` +
      `<p>${escapeHtml(input.invitedByName)} convidou você para ` +
      `<strong>${escapeHtml(input.organizationName)}</strong> no MoraVoz ` +
      `(papel: ${escapeHtml(input.role)}).</p>` +
      `<p>Para criar a sua senha e ativar o acesso, abra este link:</p>` +
      `<p><a href="${escapeHtml(input.invitationUrl)}">${escapeHtml(input.invitationUrl)}</a></p>` +
      `<p>O link é válido por ${input.validDays} dias. Depois disso, peça um novo convite.</p>` +
      `<p>Se não estava à espera deste convite, ignore este email.</p>` +
      `<p>MoraVoz — Sua casa sempre ao seu alcance.</p>`;
    return this.send({ toEmail: input.toEmail, subject, text, html });
  }

  async sendPasswordReset(
    input: PasswordResetEmailInput,
  ): Promise<EmailSendResult> {
    const subject = 'Recuperação de senha — MoraVoz';
    const text =
      `Olá ${input.toFullName},\n\n` +
      `Recebemos um pedido para redefinir a senha da sua conta MoraVoz.\n\n` +
      `Para criar uma nova senha, abra este link:\n${input.resetUrl}\n\n` +
      `O link é válido por ${input.validMinutes} minutos e só pode ser usado uma vez.\n\n` +
      `Se não foi você que pediu, ignore este email — a sua senha continua a mesma.\n\nMoraVoz — Sua casa sempre ao seu alcance.`;
    const html =
      `<p>Olá ${escapeHtml(input.toFullName)},</p>` +
      `<p>Recebemos um pedido para redefinir a senha da sua conta MoraVoz.</p>` +
      `<p>Para criar uma nova senha, abra este link:</p>` +
      `<p><a href="${escapeHtml(input.resetUrl)}">${escapeHtml(input.resetUrl)}</a></p>` +
      `<p>O link é válido por ${input.validMinutes} minutos e só pode ser usado uma vez.</p>` +
      `<p>Se não foi você que pediu, ignore este email — a sua senha continua a mesma.</p>` +
      `<p>MoraVoz — Sua casa sempre ao seu alcance.</p>`;
    return this.send({ toEmail: input.toEmail, subject, text, html });
  }

  private async send(input: {
    toEmail: string;
    subject: string;
    text: string;
    html: string;
  }): Promise<EmailSendResult> {
    const provider = (process.env['EMAIL_PROVIDER']?.trim() || 'resend').toLowerCase();
    const apiKey = process.env['EMAIL_API_KEY']?.trim() || '';
    const from = process.env['EMAIL_FROM']?.trim() || '';
    if (provider !== 'resend') {
      return { sent: false, reason: `unsupported_email_provider:${provider}` };
    }
    if (!apiKey || !from) {
      return { sent: false, reason: 'email_not_configured' };
    }
    try {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from,
          to: [input.toEmail],
          subject: input.subject,
          html: input.html,
          text: input.text,
        }),
      });
      if (!response.ok) {
        return { sent: false, reason: `resend_http_${response.status}` };
      }
      return { sent: true };
    } catch {
      return { sent: false, reason: 'email_send_failed' };
    }
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
