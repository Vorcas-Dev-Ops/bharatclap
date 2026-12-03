/**
 * Single source of truth for absolute, publicly shared URLs.
 *
 * The website is served from bharatclap.in (it is the host in the gateway CORS
 * allow-lists, robots.ts and sitemap.ts). bharatclap.com is a parked domain and
 * must not appear in anything a user can click or share.
 *
 * Plain, import-free module: safe in both the server and the client graph.
 */
const RAW_APP_URL = process.env.NEXT_PUBLIC_APP_URL || 'https://bharatclap.in';

export const SITE_URL = RAW_APP_URL.replace(/\/+$/, '');

/** Deep link a new provider can open to sign up under a referral code. */
export const providerRegisterUrl = (code: string) =>
  `${SITE_URL}/provider/register?ref=${encodeURIComponent(code)}`;
