/**
 * The gender vocabularies.
 *
 * Two different vocabularies live here and they must not be merged:
 *
 *   - `GENDER_APPLICABILITIES` is what a CATALOG item is offered to
 *     (`men`, `women`, `unisex`). It is the audience axis of the catalog.
 *   - `PROVIDER_GENDERS` is what a PARTNER is (`MALE`, `FEMALE`, `ANY`) and
 *     what a service may REQUIRE of them. It is the matching axis.
 *
 * The applicability list is the contract between the catalog service (which
 * validates it) and the frontend (which renders it), so it is checked rather
 * than trusted: the shared suite and the frontend suite assert both against
 * the same fixture.
 */
export const GENDER_APPLICABILITIES = ['men', 'women', 'unisex'] as const;
export type GenderApplicability = (typeof GENDER_APPLICABILITIES)[number];

export const isGenderApplicability = (value: unknown): value is GenderApplicability =>
  typeof value === 'string' && (GENDER_APPLICABILITIES as readonly string[]).includes(value);

/** The audiences a listing for `audience` must return. */
export const matchingApplicabilities = (audience: GenderApplicability): GenderApplicability[] =>
  audience === 'unisex' ? ['unisex'] : [audience, 'unisex'];

// ─── The partner-matching axis ─────────────────────────────────────────────

export const PROVIDER_GENDERS = ['MALE', 'FEMALE', 'ANY'] as const;
export type ProviderGender = (typeof PROVIDER_GENDERS)[number];

/** The spellings that mean "male", in the order the legacy helpers checked them. */
export const MALE_GENDER_ALIASES = ['MALE', 'MEN', 'MAN'] as const;
/** The spellings that mean "female", in the order the legacy helpers checked them. */
export const FEMALE_GENDER_ALIASES = ['FEMALE', 'WOMEN', 'WOMAN'] as const;

/**
 * Fold a catalog/partner gender onto the matching axis.
 *
 * Unrecognised and absent values fold to `ANY` — the same value the two
 * service-local helpers this replaces produced.
 */
export const normalizeProviderGender = (gender?: string | null): ProviderGender => {
  if (!gender) return 'ANY';
  const upper = gender.trim().toUpperCase();
  if ((MALE_GENDER_ALIASES as readonly string[]).includes(upper)) return 'MALE';
  if ((FEMALE_GENDER_ALIASES as readonly string[]).includes(upper)) return 'FEMALE';
  return 'ANY';
};