import nodemailer, { Transporter } from 'nodemailer';
import type { SendMailOptions } from 'nodemailer';

/**
 * Email sender (Nodemailer + Resend).
 *
 * Resend exposes a standard SMTP interface, so we drive it through Nodemailer
 * (already a dependency) instead of adding the Resend SDK. Only two things are
 * needed at runtime:
 *   - RESEND_API_KEY : the Resend API key (paste it in .env later)
 *   - EMAIL_FROM     : a verified sender on your Resend domain, e.g.
 *                      `"BharatClap <noreply@yourdomain.com>"`
 *
 * Until RESEND_API_KEY is set the service stays in MOCK mode: it logs what
 * would have been sent and reports `mock: true` to the caller, exactly like
 * fcmService, so no code path ever claims a delivery that did not happen.
 *
 * SMTP endpoint: smtp.resend.com:465 (TLS), auth user "resend", password = API key.
 */

export interface SendEmailOptions {
  /** Recipient address(es). Mirrors Nodemailer's `to`. */
  to: string | string[];
  subject: string;
  /** HTML body. Provide at least one of html/text. */
  html?: string;
  /** Plain-text alternative for clients that don't render HTML. */
  text?: string;
  /** Override the configured default sender for this one message. */
  from?: string;
  replyTo?: string;
  /** Optional attachments (Nodemailer shape). */
  attachments?: SendMailOptions['attachments'];
}

export interface EmailResult {
  success: boolean;
  /** Provider message id when a real send happened. */
  messageId?: string;
  /** true when no RESEND_API_KEY is configured and the mail was only logged. */
  mock?: boolean;
  /** Populated on failure so callers can surface the real reason. */
  failureReason?: string;
}

const RESEND_SMTP_HOST = 'smtp.resend.com';
const RESEND_SMTP_PORT = 465;

export class EmailService {
  private static instance: EmailService;

  private transporter: Transporter | null = null;
  private readonly apiKey: string;
  private readonly defaultFrom: string;

  private constructor() {
    this.apiKey = (process.env.RESEND_API_KEY || '').trim();

    // Prefer an explicit verified sender; fall back to the legacy Gmail SMTP
    // account so existing deployments keep a sensible From while migrating.
    const configuredFrom =
      (process.env.EMAIL_FROM || '').trim() ||
      (process.env.SMTP_EMAIL
        ? `"${process.env.PLATFORM_NAME || 'BharatClap'}" <${process.env.SMTP_EMAIL}>`
        : '');
    this.defaultFrom = configuredFrom;
  }

  static get Instance(): EmailService {
    if (!EmailService.instance) {
      EmailService.instance = new EmailService();
    }
    return EmailService.instance;
  }

  /** True when a real provider is configured; otherwise the service mocks. */
  get isConfigured(): boolean {
    return this.apiKey.length > 0 && this.defaultFrom.length > 0;
  }

  /** Lazily build the Nodemailer transport on first real send. */
  private getTransporter(): Transporter {
    if (!this.transporter) {
      this.transporter = nodemailer.createTransport({
        host: RESEND_SMTP_HOST,
        port: RESEND_SMTP_PORT,
        secure: true,
        auth: {
          user: 'resend',
          pass: this.apiKey,
        },
        // Fail fast instead of holding a worker slot on a hung provider.
        connectionTimeout: Number(process.env.EMAIL_CONNECT_TIMEOUT_MS) || 10000,
        greetingTimeout: Number(process.env.EMAIL_GREETING_TIMEOUT_MS) || 10000,
        socketTimeout: Number(process.env.EMAIL_SOCKET_TIMEOUT_MS) || 20000,
      });
    }
    return this.transporter;
  }

  async sendEmail(options: SendEmailOptions): Promise<EmailResult> {
    const { to, subject, html, text, replyTo, attachments } = options;
    const from = options.from?.trim() || this.defaultFrom;

    if (!to || (Array.isArray(to) && to.length === 0)) {
      return { success: false, failureReason: 'no_recipient' };
    }
    if (!html && !text) {
      return { success: false, failureReason: 'empty_body' };
    }

    // MOCK mode: nothing is sent, but we never pretend it was delivered.
    if (!this.isConfigured) {
      console.log(
        `[EMAIL][MOCK] RESEND_API_KEY not configured. Would send "${subject}" to ${Array.isArray(to) ? to.join(', ') : to}`,
      );
      return { success: true, mock: true };
    }

    try {
      const info = await this.getTransporter().sendMail({
        from,
        to,
        subject,
        html,
        text,
        replyTo,
        attachments,
      });
      console.log(`[EMAIL] "${subject}" sent to ${Array.isArray(to) ? to.join(', ') : to} (${info.messageId})`);
      return { success: true, messageId: info.messageId };
    } catch (err: any) {
      const failureReason = err?.message || 'send_failed';
      console.error(`[EMAIL] Failed to send "${subject}":`, failureReason);
      return { success: false, failureReason };
    }
  }

  /** Convenience wrapper for a templated HTML email with a text fallback. */
  async sendTemplated(
    to: string,
    subject: string,
    html: string,
    text?: string,
  ): Promise<EmailResult> {
    return this.sendEmail({ to, subject, html, text: text || stripHtml(html) });
  }
}

/** Very small HTML-to-text fallback so clients without HTML still read something. */
function stripHtml(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export const emailService = EmailService.Instance;
