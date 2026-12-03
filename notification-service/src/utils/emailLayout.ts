/**
 * Shared transactional-email layout (BharatClap brand).
 *
 * One responsive HTML shell + a plain-text alternative, so every transactional
 * email looks the same and degrades gracefully in text-only clients. Business
 * code supplies content, never raw HTML, which keeps branding consistent and
 * stops the current drift (inline Gmail markup in auth-service, plain text in
 * provider-service, a "BharatClapHub" typo, etc.).
 *
 * Colors match the platform: navy #1B1464 (brand) / #1D2B83 (legacy template
 * heading), amber accent #F4A924.
 */

const PLATFORM_NAME = process.env.PLATFORM_NAME || 'BharatClap';
const BRAND_NAVY = '#1B1464';
const BRAND_ACCENT = '#F4A924';
const SUPPORT_EMAIL = process.env.SUPPORT_EMAIL || '';

export interface RenderedEmail {
  html: string;
  text: string;
}

export interface EmailContent {
  /** Big headline inside the card. */
  heading: string;
  /** Small line shown above the card in some clients' preview pane. */
  preheader?: string;
  /**
   * Body HTML — either plain paragraphs or the inner rows of a table. Kept
   * intentionally simple (inline styles only) for email-client compatibility.
   */
  bodyHtml: string;
  /** Plain-text rendering of the same message (required for a good fallback). */
  bodyText: string;
  /** Optional full-width highlight block (e.g. an OTP code). */
  highlight?: { label?: string; value: string };
  /** Optional call-to-action button. */
  cta?: { label: string; url: string };
  /** Free-form footer note; a security notice slot for alerts. */
  footerNote?: string;
}

/**
 * Escape the characters that matter inside HTML.
 *
 * Every value in an email that comes from data (a provider name, a user's
 * full name, a notification heading) has to be escaped before it is put into
 * the markup. Without this a display name containing markup is executed by
 * the mail client, and the template renders whatever the data said.
 *
 * `bodyHtml` is deliberately NOT escaped: it is the one field that is meant to
 * carry markup, and its callers own that content.
 */
export function escapeHtml(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Strips tags to build a readable text body when only HTML is provided. */
export function htmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function renderEmail(c: EmailContent): RenderedEmail {
  const heading = escapeHtml(c.heading);
  const preheader = c.preheader ? escapeHtml(c.preheader) : '';
  const highlightLabel = c.highlight?.label ? escapeHtml(c.highlight.label) : '';
  const highlightValue = c.highlight?.value ? escapeHtml(c.highlight.value) : '';
  const ctaLabel = c.cta?.label ? escapeHtml(c.cta.label) : '';
  const ctaUrl = c.cta?.url ? escapeHtml(c.cta.url) : '';
  const footerNote = c.footerNote ? escapeHtml(c.footerNote) : '';

  const highlightHtml = c.highlight
    ? `<tr><td style="padding:8px 0 4px;">
        <div style="background:#F5F6FB;border-radius:12px;padding:20px;text-align:center;">
          ${highlightLabel ? `<p style="margin:0 0 8px;color:#64748b;font-size:13px;">${highlightLabel}</p>` : ''}
          <div style="font-size:32px;letter-spacing:8px;color:${BRAND_NAVY};font-weight:700;">${highlightValue}</div>
        </div>
      </td></tr>`
    : '';

  const ctaHtml = c.cta
    ? `<tr><td style="padding:16px 0 4px;">
        <a href="${ctaUrl}" style="display:inline-block;background:${BRAND_NAVY};color:#ffffff;text-decoration:none;font-weight:600;padding:12px 28px;border-radius:8px;">${ctaLabel}</a>
      </td></tr>`
    : '';

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="x-preheader" content="${preheader}" />
  <title>${heading} – ${PLATFORM_NAME}</title>
</head>
<body style="margin:0;padding:0;background:#f0f2f5;font-family:'Segoe UI',Arial,sans-serif;">
  ${preheader ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${preheader}</div>` : ''}
  <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="background:#f0f2f5;padding:32px 12px;">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" role="presentation" style="max-width:600px;width:100%;background:#ffffff;border-radius:14px;overflow:hidden;box-shadow:0 2px 14px rgba(0,0,0,0.06);">
        <!-- Header -->
        <tr><td style="background:${BRAND_NAVY};padding:24px 32px;text-align:center;">
          <span style="color:#ffffff;font-size:22px;font-weight:700;letter-spacing:-0.3px;">${PLATFORM_NAME}</span>
        </td></tr>
        <!-- Accent rule -->
        <tr><td style="height:4px;background:${BRAND_ACCENT};"></td></tr>
        <!-- Body -->
        <tr><td style="padding:28px 32px;">
          <h1 style="margin:0 0 16px;color:#1a1a1a;font-size:20px;line-height:1.3;">${heading}</h1>
          <div style="color:#444;font-size:15px;line-height:1.7;">${c.bodyHtml}</div>
          ${highlightHtml}
          ${ctaHtml}
        </td></tr>
        <!-- Footer -->
        <tr><td style="background:#f8f9fc;border-top:1px solid #eceef5;padding:20px 32px;text-align:center;">
          ${footerNote ? `<p style="margin:0 0 10px;color:#64748b;font-size:13px;">${footerNote}</p>` : ''}
          <p style="margin:0;color:#9aa0ae;font-size:12px;">
            This is an automated message from ${PLATFORM_NAME}. Please do not reply.
            ${SUPPORT_EMAIL ? ` Need help? <a href="mailto:${SUPPORT_EMAIL}" style="color:${BRAND_NAVY};">${SUPPORT_EMAIL}</a>` : ''}
          </p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

  let text = `${c.heading}\n\n${c.bodyText}`;
  if (c.highlight) text += `\n\n${c.highlight.label ? c.highlight.label + ': ' : ''}${c.highlight.value}`;
  if (c.cta) text += `\n\n${c.cta.label}: ${c.cta.url}`;
  if (c.footerNote) text += `\n\n${c.footerNote}`;
  text += `\n\n— ${PLATFORM_NAME}`;

  return { html, text };
}

/**
 * Registry of named transactional templates. New business events plug in here
 * rather than scattering HTML across services. Content is data-driven so the
 * notification-service stays the single place email is authored.
 */
export const emailTemplates = {
  /** Generic informational notification (the old worker 'email' case). */
  generic: (title: string, bodyHtml: string): RenderedEmail =>
    renderEmail({
      heading: title,
      bodyHtml,
      bodyText: htmlToText(bodyHtml),
    }),

  /** Provider onboarding confirmation. */
  providerWelcome: (providerName: string): RenderedEmail =>
    renderEmail({
      heading: 'Welcome to BharatClap — Your Registration is Confirmed',
      preheader: 'Your provider registration was successful.',
      bodyHtml: `<p>Dear <strong>${escapeHtml(providerName)}</strong>,</p>
        <p>Thank you for registering as a service provider with ${PLATFORM_NAME}. We have received your registration and will contact you on your registered phone number and email with the next steps: document verification, training, and onboarding.</p>
        <p>Please keep your registered contact details active so you don't miss any updates.</p>`,
      bodyText: `Dear ${providerName},\n\nThank you for registering as a service provider with ${PLATFORM_NAME}. We will contact you with the next steps: document verification, training, and onboarding. Please keep your registered contact details active.`,
    }),

  /** Security alert sent after a customer successfully changes their password. */
  passwordChanged: (fullName?: string): RenderedEmail => {
    const name = (fullName || '').trim();
    return renderEmail({
      heading: 'Your password was changed',
      preheader: 'Security alert: your account password was updated.',
      bodyHtml: `<p>Hi${name ? ` <strong>${escapeHtml(name)}</strong>` : ''},</p>
        <p>The password for your ${PLATFORM_NAME} account was just changed successfully.</p>
        <p>If this was you, no further action is needed. <strong>If you did not make this change</strong>, please reset your password immediately and contact our support team &mdash; someone may have access to your account.</p>`,
      bodyText: `Hi${name ? ` ${name}` : ''},\n\nThe password for your ${PLATFORM_NAME} account was just changed successfully.\n\nIf this was you, no further action is needed. If you did not make this change, please reset your password immediately and contact our support team \u2014 someone may have access to your account.`,
      footerNote: 'Security notice: for your protection we always email you when your password changes.',
    });
  },
};
