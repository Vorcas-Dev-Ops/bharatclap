const path = require('path');
const dotenv = require('dotenv');

dotenv.config({ path: path.resolve(__dirname, '../.env') });
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

const { Pool } = require('pg');
const bcrypt = require('bcryptjs');

const pgUri = process.env.DATABASE_URL || process.env.PG_URI || 'postgresql://postgres:postgres@localhost:5432/bharatclap_migration_test';

/**
 * Bootstrap the FIRST administrator.
 *
 * This script is deliberately a one-shot. It has no default credentials, and it
 * refuses to run once any administrator row exists, so it can never be used to
 * overwrite or reset a live account. Every later credential change goes through
 * the login screen (email + password + 2FA), the emailed reset code, or
 * Admin → Settings.
 *
 * The password policy is duplicated from src/middleware/validate.ts on purpose:
 * this script runs without the TypeScript build, and a seed password that the
 * change form would later reject is a trap.
 */
const PASSWORD_REGEX = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&#^()_\-+=])[A-Za-z\d@$!%*?&#^()_\-+=]{8,}$/;

function fail(message) {
  console.error(`\nRefusing to seed: ${message}\n`);
  process.exit(1);
}

async function seedAdmin() {
  const email = (process.env.ADMIN_SEED_EMAIL || '').trim().toLowerCase();
  const password = process.env.ADMIN_SEED_PASSWORD || '';
  const name = (process.env.ADMIN_SEED_NAME || 'Super Admin').trim();

  if (!email || !password) {
    fail('ADMIN_SEED_EMAIL and ADMIN_SEED_PASSWORD are required. There is no default account.');
  }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    fail(`ADMIN_SEED_EMAIL is not a valid email address: ${email}`);
  }
  if (!PASSWORD_REGEX.test(password)) {
    fail('ADMIN_SEED_PASSWORD must be at least 8 characters and include upper case, lower case, a number and a symbol.');
  }

  const pool = new Pool({ connectionString: pgUri });

  try {
    console.log('Connecting to PostgreSQL:', pgUri.replace(/:[^:@]+@/, ':***@'));
    const client = await pool.connect();

    try {
      // Refuse on ANY existing row, including soft-deleted ones: a deleted admin
      // still owns its email under the unique index, and overwriting credentials
      // is exactly what this script must never do.
      const existing = await client.query('SELECT COUNT(*)::int AS count FROM auth.admins');
      if (existing.rows[0].count > 0) {
        fail(`auth.admins already holds ${existing.rows[0].count} row(s). Use the login screen or the emailed reset code to change credentials.`);
      }

      const passwordHash = await bcrypt.hash(password, 12);

      // `admin_role` is stated explicitly because migration 057 removed the
      // implicit `super_admin` default — omitting it is now a NOT NULL error.
      const inserted = await client.query(
        `INSERT INTO auth.admins (email, name, password_hash, admin_role, status, token_version)
         VALUES ($1, $2, $3, 'super_admin', 'active', 0)
         RETURNING id, email, admin_role`,
        [email, name, passwordHash]
      );

      const admin = inserted.rows[0];

      // No grant rows: authorization is the role matrix in
      // shared/src/auth/adminPermissions.ts (super_admin carries *:['*']), and an
      // empty grant list means "the role matrix alone".
      console.log('Seeded the first administrator:', admin);

      // `totp_secret` is left NULL, so the first login returns a
      // `two_factor_setup` tempToken instead of a session: the password alone
      // never grants console access.
      console.log('\nNext step: sign in at /admin/login with');
      console.log(`  email:     ${admin.email}`);
      console.log('  password:  (the value of ADMIN_SEED_PASSWORD)');
      console.log('First sign-in forces authenticator enrolment. Unset ADMIN_SEED_PASSWORD afterwards.\n');
    } finally {
      client.release();
    }

    await pool.end();
    process.exit(0);
  } catch (err) {
    console.error('Error seeding admin into PostgreSQL:', err);
    await pool.end();
    process.exit(1);
  }
}

seedAdmin();
