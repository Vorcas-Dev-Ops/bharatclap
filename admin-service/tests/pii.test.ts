import { maskPhone, maskEmail, redactSecrets } from '../src/utils/pii.js';

describe('pii masking', () => {
  it('keeps only country-code hint and last 2 digits of a phone', () => {
    const masked = maskPhone('+919876543210');
    expect(masked).toMatch(/^\+91•+10$/);
    expect(masked).not.toContain('98765432');
  });

  it('masks domestic numbers without leaking the middle', () => {
    const masked = maskPhone('9876543210');
    expect(masked!.endsWith('10')).toBe(true);
    expect(masked!.length).toBe(10);
    expect(masked!.startsWith('•')).toBe(true);
  });

  it('null/short inputs never throw', () => {
    expect(maskPhone(null)).toBeNull();
    expect(maskPhone('')).toBeNull();
    expect(maskPhone('12')).toBe('••••');
    expect(maskEmail(null)).toBeNull();
  });

  it('keeps only first 2 chars of the email local part', () => {
    const masked = maskEmail('sumanth.rao@example.com');
    expect(masked).toBe('su•••••••••@example.com');
    expect(masked).not.toContain('manth');
  });

  it('redactSecrets strips secret-bearing keys recursively', () => {
    const input = {
      name: 'Admin',
      password: 'p@ss',
      api_key: 'k',
      authorizationHeader: 'Bearer x',
      token_version: 3,
      otp: '123456',
      nested: { secret: 's', id: 7, list: [{ hash: 'h', ok: true }] },
    };
    const out: any = redactSecrets(input);
    expect(out.name).toBe('Admin');
    expect(out.password).toBeUndefined();
    expect(out.api_key).toBeUndefined();
    expect(out.authorizationHeader).toBeUndefined();
    expect(out.token_version).toBeUndefined();
    expect(out.otp).toBeUndefined();
    expect(out.nested.secret).toBeUndefined();
    expect(out.nested.id).toBe(7);
    expect(out.nested.list[0].hash).toBeUndefined();
    expect(out.nested.list[0].ok).toBe(true);
  });
});
