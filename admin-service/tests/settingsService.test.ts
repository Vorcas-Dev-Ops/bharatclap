/**
 * Settings allow-list / durable-persistence tests (M4 regressions):
 * only catalog-backed fields may be written, unknown keys are rejected,
 * writes require a forwarded admin bearer, and upstream failures must
 * surface as non-success instead of silently "succeeding" in cache.
 */
jest.mock('axios', () => ({
  __esModule: true,
  default: {
    get: jest.fn(),
    put: jest.fn(),
    post: jest.fn(),
  },
}));

jest.mock('../src/cache/cache.service', () => {
  const store = new Map<string, string>();
  return {
    CacheService: {
      get: jest.fn(async (key: string) => {
        const raw = store.get(key);
        return raw ? JSON.parse(raw) : null;
      }),
      set: jest.fn(async (key: string, value: any) => { store.set(key, JSON.stringify(value)); }),
      delete: jest.fn(async (key: string) => { store.delete(key); }),
    },
    __clearCacheStore: () => store.clear(),
  };
});

import axios from 'axios';
import { SettingsService } from '../src/services/settings.service.js';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { __clearCacheStore } = require('../src/cache/cache.service');

const mockedAxios = axios as unknown as { get: jest.Mock; put: jest.Mock };

const catalogSettings = {
  platform_name: 'BHARATCLAP',
  support_email: 'support@bharatclap.in',
  platform_logo: 'https://cdn.bharatclap.in/logo.png',
  support_phone: '+91 80 4567 8900',
};

beforeEach(() => {
  jest.resetAllMocks();
  __clearCacheStore();
});

describe('SettingsService — durable read', () => {
  it('reads live settings from catalog-service', async () => {
    mockedAxios.get.mockResolvedValue({ data: catalogSettings });
    const settings: any = await SettingsService.getPlatformSettings();
    expect(settings.platformName).toBe('BHARATCLAP');
    expect(settings.sources.live).toBe(true);
  });

  it('flags sources.live=false when catalog-service is unreachable (no fake "saved" state)', async () => {
    mockedAxios.get.mockRejectedValue(new Error('ECONNREFUSED'));
    const settings: any = await SettingsService.getPlatformSettings();
    expect(settings.sources.live).toBe(false);
    expect(settings.platformName).toBe('BharatClap');
  });
});

describe('SettingsService — allow-listed update', () => {
  it('never mass-assigns unknown keys into the durable payload', async () => {
    mockedAxios.get.mockResolvedValue({ data: catalogSettings });
    const result = await SettingsService.updatePlatformSettings(
      { platformName: 'X', razorpay: { keyId: 'evil' }, adminRole: 'super_admin' },
      'Bearer tok'
    );
    expect(result.ok).toBe(false);
    expect(result.rejected).toEqual(['razorpay', 'adminRole']);
    if (mockedAxios.put.mock.calls.length > 0) {
      const putBody = mockedAxios.put.mock.calls[0][1];
      expect(putBody.razorpay).toBeUndefined();
      expect(putBody.adminRole).toBeUndefined();
      expect(putBody.platform_name).toBe('X');
    } else {
      // No durable write at all — also acceptable, nothing was persisted
      expect(result.status).toBe(503);
    }
  });

  it('rejects invalid email formats', async () => {
    const result = await SettingsService.updatePlatformSettings({ supportEmail: 'not-an-email' }, 'Bearer tok');
    expect(result.ok).toBe(false);
    expect(result.validationErrors?.[0]).toMatch(/supportEmail/);
  });

  it('reports 503 (not a fake success) when no admin bearer is available for the durable write', async () => {
    mockedAxios.get.mockResolvedValue({ data: catalogSettings });
    const result = await SettingsService.updatePlatformSettings({ platformName: 'New Name' }, undefined);
    expect(result.ok).toBe(false);
    expect(result.status).toBe(503);
  });

  it('persists allow-listed fields through catalog-service PUT and returns saved values', async () => {
    mockedAxios.get.mockResolvedValue({ data: catalogSettings });
    mockedAxios.put.mockResolvedValue({
      data: { ...catalogSettings, platform_name: 'New Name' },
    });

    const result = await SettingsService.updatePlatformSettings({ platformName: 'New Name' }, 'Bearer tok');
    expect(result.ok).toBe(true);
    expect(result.data.platformName).toBe('New Name');
    expect(mockedAxios.put).toHaveBeenCalledTimes(1);
    const putBody = mockedAxios.put.mock.calls[0][1];
    expect(putBody.platform_name).toBe('New Name');
    // Untouched fields keep their current durable values
    expect(putBody.support_email).toBe(catalogSettings.support_email);
  });

  it('surfaces 502 when the durable store rejects admin credentials', async () => {
    mockedAxios.get.mockResolvedValue({ data: catalogSettings });
    mockedAxios.put.mockRejectedValue({ response: { status: 403 } });
    const result = await SettingsService.updatePlatformSettings({ platformName: 'New Name' }, 'Bearer tok');
    expect(result.ok).toBe(false);
    expect(result.status).toBe(502);
  });
});
