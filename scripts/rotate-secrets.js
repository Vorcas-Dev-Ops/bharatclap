#!/usr/bin/env node
/**
 * Secret rotation helper.
 *
 * Why this exists: a vendor credential (MSG91 authkey, Google Maps key,
 * Razorpay key, ...) is declared in SEVERAL places at once - the repo-root
 * .env that docker-compose interpolates, the .env of every service that
 * calls the vendor, the frontend .env, and the Flutter apps' .env plus
 * android/local.properties. Rotating the value in the vendor dashboard and
 * then missing ONE of those copies leaves a half-rotated deployment: the
 * vendor accepts the new key on some services and rejects it on others.
 *
 * This script makes the repo-side swap a single operation: you supply the
 * new value once, and every declaration of it is rewritten together.
 *
 * Modes
 *   node scripts/rotate-secrets.js --status
 *       Print where every known credential lives and which are still pending.
 *
 *   node scripts/rotate-secrets.js --self-issued
 *       Generate and write brand new values for the secrets the repository
 *       itself issues (JWT signing keys, the internal service key, the
 *       telephony webhook secret). No vendor dashboard involved.
 *
 *   node scripts/rotate-secrets.js --values rotation.json
 *       Write the new values from a JSON file into every declaration.
 *       Keys are the canonical group names below, e.g.
 *         { "MSG91_AUTHKEY": "new...", "GOOGLE_MAPS_API_KEY": "new..." }
 *
 *   node scripts/rotate-secrets.js --values rotation.json --dry-run
 *       Show what would change without writing anything.
 *
 * Safety
 *   - Every file is copied to <file>.bak-<timestamp> before it is written.
 *   - Secret values are never printed; only a masked fingerprint is.
 *   - .env.example templates are never touched; they must stay empty.
 *   - The encryption key is rotated in stages (v1 -> v2) so that rows
 *     already encrypted with the old key stay readable.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const REPO_ROOT = path.resolve(__dirname, '..');
const APPS_ROOT = path.resolve(REPO_ROOT, '..', 'bharatclapapp');

/**
 * Canonical group -> the variable names that hold the same credential.
 * Aliases matter: the Google Maps key is GOOGLE_MAPS_API_KEY for the
 * backend, NEXT_PUBLIC_GOOGLE_MAPS_API_KEY for the browser and
 * MAPS_API_KEY for the Android Gradle build.
 */
const KEY_GROUPS = {
  // Issued by this repository
  JWT_SECRET: ['JWT_SECRET'],
  JWT_REFRESH_SECRET: ['JWT_REFRESH_SECRET'],
  INTERNAL_SERVICE_KEY: ['INTERNAL_SERVICE_KEY'],
  ENCRYPTION_KEY: ['ENCRYPTION_KEY'],
  TELEPHONY_WEBHOOK_SECRET: ['TELEPHONY_WEBHOOK_SECRET'],
  ADMIN_SEED_PASSWORD: ['ADMIN_SEED_PASSWORD'],
  OTP_PEPPER: ['OTP_PEPPER'],

  // Issued by a vendor: the value must be fetched from that vendor first
  MSG91_AUTHKEY: ['MSG91_AUTHKEY'],
  GOOGLE_MAPS_API_KEY: ['GOOGLE_MAPS_API_KEY', 'NEXT_PUBLIC_GOOGLE_MAPS_API_KEY', 'MAPS_API_KEY'],
  GOOGLE_CLIENT_ID: ['GOOGLE_CLIENT_ID', 'NEXT_PUBLIC_GOOGLE_CLIENT_ID'],
  RAZORPAY_KEY_ID: ['RAZORPAY_KEY_ID', 'NEXT_PUBLIC_RAZORPAY_KEY_ID'],
  RAZORPAY_KEY_SECRET: ['RAZORPAY_KEY_SECRET'],
  RAZORPAY_WEBHOOK_SECRET: ['RAZORPAY_WEBHOOK_SECRET'],
  RAZORPAY_PAYOUT_WEBHOOK_SECRET: ['RAZORPAY_PAYOUT_WEBHOOK_SECRET'],
  TWILIO_AUTH_TOKEN: ['TWILIO_AUTH_TOKEN'],
  TWILIO_ACCOUNT_SID: ['TWILIO_ACCOUNT_SID'],
  EXOTEL_API_KEY: ['EXOTEL_API_KEY'],
  EXOTEL_API_TOKEN: ['EXOTEL_API_TOKEN'],
  EXOTEL_ACCOUNT_SID: ['EXOTEL_ACCOUNT_SID'],
  CLOUDINARY_API_KEY: ['CLOUDINARY_API_KEY'],
  CLOUDINARY_API_SECRET: ['CLOUDINARY_API_SECRET'],
  FIREBASE_SERVICE_ACCOUNT_JSON: ['FIREBASE_SERVICE_ACCOUNT_JSON'],
  RESEND_API_KEY: ['RESEND_API_KEY'],
  RECAPTCHA_SECRET_KEY: ['RECAPTCHA_SECRET_KEY'],
  TURNSTILE_SECRET_KEY: ['TURNSTILE_SECRET_KEY'],
  FACE_VERIFICATION_VENDOR_API_KEY: ['FACE_VERIFICATION_VENDOR_API_KEY'],
  SMTP_PASSWORD: ['SMTP_PASSWORD'],
};

/** Secrets this repository issues itself and can therefore rotate offline. */
const SELF_ISSUED = [
  'JWT_SECRET',
  'JWT_REFRESH_SECRET',
  'INTERNAL_SERVICE_KEY',
  'TELEPHONY_WEBHOOK_SECRET',
  'ADMIN_SEED_PASSWORD',
  'ENCRYPTION_KEY',
];

const VENDOR_DASHBOARD = {
  MSG91_AUTHKEY: 'MSG91 dashboard -> Account -> API keys (re-issue the authkey)',
  GOOGLE_MAPS_API_KEY: 'Google Cloud console -> APIs & Services -> Credentials -> Maps API Key',
  GOOGLE_CLIENT_ID: 'Google Cloud console -> APIs & Services -> Credentials -> OAuth client',
  RAZORPAY_KEY_ID: 'Razorpay dashboard -> Settings -> API keys (key id + secret are a pair)',
  RAZORPAY_KEY_SECRET: 'Razorpay dashboard -> Settings -> API keys (key id + secret are a pair)',
  RAZORPAY_WEBHOOK_SECRET: 'Razorpay dashboard -> Settings -> Webhooks (must match the dashboard value)',
  RAZORPAY_PAYOUT_WEBHOOK_SECRET: 'RazorpayX dashboard -> webhook secret (must match RazorpayX exactly)',
  TWILIO_AUTH_TOKEN: 'Twilio console -> Account -> API keys',
  TWILIO_ACCOUNT_SID: 'Twilio console -> Account -> Account SID',
  EXOTEL_API_KEY: 'Exotel dashboard -> Developers -> API keys',
  EXOTEL_API_TOKEN: 'Exotel dashboard -> Developers -> API keys (token)',
  EXOTEL_ACCOUNT_SID: 'Exotel dashboard -> Developers -> Account SID',
  CLOUDINARY_API_KEY: 'Cloudinary console -> Settings -> API keys',
  CLOUDINARY_API_SECRET: 'Cloudinary console -> Settings -> API keys',
  FIREBASE_SERVICE_ACCOUNT_JSON: 'Firebase console -> Project settings -> Service accounts',
  RESEND_API_KEY: 'Resend dashboard -> API keys',
  RECAPTCHA_SECRET_KEY: 'Google reCAPTCHA admin console -> keys',
  TURNSTILE_SECRET_KEY: 'Cloudflare dashboard -> Turnstile -> site keys',
  FACE_VERIFICATION_VENDOR_API_KEY: 'face-verification vendor dashboard',
  SMTP_PASSWORD: 'Google account -> App passwords (SMTP)',
};

// ---------------------------------------------------------------------------
// File discovery
// ---------------------------------------------------------------------------

const isEnvFile = (file) => {
  const base = path.basename(file);
  if (base.endsWith('.example')) return false;
  // Backups written by this script (.env.bak-<stamp>) are inputs for a
  // rollback, never rotation targets.
  if (/\.bak(-\d|$)/.test(base)) return false;
  if (base === '.env' || base.startsWith('.env.')) return true;
  return base === 'local.properties';
};

const discoverFiles = () => {
  const files = [];
  const seen = new Set();
  const add = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    files.push(file);
  };

  const roots = [REPO_ROOT, APPS_ROOT];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const stack = [root];
    while (stack.length) {
      const dir = stack.pop();
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (
            entry.name === 'node_modules' ||
            entry.name === '.git' ||
            entry.name === '.next' ||
            entry.name === 'build' ||
            entry.name === '.dart_tool' ||
            entry.name === 'apk_release' ||
            entry.name === 'apk_releases'
          ) {
            continue;
          }
          stack.push(full);
          continue;
        }
        if (!entry.isFile()) continue;
        if (!isEnvFile(full)) continue;
        add(full);
      }
    }
  }
  return files.sort();
};

// ---------------------------------------------------------------------------
// Line handling
// ---------------------------------------------------------------------------

/**
 * Split "value # comment" the way dotenv does: the value ends at the first
 * '#', so a trailing comment survives a rewrite untouched.
 */
const splitValue = (rest) => {
  const hashIdx = rest.indexOf('#');
  if (hashIdx < 0) return { value: rest.replace(/[ \t]+$/, ''), comment: '' };
  const before = rest.slice(0, hashIdx);
  const ws = (/[ \t]*$/).exec(before)[0];
  return {
    value: before.slice(0, before.length - ws.length),
    comment: ws + rest.slice(hashIdx),
  };
};

const parseLine = (line) => {
  const m = /^(\s*)(export\s+)?([A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)(.*)$/.exec(line);
  if (!m) return null;
  return {
    indent: m[1],
    exportPart: m[2] || '',
    name: m[3],
    separator: m[4],
    rest: m[5],
    raw: line,
  };
};

const setLineValue = (line, value) => {
  const parsed = parseLine(line);
  if (!parsed) return null;
  const { comment } = splitValue(parsed.rest);
  return `${parsed.indent}${parsed.exportPart}${parsed.name}${parsed.separator}${value}${comment}`;
};

const readValue = (content, name) => {
  for (const line of content.split(/\r?\n/)) {
    const parsed = parseLine(line);
    if (parsed && parsed.name === name) {
      return splitValue(parsed.rest).value;
    }
  }
  return undefined;
};

/** Mask everything but a short fingerprint, so a value can never leak into a log. */
const fingerprint = (value) => {
  if (!value) return '(empty)';
  const hash = crypto.createHash('sha256').update(value).digest('hex').slice(0, 8);
  return `len=${String(value.length).padStart(3)} sha256:${hash}`;
};

const newSecret = (bytes = 32) => crypto.randomBytes(bytes).toString('hex');

// ---------------------------------------------------------------------------
// Core operations
// ---------------------------------------------------------------------------

/**
 * Write `value` for every variable name in `names` into every file that
 * declares one of them. A file that declares none of the names is left
 * alone: the credential is not used there.
 */
const applyToFiles = (files, names, value, options) => {
  const touched = [];
  const stamp = options.stamp;

  for (const file of files) {
    const original = fs.readFileSync(file, 'utf8');
    const eol = original.includes('\r\n') ? '\r\n' : '\n';
    const lines = original.split(/\r?\n/);
    let changed = false;

    const updated = lines.map((line) => {
      const parsed = parseLine(line);
      if (!parsed || !names.includes(parsed.name)) return line;
      const next = setLineValue(line, value);
      if (next !== line) changed = true;
      return next;
    });

    if (!changed) continue;

    if (options.dryRun) {
      touched.push({ file, mode: 'would update' });
      continue;
    }

    backupOnce(file, options);
    fs.writeFileSync(file, updated.join(eol), 'utf8');
    touched.push({ file, mode: 'updated' });
  }

  // A credential that docker-compose interpolates has to exist in the root
  // .env, otherwise the container receives an empty value even though the
  // service .env was updated.
  const rootEnv = path.join(REPO_ROOT, '.env');
  if (fs.existsSync(rootEnv)) {
    for (const alias of names) {
      if (!composeReferencedNames().has(alias)) continue;
      const content = fs.readFileSync(rootEnv, 'utf8');
      if (readValue(content, alias) !== undefined) continue;
      ensureVariable(rootEnv, alias, value, options);
      touched.push({
        file: rootEnv,
        mode: options.dryRun ? 'would add' : 'added (compose interpolates it)',
      });
    }
  }

  return touched;
};

/**
 * Append `NAME=value` to a file when it does not declare it yet. Used for
 * the extra encryption-key variables.
 */
const ensureVariable = (file, name, value, options) => {
  const original = fs.readFileSync(file, 'utf8');
  if (readValue(original, name) !== undefined) return false;
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const needsEol = original.length > 0 && !original.endsWith('\n');
  const next = original + (needsEol ? eol : '') + `${name}=${value}` + eol;
  if (!options.dryRun) {
    backupOnce(file, options);
    fs.writeFileSync(file, next, 'utf8');
  }
  return true;
};

const relative = (file) => path.relative(path.parse(REPO_ROOT).root, file);

/**
 * Variables that docker-compose.yml interpolates. compose resolves ${VAR}
 * against the repo-root .env only, and a container receives a variable just
 * when its own service block lists it - so a credential that compose
 * references MUST be declared in the root .env, otherwise the container gets
 * an empty string while a local (non-Docker) run reads the service .env.
 */
let composeAliasesCache = null;
const composeReferencedNames = () => {
  if (composeAliasesCache) return composeAliasesCache;
  const file = path.join(REPO_ROOT, 'docker-compose.yml');
  const names = new Set();
  if (fs.existsSync(file)) {
    const content = fs.readFileSync(file, 'utf8');
    const re = /\$\{([A-Za-z_][A-Za-z0-9_]*)/g;
    let match;
    while ((match = re.exec(content)) !== null) names.add(match[1]);
  }
  composeAliasesCache = names;
  return names;
};

/** Copy a file aside once per run, so the backup always holds the original. */
const backupOnce = (file, options) => {
  if (!options.backedUp) options.backedUp = new Set();
  if (options.backedUp.has(file)) return;
  options.backedUp.add(file);
  if (!options.dryRun) fs.copyFileSync(file, `${file}.bak-${options.stamp}`);
};

// ---------------------------------------------------------------------------
// Encryption key rotation (staged)
// ---------------------------------------------------------------------------

/**
 * The encryption module supports ENCRYPTION_KEY_V1/V2/V3 plus
 * ENCRYPTION_KEY_VERSION. A hard cutover of ENCRYPTION_KEY would make every
 * already-encrypted row - provider bank account numbers - permanently
 * unreadable, because the ciphertext carries only a version tag, not the key.
 * So the rotation is staged: the old key stays as ENCRYPTION_KEY_V1, the new
 * key becomes ENCRYPTION_KEY_V2, and ENCRYPTION_KEY_VERSION flips to v2 so
 * new writes use the new key while old rows still decrypt with v1.
 */
const rotateEncryptionKey = (files, options) => {
  const { dryRun } = options;
  const report = [];

  const holders = files.filter((file) => readValue(fs.readFileSync(file, 'utf8'), 'ENCRYPTION_KEY') !== undefined);
  const oldKey = holders.length
    ? readValue(fs.readFileSync(holders[0], 'utf8'), 'ENCRYPTION_KEY')
    : undefined;

  if (!oldKey) {
    report.push('ENCRYPTION_KEY not declared in any file - skipped.');
    return report;
  }

  const newKey = newSecret(32);

  for (const file of holders) {
    const content = fs.readFileSync(file, 'utf8');
    const current = readValue(content, 'ENCRYPTION_KEY');
    const lines = content.split(/\r?\n/);
    const eol = content.includes('\r\n') ? '\r\n' : '\n';

    // ENCRYPTION_KEY keeps the OLD value on purpose: shared/src/utils/
    // encryption.ts refuses to start when ENCRYPTION_KEY and ENCRYPTION_KEY_V1
    // are both set and differ. ENCRYPTION_KEY_V1 is the explicit alias.
    const rewritten = lines.map((line) => {
      const parsed = parseLine(line);
      if (!parsed) return line;
      if (parsed.name === 'ENCRYPTION_KEY') return setLineValue(line, current);
      return line;
    });

    const additions = [
      ['ENCRYPTION_KEY_V1', current],
      ['ENCRYPTION_KEY_V2', newKey],
      ['ENCRYPTION_KEY_VERSION', 'v2'],
    ];

    let text = rewritten.join(eol);
    const missing = [];
    for (const [name, value] of additions) {
      if (readValue(text, name) === undefined) {
        missing.push(`${name}=${value}`);
      }
    }
    if (missing.length) {
      text += (text.endsWith('\n') ? '' : eol) + missing.join(eol) + eol;
    }

    if (dryRun) {
      report.push(`${relative(file)} -> would add ${missing.length ? missing.map((m) => m.split('=')[0]).join(', ') : '(nothing new)'}`);
      continue;
    }

    backupOnce(file, options);
    fs.writeFileSync(file, text, 'utf8');
    report.push(
      `${relative(file)} -> ENCRYPTION_KEY_V1=v1 (old key retained), ENCRYPTION_KEY_V2=v2 (new key), ENCRYPTION_KEY_VERSION=v2`
    );
  }

  report.push(`Old key retained as ENCRYPTION_KEY_V1 so existing provider bank details stay decryptable.`);
  report.push(`New ENCRYPTION_KEY_V2 fingerprint: ${fingerprint(newKey)}`);
  return report;
};

/**
 * docker-compose interpolates the repo-root .env, but each container only
 * receives the variables its own service block lists. The staged encryption
 * variables are new names, so the provider-service block has to pass them.
 */
const patchCompose = (dryRun) => {
  const file = path.join(REPO_ROOT, 'docker-compose.yml');
  if (!fs.existsSync(file)) return ['docker-compose.yml not found - skipped.'];

  const content = fs.readFileSync(file, 'utf8');
  const anchor = '      - ENCRYPTION_KEY=${ENCRYPTION_KEY}\n';
  if (!content.includes(anchor)) {
    return [
      'docker-compose.yml has no "- ENCRYPTION_KEY=${ENCRYPTION_KEY}" line to anchor on.',
      'Add these three lines to the provider-service environment block by hand:',
      '  - ENCRYPTION_KEY_V1=${ENCRYPTION_KEY_V1}',
      '  - ENCRYPTION_KEY_V2=${ENCRYPTION_KEY_V2}',
      '  - ENCRYPTION_KEY_VERSION=${ENCRYPTION_KEY_VERSION}',
    ];
  }

  const additions = [
    '      - ENCRYPTION_KEY_V1=${ENCRYPTION_KEY_V1}',
    '      - ENCRYPTION_KEY_V2=${ENCRYPTION_KEY_V2}',
    '      - ENCRYPTION_KEY_VERSION=${ENCRYPTION_KEY_VERSION}',
  ];
  const already = additions.every((line) => content.includes(line));
  if (already) return ['docker-compose.yml already passes the staged encryption variables.'];

  if (dryRun) return ['docker-compose.yml -> would add the three staged encryption variables.'];

  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '-');
  fs.copyFileSync(file, `${file}.bak-${stamp}`);
  fs.writeFileSync(file, content.replace(anchor, anchor + additions.join('\n') + '\n'), 'utf8');
  return ['docker-compose.yml -> provider-service now passes ENCRYPTION_KEY_V1 / _V2 / _VERSION.'];
};

// ---------------------------------------------------------------------------
// Modes
// ---------------------------------------------------------------------------

const printStatus = (files) => {
  console.log('\n=== WHERE EVERY CREDENTIAL IS DECLARED ===\n');
  for (const [group, names] of Object.entries(KEY_GROUPS)) {
    const sites = [];
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      for (const name of names) {
        const value = readValue(content, name);
        if (value !== undefined) {
          sites.push(`${relative(file)} [${name}] = ${fingerprint(value)}`);
        }
      }
    }
    if (!sites.length) continue;
    const vendor = VENDOR_DASHBOARD[group];
    console.log(`${group}${vendor ? '  [vendor-issued]' : '  [self-issued]'}`);
    for (const site of sites) console.log(`    ${site}`);
    console.log('');
  }
};

const runSelfIssued = (files, dryRun) => {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '-');
  const options = { stamp, dryRun };

  const generated = {
    JWT_SECRET: newSecret(32),
    JWT_REFRESH_SECRET: newSecret(32),
    INTERNAL_SERVICE_KEY: newSecret(32),
    TELEPHONY_WEBHOOK_SECRET: newSecret(32),
    ADMIN_SEED_PASSWORD: newSecret(16),
  };

  console.log(`\n=== ROTATING SELF-ISSUED SECRETS ${dryRun ? '(DRY RUN)' : ''} ===\n`);

  for (const [group, value] of Object.entries(generated)) {
    const touched = applyToFiles(files, KEY_GROUPS[group], value, options);
    if (!touched.length) {
      console.log(`${group}: not declared anywhere - nothing to rotate.`);
      continue;
    }
    console.log(`${group}: new value ${fingerprint(value)}`);
    for (const t of touched) console.log(`    ${t.mode}  ${t.file}`);
  }

  console.log('');
  for (const line of rotateEncryptionKey(files, options)) console.log(`  ${line}`);
  for (const line of patchCompose(dryRun)) console.log(`  ${line}`);

  console.log('\nSession impact: every access token and refresh token signed with the old');
  console.log('secrets stops validating, so all users and admins must sign in again.');
};

const runWithValues = (files, valuesFile, dryRun) => {
  const raw = fs.readFileSync(valuesFile, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.error(`Cannot parse ${valuesFile}: ${err.message}`);
    process.exit(1);
  }

  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '-');
  const options = { stamp, dryRun };

  console.log(`\n=== APPLYING NEW VALUES ${dryRun ? '(DRY RUN)' : ''} ===\n`);

  // Keys starting with "_" are comments in the values file.
  const entries = Object.entries(parsed).filter(([key]) => !key.startsWith('_'));

  const unknown = entries.map(([key]) => key).filter((key) => !KEY_GROUPS[key]);
  if (unknown.length) {
    console.error(`Unknown group name(s): ${unknown.join(', ')}`);
    console.error(`Known names: ${Object.keys(KEY_GROUPS).join(', ')}`);
    process.exit(1);
  }

  for (const [group, value] of entries) {
    const names = KEY_GROUPS[group];
    const touched = applyToFiles(files, names, value, options);
    console.log(`${group}: ${fingerprint(value)}`);
    if (!touched.length) {
      console.log('    not declared in any file - check whether this credential is used.');
    }
    for (const t of touched) console.log(`    ${t.mode}  ${t.file}`);
  }
};

const printVendorChecklist = () => {
  console.log('\n=== VENDOR CREDENTIALS: WHAT ONLY THE DASHBOARD CAN ISSUE ===\n');
  for (const [group, where] of Object.entries(VENDOR_DASHBOARD)) {
    console.log(`${group}\n    ${where}`);
  }
  console.log('\nAfter you fetch the new value, apply it to every declaration at once:\n');
  console.log('    node scripts/rotate-secrets.js --values rotation.json\n');
  console.log('rotation.json (keep it out of git):');
  console.log('    { "MSG91_AUTHKEY": "...", "GOOGLE_MAPS_API_KEY": "...", "RAZORPAY_KEY_ID": "...", "RAZORPAY_KEY_SECRET": "..." }');
};

const main = () => {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const files = discoverFiles();

  if (args.includes('--status')) {
    printStatus(files);
    printVendorChecklist();
    return;
  }

  if (args.includes('--self-issued')) {
    runSelfIssued(files, dryRun);
    printVendorChecklist();
    return;
  }

  const valuesIndex = args.indexOf('--values');
  if (valuesIndex >= 0) {
    const file = args[valuesIndex + 1];
    if (!file) {
      console.error('--values needs a JSON file path.');
      process.exit(1);
    }
    runWithValues(files, path.resolve(file), dryRun);
    return;
  }

  console.log('Usage:');
  console.log('  node scripts/rotate-secrets.js --status');
  console.log('  node scripts/rotate-secrets.js --self-issued [--dry-run]');
  console.log('  node scripts/rotate-secrets.js --values rotation.json [--dry-run]');
};

main();
