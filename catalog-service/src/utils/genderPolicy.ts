// ponytail: the vocabulary itself is shared — the catalog service validates it
// and the frontend renders it, so both sides read the same definition.
import {
  GENDER_APPLICABILITIES,
  isGenderApplicability,
  matchingApplicabilities,
  type GenderApplicability,
} from '@bharatclap/shared';

export { GENDER_APPLICABILITIES, isGenderApplicability, matchingApplicabilities };
export type { GenderApplicability };

export class GenderPolicyError extends Error {
  constructor(message: string, public status = 400, public code = 'INVALID_GENDER') {
    super(message);
  }
}

export function parseGenderQuery(value: unknown, query: Record<string, unknown> = {}): GenderApplicability | undefined {
  // Express's simple query parser leaves bracketed parameters as literal keys.
  if (Object.keys(query).some(key => key.startsWith('gender[') || key.startsWith('gender.'))) {
    throw new GenderPolicyError('gender must be a single applicability value');
  }
  if (value === undefined) return undefined;
  if (!isGenderApplicability(value)) throw new GenderPolicyError('gender must be men, women, or unisex');
  return value;
}

export function readApplicability(
  body: Record<string, unknown>,
  camel = 'genderApplicability',
  snake = 'gender_applicability',
): GenderApplicability | undefined {
  const normalize = (value: unknown): GenderApplicability => {
    const normalized = value === 'male' ? 'men' : value === 'female' ? 'women' : value;
    if (!isGenderApplicability(normalized)) throw new GenderPolicyError(`${camel} must be men, women, or unisex`);
    return normalized;
  };
  const a = body[camel] === undefined ? undefined : normalize(body[camel]);
  const b = body[snake] === undefined ? undefined : normalize(body[snake]);
  if (a !== undefined && b !== undefined && a !== b) throw new GenderPolicyError(`Conflicting ${camel} fields`);
  return a ?? b;
}

export interface GenderCategory {
  requiresGenderSelection: boolean;
  defaultGenderApplicability?: GenderApplicability;
}

export function categoryDefault(category: GenderCategory): GenderApplicability {
  if (!isGenderApplicability(category.defaultGenderApplicability)) {
    throw new GenderPolicyError('Configure a default applicability for this category', 409, 'CATEGORY_GENDER_DEFAULT_NOT_CONFIGURED');
  }
  return category.defaultGenderApplicability;
}

export function creationApplicability(explicit: GenderApplicability | undefined, category: GenderCategory): GenderApplicability {
  return explicit ?? (category.requiresGenderSelection ? categoryDefault(category) : 'men');
}

export function listingAudience(
  explicit: GenderApplicability | undefined,
  category?: GenderCategory | null,
  admin = false,
  serviceScoped = false,
): GenderApplicability | undefined {
  if (explicit !== undefined) return explicit;
  if (!admin && !serviceScoped && category?.requiresGenderSelection) return categoryDefault(category);
  return undefined;
}

export function parseCatalogScope(value: unknown): string | undefined {
  if (value === undefined || value === 'all') return undefined;
  if (typeof value !== 'string' || !value.trim()) throw new GenderPolicyError('Invalid catalog scope', 400, 'INVALID_CATALOG_SCOPE');
  return value.trim();
}

export function parseGenderToggle(body: Record<string, unknown>): boolean | undefined {
  const a = body.requiresGenderSelection;
  const b = body.requires_gender_selection;
  if ((a !== undefined && typeof a !== 'boolean') || (b !== undefined && typeof b !== 'boolean') ||
      (a !== undefined && b !== undefined && a !== b)) {
    throw new GenderPolicyError('requiresGenderSelection must be a boolean', 400, 'INVALID_CATEGORY_CONFIGURATION');
  }
  return (a ?? b) as boolean | undefined;
}
