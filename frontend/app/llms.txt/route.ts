import { SITE_URL } from '@/utils/site';

export const dynamic = 'force-static';

export function GET() {
  const body = `# BharatClap

> BharatClap is a home services platform for customers in Bengaluru. Users can browse service categories, compare bookable packages, choose a slot, review the price before confirmation, and book verified professionals.

## Canonical website

${SITE_URL}

## Primary pages

- Home: ${SITE_URL}/
- Services: ${SITE_URL}/services
- Categories: ${SITE_URL}/categories
- Beauty and wellness: ${SITE_URL}/beauty
- Help Center: ${SITE_URL}/help
- Support: ${SITE_URL}/support
- Contact: ${SITE_URL}/contact

## Service areas

Bengaluru is the currently published service area.

## Common service categories

- AC repair and servicing
- Plumbing
- Electrical work
- Home cleaning
- Beauty services at home
- Other household services listed in the live catalog

## Customer policies

- Refund and cancellation policy: ${SITE_URL}/refund-policy
- Terms: ${SITE_URL}/terms
- Privacy policy: ${SITE_URL}/privacy
- Cookie policy: ${SITE_URL}/cookies
- Community guidelines: ${SITE_URL}/community-guidelines
- Data principal rights: ${SITE_URL}/data-rights

## Service partners

- Partner overview: ${SITE_URL}/join-as-provider
- Partner registration: ${SITE_URL}/provider/register
- Provider guidelines: ${SITE_URL}/provider-guidelines

## Usage note

Service availability, package details, prices, cancellation fees and partner incentives can change. Use the live service page and the amount shown before checkout as the authoritative source.
`;

  return new Response(body, {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    },
  });
}
