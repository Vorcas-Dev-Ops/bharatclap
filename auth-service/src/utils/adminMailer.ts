import nodemailer from 'nodemailer';
import { sendMsg91EmailOtp } from './msg91';

/**
 * Outbound mail for admin security events.
 *
 * Deliberately separate from the customer templates: an admin notice has to say
 * what a customer notice must not — that 2FA is still required, and that every
 * session has been signed out. Delivery order mirrors the customer flow
 * (MSG91 template when configured, otherwise SMTP, otherwise a console line so
 * local development still works without credentials).
 */

const getTransporter = () => nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.SMTP_EMAIL,
    pass: process.env.SMTP_PASSWORD,
  },
});

async function deliver(options: {
  to: string;
  subject: string;
  text: string;
  html: string;
  /** Present only when MSG91 can carry the same payload as an OTP template. */
  msg91Otp?: string;
}): Promise<void> {
  const { to, subject, text, html, msg91Otp } = options;

  if (msg91Otp && process.env.MSG91_AUTHKEY && process.env.MSG91_EMAIL_TEMPLATE_ID) {
    try {
      const result = await sendMsg91EmailOtp(to, msg91Otp);
      if (result.success) return;
    } catch (err: any) {
      console.error('[ADMIN_MAIL] MSG91 delivery failed:', err?.message || err);
    }
  }

  if (process.env.SMTP_EMAIL && process.env.SMTP_PASSWORD) {
    await getTransporter().sendMail({
      from: `"BharatClap Admin" <${process.env.SMTP_EMAIL}>`,
      to,
      subject,
      text,
      html,
    });
    return;
  }

  console.log(`[MOCK ADMIN EMAIL] ${subject} -> ${to}: ${text}`);
}

const shell = (heading: string, body: string) => `
  <div style="font-family: Arial, sans-serif; padding: 24px; max-width: 600px; margin: auto; border: 1px solid #e2e8f0; border-radius: 12px;">
    <h2 style="color: #1D2B83; margin: 0 0 16px;">${heading}</h2>
    ${body}
    <p style="color: #64748b; font-size: 12px; margin-top: 24px;">
      BharatClap administrator notice. If this was not you, contact the platform owner immediately.
    </p>
  </div>
`;

export async function sendAdminPasswordResetEmail(to: string, otp: string): Promise<void> {
  const html = shell('Administrator password reset', `
    <p style="color: #334155;">A password reset was requested for this administrator account.</p>
    <div style="background-color: #F8F9FC; padding: 18px; text-align: center; border-radius: 10px; margin: 20px 0;">
      <div style="font-size: 32px; letter-spacing: 8px; color: #1D2B83; font-weight: bold;">${otp}</div>
    </div>
    <p style="color: #334155; margin-bottom: 0;">The code expires in 10 minutes and can be used once.</p>
    <p style="color: #334155; margin-bottom: 0;">Your authenticator app is still required to sign in after the reset, and every existing session will be signed out.</p>
  `);

  await deliver({
    to,
    subject: 'Administrator password reset code – BharatClap',
    text: `Your administrator password reset code is ${otp}. It expires in 10 minutes and can be used once. Two-factor authentication is still required to sign in, and existing sessions will be signed out.`,
    html,
    msg91Otp: otp,
  });
}

export async function sendAdminEmailChangedAlert(oldEmail: string, newEmail: string): Promise<void> {
  const html = shell('Sign-in email changed', `
    <p style="color: #334155;">The sign-in email for this administrator account was changed.</p>
    <div style="background-color: #F8F9FC; padding: 16px; border-radius: 10px; margin: 20px 0;">
      <p style="margin: 0; color: #64748b; font-size: 13px;">Previous address</p>
      <p style="margin: 4px 0 12px; color: #334155; font-weight: bold;">${oldEmail}</p>
      <p style="margin: 0; color: #64748b; font-size: 13px;">New address</p>
      <p style="margin: 4px 0 0; color: #334155; font-weight: bold;">${newEmail}</p>
    </div>
    <p style="color: #334155; margin-bottom: 0;">All sessions were signed out. This alert is sent to the previous address so an unexpected change is visible even if the new address is not yours.</p>
  `);

  await deliver({
    to: oldEmail,
    subject: 'Administrator sign-in email changed – BharatClap',
    text: `The sign-in email for this administrator account changed from ${oldEmail} to ${newEmail}. All sessions were signed out.`,
    html,
  });
}
