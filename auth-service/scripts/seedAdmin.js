const path = require('path');
const dotenv = require('dotenv');

dotenv.config({ path: path.resolve(__dirname, '../.env') });
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

const { Pool } = require('pg');
const bcrypt = require('bcryptjs');

const pgUri = process.env.DATABASE_URL || process.env.PG_URI || 'postgresql://postgres:postgres@localhost:5432/bharatclap_migration_test';

async function seedAdmin() {
  const pool = new Pool({ connectionString: pgUri });

  try {
    console.log('Connecting to PostgreSQL:', pgUri.replace(/:[^:@]+@/, ':***@'));
    const client = await pool.connect();

    const seedPassword = process.env.ADMIN_SEED_PASSWORD || 'admin123';
    const salt = await bcrypt.genSalt(12);
    const hashedPassword = await bcrypt.hash(seedPassword, salt);

    // 1. Seed Super Admin (admin@bharatclap.com)
    const superAdminId = 'c167bc46-666d-4888-a220-8ce5f33efc2a';
    const superAdminEmail = (process.env.ADMIN_SEED_EMAIL || 'admin@bharatclap.com').toLowerCase();

    const resSuper = await client.query(
      `INSERT INTO auth.admins (
        id, name, email, phone, password_hash, admin_role, status, token_version,
        failed_otp_attempts, otp_locked_until, created_at, updated_at
      ) VALUES (
        $1, 'Super Admin', $2, '+919999999999', $3, 'super_admin', 'active', 0,
        0, NULL, NOW(), NOW()
      )
      ON CONFLICT (email) DO UPDATE SET
        password_hash = EXCLUDED.password_hash,
        name = EXCLUDED.name,
        phone = EXCLUDED.phone,
        admin_role = 'super_admin',
        status = 'active',
        deleted_at = NULL,
        otp_locked_until = NULL,
        failed_otp_attempts = 0,
        updated_at = NOW()
      RETURNING id, email, admin_role`,
      [superAdminId, superAdminEmail, hashedPassword]
    );

    console.log(`✅ Super Admin seeded:`, resSuper.rows[0]);

    // Give super admin wildcard permissions
    await client.query(`DELETE FROM auth.admin_permissions WHERE admin_id = $1`, [resSuper.rows[0].id]);
    await client.query(
      `INSERT INTO auth.admin_permissions (admin_id, permission) VALUES ($1, '*:*')`,
      [resSuper.rows[0].id]
    );

    // 2. Seed Secondary Admin (admin@serviceapp.com) as operations_admin with full permissions
    const secondaryEmail = 'admin@serviceapp.com';
    const resSecondary = await client.query(
      `INSERT INTO auth.admins (
        name, email, phone, password_hash, admin_role, status, token_version,
        failed_otp_attempts, otp_locked_until, created_at, updated_at
      ) VALUES (
        'Operations Admin', $1, '9456342329', $2, 'operations_admin', 'active', 0,
        0, NULL, NOW(), NOW()
      )
      ON CONFLICT (email) DO UPDATE SET
        password_hash = EXCLUDED.password_hash,
        name = EXCLUDED.name,
        phone = EXCLUDED.phone,
        status = 'active',
        deleted_at = NULL,
        otp_locked_until = NULL,
        failed_otp_attempts = 0,
        updated_at = NOW()
      RETURNING id, email, admin_role`,
      [secondaryEmail, hashedPassword]
    );

    console.log(`✅ Secondary Admin seeded:`, resSecondary.rows[0]);

    await client.query(`DELETE FROM auth.admin_permissions WHERE admin_id = $1`, [resSecondary.rows[0].id]);
    await client.query(
      `INSERT INTO auth.admin_permissions (admin_id, permission) VALUES ($1, '*:*')`,
      [resSecondary.rows[0].id]
    );

    client.release();
    console.log(`\n🎉 Admin seeding complete! Default password: ${seedPassword}`);
    await pool.end();
    process.exit(0);
  } catch (err) {
    console.error('Error seeding admin into PostgreSQL:', err);
    await pool.end();
    process.exit(1);
  }
}

seedAdmin();
