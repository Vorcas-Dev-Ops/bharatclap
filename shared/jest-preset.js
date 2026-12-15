/**
 * The Jest rules shared by the services that run the plain ts-jest defaults.
 *
 * ponytail: booking-service and payment-service carried byte-identical
 * jest.config.js files. They now bind this preset instead of repeating it, so
 * the transform and the testMatch rule are written once.
 *
 * `preset: 'ts-jest'` is resolved by Jest relative to the rootDir of the
 * CONFIGURING service, so every service still resolves ts-jest from its own
 * node_modules exactly as it did when the rule was spelled out locally.
 */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['**/tests/**/*.test.ts'],
};
