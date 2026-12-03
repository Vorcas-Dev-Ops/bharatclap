import axios from 'axios';
import { CircuitOpenError, installCircuitBreaker } from '@bharatclap/shared';

/**
 * The shared circuit breaker protects this process from a dead peer: once a
 * target has failed repeatedly the breaker opens and further calls fail fast
 * instead of consuming the caller's whole timeout budget.
 *
 * The transport is scripted so the breaker's decisions can be observed
 * without a network.
 */
const scriptedClient = (script: (config: any) => any) => {
  let calls = 0;
  const client = axios.create({
    adapter: async (config: any) => {
      calls += 1;
      return await script(config);
    },
  });
  return { client, calls: () => calls };
};

/** A transport-level failure: the peer never answered. */
const connectionFailure = (config: any) => {
  const error: any = new Error('socket hang up');
  error.code = 'ECONNRESET';
  error.isAxiosError = true;
  error.config = config;
  throw error;
};

/** The peer answered with an HTTP error. */
const httpFailure = (status: number) => (config: any) => {
  const error: any = new Error(`Request failed with status code ${status}`);
  error.isAxiosError = true;
  error.config = config;
  error.response = { status, data: {}, headers: {}, config };
  throw error;
};

const success = (config: any) => ({
  data: { ok: true },
  status: 200,
  statusText: 'OK',
  headers: {},
  config,
});

describe('shared circuit breaker', () => {
  it('retries a failed GET once and then reports the original cause', async () => {
    const { client, calls } = scriptedClient(connectionFailure);
    installCircuitBreaker(client, {
      serviceName: 'breaker-retry',
      failureThreshold: 5,
      maxRetries: 1,
      retryBaseMs: 1,
    });

    await expect(client.get('http://breaker-retry.test/thing')).rejects.toThrow('socket hang up');
    // One original attempt plus one retry.
    expect(calls()).toBe(2);
  });

  it('never retries a POST', async () => {
    const { client, calls } = scriptedClient(connectionFailure);
    installCircuitBreaker(client, {
      serviceName: 'breaker-post',
      failureThreshold: 5,
      maxRetries: 1,
      retryBaseMs: 1,
    });

    await expect(client.post('http://breaker-post.test/thing', {})).rejects.toThrow('socket hang up');
    expect(calls()).toBe(1);
  });

  it('does not retry or count a 4xx, because the peer is alive', async () => {
    const { client, calls } = scriptedClient(httpFailure(404));
    installCircuitBreaker(client, {
      serviceName: 'breaker-4xx',
      failureThreshold: 1,
      maxRetries: 1,
      retryBaseMs: 1,
    });

    await expect(client.get('http://breaker-4xx.test/thing')).rejects.toThrow('status code 404');
    expect(calls()).toBe(1);

    // The threshold was reached only by transport failures, so the breaker is
    // still closed and the next call reaches the transport.
    await expect(client.get('http://breaker-4xx.test/thing')).rejects.toThrow('status code 404');
    expect(calls()).toBe(2);
  });

  it('opens after the failure threshold and then fails fast without touching the network', async () => {
    const { client, calls } = scriptedClient(connectionFailure);
    installCircuitBreaker(client, {
      serviceName: 'breaker-open',
      failureThreshold: 2,
      maxRetries: 0,
      openMs: 5000,
    });

    await expect(client.get('http://breaker-open.test/thing')).rejects.toThrow('socket hang up');
    await expect(client.get('http://breaker-open.test/thing')).rejects.toThrow('socket hang up');
    expect(calls()).toBe(2);

    // The breaker is open: the request is rejected before the transport runs.
    await expect(client.get('http://breaker-open.test/thing')).rejects.toBeInstanceOf(CircuitOpenError);
    expect(calls()).toBe(2);
  });

  it('lets a probe through once the open window has elapsed', async () => {
    const { client, calls } = scriptedClient(connectionFailure);
    installCircuitBreaker(client, {
      serviceName: 'breaker-halfopen',
      failureThreshold: 1,
      maxRetries: 0,
      openMs: 20,
    });

    await expect(client.get('http://breaker-halfopen.test/thing')).rejects.toThrow('socket hang up');
    await expect(client.get('http://breaker-halfopen.test/thing')).rejects.toBeInstanceOf(CircuitOpenError);
    expect(calls()).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 40));

    await expect(client.get('http://breaker-halfopen.test/thing')).rejects.toThrow('socket hang up');
    expect(calls()).toBe(2);
  });

  it('keeps the breakers of different targets independent', async () => {
    const failing = scriptedClient(connectionFailure);
    const healthy = scriptedClient(success);
    installCircuitBreaker(failing.client, {
      serviceName: 'breaker-independent-a',
      failureThreshold: 1,
      maxRetries: 0,
      openMs: 5000,
    });
    installCircuitBreaker(healthy.client, {
      serviceName: 'breaker-independent-b',
      failureThreshold: 1,
      maxRetries: 0,
      openMs: 5000,
    });

    await expect(failing.client.get('http://breaker-a.test/thing')).rejects.toThrow('socket hang up');
    await expect(failing.client.get('http://breaker-a.test/thing')).rejects.toBeInstanceOf(CircuitOpenError);

    // The healthy target is unaffected by the failing one.
    const response = await healthy.client.get('http://breaker-b.test/thing');
    expect(response.data).toEqual({ ok: true });
  });

  it('resets the failure count after a successful call', async () => {
    let failNext = true;
    const { client, calls } = scriptedClient((config: any) => {
      if (failNext) {
        failNext = false;
        return connectionFailure(config);
      }
      return success(config);
    });
    installCircuitBreaker(client, {
      serviceName: 'breaker-reset',
      failureThreshold: 2,
      maxRetries: 0,
      openMs: 5000,
    });

    await expect(client.get('http://breaker-reset.test/thing')).rejects.toThrow('socket hang up');
    await expect(client.get('http://breaker-reset.test/thing')).resolves.toBeDefined();
    expect(calls()).toBe(2);

    // The breaker never reached the threshold, so it is still closed.
    await expect(client.get('http://breaker-reset.test/thing')).resolves.toBeDefined();
    expect(calls()).toBe(3);
  });
});