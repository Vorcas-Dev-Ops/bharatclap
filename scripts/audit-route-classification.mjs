// ponytail: classify EVERY route registration in the monorepo by its EFFECTIVE
// authentication / authorization chain.
//
// Why a second audit tool? scripts/audit-route-guards.mjs only looks at the
// middleware written on the registration line plus router-level `router.use`
// inside the same file. That misses two very common shapes and therefore
// reports false "unguarded" entries:
//
//   1. App-wide middleware declared in src/app.ts BEFORE the mount, e.g.
//        app.use(authMiddleware);                   // admin-service
//        app.use('/api/v1/admin/customers', customerRoutes);
//      Every route in customerRoutes is authenticated even though no
//      registration line mentions it.
//
//   2. Guard attached at the MOUNT SITE, e.g.
//        app.use('/api/internal', internalRoutes);   // + router.use(internalAuth)
//
// It also ignores Express ORDERING: `router.use(protect)` declared at line 40
// does NOT protect a route registered at line 12.
//
// This tool resolves the whole chain and assigns each route one of:
//   public             – no authentication of any kind
//   user-authenticated – a real user token is required (protect/providerOnly)
//   admin-role         – an authenticated admin, but NO matrix permission check
//   admin-permissioned – protected by checkPermission / requirePermission
//   internal-only      – service-to-service, x-internal-service-key required
//
// Usage:
//   node scripts/audit-route-classification.mjs            # human report
//   node scripts/audit-route-classification.mjs --json     # machine report
//   node scripts/audit-route-classification.mjs provider-service
import { readdirSync, readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

const argv = process.argv.slice(2);
const asJson = argv.includes('--json');
const filter = argv.find((a) => !a.startsWith('--')) || '';

// ---------------------------------------------------------------------------
// guard vocabulary — the real identifiers imported from each service's
// middleware modules (verified with scripts/_dump-middleware-vocab.mjs)
// ---------------------------------------------------------------------------

const INTERNAL_GUARDS = ['internalAuth'];
const PERMISSION_GUARDS = ['checkPermission', 'checkAnyPermission', 'requirePermission'];
const ADMIN_ROLE_GUARDS = ['admin', 'authMiddleware'];
const USER_GUARDS = ['protect', 'providerOnly', 'customerOnly', 'requireRole', 'requireAuth', 'verifyToken'];
const OPTIONAL_GUARDS = ['optionalProtect', 'optionalProtectStrict'];

const ALL_GUARDS = [
  ...INTERNAL_GUARDS,
  ...PERMISSION_GUARDS,
  ...ADMIN_ROLE_GUARDS,
  ...USER_GUARDS,
  ...OPTIONAL_GUARDS,
];

// Guards that accept EITHER an internal service key OR an admin JWT. They are
// resolved from their own definition (see `analyzeComposite`), because the
// plain guard vocabulary cannot express "either of two protections".
const COMPOSITE_GUARDS = ['internalOrAdmin', 'adminOrInternal'];

// A guard that enforces IDENTITY (a token, a key). A composite that calls
// one of these inside a branch offers an alternative route past it.
const PROTECTION_GUARDS = new Set([
  ...INTERNAL_GUARDS,
  ...ADMIN_ROLE_GUARDS,
  ...USER_GUARDS,
]);

// Markers that identify a branch as the "internal service key" branch even
// when the branch inlines the comparison instead of calling `internalAuth`.
const INTERNAL_MARKERS = ['x-internal-service-key', 'getInternalServiceKey', 'internalAuth'];

// Protection strength, weakest first. A chain of guards is an AND (the
// STRONGEST guard decides), while alternatives are an OR (the WEAKEST branch
// decides), so the two combine with different operators.
const STRENGTH = {
  public: 0,
  'optional-auth': 1,
  'user-authenticated': 2,
  'admin-role': 3,
  'admin-permissioned': 4,
  'internal-only': 5,
};

/**
 * Blank out string literals and comments.
 *
 * A guard name is an IDENTIFIER. Scanning raw source for `\badmin\b` also
 * matches the string `'admin-service'` in
 * `createLivenessHandler('admin-service')` and the `/admin` in a comment, so a
 * health probe was reported as admin-protected and a real exposure could hide
 * behind a path that merely contains the word "admin".
 */
function stripStringsAndComments(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 2;
      out += ' ';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < text.length) {
        if (text[i] === '\\') { i += 2; continue; }
        if (text[i] === quote) { i += 1; break; }
        i += 1;
      }
      out += ' ';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function guardsIn(expr) {
  const text = stripStringsAndComments(expr);
  const found = [];
  for (const g of ALL_GUARDS) {
    const re = new RegExp(String.raw`\b${g}\b`);
    if (re.test(text)) found.push(g);
  }
  return found;
}

function permIn(expr) {
  const any = expr.match(/checkAnyPermission\(\s*([^)]*)\)/);
  if (any) {
    const pairs = [...any[1].matchAll(/['"]([a-z_]+)['"]\s*,\s*['"]([a-z_]+)['"]/g)]
      .map((m) => `${m[1]}:${m[2]}`);
    if (pairs.length) return pairs.join('|');
  }
  const m = expr.match(/check(?:Any)?Permission\(\s*['"]([a-z_]+)['"]\s*,\s*['"]([a-z_]+)['"]/);
  if (m) return `${m[1]}:${m[2]}`;
  // `requirePermission(AdminPermission.DASHBOARD_VIEW)` is the admin-service
  // (BFF) vocabulary; the enum member is not quoted, so the quoted-only
  // pattern would silently lose the permission name.
  const r = expr.match(/requirePermission\(\s*(?:AdminPermission\.)?['"]?([A-Z][A-Z0-9_]*)['"]?\s*\)/);
  if (r) return `admin-service:${r[1]}`;
  return '';
}

function classify(chain) {
  if (chain.some((g) => INTERNAL_GUARDS.includes(g))) return 'internal-only';
  if (chain.some((g) => PERMISSION_GUARDS.includes(g))) return 'admin-permissioned';
  if (chain.some((g) => ADMIN_ROLE_GUARDS.includes(g))) return 'admin-role';
  if (chain.some((g) => USER_GUARDS.includes(g))) return 'user-authenticated';
  if (chain.some((g) => OPTIONAL_GUARDS.includes(g))) return 'optional-auth';
  return 'public';
}

/** The weaker of two classifications (the branch an attacker would take). */
function weakest(a, b) {
  return (STRENGTH[a] ?? 0) <= (STRENGTH[b] ?? 0) ? a : b;
}

/** The stronger of two classifications (an AND of two protections). */
function strongest(a, b) {
  return (STRENGTH[a] ?? 0) >= (STRENGTH[b] ?? 0) ? a : b;
}

function hasInternalMarker(text) {
  return INTERNAL_MARKERS.some((m) => text.includes(m));
}

/**
 * Split a composite guard body into its two branches.
 *
 * A composite looks like this:
 *
 *   if (req.headers['x-internal-service-key']) { return internalAuth(req, res, next); }
 *   protect(req, res, () => admin(req, res, next));
 *
 * The `if` branch and the fall-through are ALTERNATIVES, so the guard is only
 * as strong as its weaker branch. A composite that only refines a permission
 * inside a branch (`adminListGuard`) is not an alternative protection at all,
 * so it does not lower the classification.
 *
 * The `if` blocks are found with a brace-balanced scan, not a regex: a guard
 * body nests an `if` inside the `if` (the key comparison), and a non-greedy
 * regex would cut the outer block short at the inner closing brace.
 */
function extractIfBlocks(body) {
  const found = [];
  const re = /\bif\s*\(/g;
  let m;
  while ((m = re.exec(body)) !== null) {
    const open = body.indexOf('(', m.index);
    let depth = 0;
    let condEnd = -1;
    for (let i = open; i < body.length; i += 1) {
      if (body[i] === '(') depth += 1;
      else if (body[i] === ')') {
        depth -= 1;
        if (depth === 0) { condEnd = i; break; }
      }
    }
    if (condEnd < 0) continue;
    let j = condEnd + 1;
    while (j < body.length && /\s/.test(body[j])) j += 1;
    if (body[j] !== '{') continue;
    let d = 0;
    let end = -1;
    for (let k = j; k < body.length; k += 1) {
      if (body[k] === '{') d += 1;
      else if (body[k] === '}') {
        d -= 1;
        if (d === 0) { end = k; break; }
      }
    }
    if (end < 0) continue;
    found.push({ start: m.index, end: end + 1, body: body.slice(j + 1, end) });
  }
  // Keep only the outermost blocks: a nested `if` is part of its parent.
  const top = found.filter((b) => !found.some((o) => o !== b && o.start < b.start && o.end > b.end));
  let outside = body;
  for (const b of top) outside = outside.replace(body.slice(b.start, b.end), ' ');
  return { blocks: top.map((b) => b.body), outside };
}

function analyzeComposite(body) {
  const { blocks, outside } = extractIfBlocks(body);

  const branchClasses = [];
  for (const branch of blocks) {
    const guards = guardsIn(branch);
    // The internal branch sometimes inlines the key comparison instead of
    // calling `internalAuth`, so the marker is checked as well.
    if (hasInternalMarker(branch) && !guards.includes('internalAuth')) guards.push('internalAuth');
    branchClasses.push(classify(guards));
  }

  const outGuards = guardsIn(outside);
  branchClasses.push(classify(outGuards));

  // An alternative only exists when BOTH sides protect identity. When one
  // side is unprotected the composite is a conditional refinement, not an
  // alternative, and the route keeps the classification of its other guards.
  const protective = branchClasses.filter((c) => c !== 'public');
  const isAlternative = protective.length >= 2 && protective.length === branchClasses.length;

  return {
    isAlternative,
    class: isAlternative ? branchClasses.reduce(weakest) : '',
    branches: branchClasses,
  };
}

// ---------------------------------------------------------------------------
// source parsing
// ---------------------------------------------------------------------------

/** Split a call-argument string on top-level commas. */
function splitArgs(src) {
  const out = [];
  let depth = 0;
  let cur = '';
  let quote = null;
  for (const ch of src) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    if (ch === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim() !== '') out.push(cur.trim());
  return out;
}

/** Balanced argument text of the call whose '(' is at openIdx. */
function argsFrom(src, openIdx) {
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return src.slice(openIdx + 1, i);
    }
  }
  return '';
}

function lineOf(src, idx) {
  let n = 1;
  for (let i = 0; i < idx; i += 1) if (src[i] === '\n') n += 1;
  return n;
}

const parsedCache = new Map();

/**
 * Local middleware definitions in a file: `const NAME = (...) => { body }`.
 *
 * These are the COMPOSITE guards — a guard that accepts either an internal
 * service key or an admin JWT. The guard vocabulary cannot describe them, so
 * the classifier reads the body and decides what the route really requires.
 */
function localGuardDefs(src) {
  const defs = new Map();
  const re = /const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\([^)]*\)\s*(?::[^{=]*?)?=>\s*\{/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const bodyStart = m.index + m[0].length;
    let depth = 0;
    let end = -1;
    for (let i = bodyStart - 1; i < src.length; i += 1) {
      if (src[i] === '{') depth += 1;
      else if (src[i] === '}') {
        depth -= 1;
        if (depth === 0) { end = i; break; }
      }
    }
    if (end < 0) continue;
    defs.set(m[1], src.slice(bodyStart, end));
  }
  return defs;
}

function parseFile(file) {
  if (parsedCache.has(file)) return parsedCache.get(file);
  const src = readFileSync(file, 'utf8');

  // local identifier -> resolved module path
  const imports = new Map();
  const importRe = /import\s+(?:type\s+)?(?:([A-Za-z_$][\w$]*)\s*,\s*)?(?:\{([^}]*)\}|\*\s+as\s+([A-Za-z_$][\w$]*)|([A-Za-z_$][\w$]*))\s+from\s+['"]([^'"]+)['"]/g;
  let im;
  while ((im = importRe.exec(src)) !== null) {
    const spec = im[5];
    if (!spec.startsWith('.')) continue;
    const target = resolve(dirname(file), spec);
    const resolved = [`${target}.ts`, join(target, 'index.ts')].find((c) => existsSync(c));
    if (!resolved) continue;
    const defaultName = im[1] || im[4];
    if (defaultName) imports.set(defaultName, resolved);
    if (im[3]) imports.set(im[3], resolved);
    if (im[2]) {
      for (const raw of im[2].split(',')) {
        const name = raw.split(' as').pop().trim();
        if (name) imports.set(name, resolved);
      }
    }
  }

  // the router instance variable in this file
  const rv = src.match(/const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:express\.)?Router\s*\(/);
  const routerVar = rv ? rv[1] : 'app';

  const uses = [];
  const regs = [];
  const nestedMounts = [];

  const useRe = new RegExp(String.raw`\b${routerVar}\.use\s*\(`, 'g');
  let m;
  while ((m = useRe.exec(src)) !== null) {
    const open = src.indexOf('(', m.index);
    const args = splitArgs(argsFrom(src, open));
    if (args.length === 0) continue;
    const isPath = /^['"`]/.test(args[0]);
    const rec = {
      line: lineOf(src, m.index),
      path: isPath ? args[0].slice(1, -1) : null,
      args,
      isPath,
    };
    uses.push(rec);
    if (isPath && args.length >= 2 && /^[A-Za-z_$][\w$]*$/.test(args[1])) {
      nestedMounts.push({ line: rec.line, path: rec.path, targetVar: args[1], guards: args.slice(2) });
    }
  }

  const regRe = new RegExp(String.raw`\b${routerVar}\.(get|post|put|patch|delete)\s*\(`, 'g');
  while ((m = regRe.exec(src)) !== null) {
    const open = src.indexOf('(', m.index);
    const args = splitArgs(argsFrom(src, open));
    if (args.length === 0) continue;
    // Express accepts an ARRAY of paths (`app.get(['/health', '/health/live'])`).
    // Every path is a real registration and must be classified.
    const rawPath = (args[0] || '').trim();
    const paths = rawPath.startsWith('[')
      ? [...rawPath.matchAll(/['"`]([^'"`]+)['"`]/g)].map((pm) => pm[1])
      : [rawPath.replace(/^['"`]|['"`]$/g, '')];
    if (paths.length === 0) continue;
    regs.push({
      line: lineOf(src, m.index),
      method: m[1].toUpperCase(),
      path: paths[0],
      paths,
      args: args.slice(1),
    });
  }

  const parsed = { file, src, imports, routerVar, uses, regs, nestedMounts, localDefs: localGuardDefs(src) };
  parsedCache.set(file, parsed);
  return parsed;
}

/**
 * Find the body of a guard that is not part of the vocabulary.
 *
 * The guard is looked up in the file itself first, then in the module it was
 * imported from (`internalOrAdmin` lives in the notification-service
 * middleware module, `adminOrInternal` in the booking-service route file).
 */
function resolveGuardBody(name, file, seen = new Set()) {
  if (seen.has(file)) return null;
  seen.add(file);
  const p = parseFile(file);
  if (p.localDefs.has(name)) return p.localDefs.get(name);
  const target = p.imports.get(name);
  if (target) return resolveGuardBody(name, target, seen);
  return null;
}

// ---------------------------------------------------------------------------
// resolution
// ---------------------------------------------------------------------------

const rows = [];
const mountedFiles = new Set();

function joinPath(base, sub) {
  if (!sub || sub === '/') return base || '/';
  const b = base === '' ? '' : base.replace(/\/+$/, '');
  const s = sub.startsWith('/') ? sub : `/${sub}`;
  return `${b}${s}` || '/';
}

/**
 * Emit one row per registration in a parsed file.
 *
 * The guards that apply are the ones declared BEFORE the registration, which
 * is why the router-level `use` calls are filtered by line: `router.use(protect)`
 * at line 40 does not protect a route registered at line 12.
 */
function emitRegs(p, file, basePath, inherited, inheritedPerms, trail) {
  const routerWide = p.uses.filter((u) => !u.isPath);

  for (const reg of p.regs) {
    const guards = [...inherited];
    const perms = [...inheritedPerms];

    for (const u of routerWide) {
      if (u.line < reg.line) {
        for (const g of guardsIn(u.args.join(','))) if (!guards.includes(g)) guards.push(g);
        const pm = permIn(u.args.join(','));
        if (pm) perms.push(pm);
      }
    }
    const inline = reg.args.join(',');
    for (const g of guardsIn(inline)) if (!guards.includes(g)) guards.push(g);
    const pm = permIn(inline);
    if (pm) perms.push(pm);

    // A COMPOSITE guard on the registration line (one that accepts EITHER an
    // internal service key OR an admin JWT) is resolved from its own
    // definition. Its branches are ALTERNATIVES, so the route is protected no
    // more strongly than its weaker branch.
    const composites = [];
    const unresolved = [];
    for (const id of inline.match(/[A-Za-z_$][\w$]*/g) || []) {
      if (ALL_GUARDS.includes(id)) continue;
      // Only a guard-shaped identifier can be a composite guard. A controller
      // or a validator is never one, and resolving it would invent a branch
      // that does not exist.
      if (!/Guard$/.test(id) && !COMPOSITE_GUARDS.includes(id)) continue;
      const body = resolveGuardBody(id, file);
      if (!body) {
        unresolved.push(id);
        continue;
      }
      const analysis = analyzeComposite(body);
      const innerPerm = permIn(body);
      if (innerPerm && !perms.includes(innerPerm)) perms.push(innerPerm);
      if (analysis.isAlternative) {
        composites.push({ name: id, class: analysis.class, branches: analysis.branches });
      }
    }

    // The guards written on the line form an AND (the strongest decides);
    // the composite branches are alternatives (the weakest decides).
    let classification = classify(guards);
    for (const c of composites) classification = strongest(classification, c.class);

    const relFile = relative(ROOT, file);
    for (const subPath of reg.paths || [reg.path]) {
      rows.push({
        // The service is the FIRST path segment of the repo-relative file
        // path ("provider-service", "api-gateway", ...). Using the absolute
        // path's first segment would attribute every route to the drive
        // letter ("E:").
        service: relFile.split(/[\\/]/)[0],
        file: relFile,
        line: reg.line,
        method: reg.method,
        path: joinPath(basePath, subPath),
        classification,
        guards,
        perm: perms.join(','),
        composite: composites.map((c) => `${c.name}[${c.branches.join('|')}]`).join(','),
        unresolvedGuard: unresolved.join(','),
        trail: [...trail, `${relFile}:${reg.line}`].join(' -> '),
      });
    }
  }
}

function walkRouter(file, basePath, inherited, inheritedPerms, trail, stack) {
  if (stack.includes(file)) return; // recursion guard
  const p = parseFile(file);
  mountedFiles.add(file);

  emitRegs(p, file, basePath, inherited, inheritedPerms, trail);

  for (const nm of p.nestedMounts) {
    const target = p.imports.get(nm.targetVar);
    if (!target) continue;
    const guards = [...inherited];
    const perms = [...inheritedPerms];
    const gtext = nm.guards.join(',');
    for (const g of guardsIn(gtext)) if (!guards.includes(g)) guards.push(g);
    const pm = permIn(gtext);
    if (pm) perms.push(pm);
    walkRouter(
      target,
      joinPath(basePath, nm.path),
      guards,
      perms,
      [...trail, `${relative(ROOT, file)}:${nm.line}`],
      [...stack, file]
    );
  }
}

const SERVICE_DIRS = readdirSync(ROOT, { withFileTypes: true })
  .filter((d) => d.isDirectory() && (d.name.endsWith('-service') || d.name === 'api-gateway'))
  .map((d) => d.name);

function walkDir(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const f = join(dir, e.name);
    if (e.isDirectory()) walkDir(f, out);
    else if (e.name.endsWith('.ts') && !e.name.endsWith('.d.ts')) out.push(f);
  }
  return out;
}

for (const svc of SERVICE_DIRS) {
  if (filter && !svc.startsWith(filter)) continue;
  const srcDir = join(ROOT, svc, 'src');
  const entries = ['app.ts', 'server.ts', 'index.ts'].map((f) => join(srcDir, f)).filter((f) => existsSync(f));

  for (const entry of entries) {
    const p = parseFile(entry);
    const appWide = p.uses.filter((u) => !u.isPath);

    // Registrations made DIRECTLY on the app (liveness, readiness, metrics,
    // and any app-level route) are real endpoints too. They were previously
    // reported as "unmounted routers" because only mounted router files were
    // walked, which made the inventory incomplete.
    mountedFiles.add(entry);
    emitRegs(p, entry, '', [], [], [`${relative(ROOT, entry)}`]);

    for (const u of p.uses) {
      if (!u.isPath || u.args.length < 2) continue;
      const target = p.imports.get(u.args[1]);
      if (!target) continue;

      const guards = [];
      const perms = [];
      for (const w of appWide) {
        if (w.line < u.line) {
          for (const g of guardsIn(w.args.join(','))) if (!guards.includes(g)) guards.push(g);
          const pm = permIn(w.args.join(','));
          if (pm) perms.push(pm);
        }
      }
      const gtext = u.args.slice(2).join(',');
      for (const g of guardsIn(gtext)) if (!guards.includes(g)) guards.push(g);
      const pm = permIn(gtext);
      if (pm) perms.push(pm);

      walkRouter(target, u.path, guards, perms, [`${relative(ROOT, entry)}:${u.line}`], [entry]);
    }
  }
}

// router files that were never mounted anywhere
const unmounted = [];
for (const svc of SERVICE_DIRS) {
  if (filter && !svc.startsWith(filter)) continue;
  for (const f of walkDir(join(ROOT, svc, 'src'))) {
    if (mountedFiles.has(f)) continue;
    const p = parseFile(f);
    if (p.regs.length === 0) continue;
    unmounted.push({
      file: relative(ROOT, f),
      routes: p.regs.length,
      sample: p.regs.slice(0, 4).map((r) => `${r.method} ${r.path}`).join(', '),
    });
  }
}

// ---------------------------------------------------------------------------
// report
// ---------------------------------------------------------------------------

const byClass = {};
for (const r of rows) byClass[r.classification] = (byClass[r.classification] || 0) + 1;

const publicWrites = rows.filter((r) => r.classification === 'public' && r.method !== 'GET');
const publicReads = rows.filter((r) => r.classification === 'public' && r.method === 'GET');
const optionalWrites = rows.filter((r) => r.classification === 'optional-auth' && r.method !== 'GET');
const adminRoleWrites = rows.filter((r) => r.classification === 'admin-role' && r.method !== 'GET');
const adminRoleReads = rows.filter((r) => r.classification === 'admin-role' && r.method === 'GET');

const report = {
  generatedAt: new Date().toISOString(),
  totals: {
    registrations: rows.length,
    byClassification: byClass,
    publicWrites: publicWrites.length,
    publicReads: publicReads.length,
    optionalWrites: optionalWrites.length,
    adminRoleWrites: adminRoleWrites.length,
    adminRoleReads: adminRoleReads.length,
    unmountedRouters: unmounted.length,
  },
  publicWrites,
  publicReads,
  optionalWrites,
  adminRoleWrites,
  adminRoleReads,
  unmounted,
  all: rows,
};

const outDir = join(ROOT, 'docs', 'security-audit');
if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'route-classification.json'), JSON.stringify(report, null, 2));

if (asJson) {
  process.stdout.write(JSON.stringify(report, null, 2));
  process.exit(0);
}

console.log(`# route classification${filter ? ` — ${filter}` : ''}`);
console.log(`# ${rows.length} registrations\n`);
console.log('## counts by classification');
for (const [k, v] of Object.entries(byClass).sort((a, b) => b[1] - a[1])) {
  console.log(`   ${k.padEnd(22)} ${v}`);
}

const show = (title, list) => {
  console.log(`\n## ${title} — ${list.length}`);
  for (const r of list) console.log(`   ${r.method.padEnd(6)} ${r.path.padEnd(52)} ${r.file}:${r.line}`);
};

show('PUBLIC WRITES (no authentication at all)', publicWrites);
show('PUBLIC READS', publicReads);
show('OPTIONAL-AUTH WRITES', optionalWrites);
show('ADMIN-ROLE WRITES (authenticated admin, NO matrix permission)', adminRoleWrites);
show('ADMIN-ROLE READS', adminRoleReads);

console.log(`\n## UNMOUNTED ROUTERS (declared but never mounted) — ${unmounted.length}`);
for (const u of unmounted) console.log(`   ${u.file} (${u.routes}) ${u.sample}`);

console.log('\n## FULL MAP');
let current = '';
for (const r of rows.slice().sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)) {
  if (r.file !== current) {
    current = r.file;
    console.log(`\n== ${current}`);
  }
  const g = r.perm || r.guards.join(',') || 'NONE';
  console.log(`   ${r.method.padEnd(6)} ${r.path.padEnd(52)} ${r.classification.padEnd(20)} ${g}`);
}