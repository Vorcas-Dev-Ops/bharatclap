#!/usr/bin/env node
/**
 * Migration / schema reconciliation verifier (read-only).
 *
 *   node scripts/migration-verify.js <database> [--json out.json] [--md out.md]
 *
 * For every NNN_*.sql file in migrations/ it parses the objects the file
 * declares (schemas, tables, columns, indexes, views, functions, types,
 * triggers, extensions) and checks each one against the live catalogue of
 * <database>. Files whose every object is present are candidates for the
 * migration ledger; files with missing objects are either genuinely pending or
 * divergent, and are reported with the exact missing object names.
 *
 * Objects that a LATER migration drops are reported as `dropped-later` and do
 * not count as missing (the file was applied, the object then removed).
 *
 * Connections default to postgres/postgres@localhost:5432 and can be
 * overridden with PGHOST / PGPORT / PGUSER / PGPASSWORD.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Client } = require('pg');

const MIGRATIONS_DIR = path.resolve(__dirname, '..', 'migrations');
const db = process.argv[2];
if (!db) {
  console.error('usage: node scripts/migration-verify.js <database> [--json f] [--md f]');
  process.exit(2);
}
const argOf = (flag) => {
  const i = process.argv.indexOf(flag);
  return i > 0 ? process.argv[i + 1] : null;
};

const stripComments = (sql) =>
  sql
    .split('\n')
    .map((line) => {
      const idx = line.indexOf('--');
      return idx === -1 ? line : line.slice(0, idx);
    })
    .join('\n');

const collect = (sql, re, build) => {
  const out = [];
  let m;
  while ((m = re.exec(sql)) !== null) out.push(build(m));
  return out;
};

const CONSTRAINT_WORDS = new Set([
  'PRIMARY', 'UNIQUE', 'CHECK', 'FOREIGN', 'CONSTRAINT', 'EXCLUDE', 'LIKE', 'PARTITION', 'DEFERRABLE', 'INHERITS', 'WITH',
]);

/** Extract the parenthesised body of every CREATE TABLE statement. */
function tableBlocks(body) {
  const re = /CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-z0-9_]+)\.([a-z0-9_]+)\s*\(/gi;
  const blocks = [];
  let m;
  while ((m = re.exec(body)) !== null) {
    const start = m.index + m[0].length;
    let depth = 1;
    let i = start;
    while (i < body.length && depth > 0) {
      const ch = body[i];
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      if (depth === 0) break;
      i++;
    }
    blocks.push({ schema: m[1].toLowerCase(), table: m[2].toLowerCase(), body: body.slice(start, i) });
  }
  return blocks;
}

/** Split a CREATE TABLE body on top-level commas. */
function topLevelParts(text) {
  const parts = [];
  let depth = 0;
  let cur = '';
  for (const ch of text) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

/** Parse one migration file into a normalised object inventory. */
function parseFile(sql) {
  const body = stripComments(sql);
  const objects = [];

  collect(body, /CREATE\s+SCHEMA\s+(?:IF\s+NOT\s+EXISTS\s+)?"?([a-z0-9_]+)"?/gi, (m) => ({
    kind: 'schema', key: m[1].toLowerCase(), label: m[1], file: null,
  })).forEach((o) => objects.push(o));

  collect(body, /CREATE\s+EXTENSION\s+(?:IF\s+NOT\s+EXISTS\s+)"?([a-z0-9_-]+)"?/gi, (m) => ({
    kind: 'extension', key: m[1].toLowerCase(), label: m[1],
  })).forEach((o) => objects.push(o));

  collect(body, /CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-z0-9_]+)\.([a-z0-9_]+)/gi, (m) => ({
    kind: 'table', key: `${m[1]}.${m[2]}`.toLowerCase(), label: `${m[1]}.${m[2]}`, table: m[2].toLowerCase(),
  })).forEach((o) => objects.push(o));

  // CREATE TABLE ... ( ... ) bodies: only used to attribute inline columns, so
  // ALTER TABLE ADD COLUMN below can catch renamed/typed columns too.
  collect(
    body,
    /ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?([a-z0-9_]+)\.([a-z0-9_]+)\s+ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-z0-9_]+)/gi,
    (m) => ({
      kind: 'column',
      key: `${m[1]}.${m[2]}.${m[3]}`.toLowerCase(),
      label: `${m[1]}.${m[2]}.${m[3]}`,
      table: m[1].toLowerCase() + '.' + m[2].toLowerCase(),
    })
  ).forEach((o) => objects.push(o));

  collect(
    body,
    /CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([a-z0-9_]+)\s+ON\s+(?:ONLY\s+)?([a-z0-9_]+)\.([a-z0-9_]+)/gi,
    (m) => ({
      kind: 'index',
      key: `${m[2]}.${m[1]}`.toLowerCase(),
      label: `${m[1]} on ${m[2]}.${m[3]}`,
      index: m[1].toLowerCase(),
      table: `${m[2]}.${m[3]}`.toLowerCase(),
    })
  ).forEach((o) => objects.push(o));

  collect(
    body,
    /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:([a-z0-9_]+)\.)?([a-z0-9_]+)\s*\(/gi,
    (m) => ({
      kind: 'function',
      key: `${(m[1] || 'public')}.${m[2]}`.toLowerCase(),
      label: `${m[1] || 'public'}.${m[2]}`,
    })
  ).forEach((o) => objects.push(o));

  collect(body, /CREATE\s+(?:OR\s+REPLACE\s+)?VIEW\s+(?:([a-z0-9_]+)\.)?([a-z0-9_]+)/gi, (m) => ({
    kind: 'view',
    key: `${(m[1] || 'public')}.${m[2]}`.toLowerCase(),
    label: `${m[1] || 'public'}.${m[2]}`,
  })).forEach((o) => objects.push(o));

  collect(body, /CREATE\s+TYPE\s+(?:([a-z0-9_]+)\.)?([a-z0-9_]+)/gi, (m) => ({
    kind: 'type',
    key: `${(m[1] || 'public')}.${m[2]}`.toLowerCase(),
    label: `${m[1] || 'public'}.${m[2]}`,
  })).forEach((o) => objects.push(o));

  collect(body, /CREATE\s+(?:OR\s+REPLACE\s+)?TRIGGER\s+([a-z0-9_]+)/gi, (m) => ({
    kind: 'trigger', key: m[1].toLowerCase(), label: m[1],
  })).forEach((o) => objects.push(o));

  collect(
    body,
    /ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?([a-z0-9_]+)\.([a-z0-9_]+)\s+ADD\s+CONSTRAINT\s+([a-z0-9_]+)/gi,
    (m) => ({ kind: 'constraint', key: m[3].toLowerCase(), label: m[3] })
  ).forEach((o) => objects.push(o));

  collect(body, /CREATE\s+ROLE\s+"?([a-z0-9_]+)"?/gi, (m) => ({
    kind: 'role', key: m[1].toLowerCase(), label: m[1],
  })).forEach((o) => objects.push(o));

  // Roles created dynamically from an ARRAY[...] literal inside a DO block.
  // Only files that actually create roles are scanned, so that data seeds
  // (UPDATE ... SET aliases = ARRAY['Bangalore','Bengaluru']) are not read as
  // role names.
  if (/CREATE\s+ROLE|format\(\s*'CREATE\s+ROLE/i.test(body)) {
    for (const m of body.matchAll(/ARRAY\s*\[([\s\S]*?)\]/gi)) {
      for (const q of m[1].matchAll(/'([a-z][a-z0-9_]+)'/gi)) {
        objects.push({ kind: 'role', key: q[1].toLowerCase(), label: q[1] });
      }
    }
  }

  // Columns declared inline in a CREATE TABLE (...) body. The audit's
  // PostGIS gap lived exactly here, so this must be parsed, not assumed.
  for (const block of tableBlocks(body)) {
    for (const part of topLevelParts(block.body)) {
      const m = /^\s*"?([a-z_][a-z0-9_]*)"?\s+[a-z]/i.exec(part);
      if (!m) continue;
      if (CONSTRAINT_WORDS.has(m[1].toUpperCase())) continue;
      objects.push({
        kind: 'column',
        key: `${block.schema}.${block.table}.${m[1]}`.toLowerCase(),
        label: `${block.schema}.${block.table}.${m[1]}`,
        table: `${block.schema}.${block.table}`,
      });
    }
  }

  // De-duplicate: the same object is often touched twice in one file.
  const seen = new Set();
  return objects.filter((o) => {
    const id = `${o.kind}|${o.key}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/** Objects dropped by a later migration are not "missing". */
function droppedLater(files, fileIndex, object) {
  const names = [object.index, object.label && object.label.split('.').pop(), object.key && object.key.split('.').pop()]
    .filter(Boolean)
    .map((n) => n.toLowerCase());
  for (let i = fileIndex + 1; i < files.length; i++) {
    const body = stripComments(files[i].sql).toLowerCase();
    for (const name of names) {
      if (!name) continue;
      if (new RegExp(`drop\\s+index[^;]*\\b${name}\\b`).test(body)) return files[i].filename;
      if (new RegExp(`drop\\s+column[^;]*\\b${name}\\b`).test(body)) return files[i].filename;
      if (new RegExp(`drop\\s+table[^;]*\\b${name}\\b`).test(body)) return files[i].filename;
      if (new RegExp(`drop\\s+trigger[^;]*\\b${name}\\b`).test(body)) return files[i].filename;
    }
  }
  return null;
}

/**
 * Data-only migrations declare no schema objects, so they are verified by a
 * row-level probe instead. Thresholds come from the values the file itself
 * inserts (011: 26 accounts, 046_seed: 34 locations).
 */
const DATA_PROBES = {
  '011_seed_accounts.sql': {
    sql: `SELECT count(*)::int AS c FROM accounting.chart_of_accounts`,
    min: 26,
    note: 'chart_of_accounts rows',
  },
  '046_seed_bengaluru_locations.sql': {
    sql: `SELECT count(*)::int AS c FROM auth.locations WHERE lower(city) = 'bengaluru'`,
    min: 34,
    note: 'Bengaluru location rows',
  },
  // 057 is a pure data/schema-default change: the objects it touches already
  // exist, so the proof is the absence of the unsafe state it removes.
  '057_admin_role_default_and_wildcard_grants.sql': {
    sql: `SELECT (CASE
                    WHEN (SELECT count(*) FROM auth.admin_permissions WHERE permission = '*:*') = 0
                     AND (SELECT count(*) FROM information_schema.columns
                           WHERE table_schema = 'auth' AND table_name = 'admins'
                             AND column_name = 'admin_role' AND column_default IS NOT NULL) = 0
                    THEN 1 ELSE 0 END)::int AS c`,
    min: 1,
    note: 'no *:* grant and no admin_role default',
  },
  // 069 widens two VARCHAR(16) columns to 24. The width itself is the proof:
  // a VARCHAR(16) column cannot hold 'customer_approved'.
  '069_amendment_status_event_width.sql': {
    sql: `SELECT (CASE
                    WHEN (SELECT character_maximum_length FROM information_schema.columns
                           WHERE table_schema = 'booking' AND table_name = 'booking_amendments'
                             AND column_name = 'status') >= 24
                     AND (SELECT character_maximum_length FROM information_schema.columns
                           WHERE table_schema = 'booking' AND table_name = 'booking_amendment_events'
                             AND column_name = 'event') >= 24
                    THEN 1 ELSE 0 END)::int AS c`,
    min: 1,
    note: 'amendment status and event columns widened to 24',
  },
  // 072 seeds the two gendered salon categories.
  '072_seed_salon_categories.sql': {
    sql: `SELECT count(*)::int AS c
            FROM catalog.categories
           WHERE slug IN ('men-salon-massage', 'women-salon-massage')
             AND deleted_at IS NULL`,
    min: 2,
    note: 'seeded salon categories',
  },
  // 073 gives every sub-service under those two categories a photo. The file's
  // own assertion is "none of them is still blank", so the count of imaged
  // rows is the lower bound.
  '073_seed_salon_subservice_images.sql': {
    sql: `SELECT count(*)::int AS c
            FROM catalog.subservices ss
            JOIN catalog.services s ON s.id = ss.service_id
            JOIN catalog.categories c ON c.id = s.category_id
           WHERE c.slug IN ('men-salon-massage', 'women-salon-massage')
             AND ss.deleted_at IS NULL
             AND ss.image IS NOT NULL AND btrim(ss.image) <> ''`,
    min: 16,
    note: 'salon sub-service rows carrying an image',
  },
  // 074 rewrites bare Pexels originals into the CDN-transform form. Both halves
  // matter: nothing may still be bare, and at least one URL must carry the
  // transform, otherwise "no bare URL" would pass on a catalog with no photos.
  '074_pexels_image_transform.sql': {
    sql: `SELECT (CASE
                    WHEN (SELECT count(*) FROM catalog.subservices
                           WHERE deleted_at IS NULL
                             AND image LIKE 'https://images.pexels.com/%'
                             AND image NOT LIKE '%?%') = 0
                     AND (SELECT count(*) FROM catalog.subservices
                           WHERE image LIKE '%?auto=compress&cs=tinysrgb&w=800') >= 1
                    THEN 1 ELSE 0 END)::int AS c`,
    min: 1,
    note: 'no bare Pexels URL left and the transform is in place',
  },
  // 074b seeds the key-making category and service for a database built from
  // the migrations alone.
  '074b_key_making_bootstrap.sql': {
    sql: `SELECT (CASE
                    WHEN (SELECT count(*) FROM catalog.categories
                           WHERE slug = 'key-making-locksmith' AND deleted_at IS NULL) >= 1
                     AND (SELECT count(*) FROM catalog.services
                           WHERE slug = 'key-making' AND deleted_at IS NULL) >= 1
                    THEN 1 ELSE 0 END)::int AS c`,
    min: 1,
    note: 'key-making category and service seeded',
  },
  // 075 seeds the key-making service under the carpenter category.
  '075_seed_key_making_service.sql': {
    sql: `SELECT count(*)::int AS c
            FROM catalog.services
           WHERE slug = 'key-making' AND deleted_at IS NULL`,
    min: 1,
    note: 'key-making service rows',
  },
  // 077 gives locksmith work its own category and re-parents the service onto
  // it, so the service's category must be the locksmith one.
  '077_key_making_category.sql': {
    sql: `SELECT (CASE
                    WHEN (SELECT count(*) FROM catalog.categories
                           WHERE slug = 'key-making-locksmith' AND deleted_at IS NULL) >= 1
                     AND (SELECT count(*) FROM catalog.services s
                           JOIN catalog.categories c ON c.id = s.category_id
                          WHERE s.slug = 'key-making' AND s.deleted_at IS NULL
                            AND c.slug = 'key-making-locksmith') >= 1
                    THEN 1 ELSE 0 END)::int AS c`,
    min: 1,
    note: 'key-making service re-parented onto its own category',
  },
  // 093 drops the dead maxJobsPerDay knob and normalises the D12 weight set to
  // a total of 100. Both are required: the knob alone can be gone while the
  // weights still sum to 125.
  '093_dispatch_ranking_weights_normalise.sql': {
    sql: `SELECT (CASE
                    WHEN (SELECT count(*) FROM provider.dispatch_settings
                           WHERE settings ? 'maxJobsPerDay') = 0
                     AND (SELECT COALESCE(sum(
                                  COALESCE((settings->>'distanceWeight')::numeric, 0)
                                + COALESCE((settings->>'ratingWeight')::numeric, 0)
                                + COALESCE((settings->>'acceptanceRateWeight')::numeric, 0)
                                + COALESCE((settings->>'loadBalancingWeight')::numeric, 0)
                                + COALESCE((settings->>'reviewVolumeWeight')::numeric, 0)
                                + COALESCE((settings->>'recencyWeight')::numeric, 0)
                                + COALESCE((settings->>'priorityPackageWeight')::numeric, 0)
                            ), 0) FROM provider.dispatch_settings) = 100
                    THEN 1 ELSE 0 END)::int AS c`,
    min: 1,
    note: 'maxJobsPerDay removed and the seven ranking weights sum to 100',
  },
  // 094 seeds the new-partner boost bands into the dispatch settings.
  '094_dispatch_new_partner_boost.sql': {
    sql: `SELECT count(*)::int AS c
            FROM provider.dispatch_settings
           WHERE settings ? 'newPartnerBoost'`,
    min: 1,
    note: 'dispatch settings carrying the new-partner boost bands',
  },
};

async function loadCatalogue(client) {
  const one = async (sql) => (await client.query(sql)).rows.map((r) => Object.values(r)[0].toLowerCase());
  const cat = {};
  cat.schema = new Set(await one(`SELECT nspname FROM pg_namespace`));
  cat.extension = new Set(await one(`SELECT extname FROM pg_extension`));
  cat.table = new Set(await one(`SELECT table_schema || '.' || table_name FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema')`));
  cat.column = new Set(await one(`SELECT table_schema || '.' || table_name || '.' || column_name FROM information_schema.columns WHERE table_schema NOT IN ('pg_catalog','information_schema')`));
  cat.index = new Set(await one(`SELECT schemaname || '.' || indexname FROM pg_indexes`));
  cat.view = new Set(await one(`SELECT schemaname || '.' || viewname FROM pg_views`));
  cat.function = new Set(await one(`SELECT n.nspname || '.' || p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace`));
  cat.type = new Set(await one(`SELECT n.nspname || '.' || t.typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace`));
  cat.trigger = new Set(await one(`SELECT tgname FROM pg_trigger WHERE NOT tgisinternal`));
  cat.role = new Set(await one(`SELECT rolname FROM pg_roles`));
  cat.constraint = new Set(await one(`SELECT conname FROM pg_constraint`));
  return cat;
}

/** A file may declare objects in another schema than the one in its key. */
function present(cat, object) {
  const kind = object.kind;
  if (kind === 'schema' || kind === 'extension' || kind === 'trigger' || kind === 'role' || kind === 'constraint') {
    return cat[kind].has(object.key);
  }
  if (kind === 'index') {
    // Index lives in the same schema as its table.
    const schema = object.table.split('.')[0];
    return cat.index.has(`${schema}.${object.index}`) || cat.index.has(object.index);
  }
  if (kind === 'function' || kind === 'type' || kind === 'view' || kind === 'table') {
    return cat[kind].has(object.key);
  }
  if (kind === 'column') return cat.column.has(object.key);
  return false;
}

async function main() {
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d{3}[a-z]?_.*\.sql$/.test(f))
    .sort()
    .map((filename) => {
      const filepath = path.join(MIGRATIONS_DIR, filename);
      const sql = fs.readFileSync(filepath, 'utf-8');
      return {
        filename,
        sql,
        checksum: crypto.createHash('sha256').update(sql).digest('hex'),
        objects: parseFile(sql),
      };
    });

  const client = new Client({
    host: process.env.PGHOST || 'localhost',
    port: Number(process.env.PGPORT || 5432),
    user: process.env.PGUSER || 'postgres',
    password: process.env.PGPASSWORD || 'postgres',
    database: db,
  });
  await client.connect();
  const cat = await loadCatalogue(client);

  const ledger = new Map(
    (await client.query('SELECT filename, checksum FROM migration.schema_migrations')).rows.map((r) => [
      r.filename,
      r.checksum,
    ])
  );

  const results = [];
  files.forEach((file, i) => {
    const missing = [];
    const dropped = [];
    let presentCount = 0;
    for (const object of file.objects) {
      if (present(cat, object)) {
        presentCount++;
      } else {
        const by = droppedLater(files, i, object);
        if (by) dropped.push({ ...object, droppedBy: by });
        else missing.push(object);
      }
    }
    const recorded = ledger.has(file.filename);
    const checksumMatch = recorded && ledger.get(file.filename) === file.checksum;
    results.push({
      filename: file.filename,
      checksum: file.checksum,
      declared: file.objects.length,
      present: presentCount,
      droppedLater: dropped,
      missing,
      recorded,
      storedChecksum: ledger.get(file.filename) || null,
      checksumMatch,
      verdict:
        file.objects.length === 0
          ? 'data-only'
          : missing.length === 0
          ? 'present'
          : presentCount === 0
          ? 'absent'
          : 'partial',
    });
  });

  // Data-only files: probe the rows the file is supposed to seed.
  for (const r of results) {
    const probe = DATA_PROBES[r.filename];
    if (!probe) continue;
    const value = (await client.query(probe.sql)).rows[0].c;
    r.dataProbe = { value, min: probe.min, note: probe.note, ok: value >= probe.min };
    r.declared = 1;
    r.present = r.dataProbe.ok ? 1 : 0;
    r.verdict = r.dataProbe.ok ? 'present' : 'absent';
  }

  // Ledger rows whose file no longer exists on disk.
  const onDisk = new Set(files.map((f) => f.filename));
  const orphanRows = [...ledger.keys()].filter((f) => !onDisk.has(f));

  const summary = {
    database: db,
    generatedAt: new Date().toISOString(),
    files: files.length,
    ledgerRows: ledger.size,
    present: results.filter((r) => r.verdict === 'present').length,
    partial: results.filter((r) => r.verdict === 'partial').length,
    absent: results.filter((r) => r.verdict === 'absent').length,
    dataOnly: results.filter((r) => r.verdict === 'data-only').length,
    recorded: results.filter((r) => r.recorded).length,
    checksumMismatch: results.filter((r) => r.recorded && !r.checksumMatch).map((r) => r.filename),
    orphanLedgerRows: orphanRows,
  };

  console.log(`\n== ${db} ==`);
  console.log(
    `${summary.files} files | ${summary.ledgerRows} ledger rows | present ${summary.present} | partial ${summary.partial} | absent ${summary.absent} | data-only ${summary.dataOnly}`
  );
  if (summary.checksumMismatch.length) {
    console.log(`checksum divergence: ${summary.checksumMismatch.join(', ')}`);
  }
  if (orphanRows.length) console.log(`orphan ledger rows: ${orphanRows.join(', ')}`);
  console.log('');
  for (const r of results) {
    const flag = r.recorded ? (r.checksumMatch ? 'R ' : 'R!') : '  ';
    const verdict = r.verdict === 'present' ? 'p' : r.verdict === 'data-only' ? 'D' : r.verdict === 'absent' ? 'X' : '~';
    let line = `${flag} ${verdict} ${r.filename.padEnd(52)} ${r.present}/${r.declared}`;
    if (r.droppedLater.length) line += `  (${r.droppedLater.length} dropped later)`;
    if (r.missing.length) line += `  missing: ${r.missing.map((m) => m.label).join(', ')}`;
    if (r.dataProbe) line += `  probe: ${r.dataProbe.value}/${r.dataProbe.min} ${r.dataProbe.note}`;
    console.log(line);
  }

  const jsonOut = argOf('--json');
  if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ summary, results }, null, 2));

  const mdOut = argOf('--md');
  if (mdOut) {
    const lines = [
      `# Migration reconciliation — \`${db}\``,
      '',
      `Generated ${summary.generatedAt} by \`scripts/migration-verify.js\`.`,
      '',
      `| Files | Ledger rows | Fully present | Partial | Absent | Data-only | Recorded |`,
      `|---|---|---|---|---|---|---|`,
      `| ${summary.files} | ${summary.ledgerRows} | ${summary.present} | ${summary.partial} | ${summary.absent} | ${summary.dataOnly} | ${summary.recorded} |`,
      '',
    ];
    if (summary.checksumMismatch.length) {
      lines.push(`**Checksum divergence:** ${summary.checksumMismatch.map((f) => `\`${f}\``).join(', ')}`, '');
    }
    if (summary.orphanLedgerRows.length) {
      lines.push(`**Ledger rows without a file:** ${summary.orphanLedgerRows.join(', ')}`, '');
    }
    lines.push('| File | Objects | Missing | Verdict | Ledger | Checksum |', '|---|---|---|---|---|---|');
    for (const r of results) {
      const missing = r.missing.length ? r.missing.map((m) => m.label).join('<br>') : '—';
      const ledger = !r.recorded ? 'missing' : r.checksumMatch ? 'recorded' : '**MISMATCH**';
      const verdict =
        r.verdict === 'present' ? 'P' : r.verdict === 'data-only' ? 'D' : r.verdict === 'absent' ? 'X' : 'DIV';
      lines.push(
        `| \`${r.filename}\` | ${r.present}/${r.declared} | ${missing} | ${verdict} | ${ledger} | \`${r.checksum.slice(0, 12)}\` |`
      );
    }
    fs.writeFileSync(mdOut, lines.join('\n') + '\n');
  }

  await client.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
