const path = require('path');
const dotenv = require('dotenv');

dotenv.config({ path: path.resolve(__dirname, '../.env') });
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

const { Pool } = require('pg');
const bcrypt = require('bcryptjs');

const pgUri = process.env.DATABASE_URL || process.env.PG_URI || 'postgresql://postgres:postgres@localhost:5432/bharatclap_migration_test';

/**
 * Seed the administrator fixture the auth-service suites expect.
 *
 * The suites in tests/ need one specific administrator row:
 *
 *   - tests/session_eviction_and_device_grace_test.ts pins the id
 *     c167bc46-666d-4888-a220-8ce5f33efc2a, because that is the row the
 *     auth.users -> auth.admins cutover (migration 035) produced.
 *   - tests/live_http_auth_test.ts signs in as admin@bharatclap.com.
 *
 * A freshly migrated database has NO administrator at all: migration 035 only
 * MOVES rows that already exist in auth.users, and no migration seeds one, so
 * without this fixture those two suites cannot run against a clean database.
 *
 * The row is intentionally minimal. `totp_secret` is left NULL on purpose:
 * the suite that logs in as this administrator takes the
 * "two_factor_setup" branch and enrols a real authenticator through the API,
 * so the fixture never carries a live secret. The password hash is a throwaway
 * value -- every suite that authenticates sets its own password first.
 *
 * This script is idempotent: re-running it leaves an existing row alone.
 */

const FIXTURE_ADMIN = {
  id: 'c167bc46-666d-4888-a220-8ce5f33efc2a',
  email: 'admin@bharatclap.com',
  name: 'Admin User',
  adminRole: 'super_admin',
};

async function seedTestAdmin() {
  const pool = new Pool({ connectionString: pgUri });

  try {
    const client = await pool.connect();
    try {
      const existing = await client.query('SELECT id, email FROM auth.admins WHERE id = $1', [FIXTURE_ADMIN.id]);
      if (existing.rows.length > 0) {
        console.log(`Fixture administrator already present: ${existing.rows[0].email}`);
        return;
      }

      // The suites that authenticate set their own password before signing in,
      // so this hash only has to be a valid bcrypt string.
      const passwordHash = await bcrypt.hash('AuthServiceTestAdmin!1', 10);

      await client.query(
        `INSERT INTO auth.admins (id, email, name, password_hash, admin_role, status, token_version)
         VALUES ($1, $2, $3, $4, $5, 'active', 0)
         ON CONFLICT (id) DO NOTHING`,
        [FIXTURE_ADMIN.id, FIXTURE_ADMIN.email, FIXTURE_ADMIN.name, passwordHash, FIXTURE_ADMIN.adminRole]
      );

      console.log(`Seeded the fixture administrator: ${FIXTURE_ADMIN.email} (${FIXTURE_ADMIN.id})`);
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('Error seeding the fixture administrator into PostgreSQL:', err.message);
    process.exitCode = 1;
  } finally {
    // Always closed: a live pool keeps the event loop alive and the script
    // would hang instead of exiting.
    await pool.end();
  }
}

seedTestAdmin();
