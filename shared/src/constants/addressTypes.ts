/**
 * The address type vocabulary.
 *
 * `auth.addresses.address_type` is CHECK constrained to exactly these three
 * values (migrations/001_auth.sql), so this is a domain contract rather than
 * a UI choice — the frontend mirrors it for the same reason.
 */
export const ADDRESS_TYPES = ['Home', 'Work', 'Other'] as const;
export type AddressType = (typeof ADDRESS_TYPES)[number];

/** The type a new address gets when the user does not pick one. */
export const DEFAULT_ADDRESS_TYPE: AddressType = 'Home';

export const isAddressType = (value: unknown): value is AddressType =>
  typeof value === 'string' && (ADDRESS_TYPES as readonly string[]).includes(value);