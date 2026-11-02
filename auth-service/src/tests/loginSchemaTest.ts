import assert from 'assert';
import { loginSchema } from '../middleware/validate';

// 1. Valid email login
const emailRes = loginSchema.safeParse({
  body: {
    email: 'provider@example.com',
    password: 'Password123!',
    portal: 'provider',
  },
});
assert(emailRes.success, 'Valid email should pass loginSchema');

// 2. Valid 10-digit mobile login in email field
const phoneRes1 = loginSchema.safeParse({
  body: {
    email: '9876543210',
    password: 'Password123!',
    portal: 'provider',
  },
});
assert(phoneRes1.success, '10-digit mobile in email field should pass loginSchema');

// 3. Valid +91 mobile login in identifier field
const phoneRes2 = loginSchema.safeParse({
  body: {
    identifier: '+919876543210',
    password: 'Password123!',
    portal: 'provider',
  },
});
assert(phoneRes2.success, '+91 mobile in identifier field should pass loginSchema');

// 4. Invalid phone (less than 10 digits)
const invalidPhoneRes = loginSchema.safeParse({
  body: {
    email: '12345',
    password: 'Password123!',
  },
});
assert(!invalidPhoneRes.success, 'Invalid phone number should fail loginSchema');

// 5. Invalid email
const invalidEmailRes = loginSchema.safeParse({
  body: {
    email: 'not-an-email@',
    password: 'Password123!',
  },
});
assert(!invalidEmailRes.success, 'Invalid email should fail loginSchema');

// 6. Missing email/phone
const emptyRes = loginSchema.safeParse({
  body: {
    password: 'Password123!',
  },
});
assert(!emptyRes.success, 'Missing email/phone should fail loginSchema');

console.log('All loginSchema tests passed successfully!');
