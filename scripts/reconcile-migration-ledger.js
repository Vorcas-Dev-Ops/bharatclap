#!/usr/bin/env node
/**
 * reconcile-migration-ledger.js
 *
 * Brings `migration.schema_migrations` into agreement with the migration files
 * on disk — but only for files that have been independently verified as
 * present in the live schema.
 *
 * Why this is a separate, gated tool and not a loop over `runner.ts`:
 *   * The runner treats the ledger as truth. A missing row means "pending", so
 *     it would re-run 58 migrations that are already applied; a wrong checksum
 *     means "tampered", so it would abort. Neither is a safe default when the
 *     database was built by hand.
 *   * Requirement: insert only records that are independently verified, and
 *     preserve existing checksums. So the input is the verifier's report, and
 *     the only checksums this tool will ever rewrite are the ones named in
 *     REBASELINE — files whose current text was applied and whose stored
 *     checksum is provably stale (045 was edited after it shipped; 050 carries a
 *     literal sentinel instead of a hash).
 *
 * Usage:
 *   node scripts/reconcile-migration-ledger.js <database> [--verify-json FILE] [--apply]
 *
 * Without --apply it prints the exact plan and changes nothing.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

const MIGRATIONS_DIR = path.join(__dirname, '..', 'migrations');

/**
 * Files whose ledger checksum is known to be stale. Every entry needs a reason:
 * this allowlist is the only way a stored checksum can be rewritten, so it must
 * never grow without evidence.
 */
const REBASELINE = {
  '012_roles_permissions.sql':
    'ledger holds the pre-rename revision, whose GRANT ALL ON DATABASE named the database literally; the current text targets current_database() and was applied against the renamed database. Checksum-only re-baseline - the file must NOT be re-executed, because its blanket GRANT SELECT ON ALL TABLES IN SCHEMA auth would hand the migrator role back the SELECT on auth.otp_challenges that migration 103 revoked. The checksum is line-ending sensitive because the runner hashes raw bytes, so this file is kept CRLF on disk like the other migrations that were applied on Windows',
  '045_number_masking.sql':
    'ledger holds the pre-FK/pre-index revision; the current text was applied in this window (index + FK created, verified 41/41)',
  '050_admin_assignment_history.sql':
    'ledger holds the literal sentinel "manually-applied-for-race-test", not a hash; schema verified 26/26',
};

const args = process.argv.slice(2);
const database = args.find((a) => !a.startsWith('--'));
const apply = args.includes('--apply');
const jsonFlag = args.indexOf('--verify-json');
const verifyJsonPath =
  jsonFlag >= 0 && args[jsonFlag + 1]
    ? path.resolve(args[jsonFlag + 1])
    : path.join(__dirname, '..', 'dump', 'verify_after.json');

if (!database) {
  console.error('usage: node scripts/reconcile-migration-ledger.js <database> [--verify-json FILE] [--apply]');
  process.exit(2);
}

const sha256 = (file) =>
  crypto.createHash('sha256').update(fs.readFileSync(file, 'utf8')).digest('hex');

const discover = () =>
  fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d{3}[a-z]?_.*\.sql$/.test(f))
    .sort()
    .map((f) => ({ filename: f, checksum: sha256(path.join(MIGRATIONS_DIR, f)) }));

async function main() {
  if (!fs.existsSync(verifyJsonPath)) {
    throw new Error(`verification report not found: ${verifyJsonPath}\nRun: node scripts/migration-verify.js ${database} --json ${verifyJsonPath}`);
  }
  const report = JSON.parse(fs.readFileSync(verifyJsonPath, 'utf8'));

  if (report.summary.database !== database) {
    throw new Error(`report is for database "${report.summary.database}", not "${database}"`);
  }
  const unverified = report.results.filter((r) => r.verdict !== 'present');
  if (unverified.length > 0) {
    throw new Error(
      `refusing to record migrations that are not verified present: ${unverified
        .map((r) => `${r.filename} (${r.verdict})`)
        .join(', ')}`
    );
  }

  const files = discover();
  const verifiedByName = new Map(report.results.map((r) => [r.filename, r]));

  const client = new Client({
    host: process.env.PGHOST || 'localhost',
    port: Number(process.env.PGPORT || 5432),
    user: process.env.PGUSER || 'postgres',
    password: process.env.PGPASSWORD || 'postgres',
    database,
  });
  await client.connect();

  try {
    const existing = new Map(
      (await client.query('SELECT filename, checksum FROM migration.schema_migrations')).rows.map((r) => [
        r.filename,
        r.checksum,
      ])
    );

    const plan = { insert: [], rebase: [], keep: [], unknownFile: [] };

    for (const file of files) {
      const verified = verifiedByName.get(file.filename);
      if (!verified) {
        // A file the verifier did not see cannot be recorded.
        plan.unknownFile.push(file.filename);
        continue;
      }
      const stored = existing.get(file.filename);
      if (!stored) {
        plan.insert.push(file);
      } else if (stored === file.checksum) {
        plan.keep.push(file.filename);
      } else if (REBASELINE[file.filename]) {
        plan.rebase.push({ ...file, stored, reason: REBASELINE[file.filename] });
      } else {
        throw new Error(
          `checksum mismatch for ${file.filename} with no approved re-baseline reason — refusing to guess ` +
            `(stored ${stored.slice(0, 12)}…, file ${file.checksum.slice(0, 12)}…)`
        );
      }
    }

    const orphans = [...existing.keys()].filter((f) => !files.some((file) => file.filename === f));

    console.log(`\nDatabase : ${database}`);
    console.log(`Files    : ${files.length}   ledger rows: ${existing.size}`);
    console.log(`Insert   : ${plan.insert.length}`);
    console.log(`Re-baseline: ${plan.rebase.length}`);
    console.log(`Unchanged: ${plan.keep.length}`);
    console.log(`Ledger rows with no file: ${orphans.length ? orphans.join(', ') : 'none'}`);
    if (plan.unknownFile.length) {
      console.log(`Files absent from the verification report (not recorded): ${plan.unknownFile.join(', ')}`);
    }

    for (const r of plan.rebase) {
      console.log(`  ~ ${r.filename}\n      stored: ${r.stored}\n      file  : ${r.checksum}\n      reason: ${r.reason}`);
    }

    if (!apply) {
      console.log('\nDRY RUN — nothing written. Re-run with --apply to write.');
      return;
    }

    await client.query('BEGIN');

    for (const file of plan.insert) {
      await client.query(
        `INSERT INTO migration.schema_migrations (filename, checksum)
         VALUES ($1, $2)
         ON CONFLICT (filename) DO NOTHING`,
        [file.filename, file.checksum]
      );
    }
    for (const r of plan.rebase) {
      await client.query(`UPDATE migration.schema_migrations SET checksum = $2 WHERE filename = $1`, [
        r.filename,
        r.checksum,
      ]);
    }

    await client.query('COMMIT');
    console.log(`\nApplied: ${plan.insert.length} insert(s), ${plan.rebase.length} checksum re-baseline(s).`);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(`\nFAILED: ${err.message}`);
  process.exit(1);
});
