/**
 * The ratcheting ESLint gate.
 *
 * The frontend carries a large ESLint backlog (mostly `no-explicit-any` and
 * `no-unused-vars`). Reporting that as an informational CI step meant the
 * backlog could grow without anyone noticing, and the build had
 * `eslint.ignoreDuringBuilds` on, so nothing else caught it either.
 *
 * This gate turns the backlog into a number that can only go down: the run
 * fails when the error or warning count rises above the recorded baseline, and
 * succeeds when it stays at or below it. Fixing findings therefore lowers the
 * baseline; adding findings raises the count and fails the build.
 *
 *   node scripts/check-lint-baseline.mjs            # check (CI)
 *   node scripts/check-lint-baseline.mjs --update   # rewrite the baseline
 */

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const BASELINE_FILE = join(HERE, 'lint-baseline.json');
const UPDATE = process.argv.includes('--update');

const baseline = JSON.parse(readFileSync(BASELINE_FILE, 'utf8'));

const outDir = mkdtempSync(join(tmpdir(), 'eslint-baseline-'));
const reportFile = join(outDir, 'report.json');

const run = spawnSync(
  process.execPath,
  [join(ROOT, 'node_modules', 'eslint', 'bin', 'eslint.js'), '.', '--format', 'json', '--output-file', reportFile],
  { cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' }
);

// eslint exits 1 when it finds problems — that is expected here, so only a
// non-1 exit code is treated as a real failure.
if (run.status !== 0 && run.status !== 1) {
  console.error(run.stderr || 'eslint failed to run');
  process.exit(2);
}

let report;
try {
  report = JSON.parse(readFileSync(reportFile, 'utf8'));
} catch {
  console.error('eslint produced no report');
  process.exit(2);
} finally {
  rmSync(outDir, { recursive: true, force: true });
}

let errors = 0;
let warnings = 0;
const byRule = new Map();
for (const file of report) {
  errors += file.errorCount;
  warnings += file.warningCount;
  for (const m of file.messages) {
    const rule = m.ruleId || '(parse error)';
    const entry = byRule.get(rule) || { errors: 0, warnings: 0 };
    if (m.severity === 2) entry.errors += 1;
    else entry.warnings += 1;
    byRule.set(rule, entry);
  }
}

const top = [...byRule.entries()]
  .map(([rule, c]) => ({ rule, total: c.errors + c.warnings, ...c }))
  .sort((a, b) => b.total - a.total)
  .slice(0, 12);

console.log(`eslint: ${errors} error(s), ${warnings} warning(s) in ${report.length} file(s)`);
console.log('largest rule groups:');
for (const r of top) {
  console.log(`  ${String(r.total).padStart(5)}  ${r.rule}  (${r.errors} errors / ${r.warnings} warnings)`);
}

if (UPDATE) {
  baseline.maxErrors = errors;
  baseline.maxWarnings = warnings;
  writeFileSync(BASELINE_FILE, `${JSON.stringify(baseline, null, 2)}\n`);
  console.log(`\nbaseline updated -> errors ${errors}, warnings ${warnings}`);
  process.exit(0);
}

const errorDelta = errors - baseline.maxErrors;
const warningDelta = warnings - baseline.maxWarnings;

if (errorDelta > 0 || warningDelta > 0) {
  console.error(
    `\nLINT BASELINE EXCEEDED ` +
      `(errors ${errors} / max ${baseline.maxErrors}, warnings ${warnings} / max ${baseline.maxWarnings})`
  );
  if (errorDelta > 0) console.error(`  +${errorDelta} new error(s)`);
  if (warningDelta > 0) console.error(`  +${warningDelta} new warning(s)`);
  console.error(
    '\nFix the new findings, or -- if the rule itself is wrong -- fix the rule.\n' +
      'The baseline may only be LOWERED, never raised: `npm run lint:baseline -- --update`\n' +
      'rewrites it with the current counts, so use it only after the count actually fell.'
  );
  process.exit(1);
}

console.log(
  `\nlint baseline OK ` +
    `(errors ${errors}/${baseline.maxErrors}, warnings ${warnings}/${baseline.maxWarnings})`
);