#!/usr/bin/env node
/**
 * ponytail: repo-wide duplicate scanner.
 *
 * Finds three classes of duplication across the monorepo (backend services,
 * shared package, Next.js frontend, Flutter apps, scripts):
 *
 *   1. DUPLICATE FILES  - two files whose normalized content is identical.
 *   2. DUPLICATE BLOCKS - identical runs of N+ normalized lines in 2+ files.
 *   3. DUPLICATE DATA   - the same string-literal set (status/enum-like data)
 *                         redeclared in 2+ files.
 *
 * Normalization strips comments and collapses whitespace so that formatting
 * differences do not hide real copies. The output is a report, not a fixer:
 * every hit must be triaged by a human because much of the overlap in a
 * microservice monorepo is intentional layering (shared vs service copy,
 * per-service boundary adapters, test fixtures).
 *
 * Usage:
 *   node scripts/audit-duplicates.mjs [--min-block=8] [--json] [--out=path]
 */

import fs from 'node:fs';
import path from 'node:path';

const SOURCE_EXT = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.dart', '.jsx']);
const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'build', '.next', '.dart_tool', 'coverage', '.git',
  'out', '.turbo', '.cache', 'apk_release', 'apk_releases', 'dump', '.gradle',
  'boosthis-checklist', 'boosthis-runtime-node', 'skills', '.qoder',
]);
// Test fixtures intentionally mirror production shapes; keep them out of the
// default report but allow an opt-in flag.
const SKIP_PATHS = [
  /(^|[\\/])tests?[\\/]/i,
  /(^|[\\/])__tests__[\\/]/i,
  /\.test\.[a-z]+$/i,
  /\.spec\.[a-z]+$/i,
];

/**
 * Declared mirrors: files whose entire job is to REPEAT a canonical list
 * because the two sides cannot share code. The frontend cannot import
 * `@bharatclap/shared` (it is CommonJS with express/pg dependencies, and the
 * Next.js edge middleware must not pull them into the edge bundle), so it
 * mirrors the vocabularies and a test asserts the mirror against a shared JSON
 * fixture.
 *
 * Reporting those as open findings would bury the ones still to do, so they are
 * split into their own section -- but they are still LISTED, because a mirror
 * that nobody looks at is how drift starts. A mirror entry is only honoured
 * when every file in the duplicate group is covered by the rule.
 */
const DECLARED_MIRRORS = [
  {
    mirrors: ['frontend/lib/labels.ts'],
    canonical: ['shared/src/constants/'],
    fixture: 'shared/tests/fixtures/vocabularies.json',
    tests: ['shared/tests/vocabularies.test.js', 'frontend/lib/labels.test.mjs'],
  },
  {
    mirrors: ['frontend/config/adminRoles.ts'],
    canonical: ['shared/src/auth/'],
    fixture: 'shared/tests/fixtures/admin-effective-permissions.json',
    tests: ['shared/tests/adminPermissions.test.js', 'frontend/config/adminRoles.test.mjs'],
  },
];

/** The mirror rule that covers a whole file set, or null. */
function mirrorFor(fileSet) {
  for (const m of DECLARED_MIRRORS) {
    const covered = fileSet.every(
      (f) =>
        m.mirrors.includes(f) ||
        m.canonical.some((prefix) => f.startsWith(prefix))
    );
    if (covered && fileSet.some((f) => m.mirrors.includes(f))) return m;
  }
  return null;
}

const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split('=').slice(1).join('=') : fallback;
};
const MIN_BLOCK = Number(argValue('min-block', '8'));
const ROOT_OVERRIDE = argValue('root', '');
const ROOT = ROOT_OVERRIDE
  ? path.resolve(ROOT_OVERRIDE)
  : path.resolve(path.dirname(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1'), '..');
const INCLUDE_TESTS = args.includes('--include-tests');
const JSON_OUT = argValue('json', '');
const REPORT_OUT = argValue('out', '');

/** @param {string} dir @param {string[]} acc */
function walk(dir, acc) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(full, acc);
    } else if (entry.isFile()) {
      if (!SOURCE_EXT.has(path.extname(entry.name))) continue;
      acc.push(full);
    }
  }
  return acc;
}

/**
 * Strip comments and collapse whitespace so copies that differ only in
 * formatting still collide.
 */
function normalizeLine(raw, ext) {
  let line = raw;
  if (ext === '.dart') {
    line = line.replace(/\/\/.*$/, '');
  } else {
    line = line.replace(/\/\/.*$/, '');
    line = line.replace(/\/\*.*?\*\//g, '');
  }
  return line.replace(/\s+/g, ' ').trim();
}

function normalizeFile(content, ext) {
  return content
    .split(/\r?\n/)
    .map((l) => normalizeLine(l, ext))
    .filter((l) => l.length > 0);
}

function fileHash(lines) {
  return lines.join('\n');
}

function rel(p) {
  return path.relative(ROOT, p).replace(/\\/g, '/');
}

function isTestPath(p) {
  return SKIP_PATHS.some((re) => re.test(p.replace(/\\/g, '/')));
}

const files = walk(ROOT, []).filter((f) => INCLUDE_TESTS || !isTestPath(rel(f)));

const docs = new Map(); // relPath -> { abs, ext, lines, normalized, raw }
for (const abs of files) {
  const ext = path.extname(abs);
  let raw = '';
  try {
    raw = fs.readFileSync(abs, 'utf8');
  } catch {
    continue;
  }
  const normalized = normalizeFile(raw, ext);
  docs.set(rel(abs), { abs, ext, lines: raw.split(/\r?\n/), normalized });
}

// ---------------------------------------------------------------- 1. files
const byFileHash = new Map();
for (const [relPath, doc] of docs) {
  if (doc.normalized.length < 5) continue;
  const h = fileHash(doc.normalized);
  if (!byFileHash.has(h)) byFileHash.set(h, []);
  byFileHash.get(h).push(relPath);
}
const duplicateFiles = [...byFileHash.entries()]
  .filter(([, v]) => v.length > 1)
  .map(([hash, v]) => ({ files: v, lines: docs.get(v[0]).normalized.length, hash: hash.slice(0, 16) }));

// --------------------------------------------------------------- 2. blocks
// Sliding-window hashing over normalized lines.
const windowMap = new Map(); // hash -> [{ file, start }]
for (const [relPath, doc] of docs) {
  const n = doc.normalized.length;
  if (n < MIN_BLOCK) continue;
  for (let i = 0; i + MIN_BLOCK <= n; i++) {
    const slice = doc.normalized.slice(i, i + MIN_BLOCK);
    const h = slice.join('\n');
    if (!windowMap.has(h)) windowMap.set(h, []);
    windowMap.get(h).push({ file: relPath, start: i });
  }
}

/**
 * Collapse overlapping windows into maximal runs. Two windows of the SAME
 * file that overlap on line indices necessarily cover the same source text,
 * so index overlap is a sound merge criterion.
 */
function mergeRuns(hits) {
  const byFile = new Map();
  for (const hit of hits) {
    if (!byFile.has(hit.file)) byFile.set(hit.file, []);
    byFile.get(hit.file).push(hit);
  }
  const runs = [];
  for (const [file, list] of byFile) {
    list.sort((a, b) => a.start - b.start);
    let cur = null;
    for (const item of list) {
      if (cur && item.start <= cur.end) {
        cur.end = Math.max(cur.end, item.start + MIN_BLOCK);
        cur.count += item.count || 1;
      } else {
        cur = { file, start: item.start, end: item.start + MIN_BLOCK, count: item.count || 1 };
        runs.push(cur);
      }
    }
  }
  return runs;
}

// A region is a maximal run of identical lines present in 2+ files. Group the
// windows by the exact text they share so that one physical copy is counted
// once, not once per sliding window.
const regionMap = new Map(); // text -> [{ file, start, count }]
for (const [text, hits] of windowMap) {
  const fileSet = new Set(hits.map((h) => h.file));
  if (fileSet.size < 2) continue;
  const counts = new Map();
  for (const hit of hits) counts.set(hit.file, (counts.get(hit.file) || 0) + 1);
  if (!regionMap.has(text)) regionMap.set(text, []);
  for (const [file, count] of counts) {
    const first = hits.find((h) => h.file === file);
    regionMap.get(text).push({ file, start: first.start, count });
  }
}

// Merge regions that overlap in the same file (a long shared region appears
// once per sliding offset) and union their copy sets.
const regionRuns = [];
for (const [text, hits] of regionMap) {
  for (const run of mergeRuns(hits)) {
    regionRuns.push({ text, ...run });
  }
}

// A physical region can be reached from several texts; coalesce runs that
// share the same file and overlapping line ranges.
const coalesced = [];
for (const run of regionRuns) {
  const hit = coalesced.find(
    (c) =>
      c.file === run.file &&
      run.start < c.end &&
      c.start < run.end &&
      c.text === run.text
  );
  if (hit) {
    hit.start = Math.min(hit.start, run.start);
    hit.end = Math.max(hit.end, run.end);
    hit.count = Math.max(hit.count, run.count);
  } else {
    coalesced.push({ ...run });
  }
}

// Group by the set of files that share the region so the report is one line
// per copy group instead of one line per window.
const groups = new Map(); // copySetKey -> { files:Set, regions:[] }
for (const run of coalesced) {
  const siblings = regionRuns
    .filter((r) => r.text === run.text)
    .map((r) => r.file);
  const key = [...new Set(siblings)].sort().join('|');
  if (!groups.has(key)) groups.set(key, { files: [...new Set(siblings)].sort(), regions: [] });
  groups.get(key).regions.push(run);
}

const duplicateBlocks = [];
for (const [key, group] of groups) {
  for (const run of group.regions) {
    duplicateBlocks.push({
      file: run.file,
      startLine: run.start + 1,
      lines: run.end - run.start,
      copies: group.files.map((f) => ({ file: f })),
      copySet: key,
      preview: docs.get(run.file).normalized.slice(run.start, Math.min(run.start + 3, run.end)),
    });
  }
}

// ------------------------------------------------------- 3. duplicate data
// Collect "data-like" string literal sets per file: array/object literals of
// >=3 short string literals (status enums, role lists, label maps).
const DATA_RE = /(['"])([A-Za-z0-9_.:\- ]{2,40})\1/g;
function extractDataSets(text) {
  const sets = new Map();
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const literals = [];
    let m;
    DATA_RE.lastIndex = 0;
    while ((m = DATA_RE.exec(line)) !== null) literals.push(m[2]);
    if (literals.length >= 3) {
      // Only treat as a data set when the line looks like a collection.
      if (!/[\[\{(]/.test(line)) continue;
      const key = [...new Set(literals)].sort().join('|');
      if (!sets.has(key)) sets.set(key, { literals: [...new Set(literals)], lines: [] });
      sets.get(key).lines.push(i + 1);
    }
  }
  return sets;
}

const dataMap = new Map(); // key -> [{ file, lines }]
for (const [relPath, doc] of docs) {
  const sets = extractDataSets(doc.lines.join('\n'));
  for (const [key, info] of sets) {
    if (!dataMap.has(key)) dataMap.set(key, []);
    dataMap.get(key).push({ file: relPath, lines: info.lines });
  }
}
const duplicateDataRaw = [];
for (const [key, entries] of dataMap) {
  const fileSet = new Set(entries.map((e) => e.file));
  if (fileSet.size < 2) continue;
  duplicateDataRaw.push({
    literals: key.split('|'),
    occurrences: entries.map((e) => ({ file: e.file, lines: e.lines })),
  });
}

// Split the declared mirrors out so the headline count is the open backlog.
const duplicateData = [];
const declaredMirrors = new Map(); // fixture -> { rule, hits: [] }
for (const d of duplicateDataRaw) {
  const rule = mirrorFor(d.occurrences.map((o) => o.file));
  if (!rule) {
    duplicateData.push(d);
    continue;
  }
  if (!declaredMirrors.has(rule.fixture)) declaredMirrors.set(rule.fixture, { rule, hits: [] });
  declaredMirrors.get(rule.fixture).hits.push(d);
}

// ------------------------------------------------------------------ report
const report = {
  generatedAt: new Date().toISOString(),
  minBlock: MIN_BLOCK,
  scannedFiles: docs.size,
  duplicateFiles,
  duplicateBlocks: duplicateBlocks.sort((a, b) => b.lines - a.lines),
  duplicateData,
  declaredMirrors: [...declaredMirrors.values()].map((m) => ({
    fixture: m.rule.fixture,
    tests: m.rule.tests,
    sets: m.hits.length,
  })),
};

function fmtBlock(b) {
  const copies = b.copies
    .map((c) => `${c.file}${c.count > 1 ? ` x${c.count}` : ''}`)
    .join(', ');
  return `  ${b.file}:${b.startLine} (${b.lines} lines) <== ${copies}`;
}

const lines = [];
lines.push('# ponytail duplicate audit');
lines.push('');
lines.push(`- generated: ${report.generatedAt}`);
lines.push(`- scanned source files: ${report.scannedFiles}`);
lines.push(`- min block size: ${MIN_BLOCK} normalized lines`);
lines.push('');
lines.push(`## 1. Duplicate files (${duplicateFiles.length})`);
for (const d of duplicateFiles) {
  lines.push(`  ${d.files.join(' === ')}  [${d.lines} lines]`);
}
lines.push('');
lines.push(`## 2. Duplicate blocks (${duplicateBlocks.length})`);
for (const b of report.duplicateBlocks) {
  lines.push(fmtBlock(b));
  for (const p of b.preview) lines.push(`      | ${p.slice(0, 140)}`);
}
lines.push('');
lines.push(`## 3. Duplicate data sets (${duplicateData.length})`);
for (const d of duplicateData) {
  lines.push(`  [${d.literals.join(', ')}]`);
  for (const o of d.occurrences) lines.push(`      ${o.file}:${o.lines.join(',')}`);
}
lines.push('');
lines.push(`## 4. Declared mirrors (not findings — ${[...declaredMirrors.values()].reduce((n, m) => n + m.hits.length, 0)} sets)`);
for (const { rule, hits } of declaredMirrors.values()) {
  lines.push(`  ${rule.mirrors.join(', ')} mirrors ${rule.canonical.join(', ')}`);
  lines.push(`      fixture: ${rule.fixture}`);
  lines.push(`      checked by: ${rule.tests.join(' + ')}`);
  lines.push(`      ${hits.length} shared data set(s)`);
}

const text = lines.join('\n');
if (REPORT_OUT) {
  fs.writeFileSync(path.resolve(ROOT, REPORT_OUT), text, 'utf8');
  console.log(`report written: ${REPORT_OUT}`);
} else {
  console.log(text);
}
if (JSON_OUT) {
  fs.writeFileSync(path.resolve(ROOT, JSON_OUT), JSON.stringify(report, null, 2), 'utf8');
  console.log(`json written: ${JSON_OUT}`);
}
