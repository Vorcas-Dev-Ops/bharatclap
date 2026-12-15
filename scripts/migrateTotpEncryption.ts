/**
 * Migration script: encrypt existing plaintext TOTP seeds in auth.admins
 * and auth.admin_handovers using AES-256-GCM (shared encryption.ts).
 *
 * Usage:
 *   npx ts-node scripts/migrateTotpEncryption.ts
 *
 * Safety:
 *   - Idempotent: skips already-encrypted values (detected by version prefix).
 *   - Dry-run by default: pass --apply to actually write changes.
 *   - Does NOT drop legacy plaintext columns (that is a separate migration).
 *   - Historical backups containing plaintext seeds must be handled separately.
 *
 * Prerequisites:
 *   - ENCRYPTION_KEY (or ENCRYPTION_KEY_V1) must be set in the environment.
 *   - DATABASE_URL must be set.
 *   - The 099_totp_secret_encryption.sql migration must have been applied
 *     if using the new encrypted columns. This script writes to the existing
 *     totp_secret and pending_totp_secret columns in-place.
 */

import { Pool } from 'pg';
import { encrypt } from '../shared/src/utils/encryption';

const ENCRYPTED_PREFIX_RE = /^v[123]:/;

async function main() {
  const dryRun = !process.argv.includes('--apply');
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('DATABASE_URL is required');
    process.exit(1);
  }

  const pool = new Pool({ connectionString: databaseUrl });

  try {
    console.log(`\n=== TOTP Secret Encryption Migration ===`);
    console.log(`Mode: ${dryRun ? 'DRY RUN (no changes)' : 'APPLY (writing changes)'}\n`);

    // 1. Migrate auth.admins.totp_secret
    const adminsResult = await pool.query(
      `SELECT id, totp_secret FROM auth.admins
       WHERE totp_secret IS NOT NULL AND deleted_at IS NULL`
    );

    let adminsMigrated = 0;
    let adminsSkipped = 0;

    for (const row of adminsResult.rows) {
      const secret = row.totp_secret as string;
      if (ENCRYPTED_PREFIX_RE.test(secret)) {
        adminsSkipped++;
        continue;
      }

      if (dryRun) {
        console.log(`[DRY] Would encrypt totp_secret for admin ${row.id}`);
        adminsMigrated++;
      } else {
        const encrypted = encrypt(secret);
        await pool.query(
          `UPDATE auth.admins SET totp_secret = $1 WHERE id = $2`,
          [encrypted, row.id]
        );
        adminsMigrated++;
        console.log(`[OK] Encrypted totp_secret for admin ${row.id}`);
      }
    }

    console.log(`\nauth.admins.totp_secret: ${adminsMigrated} migrated, ${adminsSkipped} already encrypted`);

    // 2. Migrate auth.admins.pending_totp_secret
    const pendingResult = await pool.query(
      `SELECT id, pending_totp_secret FROM auth.admins
       WHERE pending_totp_secret IS NOT NULL AND deleted_at IS NULL`
    );

    let pendingMigrated = 0;
    let pendingSkipped = 0;

    for (const row of pendingResult.rows) {
      const secret = row.pending_totp_secret as string;
      if (ENCRYPTED_PREFIX_RE.test(secret)) {
        pendingSkipped++;
        continue;
      }

      if (dryRun) {
        console.log(`[DRY] Would encrypt pending_totp_secret for admin ${row.id}`);
        pendingMigrated++;
      } else {
        const encrypted = encrypt(secret);
        await pool.query(
          `UPDATE auth.admins SET pending_totp_secret = $1 WHERE id = $2`,
          [encrypted, row.id]
        );
        pendingMigrated++;
        console.log(`[OK] Encrypted pending_totp_secret for admin ${row.id}`);
      }
    }

    console.log(`auth.admins.pending_totp_secret: ${pendingMigrated} migrated, ${pendingSkipped} already encrypted`);

    // 3. Migrate auth.admin_handovers.pending_totp_secret
    let handoverMigrated = 0;
    let handoverSkipped = 0;

    try {
      const handoverResult = await pool.query(
        `SELECT id, pending_totp_secret FROM auth.admin_handovers
         WHERE pending_totp_secret IS NOT NULL AND status IN ('pending', 'accepted')`
      );

      for (const row of handoverResult.rows) {
        const secret = row.pending_totp_secret as string;
        if (ENCRYPTED_PREFIX_RE.test(secret)) {
          handoverSkipped++;
          continue;
        }

        if (dryRun) {
          console.log(`[DRY] Would encrypt pending_totp_secret for handover ${row.id}`);
          handoverMigrated++;
        } else {
          const encrypted = encrypt(secret);
          await pool.query(
            `UPDATE auth.admin_handovers SET pending_totp_secret = $1 WHERE id = $2`,
            [encrypted, row.id]
          );
          handoverMigrated++;
          console.log(`[OK] Encrypted pending_totp_secret for handover ${row.id}`);
        }
      }

      console.log(`auth.admin_handovers.pending_totp_secret: ${handoverMigrated} migrated, ${handoverSkipped} already encrypted`);
    } catch (err: any) {
      if (err.code === '42P01') {
        console.log('auth.admin_handovers table does not exist — skipping');
      } else {
        throw err;
      }
    }

    console.log(`\n=== Migration ${dryRun ? 'dry run' : 'complete'} ===`);
    if (dryRun) {
      console.log('Re-run with --apply to write changes.');
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
