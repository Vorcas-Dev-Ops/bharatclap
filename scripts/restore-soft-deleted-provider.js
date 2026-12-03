/**
 * Restores ONE soft-deleted provider profile.
 *
 * Why this exists:
 * `provider.providers` is soft-deleted (DELETE /api/providers/:id sets
 * deleted_at, status='blocked' and deactivates the provider services) but the
 * unique index `ux_provider_user` is NOT partial, so the deleted row keeps
 * owning the auth user's slot. Every read path filters `deleted_at IS NULL`,
 * so a partner whose profile was deleted looked like a brand-new partner to
 * the app, and the automatic provisioning insert then failed with
 * `duplicate key value violates unique constraint "ux_provider_user"` (HTTP
 * 500) on every single call.
 *
 * This script undoes that deletion for one account:
 *   - clears deleted_at
 *   - restores status to 'active'
 *   - re-activates the provider services the delete deactivated
 *
 * It refuses to touch a profile that is not soft-deleted, so it cannot be
 * used to un-block a partner an admin blocked on purpose.
 *
 * Usage:
 *   node scripts/restore-soft-deleted-provider.js <provider-id-or-phone>
 *
 * Example:
 *   node scripts/restore-soft-deleted-provider.js 4c8b3fcc-378d-423e-b058-3f56ad83b3cc
 *   node scripts/restore-soft-deleted-provider.js 9036516259
 */
const { Client } = require('pg');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TARGET = (process.argv[2] || '').trim();

if (!TARGET) {
  console.error('Usage: node scripts/restore-soft-deleted-provider.js <provider-id-or-phone>');
  process.exit(1);
}

const envLine = fs
  .readFileSync(path.join(ROOT, '.env'), 'utf8')
  .split('\n')
  .find((l) => l.startsWith('DATABASE_URL='));
if (!envLine) {
  console.error('DATABASE_URL is missing from the root .env');
  process.exit(1);
}
const url = envLine.split('=').slice(1).join('=').trim();

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

(async () => {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const lookup = await client.query(
      `SELECT p.id, p.user_id, p.provider_code, p.status, p.availability_status,
              p.onboarding_status, p.deleted_at, u.phone, u.role, u.status AS user_status
         FROM provider.providers p
         JOIN auth.users u ON u.id = p.user_id
        WHERE ${UUID_REGEX.test(TARGET) ? 'p.id = $1::uuid' : "u.phone LIKE '%' || $1 || '%'"}
        ORDER BY p.deleted_at DESC NULLS FIRST
        LIMIT 1`,
      [TARGET]
    );

    const row = lookup.rows[0];
    if (!row) {
      console.error(`No provider profile found for "${TARGET}".`);
      process.exitCode = 1;
      return;
    }

    console.log('before:', JSON.stringify({
      provider_id: row.id,
      provider_code: row.provider_code,
      status: row.status,
      availability_status: row.availability_status,
      onboarding_status: row.onboarding_status,
      deleted_at: row.deleted_at,
      phone: row.phone,
      user_status: row.user_status,
    }, null, 2));

    if (!row.deleted_at) {
      console.error('That profile is not soft-deleted. Nothing to restore.');
      process.exitCode = 1;
      return;
    }

    await client.query('BEGIN');
    await client.query(
      `UPDATE provider.providers
          SET deleted_at = NULL,
              status = 'active',
              availability_status = 'offline',
              updated_at = NOW()
        WHERE id = $1::uuid`,
      [row.id]
    );
    const services = await client.query(
      `UPDATE provider.provider_services
          SET is_active = TRUE,
              updated_at = NOW()
        WHERE provider_id = $1::uuid`,
      [row.id]
    );
    await client.query('COMMIT');

    console.log('after:', JSON.stringify({
      provider_id: row.id,
      status: 'active',
      availability_status: 'offline',
      deleted_at: null,
      services_reactivated: services.rowCount,
    }, null, 2));
    console.log(`restored provider ${row.id} (${row.provider_code}) for phone ${row.phone}`);
  } catch (err) {
    console.error('ERROR:', err.message);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
})();