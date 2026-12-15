// ponytail: the audience vocabulary is mirrored from `@bharatclap/shared`
// (the catalog service validates it, the frontend renders it). The mirror is
// CHECKED — `lib/labels.test.mjs` reads the shared fixture.
import { GENDER_APPLICABILITIES, type GenderApplicability } from './labels.ts';

export { GENDER_APPLICABILITIES };
export type { GenderApplicability };

export interface GenderCategory {
  requiresGenderSelection?: boolean;
  defaultGenderApplicability?: unknown;
}

export function isGenderApplicability(value: unknown): value is GenderApplicability {
  return typeof value === 'string' && GENDER_APPLICABILITIES.includes(value as GenderApplicability);
}

export function applicabilityLabel(value: unknown): string {
  return value === 'men' ? 'Men Only' : value === 'women' ? 'Women Only' : value === 'unisex' ? 'Unisex' : 'Not configured';
}

export function configuredAudience(category?: GenderCategory): GenderApplicability | undefined {
  return category?.requiresGenderSelection && isGenderApplicability(category.defaultGenderApplicability)
    ? category.defaultGenderApplicability : undefined;
}

export function initialServiceApplicability(
  service: { genderApplicability?: unknown; gender_applicability?: unknown } | null,
  category?: GenderCategory,
): GenderApplicability | '' {
  if (service) {
    const saved = service.genderApplicability ?? service.gender_applicability;
    return isGenderApplicability(saved) ? saved : '';
  }
  return category?.requiresGenderSelection ? configuredAudience(category) ?? '' : 'men';
}

export function matchesAudience(value: unknown, audience: GenderApplicability): boolean {
  return value === audience || value === 'unisex';
}

export function audienceCacheKey(categoryId: string, audience?: GenderApplicability): string {
  return `${categoryId}:${audience ?? 'default'}`;
}

export async function fetchAudienceCatalog<T>(
  apiUrl: string,
  scope: { categoryId: string } | { serviceId: string },
  audience?: GenderApplicability,
  signal?: AbortSignal,
): Promise<T[]> {
  const isCategory = 'categoryId' in scope;
  const id = isCategory ? scope.categoryId : scope.serviceId;
  if (!id || id === 'all') throw new Error('Select a catalog scope first.');
  const query = new URLSearchParams({ [isCategory ? 'category_id' : 'service_id']: id });
  if (audience) query.set('gender', audience);
  const response = await fetch(`${apiUrl}/${isCategory ? 'services' : 'sub-services'}?${query}`, {
    signal,
    cache: 'no-store',
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.message || 'Failed to load catalog services.');
  return Array.isArray(data) ? data : data.data || [];
}

export interface CatalogCategoryOption {
  id?: string;
  _id?: string;
  legacy_mongo_id?: string | null;
  name?: string;
  category_name?: string;
  status?: string;
}

export function resolveCatalogCategory(categories: CatalogCategoryOption[], id?: string): CatalogCategoryOption | undefined {
  if (!id || id === 'all') return undefined;
  return categories.find(category => category.status !== 'inactive' &&
    (category.id === id || category._id === id || category.legacy_mongo_id === id));
}
