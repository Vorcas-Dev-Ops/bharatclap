import axios from 'axios';
import https from 'https';
import dns from 'dns';
import dotenv from 'dotenv';
import path from 'path';

try {
  dns.setDefaultResultOrder('ipv4first');
} catch (_) {}

const ipv4Agent = new https.Agent({ family: 4, keepAlive: true });

dotenv.config({ path: path.resolve(__dirname, '../../.env') });
dotenv.config();

/**
 * MSG91 OTP & Email Integration Service
 * Based on official MSG91 API v5 Documentation:
 * - Send OTP (SMS): POST https://control.msg91.com/api/v5/otp
 * - Verify OTP: GET https://control.msg91.com/api/v5/otp/verify
 * - Retry/Resend OTP: GET https://control.msg91.com/api/v5/otp/retry
 * - Send Email (OTP/Transactional): POST https://control.msg91.com/api/v5/email/send
 * - OTP Widget API: POST https://api.msg91.com/api/v5/widget/sendOtp
 */

export interface Msg91OtpResult {
  success: boolean;
  message?: string;
  data?: any;
  error?: string;
  /**
   * MSG91 request_id. This is the only handle that resolves to their delivery
   * report (`/api/v5/otp/details`, dashboard Send Log, a support ticket), so it
   * has to survive the call instead of being printed and dropped.
   */
  requestId?: string;
  /** MSG91's own error code when the request was rejected (203/211/400/418…). */
  providerCode?: string;
  /**
   * False when the rejection is an account/configuration problem that a second
   * POST cannot fix (IP whitelist, sender/DLT, archived template). Retrying
   * those only doubles the latency the caller is waiting on.
   */
  retryable: boolean;
  /** 'mock' when no credentials were configured and nothing left this process. */
  transport: 'msg91' | 'smtp' | 'mock';
}

/**
 * MSG91 rejections that mean "the account is misconfigured", not "the network
 * hiccuped". Measured against this authkey: 418 is IP-not-whitelisted, 203 an
 * unrecognised sender/DLT entity, 211 a template with no DLT id, 400 a
 * missing/archived template, 311 a duplicate inside their 10s window.
 */
const NON_RETRYABLE_MSG91_CODES = new Set(['203', '204', '211', '300', '311', '400', '401', '418']);

/** Turns any MSG91 error body (or a thrown axios error) into a recorded outcome. */
function msg91Failure(err: any, fallback: string): Msg91OtpResult {
  const body = err?.response?.data;
  const code = body?.code !== undefined && body?.code !== null ? String(body.code) : undefined;
  const detail = typeof body === 'string' ? body : (body?.message || body?.errors || err?.message);
  return {
    success: false,
    error: String(detail || fallback),
    providerCode: code,
    // An HTTP response came back, so the question is whether a repeat POST can
    // help; a transport-level error (timeout/reset) never got an answer, so it can.
    retryable: code ? NON_RETRYABLE_MSG91_CODES.has(code) === false : true,
    transport: 'msg91',
  };
}

export function formatMobile(phone: string): string {
  const digitsOnly = phone.replace(/\D/g, '');
  if (digitsOnly.length === 10) return `91${digitsOnly}`;
  if (digitsOnly.startsWith('91') && digitsOnly.length === 12) return digitsOnly;
  // Indian subscribers written with the trunk prefix ("0987654321") or in +91
  // form arrive here as 11 digits. MSG91 accepts them and then silently delivers
  // to nothing, which is the worst possible failure mode: a 200 and no SMS.
  // Drop a leading 0 and retry as a plain 10-digit national number.
  if (digitsOnly.length === 11 && digitsOnly.startsWith('0')) return `91${digitsOnly.slice(1)}`;
  return digitsOnly;
}

/**
 * Send SMS OTP via MSG91 API v5
 */
export async function sendMsg91SmsOtp(phone: string, otpCode: string): Promise<Msg91OtpResult> {
  const authKey = process.env.MSG91_AUTHKEY;
  const templateId = process.env.MSG91_TEMPLATE_ID;
  const senderId = process.env.MSG91_SENDER_ID || 'BHRTCP';

  if (!authKey || !templateId) {
    console.warn('[MSG91 SMS MOCK] Missing MSG91_AUTHKEY or MSG91_TEMPLATE_ID; no SMS was sent');
    // Reported as 'skipped' by the caller, not as a success: nothing left this process.
    return { success: false, error: 'MSG91 not configured', retryable: false, transport: 'mock' };
  }

  const mobile = formatMobile(phone);

  try {
    const params: Record<string, any> = {
      authkey: authKey,
      template_id: templateId,
      mobile: mobile,
      otp: otpCode,
      otp_expiry: 5, // 5 minutes
      otp_length: 6,
    };
    if (senderId) {
      params.sender = senderId;
    }

    const res = await axios.post(
      'https://control.msg91.com/api/v5/otp',
      {
        OTP: otpCode,
        otp: otpCode,
        var: otpCode,
        var1: otpCode,
        code: otpCode,
      },
      {
        params,
        headers: {
          'Content-Type': 'application/json',
          'authkey': authKey,
        },
        httpsAgent: ipv4Agent,
        timeout: 8000,
      }
    );

    if (res.data?.type === 'error') {
      const failure = msg91Failure({ response: { data: res.data } }, 'MSG91 rejected SMS request');
      console.error('[MSG91 SMS ERROR]', res.data);
      return failure;
    }

    const requestId = res.data?.request_id ? String(res.data.request_id) : undefined;
    console.log(`[MSG91 SMS ACCEPTED] phone=******${mobile.slice(-4)} request_id=${requestId || 'n/a'} (accepted means queued, not delivered)`);
    return { success: true, data: res.data, requestId, retryable: true, transport: 'msg91' };
  } catch (err: any) {
    const failure = msg91Failure(err, 'MSG91 SMS request failed');
    console.error(`[MSG91 SMS EXCEPTION] phone=******${mobile.slice(-4)}: ${failure.error}`);
    return failure;
  }
}

/**
 * Send Email OTP via MSG91 Email API v5
 */
export async function sendMsg91EmailOtp(email: string, otpCode: string): Promise<Msg91OtpResult> {
  const authKey = process.env.MSG91_AUTHKEY;
  const templateId = process.env.MSG91_EMAIL_TEMPLATE_ID;
  const domain = process.env.MSG91_EMAIL_DOMAIN;
  const fromEmail = process.env.MSG91_EMAIL_FROM_EMAIL || `otp@${domain || 'bharatclap.in'}`;
  const fromName = process.env.MSG91_EMAIL_FROM_NAME || 'BharatClap';

  if (!authKey || !templateId) {
    return {
      success: false,
      error: 'MSG91_EMAIL_TEMPLATE_ID or MSG91_AUTHKEY not configured',
      retryable: false,
      transport: 'mock',
    };
  }

  try {
    const payload = {
      recipients: [
        {
          to: [{ email: email.trim().toLowerCase() }],
          variables: {
            otp: otpCode,
            OTP: otpCode,
            code: otpCode,
          },
        },
      ],
      from: {
        name: fromName,
        email: fromEmail,
      },
      domain: domain || undefined,
      template_id: templateId,
    };

    const res = await axios.post('https://control.msg91.com/api/v5/email/send', payload, {
      headers: {
        'Content-Type': 'application/json',
        'authkey': authKey,
      },
      httpsAgent: ipv4Agent,
      timeout: 8000,
    });

    if (res.data?.type === 'error' || res.data?.status === 'error') {
      const failure = msg91Failure({ response: { data: res.data } }, 'MSG91 rejected email request');
      console.error('[MSG91 EMAIL ERROR]', res.data);
      return failure;
    }

    const requestId = res.data?.request_id ? String(res.data.request_id) : undefined;
    console.log(`[MSG91 EMAIL ACCEPTED] email=${email.slice(0, 2)}***@${email.split('@')[1] || 'unknown'} request_id=${requestId || 'n/a'}`);
    return { success: true, data: res.data, requestId, retryable: true, transport: 'msg91' };
  } catch (err: any) {
    const failure = msg91Failure(err, 'MSG91 email request failed');
    const [local = '', domain = 'unknown'] = email.split('@');
    console.error(`[MSG91 EMAIL EXCEPTION] email=${local.slice(0, 2)}***@${domain}: ${failure.error}`);
    return failure;
  }
}

/**
 * Verify OTP directly with MSG91 API v5
 */
export async function verifyMsg91Otp(phone: string, otpCode: string): Promise<boolean> {
  const authKey = process.env.MSG91_AUTHKEY;
  if (!authKey) return false;

  const mobile = formatMobile(phone);

  try {
    const res = await axios.get('https://control.msg91.com/api/v5/otp/verify', {
      params: {
        otp: otpCode,
        mobile: mobile,
      },
      headers: {
        authkey: authKey,
      },
      httpsAgent: ipv4Agent,
      timeout: 8000,
    });

    return res.data?.type === 'success' || res.data?.message === 'OTP verified success';
  } catch (err: any) {
    console.error('[MSG91 VERIFY ERROR]', err.response?.data || err.message);
    return false;
  }
}

/**
 * Resend/Retry OTP via MSG91 API v5
 */
export async function retryMsg91Otp(phone: string, retryType: 'text' | 'voice' = 'text'): Promise<Msg91OtpResult> {
  const authKey = process.env.MSG91_AUTHKEY;
  if (!authKey) return { success: false, error: 'MSG91_AUTHKEY not configured', retryable: false, transport: 'mock' };

  const mobile = formatMobile(phone);

  try {
    const res = await axios.get('https://control.msg91.com/api/v5/otp/retry', {
      params: {
        authkey: authKey,
        mobile: mobile,
        retrytype: retryType,
      },
      headers: {
        authkey: authKey,
      },
      httpsAgent: ipv4Agent,
      timeout: 8000,
    });

    if (res.data?.type === 'error') {
      return msg91Failure({ response: { data: res.data } }, 'Retry failed');
    }

    return {
      success: true,
      data: res.data,
      requestId: res.data?.request_id ? String(res.data.request_id) : undefined,
      retryable: true,
      transport: 'msg91',
    };
  } catch (err: any) {
    return msg91Failure(err, 'MSG91 retry request failed');
  }
}
