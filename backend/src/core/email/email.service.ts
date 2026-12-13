import { Injectable, Logger } from '@nestjs/common';

import { roleLabel } from '../auth/auth.types';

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
  /**
   * true quando o email já tem conta ativa: o texto diz que a senha
   * continua a mesma e que o link só vincula o imóvel à conta.
   * Ausente/false: texto de conta nova (criar a senha).
   */
  readonly existingAccount?: boolean;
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

export interface GuestLinkEmailInput {
  /** Email do visitante (destinatário). */
  readonly toEmail: string;
  /** Nome do visitante. */
  readonly visitorName: string;
  /** Nome do condomínio / imóvel. */
  readonly organizationName: string;
  /** Código da unidade (ex.: «101 Bloco A»). */
  readonly unitCode: string;
  /** URL completa do link de convidado (com o token, uma só vez). */
  readonly guestLinkUrl: string;
  /** Início da janela de validade do link. */
  readonly validFrom: Date;
  /** Fim da janela de validade do link. */
  readonly validUntil: Date;
  /** Fuso horário para formatar a validade (omissão: America/Sao_Paulo). */
  readonly timeZone?: string;
}

/**
 * Envio de email transacional (convites + recuperação de senha +
 * links de convidado).
 *
 * Implementação preferida: **Resend** (`EMAIL_PROVIDER=resend`, a
 * omissão quando há `EMAIL_API_KEY`), via a sua API HTTPS — sem
 * dependências novas (usa o `fetch` global do Node 22).
 *
 * Sem chave configurada, o envio é um no-op honesto: devolve
 * `{sent: false, reason: 'email_not_configured'}` e o convite/reset/
 * link é criado na mesma, com o link devolvido a quem o pediu, com
 * `emailSent: false`, para partilha manual. O serviço NUNCA lança
 * por falha de email (a criação do convite/link não pode depender
 * do envio) e NUNCA regista o token nem a chave — o URL só existe
 * no corpo do email enviado.
 *
 * O que o Marcio tem de criar para o email sair de facto (ver
 * `docs/architecture/invites-and-recovery.md`):
 * - conta em resend.com e uma API key (`EMAIL_API_KEY`);
 * - um domínio remetente verificado no Resend e o endereço
 *   correspondente em `EMAIL_FROM` (ex.: `MoraVoz <ola@moravoz.app>`).
 *
 * **Guarda de cota (2026-12-12)**: destinatários de teste — domínio
 * `local` ou terminado em `.local` (ex.: `@moravoz.local`,
 * `@teste.moravoz.local`) — NUNCA chegam ao Resend, em nenhum
 * ambiente. Teste e produção partilham a mesma conta/cota gratuita
 * do Resend (100 emails/dia) e os convites dos testes E2E da
 * madrugada consumiram 81 envios num só dia, quase deixando a
 * produção sem cota para convites/resets reais. `.local` é um
 * domínio especial não encaminhável (nunca recebe email real), por
 * isso o envio é silenciado: regista-se uma linha de log e a
 * resposta é a mesma forma de sucesso `{sent: true}`, para os
 * fluxos de convite/reset/link se comportarem exatamente igual
 * nos testes.
 * Endereços reais continuam a enviar normalmente nos dois ambientes.
 */
@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);

  async sendInvitation(input: InvitationEmailInput): Promise<EmailSendResult> {
    const subject = `Convite para ${input.organizationName} — MoraVoz`;
    // Conta existente: o link só vincula o imóvel à conta que já
    // existe — a senha continua a mesma (aceitar o convite não a
    // troca). Conta nova: o link é para criar a senha.
    const actionText = input.existingAccount
      ? `Você já tem uma conta MoraVoz: a sua senha continua a mesma. Abra este link para vincular este imóvel à sua conta:\n${input.invitationUrl}`
      : `Para criar a sua senha e ativar o acesso, abra este link:\n${input.invitationUrl}`;
    const actionHtml = input.existingAccount
      ? `<p>Você já tem uma conta MoraVoz: a sua senha continua a mesma. Abra este link para vincular este imóvel à sua conta:</p>` +
        `<p><a href="${escapeHtml(input.invitationUrl)}">${escapeHtml(input.invitationUrl)}</a></p>`
      : `<p>Para criar a sua senha e ativar o acesso, abra este link:</p>` +
        `<p><a href="${escapeHtml(input.invitationUrl)}">${escapeHtml(input.invitationUrl)}</a></p>`;
    const text =
      `Olá ${input.toFullName},\n\n` +
      `${input.invitedByName} convidou você para ${input.organizationName} no MoraVoz ` +
      `(papel: ${roleLabel(input.role)}).\n\n` +
      `${actionText}\n\n` +
      `O link é válido por ${input.validDays} dias. Depois disso, peça um novo convite.\n\n` +
      `Se você não estava esperando este convite, ignore este email.\n\nMoraVoz — Sua casa sempre ao seu alcance.`;
    const html =
      `<p>Olá ${escapeHtml(input.toFullName)},</p>` +
      `<p>${escapeHtml(input.invitedByName)} convidou você para ` +
      `<strong>${escapeHtml(input.organizationName)}</strong> no MoraVoz ` +
      `(papel: ${escapeHtml(roleLabel(input.role))}).</p>` +
      `${actionHtml}` +
      `<p>O link é válido por ${input.validDays} dias. Depois disso, peça um novo convite.</p>` +
      `<p>Se você não estava esperando este convite, ignore este email.</p>` +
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

  /**
   * Email automático do link de convidado: o morador gera o link e
   * indica o email do visitante; o visitante recebe o link pronto a
   * abrir, sem precisar de partilha manual. A validade é mostrada no
   * fuso horário do condomínio (omissão: America/Sao_Paulo).
   *
   * Degradação igual aos convites: sem `EMAIL_API_KEY` + `EMAIL_FROM`
   * o envio é um no-op honesto (`{sent: false, reason:
   * 'email_not_configured'}`) — o link é criado na mesma e a URL é
   * devolvida com `emailSent: false` para partilha manual.
   */
  async sendGuestLink(input: GuestLinkEmailInput): Promise<EmailSendResult> {
    const timeZone = input.timeZone?.trim() || 'America/Sao_Paulo';
    const formatValidity = (value: Date): string =>
      new Intl.DateTimeFormat('pt-BR', {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone,
      }).format(value);
    const validity = `${formatValidity(input.validFrom)} até ${formatValidity(input.validUntil)}`;
    const subject = `Link de acesso ao portão — ${input.organizationName} — MoraVoz`;
    const text =
      `Olá ${input.visitorName},\n\n` +
      `Você foi convidado para ${input.organizationName} (unidade ${input.unitCode}) no MoraVoz.\n\n` +
      `Para abrir o portão, abra este link:\n${input.guestLinkUrl}\n\n` +
      `O link é válido de ${validity}. Depois disso, peça um novo link a quem convidou você.\n\n` +
      `Se você não estava esperando este convite, ignore este email.\n\nMoraVoz — Sua casa sempre ao seu alcance.`;
    const html =
      `<p>Olá ${escapeHtml(input.visitorName)},</p>` +
      `<p>Você foi convidado para <strong>${escapeHtml(input.organizationName)}</strong> ` +
      `(unidade ${escapeHtml(input.unitCode)}) no MoraVoz.</p>` +
      `<p>Para abrir o portão, abra este link:</p>` +
      `<p><a href="${escapeHtml(input.guestLinkUrl)}">${escapeHtml(input.guestLinkUrl)}</a></p>` +
      `<p>O link é válido de <strong>${escapeHtml(validity)}</strong>. Depois disso, peça um novo link a quem convidou você.</p>` +
      `<p>Se você não estava esperando este convite, ignore este email.</p>` +
      `<p>MoraVoz — Sua casa sempre ao seu alcance.</p>`;
    return this.send({ toEmail: input.toEmail, subject, text, html });
  }

  private async send(input: {
    toEmail: string;
    subject: string;
    text: string;
    html: string;
  }): Promise<EmailSendResult> {
    // Guarda de cota: destinatário de teste (`.local`) nunca chega
    // ao Resend — ver o comentário da classe. O log regista só o
    // domínio (sem o destinatário nem o token) e a forma de sucesso
    // mantém os fluxos idênticos nos testes.
    if (isTestEmailRecipient(input.toEmail)) {
      this.logger.log(
        `email_suppressed_test_recipient domain=${recipientDomain(input.toEmail)}`,
      );
      return { sent: true };
    }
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

/**
 * Domínio do destinatário, em minúsculas e sem o ponto final de
 * FQDN (`moravoz.local.` → `moravoz.local`). Aceita também a forma
 * `Nome <email>`. Devolve `''` quando não há `@`.
 */
function recipientDomain(toEmail: string): string {
  const trimmed = toEmail.trim().toLowerCase();
  const bracketed = /<([^<>]+)>/.exec(trimmed);
  const address = (bracketed?.[1] ?? trimmed).trim();
  const at = address.lastIndexOf('@');
  if (at < 0) {
    return '';
  }
  return address.slice(at + 1).replace(/\.$/, '');
}

/**
 * Destinatário de teste: domínio `local` ou terminado em `.local`
 * (`@moravoz.local`, `@teste.moravoz.local`, qualquer futuro
 * `.local`). `.local` é um domínio especial não encaminhável —
 * nunca é uma caixa de correio real — por isso estes envios são
 * silenciados antes de chegar ao Resend (guarda de cota; ver o
 * comentário da classe `EmailService`).
 */
export function isTestEmailRecipient(toEmail: string): boolean {
  const domain = recipientDomain(toEmail);
  return domain === 'local' || domain.endsWith('.local');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
