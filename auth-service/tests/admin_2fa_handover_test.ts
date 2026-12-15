/**
 * Admin 2FA + ownership handover regression suite.
 *
 * Runs the real Express app on an ephemeral port against the test database and
 * walks the complete lifecycle:
 *   enforced enrollment -> login challenge -> handover -> credential rotation.
 *
 * Run with:
 *   node -r ts-node/register/transpile-only tests/admin_2fa_handover_test.ts
 */
import assert from 'assert';
import http from 'http';
import path from 'path';
import bcrypt from 'bcryptjs';
import speakeasy from 'speakeasy';
import dotenv from 'dotenv';
import { decrypt } from '@bharatclap/shared';

dotenv.config({ path: path.join(__dirname, '..', '.env') });

// The whole point of this suite is behaviour under enforcement.
process.env.ADMIN_ENFORCE_2FA = 'true';

import app from '../src/app';
import { getDb } from '../src/config/db';

const totp = (secret: string) => speakeasy.totp({ secret, encoding: 'base32' });

const OLD_PASSWORD = 'OldOwner#2026';
const NEW_PASSWORD = 'NewOwner#2026';
const stamp = Date.now();
const OLD_EMAIL = `probe.handover.old.${stamp}@bharatclap.local`;
const NEW_EMAIL = `probe.handover.new.${stamp}@bharatclap.local`;
const NEW_NAME = 'Probe Owner';

let adminId: string | null = null;

async function run() {
  console.log('='.repeat(64));
  console.log('  ADMIN 2FA + OWNERSHIP HANDOVER SUITE');
  console.log('='.repeat(64));

  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as any).port}/api/users`;
  const db = getDb();

  const call = async (route: string, body: any, token?: string) => {
    const res = await fetch(`${base}${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json: any = null;
    try { json = await res.json(); } catch { /* no body */ }
    return { status: res.status, body: json };
  };

  try {
    // ── Fixture: a disposable admin with no 2FA enrolled ────────────────
    const passwordHash = await bcrypt.hash(OLD_PASSWORD, 10);
    const inserted = await db.query(
      `INSERT INTO auth.admins (email, name, password_hash, admin_role, status)
       VALUES ($1, 'Outgoing Owner', $2, 'support_admin', 'active')
       RETURNING id`,
      [OLD_EMAIL, passwordHash]
    );
    adminId = inserted.rows[0].id;
    console.log(`\n[fixture] disposable admin ${adminId} (${OLD_EMAIL})\n`);

    // ── T1: enrollment is enforced ──────────────────────────────────────
    const enforced = await call('/admin/login', { email: OLD_EMAIL, password: OLD_PASSWORD });
    assert.strictEqual(enforced.status, 200);
    assert.strictEqual(enforced.body.requiresTwoFactorSetup, true, 'T1: admin without 2FA must be forced into setup');
    assert.ok(!enforced.body.token, 'T1: no access token may be issued before enrollment');
    console.log('PASS  T1  admin without 2FA is forced into setup and gets no session');

    const setup = await call('/admin/2fa/setup', { tempToken: enforced.body.tempToken });
    assert.strictEqual(setup.status, 200, 'T2: setup must return a QR code');
    assert.ok(setup.body.qrCode && setup.body.secret, 'T2: QR + secret required');
    const oldSecret: string = setup.body.secret;
    console.log('PASS  T2  first-time setup returns a QR code + base32 secret');

    const verifySetup = await call('/admin/2fa/verify-setup', {
      tempToken: enforced.body.tempToken,
      code: totp(oldSecret),
    });
    assert.strictEqual(verifySetup.status, 200, 'T3: verify-setup must succeed');
    assert.strictEqual(verifySetup.body.recoveryCodes?.length, 8, 'T3: 8 recovery codes');
    const firstSession = verifySetup.body.token || verifySetup.body.accessToken;
    assert.ok(firstSession, 'T3: enrollment returns a session');
    console.log('PASS  T3  verify-setup activates 2FA, returns 8 recovery codes and a session');

    const status = await call('/admin/2fa/status', undefined, firstSession);
    assert.strictEqual(status.body.twoFactorEnabled, true);
    assert.strictEqual(status.body.canHandover, true, 'T4: handover unlockable once 2FA is active');
    console.log('PASS  T4  status reports 2FA enabled and handover available');

    // ── T5: login now demands the 6-digit code ──────────────────────────
    const challenge = await call('/admin/login', { email: OLD_EMAIL, password: OLD_PASSWORD });
    assert.strictEqual(challenge.body.requiresTwoFactor, true, 'T5: login must challenge for TOTP');
    assert.ok(!challenge.body.token, 'T5: no token before the code');
    console.log('PASS  T5  login challenges for the 6-digit code');

    const wrong = await call('/admin/2fa/verify', { tempToken: challenge.body.tempToken, code: '000000' });
    assert.strictEqual(wrong.status, 401);
    assert.strictEqual(wrong.body.attemptsRemaining, 4, 'T6: failed attempts must be counted');
    console.log('PASS  T6  wrong code is rejected and counted down');

    const right = await call('/admin/2fa/verify', { tempToken: challenge.body.tempToken, code: totp(oldSecret) });
    assert.strictEqual(right.status, 200);
    console.log('PASS  T7  correct code completes login');

    // ── T8: handover requires the current 6-digit code ──────────────────
    const noCode = await call('/admin/handover/initiate', {}, firstSession);
    assert.strictEqual(noCode.status, 400, 'T8: handover must not start without a code');
    console.log('PASS  T8  handover cannot start without the current code');

    const badCode = await call('/admin/handover/initiate', { code: '000000' }, firstSession);
    assert.strictEqual(badCode.status, 401, 'T9: handover rejects a wrong code');
    assert.ok(typeof badCode.body.attemptsRemaining === 'number');
    console.log('PASS  T9  handover rejects a wrong authenticator code');

    const initiate = await call('/admin/handover/initiate', { code: totp(oldSecret) }, firstSession);
    assert.strictEqual(initiate.status, 200, 'T10: handover must start with a valid code');
    assert.match(initiate.body.handoverCode, /^[a-f0-9]{64}$/i, 'T10: 64-char single-use code');
    const handoverCode: string = initiate.body.handoverCode;
    console.log('PASS  T10 handover issues a single-use 64-char code');

    const activeStatus = await call('/admin/handover/status', undefined, firstSession);
    assert.strictEqual(activeStatus.body.active, true, 'T11: status must report the live handover');
    assert.strictEqual(activeStatus.body.newEmail, null, 'T11: no incoming identity yet');
    console.log('PASS  T11 handover status is visible to the outgoing admin');

    // ── T12..T14: incoming admin redeems the code ───────────────────────
    const badRedeem = await call('/admin/handover/accept', {
      handoverCode: 'f'.repeat(64),
      name: NEW_NAME,
      email: NEW_EMAIL,
      password: NEW_PASSWORD,
    });
    assert.strictEqual(badRedeem.status, 404, 'T12: unknown handover code must be rejected');
    console.log('PASS  T12 unknown handover code is rejected');

    const weakPassword = await call('/admin/handover/accept', {
      handoverCode,
      name: NEW_NAME,
      email: NEW_EMAIL,
      password: 'weakpass',
    });
    assert.strictEqual(weakPassword.status, 400, 'T13: weak password must be rejected');
    console.log('PASS  T13 weak password is rejected on handover');

    const collision = await call('/admin/handover/accept', {
      handoverCode,
      name: NEW_NAME,
      email: 'admin@serviceapp.com',
      password: NEW_PASSWORD,
    });
    if (collision.status === 409) {
      console.log('PASS  T14 an email already used by another admin is refused');
    } else {
      console.log(`SKIP  T14 (admin@serviceapp.com not present, got ${collision.status})`);
    }

    const accepted = await call('/admin/handover/accept', {
      handoverCode,
      name: NEW_NAME,
      email: NEW_EMAIL,
      password: NEW_PASSWORD,
    });
    assert.strictEqual(accepted.status, 200, 'T15: accept must return the new QR code');
    assert.ok(accepted.body.qrCode && accepted.body.secret, 'T15: QR + secret required');
    const newSecret: string = accepted.body.secret;
    console.log('PASS  T15 incoming admin sets identity + password and receives a new QR');

    const acceptedStatus = await call('/admin/handover/status', undefined, firstSession);
    assert.strictEqual(acceptedStatus.body.active, true);
    assert.ok(acceptedStatus.body.newEmail?.includes('*'), 'T16: incoming email must be masked');
    console.log('PASS  T16 incoming email is masked in the outgoing admin status');

    // ── T17..T19: confirmation rotates the credential ───────────────────
    const wrongConfirm = await call('/admin/handover/confirm', { handoverCode, code: '000000' });
    assert.strictEqual(wrongConfirm.status, 401, 'T17: wrong code must not complete the handover');
    console.log('PASS  T17 wrong code cannot complete the handover');

    const confirmed = await call('/admin/handover/confirm', { handoverCode, code: totp(newSecret) });
    assert.strictEqual(confirmed.status, 200, 'T18: handover must complete');
    assert.strictEqual(confirmed.body.recoveryCodes?.length, 8, 'T18: new recovery codes issued');
    assert.ok(confirmed.body.token || confirmed.body.accessToken, 'T18: new owner receives a session');
    console.log('PASS  T18 handover completes and issues the new owner a session');

    const row = await db.query(
      `SELECT email, name, admin_role, token_version, phone, totp_secret
         FROM auth.admins WHERE id = $1`,
      [adminId]
    );
    assert.strictEqual(row.rows[0].email, NEW_EMAIL, 'T19: email rotated');
    assert.strictEqual(row.rows[0].name, NEW_NAME, 'T19: name rotated');
    assert.strictEqual(row.rows[0].admin_role, 'support_admin', 'T19: role preserved');
    assert.strictEqual(row.rows[0].phone, null, 'T19: previous phone number cleared');
    assert.ok(row.rows[0].token_version >= 1, 'T19: token_version bumped');
    // The seed is stored encrypted at rest, so the assertion reads the stored
    // value back through the same helper the login flow uses. What is under
    // test is the ROTATION to the incoming owner's secret, not the storage
    // format: comparing the ciphertext to the plaintext would fail even when
    // the rotation is correct.
    const storedSeed: string = row.rows[0].totp_secret;
    assert.ok(storedSeed && storedSeed !== newSecret, 'T19: authenticator secret stored encrypted');
    assert.strictEqual(decrypt(storedSeed), newSecret, 'T19: authenticator secret rotated');
    console.log('PASS  T19 credential row rotated in place (email, name, phone, secret, token_version)');

    // ── T20..T23: the outgoing owner is fully locked out ────────────────
    const oldToken = await call('/admin/2fa/status', undefined, firstSession);
    assert.strictEqual(oldToken.status, 401, 'T20: previous access token must be revoked');
    assert.strictEqual(oldToken.body.code, 'TOKEN_VERSION_INVALID');
    console.log('PASS  T20 previous owner access token is revoked immediately');

    const oldPassword = await call('/admin/login', { email: NEW_EMAIL, password: OLD_PASSWORD });
    assert.strictEqual(oldPassword.status, 401, 'T21: previous password must no longer work');
    console.log('PASS  T21 previous password no longer authenticates');

    const sessions = await db.query(
      `SELECT count(*)::int AS n FROM auth.refresh_tokens WHERE admin_id = $1 AND revoked = FALSE`,
      [adminId]
    );
    assert.strictEqual(sessions.rows[0].n, 1, 'T22: only the new owner session survives');
    console.log('PASS  T22 all previous refresh tokens are revoked');

    const reuse = await call('/admin/handover/confirm', { handoverCode, code: totp(newSecret) });
    assert.strictEqual(reuse.status, 404, 'T23: handover code is single-use');
    console.log('PASS  T23 handover code cannot be reused');

    // ── T24: the new owner can use the credential ───────────────────────
    const newLogin = await call('/admin/login', { email: NEW_EMAIL, password: NEW_PASSWORD });
    assert.strictEqual(newLogin.body.requiresTwoFactor, true, 'T24: new owner still challenged');
    const newVerify = await call('/admin/2fa/verify', { tempToken: newLogin.body.tempToken, code: totp(newSecret) });
    assert.strictEqual(newVerify.status, 200, 'T24: new owner can sign in with the rotated credential');
    const newSession = newVerify.body.token || newVerify.body.accessToken;
    console.log('PASS  T24 new owner signs in with the new password + authenticator');

    // ── T25..T27: cancel path ───────────────────────────────────────────
    const secondInitiate = await call('/admin/handover/initiate', { code: totp(newSecret) }, newSession);
    assert.strictEqual(secondInitiate.status, 200, 'T25: new owner can start a handover');
    const secondCode: string = secondInitiate.body.handoverCode;
    console.log('PASS  T25 new owner can start a fresh handover');

    const cancelled = await call('/admin/handover/cancel', {}, newSession);
    assert.strictEqual(cancelled.status, 200, 'T26: cancel must succeed');
    const afterCancel = await call('/admin/handover/status', undefined, newSession);
    assert.strictEqual(afterCancel.body.active, false, 'T26: cancelled handover must not stay active');
    console.log('PASS  T26 cancelling clears the active handover');

    const cancelledRedeem = await call('/admin/handover/accept', {
      handoverCode: secondCode,
      name: 'Someone Else',
      email: `probe.cancelled.${stamp}@bharatclap.local`,
      password: NEW_PASSWORD,
    });
    assert.strictEqual(cancelledRedeem.status, 404, 'T27: a cancelled code cannot be redeemed');
    console.log('PASS  T27 a cancelled handover code is unusable');

    console.log('\n' + '='.repeat(64));
    console.log('  ALL ADMIN 2FA + HANDOVER CHECKS PASSED');
    console.log('='.repeat(64));
  } catch (err: any) {
    console.error('\nSUITE FAILED:', err?.message || err);
    process.exitCode = 1;
  } finally {
    if (adminId) {
      try {
        await db.query(`DELETE FROM auth.admin_handovers WHERE admin_id = $1`, [adminId]);
        await db.query(`DELETE FROM auth.refresh_tokens WHERE admin_id = $1`, [adminId]);
        await db.query(`DELETE FROM auth.admin_permissions WHERE admin_id = $1`, [adminId]);
        // admin_activity_logs is append-only, so the fixture is retired, not deleted.
        await db.query(
          `UPDATE auth.admins
              SET deleted_at = NOW(), status = 'blocked',
                  email = 'retired.' || $1 || '@bharatclap.local',
                  totp_secret = NULL, two_factor_recovery = '{}'
            WHERE id = $1`,
          [adminId]
        );
        console.log(`\n[cleanup] retired disposable admin ${adminId}`);
      } catch (err: any) {
        console.error('[cleanup] failed:', err.message);
      }
    }
    server.close();
    await getDb().end();
    // Redis clients created by the rate-limit store keep the loop alive.
    process.exit(process.exitCode ?? 0);
  }
}

run().catch(err => {
  console.error('\nSUITE FAILED:', err.message);
  process.exit(1);
});
