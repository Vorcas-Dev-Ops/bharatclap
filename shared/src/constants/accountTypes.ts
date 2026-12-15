/**
 * The account and OTP vocabularies.
 *
 * `ACCOUNT_SUBJECT_TYPES` says whose account a request is about: a customer
 * or a partner. The deletion flow uses it to decide which obligations to
 * check, and the account-deletion response carries it back to the client.
 *
 * `OTP_PURPOSES` says why an OTP was issued. It is the allow-list both the
 * send path and the verify path enforce, so a purpose that is not in the list
 * can never reach the OTP store.
 */
export const ACCOUNT_SUBJECT_TYPES = ['CUSTOMER', 'PROVIDER'] as const;
export type AccountSubjectType = (typeof ACCOUNT_SUBJECT_TYPES)[number];

/** The subject type an account gets when the request does not say. */
export const DEFAULT_ACCOUNT_SUBJECT_TYPE: AccountSubjectType = 'CUSTOMER';

export const OTP_PURPOSES = [
  'LOGIN_REGISTRATION', 'PASSWORD_RESET', 'PHONE_CHANGE', 'ACCOUNT_DELETION',
] as const;
export type OtpPurpose = (typeof OTP_PURPOSES)[number];

export const isOtpPurpose = (value: unknown): value is OtpPurpose =>
  typeof value === 'string' && (OTP_PURPOSES as readonly string[]).includes(value);

export const isAccountSubjectType = (value: unknown): value is AccountSubjectType =>
  typeof value === 'string' && (ACCOUNT_SUBJECT_TYPES as readonly string[]).includes(value);