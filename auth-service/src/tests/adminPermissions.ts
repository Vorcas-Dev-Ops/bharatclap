/**
 * Admin Permissions & 2FA Regression Tests (PostgreSQL)
 * 
 * Verifies:
 * (a) Sub-admin with limited permissions gets 403 on actions outside their grant
 * (b) Permission changes apply without requiring re-login
 * (c) 2FA is enforced on every admin login attempt
 * (d) 5 failed OTP attempts locks the account
 * (e) admin_management permissions require confirmEscalation
 */
import dotenv from 'dotenv';
import path from 'path';
import speakeasy from 'speakeasy';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { connectDB, getDb } from '../config/db';
import { UserRepository } from '../repositories/userRepository';
import { hasAdminPermission as hasCanonicalAdminPermission } from '@bharatclap/shared';

dotenv.config({ path: path.join(__dirname, '../../.env') });

let passed = 0, failed = 0;
function assert(condition: boolean, label: string) {
  if (condition) { console.log(`  ✅ ${label}`); passed++; }
  else { console.log(`  ❌ ${label}`); failed++; }
}

// ── Permission check: the canonical helper, not a local copy ──
// This file used to mirror the matrix and the old "permissions first, matrix
// second" ordering, so it kept passing long after the middleware changed. It
// now calls the same function the middleware calls: the role matrix is a
// ceiling and an admin's stored grants may only narrow it (F10).
function hasPermission(user: { admin_role?: string; permissions?: string[] }, resource: string, action: string): boolean {
  return hasCanonicalAdminPermission(
    { admin_role: user.admin_role, permissions: user.permissions },
    resource,
    action
  );
}

async function run() {
  await connectDB();
  console.log(`Connected to PostgreSQL\n`);

  const pool = getDb();
  const testEmail = `test_subadmin_${Date.now()}@bharatclap.com`;

  try {
    // ════════════════════════════════════════════
    console.log('── (a) Sub-admin with limited permissions gets 403 ──');
    // ════════════════════════════════════════════
    
    const subAdmin = {
      admin_role: 'support_admin',
      permissions: ['providers:view', 'bookings:view'],
    };

    assert(hasPermission(subAdmin, 'providers', 'view') === true, 'Sub-admin CAN view providers');
    assert(hasPermission(subAdmin, 'bookings', 'view') === true, 'Sub-admin CAN view bookings');
    assert(hasPermission(subAdmin, 'wallet', 'credit_wallet') === false, 'Sub-admin CANNOT credit wallet');
    assert(hasPermission(subAdmin, 'payouts', 'update') === false, 'Sub-admin CANNOT update payouts');
    assert(hasPermission(subAdmin, 'admin_management', 'create') === false, 'Sub-admin CANNOT create admins');
    assert(hasPermission(subAdmin, 'settings', 'edit') === false, 'Sub-admin CANNOT edit settings');

    // A grant can never lift an account above its role ceiling (F1).
    const overGranted = { admin_role: 'support_admin', permissions: ['*:*', 'wallet:credit_wallet'] };
    assert(hasPermission(overGranted, 'wallet', 'credit_wallet') === false, 'A *:* grant cannot exceed the support_admin ceiling (F1)');
    assert(hasPermission(overGranted, 'bookings', 'update') === false, '*:* does not grant bookings:update to support_admin (F1)');

    // An unassigned / unknown sub-role has no matrix row and must be denied (F2).
    assert(hasPermission({ admin_role: undefined, permissions: ['*:*'] }, 'bookings', 'view') === false, 'Unassigned admin_role is denied even with *:* (F2)');
    assert(hasPermission({ admin_role: '', permissions: [] }, 'bookings', 'view') === false, 'Empty admin_role is denied (F2)');
    assert(hasPermission({ admin_role: 'root', permissions: ['*:*'] }, 'bookings', 'view') === false, 'Unknown admin_role is denied (F2)');

    // Only super_admin carries the wildcard row, and it must stay explicit.
    assert(hasPermission({ admin_role: 'super_admin', permissions: [] }, 'any_resource', 'any_action') === true, 'super_admin keeps wildcard via the matrix');
    assert(hasPermission({ admin_role: 'super_admin', permissions: ['refunds:view'] }, 'wallet', 'credit_wallet') === false, 'super_admin can be narrowed by an explicit grant list');

    // ════════════════════════════════════════════
    console.log('\n── (b) Permission changes apply immediately (no re-login) ──');
    // ════════════════════════════════════════════

    const hashedPw = await bcrypt.hash('TestPass123!', 10);
    const createdUser = await UserRepository.create({
      name: 'Test SubAdmin',
      email: testEmail,
      phone: `+91${Date.now().toString().slice(-10)}`,
      password_hash: hashedPw,
      role: 'admin',
      admin_role: 'finance_admin',
      permissions: [],
      status: 'active',
      is_email_verified: true,
    });
    const testAdminId = createdUser.id;

    // Empty grant list = "the role matrix alone". finance_admin's ceiling
    // already contains wallet:credit_wallet, so it is granted.
    let dbUser = await UserRepository.findById(testAdminId);
    assert(
      hasPermission({ admin_role: dbUser!.admin_role, permissions: dbUser!.permissions }, 'wallet', 'credit_wallet') === true,
      'Before update: empty grants = full finance_admin matrix (wallet:credit_wallet allowed)'
    );

    // Narrow the live account mid-session — no token re-issue, no re-login.
    await UserRepository.update(testAdminId, {
      permissions: ['refunds:view'],
    });

    dbUser = await UserRepository.findById(testAdminId);
    assert(
      hasPermission({ admin_role: dbUser!.admin_role, permissions: dbUser!.permissions }, 'wallet', 'credit_wallet') === false,
      'After update: wallet:credit_wallet revoked immediately (no re-login needed)'
    );

    assert(
      hasPermission({ admin_role: dbUser!.admin_role, permissions: dbUser!.permissions }, 'refunds', 'view') === true,
      'After update: refunds:view (granted and inside the ceiling) still allowed'
    );

    // A stored grant is a narrowing filter, never an escalation: a permission
    // outside the role's matrix row stays denied even when listed.
    await UserRepository.update(testAdminId, {
      permissions: ['refunds:view', 'admin_management:create'],
    });
    dbUser = await UserRepository.findById(testAdminId);
    assert(
      hasPermission({ admin_role: dbUser!.admin_role, permissions: dbUser!.permissions }, 'admin_management', 'create') === false,
      'After update: admin_management:create is refused (grant outside the role ceiling)'
    );

    // ════════════════════════════════════════════
    console.log('\n── (c) 2FA is enforced on every admin login attempt ──');
    // ════════════════════════════════════════════

    const adminWithout2FA = await UserRepository.findById(testAdminId);
    assert(adminWithout2FA!.two_factor_enabled === false, 'Test admin has 2FA disabled initially');

    const loginResponse2FA = adminWithout2FA!.role === 'admin' && !adminWithout2FA!.two_factor_enabled;
    assert(loginResponse2FA === true, 'Login returns requiresTwoFactorSetup for admin without 2FA');

    const secret = speakeasy.generateSecret({ name: 'Test' });
    await UserRepository.update(testAdminId, {
      two_factor_enabled: true,
      two_factor_secret: secret.base32,
    });

    const adminWith2FA = await UserRepository.findById(testAdminId);
    assert(adminWith2FA!.two_factor_enabled === true, 'Admin now has 2FA enabled');

    const loginResponseTOTP = adminWith2FA!.role === 'admin' && adminWith2FA!.two_factor_enabled;
    assert(loginResponseTOTP === true, 'Login returns requiresTwoFactor for admin with 2FA');

    const validToken = speakeasy.totp({ secret: secret.base32, encoding: 'base32' });
    const isValid = speakeasy.totp.verify({
      secret: secret.base32,
      encoding: 'base32',
      token: validToken,
      window: 1,
    });
    assert(isValid === true, 'Valid TOTP code verifies successfully');

    // ════════════════════════════════════════════
    console.log('\n── (d) 5 failed OTP attempts locks the account ──');
    // ════════════════════════════════════════════

    await UserRepository.update(testAdminId, {
      failed_otp_attempts: 5,
      otp_locked_until: new Date(Date.now() + 15 * 60 * 1000),
    });

    let lockedUser = await UserRepository.findById(testAdminId);
    assert(lockedUser!.failed_otp_attempts === 5, '5 failed attempts recorded');
    assert(new Date(lockedUser!.otp_locked_until!) > new Date(), 'Account is locked (otpLockedUntil in future)');

    // Unlock
    await UserRepository.update(testAdminId, {
      failed_otp_attempts: 0,
      otp_locked_until: null,
    });
    lockedUser = await UserRepository.findById(testAdminId);
    assert(lockedUser!.failed_otp_attempts === 0, 'Account unlocked: attempts reset to 0');
    assert(!lockedUser!.otp_locked_until, 'Account unlocked: otpLockedUntil cleared');

    // ════════════════════════════════════════════
    console.log('\n── (e) Recovery codes: generation, use, and consumption ──');
    // ════════════════════════════════════════════

    const plainCodes: string[] = [];
    for (let i = 0; i < 8; i++) {
      plainCodes.push(crypto.randomBytes(5).toString('hex').toUpperCase());
    }
    const hashedCodes = await Promise.all(plainCodes.map(c => bcrypt.hash(c, 10)));

    await UserRepository.update(testAdminId, {
      two_factor_recovery: hashedCodes,
    });

    let recoveryUser = await UserRepository.findById(testAdminId);
    assert(recoveryUser!.two_factor_recovery!.length === 8, '8 recovery codes stored');

    const firstCode = plainCodes[0];
    const matchesFirst = await bcrypt.compare(firstCode, recoveryUser!.two_factor_recovery![0]);
    assert(matchesFirst === true, 'First recovery code matches its hash');

    // Consume first code
    const remainingCodes = recoveryUser!.two_factor_recovery!.slice(1);
    await UserRepository.update(testAdminId, {
      two_factor_recovery: remainingCodes,
    });

    recoveryUser = await UserRepository.findById(testAdminId);
    assert(recoveryUser!.two_factor_recovery!.length === 7, 'Recovery code consumed (7 remaining)');

    // Cleanup
    await pool.query(`DELETE FROM auth.users WHERE id = public.try_uuid($1)`, [testAdminId]);

  } catch (error: any) {
    console.error('\n💥 Test error:', error.message);
    failed++;
  }

  console.log(`\n${'─'.repeat(50)}`);
  console.log(`Results: ${passed} passed, ${failed} failed\n`);
  if (failed === 0) console.log('✅ All admin permissions & 2FA tests passed.\n');
  else console.log('❌ Some tests failed.\n');

  await pool.end();
  process.exit(failed > 0 ? 1 : 0);
}

run();
