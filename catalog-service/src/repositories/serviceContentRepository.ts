import { Pool } from 'pg';
import { getDb } from '../config/db';
import { processAndStoreImage, deleteStoredImage } from '../utils/imageStorage';

/**
 * Admin-authored detail content for one service, as consumed by the customer
 * service sheet. Three sections, all ordered and all optional: an empty section
 * simply renders nothing rather than falling back to boilerplate.
 */
export type ContentSection = 'steps' | 'aftercare' | 'faqs';

export interface ServiceStepEntity {
  id: string;
  title: string;
  description: string;
  image: string;
  display_order: number;
  is_active: boolean;
}

export interface ServiceAftercareTipEntity {
  id: string;
  title: string;
  tip: string;
  display_order: number;
  is_active: boolean;
}

export interface ServiceFaqEntity {
  id: string;
  question: string;
  answer: string;
  display_order: number;
  is_active: boolean;
}

export interface ServiceContentEntity {
  steps: ServiceStepEntity[];
  aftercare: ServiceAftercareTipEntity[];
  faqs: ServiceFaqEntity[];
}

/** A section as the admin UI submits it; ids are accepted but not required. */
export interface SectionInput {
  id?: string;
  title?: string;
  description?: string;
  image?: string;
  tip?: string;
  question?: string;
  answer?: string;
  is_active?: boolean;
}

export type ReplaceContentResult =
  | { ok: true; content: ServiceContentEntity }
  | { ok: false; message: string };

/** Per-section guards, so a bad submit gets a 400 instead of a raw 500. */
const MAX_ITEMS_PER_SECTION = 20;
const MAX_TITLE_LENGTH = 120;
const MAX_BODY_LENGTH = 1000;

const SECTION_TABLES: Record<ContentSection, string> = {
  steps: 'catalog.service_steps',
  aftercare: 'catalog.service_aftercare_tips',
  faqs: 'catalog.service_faqs',
};

/** The fields a submitted item must carry, and the ones it may carry. */
const SECTION_REQUIRED: Record<ContentSection, (keyof SectionInput)[]> = {
  steps: ['title'],
  aftercare: ['tip'],
  faqs: ['question', 'answer'],
};

const SECTION_COLUMNS: Record<ContentSection, string> = {
  steps: 'id, title, description, image, display_order, is_active',
  aftercare: 'id, title, tip, display_order, is_active',
  faqs: 'id, question, answer, display_order, is_active',
};

const text = (value: any): string => (value === null || value === undefined ? '' : String(value));

const trimmedLength = (value: any): number => text(value).trim().length;

export const mapStepRow = (row: any): ServiceStepEntity => ({
  id: String(row.id),
  title: text(row.title),
  description: text(row.description),
  image: text(row.image),
  display_order: Number(row.display_order) || 0,
  is_active: Boolean(row.is_active),
});

export const mapAftercareRow = (row: any): ServiceAftercareTipEntity => ({
  id: String(row.id),
  title: text(row.title),
  tip: text(row.tip),
  display_order: Number(row.display_order) || 0,
  is_active: Boolean(row.is_active),
});

export const mapFaqRow = (row: any): ServiceFaqEntity => ({
  id: String(row.id),
  question: text(row.question),
  answer: text(row.answer),
  display_order: Number(row.display_order) || 0,
  is_active: Boolean(row.is_active),
});

export class ServiceContentRepository {
  private static get pool(): Pool {
    return getDb();
  }

  /**
   * Resolve any accepted service identifier (UUID or legacy_mongo_id) to the
   * canonical UUID, or null when no live service matches. Same contract as the
   * related-services repository, so both admin surfaces accept the same ids.
   */
  static async resolveServiceId(rawId: string): Promise<string | null> {
    if (!rawId) return null;
    const res = await this.pool.query(
      `SELECT id FROM catalog.services
       WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1) AND deleted_at IS NULL
       LIMIT 1`,
      [rawId]
    );
    return res.rows[0] ? String(res.rows[0].id) : null;
  }

  private static async findSection<T>(
    serviceId: string,
    section: ContentSection,
    mapper: (row: any) => T,
    activeOnly: boolean
  ): Promise<T[]> {
    const res = await this.pool.query(
      `SELECT ${SECTION_COLUMNS[section]}
       FROM ${SECTION_TABLES[section]}
       WHERE service_id = $1${activeOnly ? ' AND is_active' : ''}
       ORDER BY display_order ASC, created_at ASC`,
      [serviceId]
    );
    return res.rows.map(mapper);
  }

  /**
   * Customer read path: only published rows. Returns the whole shape even when
   * every section is empty, so the sheet can decide section by section.
   */
  static async findPublishedContent(serviceId: string): Promise<ServiceContentEntity> {
    const [steps, aftercare, faqs] = await Promise.all([
      this.findSection(serviceId, 'steps', mapStepRow, true),
      this.findSection(serviceId, 'aftercare', mapAftercareRow, true),
      this.findSection(serviceId, 'faqs', mapFaqRow, true),
    ]);
    return { steps, aftercare, faqs };
  }

  /** Admin read path: everything, drafts included, in editing order. */
  static async findContent(serviceId: string): Promise<ServiceContentEntity> {
    const [steps, aftercare, faqs] = await Promise.all([
      this.findSection(serviceId, 'steps', mapStepRow, false),
      this.findSection(serviceId, 'aftercare', mapAftercareRow, false),
      this.findSection(serviceId, 'faqs', mapFaqRow, false),
    ]);
    return { steps, aftercare, faqs };
  }

  /**
   * Validate a section before anything is written. Returns a message rather
   * than throwing, so the controller answers 400 with something an admin can
   * act on ("step 3 needs a title").
   */
  private static validateSection(section: ContentSection, items: SectionInput[]): string | null {
    const label = section === 'aftercare' ? 'aftercare tip' : section === 'faqs' ? 'FAQ' : 'step';

    if (items.length > MAX_ITEMS_PER_SECTION) {
      return `${section} is limited to ${MAX_ITEMS_PER_SECTION} ${label}s`;
    }

    for (const [index, item] of items.entries()) {
      for (const field of SECTION_REQUIRED[section]) {
        if (trimmedLength(item[field]) === 0) {
          return `${label} ${index + 1} needs a ${String(field)}`;
        }
      }
      if (trimmedLength(item.title) > MAX_TITLE_LENGTH) {
        return `${label} ${index + 1}: title must be under ${MAX_TITLE_LENGTH} characters`;
      }
      if (trimmedLength(item.question) > MAX_TITLE_LENGTH) {
        return `${label} ${index + 1}: question must be under ${MAX_TITLE_LENGTH} characters`;
      }
      for (const field of ['description', 'tip', 'answer'] as const) {
        if (trimmedLength(item[field]) > MAX_BODY_LENGTH) {
          return `${label} ${index + 1}: ${field} must be under ${MAX_BODY_LENGTH} characters`;
        }
      }
      if (section === 'steps') {
        const image = text(item.image).trim();
        const allowed =
          image === '' ||
          image.startsWith('/uploads/') ||
          image.startsWith('http://') ||
          image.startsWith('https://') ||
          image.startsWith('data:image/');
        if (!allowed) {
          return `${label} ${index + 1}: image must be an uploaded path, an http(s) link or a pasted image`;
        }
      }
    }
    return null;
  }

  /**
   * Replace the submitted sections for one service in a single transaction.
   * Sections that are absent from the payload are left untouched, so the admin
   * UI can save one tab at a time without wiping the others.
   *
   * Rows are re-inserted rather than diffed: the ids are not used anywhere
   * outside the modal itself, and replacing the set keeps ordering, drafts and
   * deletions in one unambiguous statement of intent.
   */
  static async replaceContent(
    serviceId: string,
    sections: Partial<Record<ContentSection, SectionInput[]>>
  ): Promise<ReplaceContentResult> {
    const targets = (Object.keys(sections) as ContentSection[]).filter((key) =>
      Array.isArray(sections[key])
    );

    for (const section of targets) {
      const invalid = this.validateSection(section, sections[section] as SectionInput[]);
      if (invalid) return { ok: false, message: invalid };
    }

    // Upload before the transaction opens: writing a file and rolling a DB
    // transaction back should never leave each other half-finished, and a bad
    // data URI must cost the admin a 400 rather than a rolled-back write.
    if (targets.includes('steps')) {
      const steps = sections.steps as SectionInput[];
      const slug = await this.serviceSlug(serviceId);
      for (const item of steps) {
        const raw = text(item.image).trim();
        item.image = raw.startsWith('data:image/')
          ? (await processAndStoreImage(raw, 'service-content', slug || serviceId)) || ''
          : raw;
      }
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      // Step images are the only uploads here. Remember what the service used
      // to reference so an orphaned file can be cleaned after the commit.
      let previousImages: string[] = [];
      if (targets.includes('steps')) {
        const old = await client.query(
          `SELECT image FROM catalog.service_steps WHERE service_id = $1 AND image IS NOT NULL`,
          [serviceId]
        );
        previousImages = old.rows.map((row) => text(row.image)).filter(Boolean);
      }

      for (const section of targets) {
        const items = sections[section] as SectionInput[];
        await client.query(
          `DELETE FROM ${SECTION_TABLES[section]} WHERE service_id = $1`,
          [serviceId]
        );

        if (items.length === 0) continue;

        if (section === 'steps') {
          const rows = items.map((item, index) => ({
            title: text(item.title).trim(),
            description: text(item.description).trim(),
            // Already a stored path or a passthrough URL by this point.
            image: text(item.image).trim(),
            order: index,
            active: item.is_active === undefined ? true : Boolean(item.is_active),
          }));
          await client.query(
            `INSERT INTO catalog.service_steps
               (service_id, title, description, image, display_order, is_active)
             SELECT $1, t.title, t.description, t.image, t.ord, t.active
             FROM unnest(
               $2::text[], $3::text[], $4::text[], $5::int[], $6::boolean[]
             ) AS t(title, description, image, ord, active)`,
            [
              serviceId,
              rows.map((r) => r.title),
              rows.map((r) => r.description),
              rows.map((r) => r.image),
              rows.map((r) => r.order),
              rows.map((r) => r.active),
            ]
          );
        } else if (section === 'aftercare') {
          await client.query(
            `INSERT INTO catalog.service_aftercare_tips
               (service_id, title, tip, display_order, is_active)
             SELECT $1, t.title, t.tip, t.ord, t.active
             FROM unnest(
               $2::text[], $3::text[], $4::int[], $5::boolean[]
             ) AS t(title, tip, ord, active)`,
            [
              serviceId,
              items.map((item) => text(item.title).trim()),
              items.map((item) => text(item.tip).trim()),
              items.map((_, index) => index),
              items.map((item) =>
                item.is_active === undefined ? true : Boolean(item.is_active)
              ),
            ]
          );
        } else {
          await client.query(
            `INSERT INTO catalog.service_faqs
               (service_id, question, answer, display_order, is_active)
             SELECT $1, t.question, t.answer, t.ord, t.active
             FROM unnest(
               $2::text[], $3::text[], $4::int[], $5::boolean[]
             ) AS t(question, answer, ord, active)`,
            [
              serviceId,
              items.map((item) => text(item.question).trim()),
              items.map((item) => text(item.answer).trim()),
              items.map((_, index) => index),
              items.map((item) =>
                item.is_active === undefined ? true : Boolean(item.is_active)
              ),
            ]
          );
        }
      }

      await client.query('COMMIT');

      if (previousImages.length > 0) {
        await this.deleteUnreferencedImages(previousImages).catch(() => undefined);
      }

      return { ok: true, content: await this.findContent(serviceId) };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** Slug for an upload filename; falls back to the id when unnamed. */
  private static async serviceSlug(serviceId: string): Promise<string> {
    const res = await this.pool.query(
      `SELECT s.slug, c.slug AS category_slug
       FROM catalog.services s
       LEFT JOIN catalog.categories c ON c.id = s.category_id
       WHERE s.id = $1`,
      [serviceId]
    );
    const row = res.rows[0];
    if (!row) return '';
    return [row.category_slug, row.slug].filter(Boolean).join('-');
  }

  /**
   * Best-effort housekeeping: a step image the admin replaced or removed should
   * not linger in /uploads. Only files still unreferenced anywhere in the table
   * are deleted, so a path reused across services survives.
   */
  private static async deleteUnreferencedImages(candidates: string[]): Promise<void> {
    const res = await this.pool.query(
      `SELECT DISTINCT image FROM catalog.service_steps WHERE image = ANY($1::text[])`,
      [candidates]
    );
    const stillUsed = new Set(res.rows.map((row) => text(row.image)));
    await Promise.all(
      candidates
        .filter((image) => image.startsWith('/uploads/') && !stillUsed.has(image))
        .map((image) => deleteStoredImage(image))
    );
  }

}
