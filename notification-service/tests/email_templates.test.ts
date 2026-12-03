/**
 * The transactional email templates.
 *
 * Two things are asserted here:
 *
 *   1. The rendering contract -- the HTML carries the heading, the body, the
 *      call to action and the security note, and the plain-text alternative
 *      carries the same information for a text-only client.
 *   2. That data never becomes markup. A provider name, a user's full name
 *      and a notification heading all come from the database, and they are
 *      interpolated into the HTML. Without escaping, a display name that
 *      contains markup is executed by the mail client.
 *
 * `bodyHtml` is the one field that is meant to carry markup, so it is not
 * escaped -- the callers own that content.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { escapeHtml, htmlToText, renderEmail } from '../src/utils/emailLayout';
import { emailTemplates } from '../src/utils/emailLayout';
import { providerWelcomeEmail } from '../src/utils/emailTemplates';

// ---------------------------------------------------------------------------
// Text rendering
// ---------------------------------------------------------------------------

test('a line break becomes a newline and a paragraph becomes a blank line', () => {
  assert.equal(htmlToText('<p>Hello<br/>World</p>'), 'Hello\nWorld');
});

test('the tags are stripped', () => {
  assert.equal(htmlToText('<p>Hello <strong>there</strong></p>'), 'Hello there');
});

// ---------------------------------------------------------------------------
// Escaping
// ---------------------------------------------------------------------------

test('the characters that matter in HTML are escaped', () => {
  assert.equal(escapeHtml('<b>'), '&lt;b&gt;');
  assert.equal(escapeHtml('a & b'), 'a &amp; b');
  assert.equal(escapeHtml('say "hi"'), 'say &quot;hi&quot;');
  assert.equal(escapeHtml("it's"), 'it&#39;s');
});

test('a heading that contains markup is escaped', () => {
  const rendered = renderEmail({
    heading: '<script>alert(1)</script>',
    bodyHtml: '<p>Body</p>',
    bodyText: 'Body',
  });

  assert.equal(rendered.html.includes('<script>'), false);
  assert.equal(rendered.html.includes('&lt;script&gt;'), true);
});

test('a call to action cannot break out of the link', () => {
  const rendered = renderEmail({
    heading: 'Reset your password',
    bodyHtml: '<p>Body</p>',
    bodyText: 'Body',
    cta: { label: 'Reset', url: 'https://example.com/x" onmouseover="alert(1)' },
  });

  assert.equal(rendered.html.includes('onmouseover="alert(1)'), false);
  assert.equal(rendered.html.includes('&quot;'), true);
});

test('the highlight value is escaped', () => {
  const rendered = renderEmail({
    heading: 'Your code',
    bodyHtml: '<p>Body</p>',
    bodyText: 'Body',
    highlight: { label: 'OTP', value: '<b>123456</b>' },
  });

  assert.equal(rendered.html.includes('<b>123456</b>'), false);
  assert.equal(rendered.html.includes('&lt;b&gt;123456&lt;/b&gt;'), true);
});

test('the body html is left alone on purpose', () => {
  const rendered = renderEmail({
    heading: 'Heading',
    bodyHtml: '<p>Body <strong>bold</strong></p>',
    bodyText: 'Body bold',
  });

  assert.equal(rendered.html.includes('<strong>bold</strong>'), true);
});

// ---------------------------------------------------------------------------
// The rendering contract
// ---------------------------------------------------------------------------

test('the html carries the heading, the body, the link and the note', () => {
  const rendered = renderEmail({
    heading: 'Your password was changed',
    preheader: 'Security alert',
    bodyHtml: '<p>Your password was updated.</p>',
    bodyText: 'Your password was updated.',
    cta: { label: 'Reset password', url: 'https://bharatclap.in/reset' },
    footerNote: 'If this was not you, contact support.',
  });

  assert.equal(rendered.html.includes('Your password was changed'), true);
  assert.equal(rendered.html.includes('<p>Your password was updated.</p>'), true);
  assert.equal(rendered.html.includes('https://bharatclap.in/reset'), true);
  assert.equal(rendered.html.includes('Reset password'), true);
  assert.equal(rendered.html.includes('If this was not you, contact support.'), true);
  assert.equal(rendered.html.includes('Security alert'), true);
});

test('the plain text alternative carries the same information', () => {
  const rendered = renderEmail({
    heading: 'Your password was changed',
    bodyHtml: '<p>Your password was updated.</p>',
    bodyText: 'Your password was updated.',
    cta: { label: 'Reset password', url: 'https://bharatclap.in/reset' },
    footerNote: 'If this was not you, contact support.',
  });

  assert.equal(rendered.text.includes('Your password was changed'), true);
  assert.equal(rendered.text.includes('Your password was updated.'), true);
  assert.equal(rendered.text.includes('https://bharatclap.in/reset'), true);
  assert.equal(rendered.text.includes('If this was not you, contact support.'), true);
});

// ---------------------------------------------------------------------------
// The named templates
// ---------------------------------------------------------------------------

test('the provider welcome email names the provider', () => {
  const rendered = emailTemplates.providerWelcome('Ravi Kumar');
  assert.equal(rendered.html.includes('Ravi Kumar'), true);
  assert.equal(rendered.text.includes('Ravi Kumar'), true);
});

test('a provider name that contains markup is escaped', () => {
  const rendered = emailTemplates.providerWelcome('<img src=x onerror=alert(1)>');
  assert.equal(rendered.html.includes('<img'), false);
  assert.equal(rendered.html.includes('&lt;img'), true);
});

test('the welcome email escapes an ampersand in the name', () => {
  const rendered = emailTemplates.providerWelcome('Ravi & Sons');
  assert.equal(rendered.html.includes('Ravi & Sons'), false);
  assert.equal(rendered.html.includes('Ravi &amp; Sons'), true);
});

test('the password change alert always carries the security note', () => {
  const rendered = emailTemplates.passwordChanged();
  assert.equal(rendered.html.includes('If this was you'), true);
  assert.equal(rendered.text.includes('reset your password immediately'), true);
});

test('the password change alert names the account holder', () => {
  const rendered = emailTemplates.passwordChanged('Aditi Rao');
  assert.equal(rendered.html.includes('Aditi Rao'), true);
});

test('the password change alert escapes the account holder', () => {
  const rendered = emailTemplates.passwordChanged('<script>alert(1)</script>');
  assert.equal(rendered.html.includes('<script>'), false);
});

test('the generic template keeps the caller markup in the body', () => {
  const rendered = emailTemplates.generic('Booking confirmed', '<p>Your booking is confirmed.</p>');
  assert.equal(rendered.html.includes('Booking confirmed'), true);
  assert.equal(rendered.html.includes('<p>Your booking is confirmed.</p>'), true);
  assert.equal(rendered.text.includes('Your booking is confirmed.'), true);
});

test('the legacy welcome template escapes the provider name', () => {
  const html = providerWelcomeEmail('<script>alert(1)</script>');
  assert.equal(html.includes('<script>'), false);
  assert.equal(html.includes('&lt;script&gt;'), true);
});