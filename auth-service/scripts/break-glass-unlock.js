/**
 * BREAK-GLASS: Emergency admin account unlock (PostgreSQL)
 *
 * Use when ALL super_admin accounts are locked out and no recovery codes remain.
 * Run directly against the database — no API auth required.
 *
 * Usage (from auth-service/):
 *   node scripts/break-glass-unlock.js <admin-email>
 *   node scripts/break-glass-unlock.js <admin-email> --reset-2fa
 *
 * What it does:
 *   1. Resets failed_otp_attempts to 0
 *   2. Clears otp_locked_until
 *   3. Re-activates a blocked admin (status = 'active')
 *   4. Does NOT disable 2FA unless --reset-2fa is passed
 *   5. Writes an immutable row to auth.admin_activity_logs
 *
 * Connection: PG_URI | DATABASE_URL | PG_URL, or discrete PG_HOST / PG_PORT /
 * PG_USER / PG_PASSWORD / PG_DATABASE. MongoDB is no longer used.
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { Client } = require('pg');

const connectionString =
  process.env.PG_URI || process.env.DATABASE_URL || process.env.PG_URL || undefined;

const client = new Client(
  connectionString
    ? { connectionString }
    : {
        host: process.env.PG_HOST || '127.0.0.1',
        port: parseInt(process.env.PG_PORT || '5432', 10),
        user: process.env.PG_USER || 'postgres',
        password: process.env.PG_PASSWORD || 'postgres',
        database: process.env.PG_DATABASE || 'bharatclap_migration_test',
      }
);

async function main() {
  const email = process.argv[2];
  const reset2fa = process.argv.includes('--reset-2fa');

  if (!email) {
    console.error('Usage: node scripts/break-glass-unlock.js <admin-email> [--reset-2fa]');
    process.exit(1);
  }

  await client.connect();

  const { rows } = await client.query(
    `SELECT id, email, name, admin_role, status, totp_secret,
            failed_otp_attempts, otp_locked_until,
            COALESCE(cardinality(two_factor_recovery), 0) AS recovery_codes
       FROM auth.admins
      WHERE lower(email) = lower($1) AND deleted_at IS NULL`,
    [email]
  );

  const admin = rows[0];
  if (!admin) {
    console.error(`❌ No admin found with email: ${email}`);
    await client.end();
    process.exit(1);
  }

  console.log(`Found admin: ${admin.name} (${admin.email})`);
  console.log(`  Role: ${admin.admin_role}`);
  console.log(`  Status: ${admin.status}`);
  console.log(`  2FA enabled: ${admin.totp_secret ? 'yes' : 'no'}`);
  console.log(`  Failed OTP attempts: ${admin.failed_otp_attempts || 0}`);
  console.log(`  Locked until: ${admin.otp_locked_until || 'not locked'}`);
  console.log(`  Recovery codes remaining: ${admin.recovery_codes}`);
  console.log('');

  if (reset2fa) {
    console.log('⚠️  --reset-2fa: Will disable 2FA. Admin must re-setup on next login.');
  }

  await client.query('BEGIN');
  try {
    await client.query(
      `UPDATE auth.admins
          SET failed_otp_attempts = 0,
              otp_locked_until = NULL,
              status = 'active',
              totp_secret = CASE WHEN $2 THEN NULL ELSE totp_secret END,
              two_factor_recovery = CASE WHEN $2 THEN '{}'::TEXT[] ELSE two_factor_recovery END,
              token_version = token_version + 1,
              updated_at = NOW()
        WHERE id = $1`,
      [admin.id, reset2fa]
    );

    await client.query(
      `INSERT INTO auth.admin_activity_logs
         (admin_id, admin_name, action, target_id, details)
       VALUES (NULL, 'break-glass-unlock.js', $1, $2, $3::jsonb)`,
      [
        reset2fa ? 'BREAK_GLASS_UNLOCK_AND_RESET_2FA' : 'BREAK_GLASS_UNLOCK',
        String(admin.id),
        JSON.stringify({
          email: admin.email,
          reset2fa,
          previousStatus: admin.status,
          previousFailedAttempts: admin.failed_otp_attempts || 0,
          previousLockedUntil: admin.otp_locked_until || null,
          source: 'break-glass-unlock.js',
        }),
      ]
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }

  console.log('✅ Account unlocked successfully.');
  if (reset2fa) {
    console.log('   2FA has been reset — admin will be prompted to set up again on next login.');
  }
  console.log('   Sessions invalidated via token_version increment.');
  console.log('   This action has been logged to auth.admin_activity_logs.');

  await client.end();
  process.exit(0);
}

main().catch(async (err) => {
  console.error('💥 Error:', err.message);
  await client.end().catch(() => {});
  process.exit(1);
});
