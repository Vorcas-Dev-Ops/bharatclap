#!/usr/bin/env node
/**
 * Loopback / per-service-URL gate for browser-shipped code.
 *
 * Production rule: the browser only ever talks to the API gateway through the
 * same-origin path, so no built asset may carry a developer machine's address.
 * A stray "http://localhost:5000/api" default is worse than a typo -- in a
 * production bundle it is a request to the visitor's own machine, and it fails
 * only for users, never for the developer.
 *
 * Two gates:
 *   node scripts/check-client-urls.mjs          # sources the browser loads
 *   node scripts/check-client-urls.mjs --dist    # .next build output (post-build)
 *
 * Escapes:
 *   // loopback-ok   -- inline on the offending line, for a deliberate case.
 *
 * Comments are masked before matching (quotes are tracked, positions preserved),
 * so prose about localhost does not trip the gate -- only URL literals do.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const FRONTEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// scheme://host[:port] pointing at this machine. Bare "127.0.0.1" inside an IP
// comparison or a device label is not a URL and is not matched.
const LOOPBACK_URL = /https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[?::1\]?)(?::\d+)?/gi;
// In built output only a loopback URL that names a port or a path is a request
// target. Bare "http://localhost" is how bundled dependencies spell constants that
// are never fetched (axios ships `origin: "http://localhost"` for non-browser envs,
// Next ships an internal dev-proxy chunk with `http://localhost:${port}`). Those are
// counted and reported, not failed on -- and the source gate still catches every
// bare literal, because there is no dependency code in our sources.
const LOOPBACK_URL_TARGET =
  /https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[?::1\]?)(?::\d+|\/)/gi;
// Per-service URLs must not come back: they bypass the gateway and pin a host.
const SERVICE_URL_ENV = /process\.env\.NEXT_PUBLIC_[A-Z]+_SERVICE_URL/g;

const SOURCE_TARGETS = ['app', 'components', 'context', 'hooks', 'lib', 'services', 'utils', 'config'];
const SOURCE_EXTS = new Set(['.ts', '.tsx', '.js', '.mjs']);
// next.config.ts is executed at build time on the server, never in the browser --
// it legitimately needs an absolute proxy target and is checked by --dist instead.
const SOURCE_SKIP = new Set(['next.config.ts', 'eslint.config.mjs', 'postcss.config.mjs']);

const DIST_TARGETS = [
  path.join('.next', 'static'), // what the browser downloads
  path.join('.next', 'server'), // what the server renders with
];
const DIST_EXT_HINTS = ['.js', '.json', '.html', '.css'];

function* walk(dir, exts) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === 'cache') continue;
      yield* walk(full, exts);
    } else if (exts ? exts.has(path.extname(e.name)) : DIST_EXT_HINTS.some((h) => e.name.endsWith(h))) {
      // Source maps carry the original text (comments included) and are never
      // executed by a browser, so they cannot leak a request target.
      if (!e.name.endsWith('.map')) yield full;
    }
  }
}

/**
 * Mask comments to spaces, keeping every character position (so line numbers and
 * the "loopback-ok" marker lookup stay exact). Quote state is tracked so the "//"
 * inside "http://localhost" is never mistaken for a comment.
 */
function maskComments(raw) {
  let out = '';
  let state = 'code'; // code | line | block | squote | dquote | template
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    const n = raw[i + 1];
    if (state === 'code') {
      if (c === '/' && n === '/') { state = 'line'; out += '  '; i++; continue; }
      if (c === '/' && n === '*') { state = 'block'; out += '  '; i++; continue; }
      if (c === "'") state = 'squote';
      else if (c === '"') state = 'dquote';
      else if (c === '`') state = 'template';
      out += c;
      continue;
    }
    if (state === 'line') {
      if (c === '\n') { state = 'code'; out += c; continue; }
      out += c === '\r' ? c : ' ';
      continue;
    }
    if (state === 'block') {
      if (c === '*' && n === '/') { state = 'code'; out += '  '; i++; continue; }
      out += c === '\n' ? c : ' ';
      continue;
    }
    // inside a string literal: comments do not exist, only the terminator does
    if ((state === 'squote' && c === "'") || (state === 'dquote' && c === '"') || (state === 'template' && c === '`')) {
      if (raw[i - 1] !== '\\') state = 'code';
    }
    out += c;
  }
  return out;
}

function scan(file, patterns) {
  const raw = fs.readFileSync(file, 'utf8');
  if (file.includes(`${path.sep}node_modules${path.sep}`)) return [];
  const text = maskComments(raw);
  const lines = raw.split(/\r?\n/);
  const hits = [];
  for (const { re, why } of patterns) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) {
      const lineIndex = raw.slice(0, m.index).split(/\r?\n/).length - 1;
      const line = lines[lineIndex] || '';
      if (line.includes('loopback-ok')) continue;
      hits.push({ file, line: lineIndex + 1, why, match: m[0].slice(0, 80) });
    }
  }
  return hits;
}

const args = process.argv.slice(2);
const distMode = args.includes('--dist');
const findings = [];

if (!distMode) {
  const patterns = [
    { re: LOOPBACK_URL, why: 'loopback URL in browser-shipped code' },
    { re: SERVICE_URL_ENV, why: 'per-service NEXT_PUBLIC_*_SERVICE_URL (route on the gateway instead)' },
  ];
  for (const target of SOURCE_TARGETS) {
    for (const f of walk(path.join(FRONTEND, target), SOURCE_EXTS)) {
      if (SOURCE_SKIP.has(path.basename(f))) continue;
      findings.push(...scan(f, patterns));
    }
  }
  const rootMiddleware = path.join(FRONTEND, 'middleware.ts');
  if (fs.existsSync(rootMiddleware)) findings.push(...scan(rootMiddleware, patterns));
} else {
  if (!fs.existsSync(path.join(FRONTEND, '.next'))) {
    console.error('[check-client-urls] no .next directory -- run `npm run build` first.');
    process.exit(1);
  }
  const patterns = [{ re: LOOPBACK_URL_TARGET, why: 'loopback request target baked into the build output' }];
  for (const rel of DIST_TARGETS) {
    for (const f of walk(path.join(FRONTEND, rel), null)) {
      findings.push(...scan(f, patterns));
    }
  }
  // Transparency: show what was treated as a bundled dependency constant.
  let bare = 0;
  for (const rel of DIST_TARGETS) {
    for (const f of walk(path.join(FRONTEND, rel), null)) {
      const text = maskComments(fs.readFileSync(f, 'utf8'));
      LOOPBACK_URL.lastIndex = 0;
      let m;
      while ((m = LOOPBACK_URL.exec(text))) {
        const after = text.slice(m.index + m[0].length);
        if (!/^[:/]/.test(after)) bare++;
      }
    }
  }
  if (bare) {
    console.log(
      `[check-client-urls] note: ${bare} bare "http://localhost" constant(s) in the output were ignored` +
        ' (bundled axios / Next internals; a loopback *request target* with a port or path still fails).'
    );
  }
}

const label = distMode ? 'build output' : 'client sources';
if (findings.length === 0) {
  console.log(`[check-client-urls] OK - no loopback URLs or per-service URL reads in ${label}.`);
  process.exit(0);
}

console.error(`[check-client-urls] ${findings.length} violation(s) in ${label}:`);
for (const f of findings.slice(0, 60)) {
  console.error(`  ${path.relative(FRONTEND, f.file)}:${f.line}  ${f.why}  ->  ${f.match}`);
}
if (findings.length > 60) console.error(`  ...and ${findings.length - 60} more`);
console.error('  Fix: import API_BASE / API_ROOT from utils/apiBase.ts (browser) or use');
console.error('  API_GATEWAY_INTERNAL_URL (server). A deliberate case needs // loopback-ok.');
process.exit(1);
