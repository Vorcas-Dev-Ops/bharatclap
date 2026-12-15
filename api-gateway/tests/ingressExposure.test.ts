/**
 * What the gateway lets the outside world reach.
 *
 * Two properties, and both are the reason the internal surface stays internal:
 *
 *   1. A client cannot present itself as a trusted service. The gateway is the
 *      only public entry point, so `x-internal-service-key`, `x-authoritative`
 *      and `?authoritative` have to be removed from every inbound request
 *      BEFORE it is proxied. If any of them survived, a browser or a mobile app
 *      could reach every `internalAuth` route behind the gateway.
 *   2. Only the gateway and the frontend are published on the host's external
 *      interface. Every service port (5001-5008), the database and the pooler
 *      are bound to 127.0.0.1, so reaching them at all requires being on the
 *      host — the "internal service ports are not publicly reachable"
 *      deployment check.
 *
 * The strip middleware is imported and CALLED rather than read as text: the
 * point is what it does to a request, not what it is called. The ordering and
 * the compose bindings are configuration facts, so they are read from source.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';

import { stripInternalHeaders } from '../src/middleware/stripInternalHeaders';

const run = (req: any): boolean => {
  let nextCalled = false;
  stripInternalHeaders(req, {} as any, () => {
    nextCalled = true;
  });
  return nextCalled;
};

// ---------------------------------------------------------------------------
// 1. A client cannot forge a service identity
// ---------------------------------------------------------------------------

test('a client-supplied internal service key is removed', () => {
  const req: any = { headers: { 'x-internal-service-key': 'stolen-key' }, query: {} };

  assert.equal(run(req), true, 'the request must continue');
  assert.equal(req.headers['x-internal-service-key'], undefined);
  // DELETED, not blanked: a downstream `internalAuth` comparison must see
  // `undefined` and fail closed rather than compare against an empty string.
  assert.equal('x-internal-service-key' in req.headers, false);
});

test('the authoritative bypass header is removed', () => {
  const req: any = { headers: { 'x-authoritative': 'true' }, query: {} };

  assert.equal(run(req), true);
  assert.equal('x-authoritative' in req.headers, false);
});

test('the authoritative bypass query parameter is removed', () => {
  const req: any = { headers: {}, query: { authoritative: 'true', page: '2' } };

  assert.equal(run(req), true);
  assert.equal('authoritative' in req.query, false);
  // Everything else the client sent is left alone.
  assert.equal(req.query.page, '2');
});

test('all three vectors are removed from the same request', () => {
  const req: any = {
    headers: { 'x-internal-service-key': 'k', 'x-authoritative': 'true', authorization: 'Bearer t' },
    query: { authoritative: '1' },
  };

  assert.equal(run(req), true);
  assert.deepEqual(req.headers, { authorization: 'Bearer t' });
  assert.deepEqual(req.query, {});
});

test('a request that carries none of them is passed through untouched', () => {
  const req: any = { headers: { authorization: 'Bearer t' }, query: { page: '1' } };

  assert.equal(run(req), true);
  assert.deepEqual(req.headers, { authorization: 'Bearer t' });
  assert.deepEqual(req.query, { page: '1' });
});

test('the strip runs before any request is proxied', () => {
  const source = readFileSync(path.resolve(__dirname, '../src/app.ts'), 'utf8');

  const stripAt = source.indexOf('app.use(stripInternalHeaders)');
  const firstProxyAt = source.indexOf('app.use(createProxyMiddleware(');

  assert.ok(stripAt > -1, 'app.ts no longer registers stripInternalHeaders');
  assert.ok(firstProxyAt > -1, 'app.ts no longer mounts a proxy');
  assert.ok(
    stripAt < firstProxyAt,
    'the internal headers are stripped AFTER a proxy mount, so a forged key reaches a service'
  );
});

// ---------------------------------------------------------------------------
// 2. Only the gateway and the frontend are published
// ---------------------------------------------------------------------------

interface Mapping {
  raw: string;
  hostIp: string | null;
  containerPort: string;
}

const compose = readFileSync(path.resolve(__dirname, '../../docker-compose.yml'), 'utf8');

/** Every `ports:` entry in docker-compose.yml, with its host binding. */
const mappings: Mapping[] = (() => {
  const lines = compose.split(/\r?\n/);
  const out: Mapping[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    if (!/^\s*ports:\s*$/.test(lines[i])) continue;

    for (let j = i + 1; j < lines.length; j += 1) {
      const line = lines[j];
      if (line.trim() === '' || /^\s*#/.test(line)) continue;

      const entry = line.match(/^\s*-\s*"?([^"]+?)"?\s*$/);
      if (!entry) break;

      // A compose mapping is `[host_ip:]host_port:container_port[/proto]`, but
      // `${VAR:-default}` contains a colon that is NOT a port separator, so the
      // interpolation is neutralised before the split.
      const parts = entry[1]
        .replace(/\$\{[^}]*\}/g, 'VAR')
        .replace(/\/[a-z]+$/i, '')
        .split(':');

      if (parts.length === 3) {
        out.push({ raw: entry[1], hostIp: parts[0], containerPort: parts[2] });
      } else if (parts.length === 2) {
        out.push({ raw: entry[1], hostIp: null, containerPort: parts[1] });
      }
    }
  }

  return out;
})();

/** Ports that must never be reachable from outside the host. */
const INTERNAL_CONTAINER_PORTS = [
  '5001', '5002', '5003', '5004', '5005', '5006', '5007', '5008', // the services
  '5432', // postgres
  '6432', // pgbouncer
];

test('every internal service port is bound to the loopback interface', () => {
  for (const port of INTERNAL_CONTAINER_PORTS) {
    const found = mappings.filter((m) => m.containerPort === port);
    assert.ok(found.length > 0, `no published mapping for container port ${port}`);
    for (const mapping of found) {
      assert.equal(
        mapping.hostIp,
        '127.0.0.1',
        `"${mapping.raw}" exposes container port ${port} beyond the loopback interface`
      );
    }
  }
});

test('payment-service (5005) is not reachable from outside the host', () => {
  const payment = mappings.filter((m) => m.containerPort === '5005');
  assert.equal(payment.length, 1);
  assert.equal(payment[0].hostIp, '127.0.0.1');
});

test('only the gateway, the frontend and the opt-in load balancer are published on every interface', () => {
  const published = mappings
    .filter((m) => m.hostIp === null)
    .map((m) => m.containerPort)
    .sort();

  assert.deepEqual(published, ['3000', '5000', '80'].sort());
});

test('the load balancer that publishes port 80 is behind an opt-in profile', () => {
  assert.match(compose, /^\s{2}nginx:\s*$/m, 'the nginx service block must exist');
  assert.match(
    compose,
    /profiles:\s*\["loadbalancer"\]/,
    'the load balancer must stay opt-in, or port 80 becomes a second public entry point'
  );
});
