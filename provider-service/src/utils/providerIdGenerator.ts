import { getDb } from '../config/db';

export const STANDARD_CATEGORY_CODES: Record<string, string> = {
  electrician: 'ELE',
  plumber: 'PLM',
  'ac technician': 'ACT',
  carpenter: 'CAR',
  painter: 'PNT',
  cleaning: 'CLN',
  'pest control': 'PST',
  salon: 'SAL',
  beauty: 'BEA',
  'appliance repair': 'APR',
  'home cleaning': 'HCL',
  'water purifier': 'WTR',
  cctv: 'CCT',
  'ro service': 'ROS',
  'tv repair': 'TVR',
  'washing machine': 'WMR',
  refrigerator: 'RFR',
  // Locksmith work is its own catalog category (migration 077). Without an entry
  // here every provider under it would be issued a generic BC-GEN code.
  'key making': 'KEY',
  locksmith: 'LSM',
};

export function resolveCategoryCode(
  categoryName?: string
): { categoryCode: string; categoryName: string } {
  let code = 'GEN';
  let name = categoryName || 'General';

  if (categoryName) {
    const cleanName = categoryName.trim().toLowerCase();
    for (const [key, val] of Object.entries(STANDARD_CATEGORY_CODES)) {
      if (cleanName.includes(key) || key.includes(cleanName)) {
        code = val;
        name = categoryName;
        break;
      }
    }
  }

  return { categoryCode: code, categoryName: name };
}

/**
 * Generates an enterprise unique Provider ID (e.g. BC-ELE-000001) atomically.
 *
 * The sequence number comes from the highest code already in use, not from a
 * row count: a count hands out a number that is already taken when a code was
 * released or when two partners are provisioned at the same moment, and
 * ux_provider_code is a unique index, so a collision aborts the call and the
 * partner ends up without an ID. A collision is retried with the next number.
 */
export async function generateProviderCode(
  providerId: string,
  categoryName?: string,
  tenantPrefix = 'BC'
): Promise<string> {
  const db = getDb();
  const { categoryCode } = resolveCategoryCode(categoryName);

  for (let attempt = 0; attempt < 5; attempt++) {
    const seqRes = await db.query(
      `SELECT COALESCE(MAX((regexp_match(provider_code, '([0-9]+)$'))[1]::int), 0)::int AS max_seq
       FROM provider.providers
       WHERE provider_code IS NOT NULL`
    );
    const nextSeq = (Number(seqRes.rows[0]?.max_seq) || 0) + 1 + attempt;
    const seqFormatted = String(nextSeq).padStart(6, '0');
    const generatedCode = `${tenantPrefix}-${categoryCode}-${seqFormatted}`;

    try {
      const updateRes = await db.query(
        `UPDATE provider.providers
         SET provider_code = $1,
             updated_at = NOW()
         WHERE (id = public.try_uuid($2) OR legacy_mongo_id = $2)
           AND provider_code IS NULL
         RETURNING provider_code`,
        [generatedCode, providerId]
      );

      if (updateRes.rowCount === 0) {
        // Someone else already issued a code for this partner -- keep theirs.
        const current = await db.query(
          `SELECT provider_code FROM provider.providers
           WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1)
           LIMIT 1`,
          [providerId]
        );
        return current.rows[0]?.provider_code || generatedCode;
      }

      return generatedCode;
    } catch (err: any) {
      // 23505 = unique_violation: the number was taken between the sequence
      // lookup and the update. Try the next one.
      if (err?.code === '23505' && attempt < 4) continue;
      throw err;
    }
  }

  throw new Error(`Could not generate a unique provider_code for ${providerId}`);
}

export async function backfillProviderCodesBatch(batchSize = 500): Promise<{ processed: number; success: number }> {
  const db = getDb();
  const unassignedRes = await db.query(
    `SELECT id FROM provider.providers
     WHERE provider_code IS NULL
       AND deleted_at IS NULL
     ORDER BY created_at ASC
     LIMIT $1`,
    [batchSize]
  );

  let successCount = 0;
  for (const row of unassignedRes.rows) {
    try {
      await generateProviderCode(String(row.id));
      successCount++;
    } catch (err: any) {
      console.error(`[BACKFILL-ERROR] Failed generating provider_code for ${row.id}:`, err?.message);
    }
  }

  return { processed: unassignedRes.rows.length, success: successCount };
}
