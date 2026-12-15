/**
 * The notification recipient vocabulary.
 *
 * `notification.notifications.recipient_type` is CHECK constrained to exactly
 * these three values (migrations/006), so a recipient type that is not listed
 * here can never be written. Two different things map onto that column — the
 * role inside an authenticated principal, and whatever a caller passes as a
 * list filter — and each used to carry its own private copy of the three
 * names, which is how a fourth value could be accepted in one path and reject
 * in the other.
 *
 * Only the VOCABULARY is shared. The mapping rules stay with the service that
 * owns them, because a principal-to-recipient mapping is a notification
 * concern, not a platform-wide one.
 */
export const RECIPIENT_TYPES = ['customer', 'provider', 'admin'] as const;
export type RecipientType = (typeof RECIPIENT_TYPES)[number];

/** The recipient type a row gets when the caller does not say. */
export const DEFAULT_RECIPIENT_TYPE: RecipientType = 'customer';

export const isRecipientType = (value: unknown): value is RecipientType =>
  typeof value === 'string' && (RECIPIENT_TYPES as readonly string[]).includes(value);
