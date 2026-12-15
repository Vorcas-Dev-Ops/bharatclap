import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GENDER_APPLICABILITIES, GenderPolicyError, parseGenderQuery, readApplicability,
  creationApplicability, listingAudience, matchingApplicabilities, parseCatalogScope, parseGenderToggle,
} from '../src/utils/genderPolicy';

const women = { requiresGenderSelection: true, defaultGenderApplicability: 'women' as const };
const men = { requiresGenderSelection: true, defaultGenderApplicability: 'men' as const };
const missing = { requiresGenderSelection: true };

test('strict query domain rejects invalid, empty, structured, and repeated values', () => {
  assert.equal(parseGenderQuery(undefined), undefined);
  for (const value of GENDER_APPLICABILITIES) assert.equal(parseGenderQuery(value), value);
  for (const value of ['', null, 'male', 'female', 'all', 'Women', ' men ', ['men'], ['women', 'men'], { value: 'women' }]) {
    assert.throws(() => parseGenderQuery(value), { status: 400, code: 'INVALID_GENDER' });
  }
  assert.throws(() => parseGenderQuery(undefined, { 'gender[]': 'men' }), GenderPolicyError);
  assert.throws(() => parseGenderQuery('women', { 'gender[nested]': 'women' }), GenderPolicyError);
});

test('write aliases normalize legacy values, preserve omission, and reject conflicts', () => {
  assert.equal(readApplicability({}), undefined);
  for (const value of GENDER_APPLICABILITIES) {
    assert.equal(readApplicability({ genderApplicability: value }), value);
    assert.equal(readApplicability({ gender_applicability: value }), value);
  }
  assert.equal(readApplicability({ genderApplicability: 'male', gender_applicability: 'men' }), 'men');
  assert.equal(readApplicability({ gender_applicability: 'female' }), 'women');
  assert.throws(() => readApplicability({ genderApplicability: 'women', gender_applicability: 'men' }), GenderPolicyError);
  for (const value of [null, '', 'all', 'both', [], {}, true]) {
    assert.throws(() => readApplicability({ genderApplicability: value }), GenderPolicyError);
  }
});

test('creation defaults use configuration, retain non-gender fallback, and allow explicit override', () => {
  assert.equal(creationApplicability(undefined, women), 'women');
  assert.equal(creationApplicability(undefined, men), 'men');
  assert.equal(creationApplicability(undefined, { requiresGenderSelection: false }), 'men');
  assert.throws(() => creationApplicability(undefined, missing), { status: 409, code: 'CATEGORY_GENDER_DEFAULT_NOT_CONFIGURED' });
  for (const explicit of GENDER_APPLICABILITIES) {
    assert.equal(creationApplicability(explicit, women), explicit);
    assert.equal(creationApplicability(explicit, missing), explicit);
  }
});

test('listing defaults never override explicit service scope or admin all-applicability views', () => {
  assert.equal(listingAudience(undefined, women), 'women');
  assert.equal(listingAudience(undefined, men), 'men');
  assert.equal(listingAudience(undefined), undefined);
  assert.equal(listingAudience(undefined, { requiresGenderSelection: false }), undefined);
  assert.equal(listingAudience(undefined, missing, true), undefined);
  assert.equal(listingAudience(undefined, women, false, true), undefined);
  assert.throws(() => listingAudience(undefined, missing), { status: 409 });
  assert.equal(listingAudience('men', missing), 'men');
  assert.equal(listingAudience('unisex', women, true), 'unisex');
});

test('audience truth table includes shared values without broadening unisex', () => {
  assert.deepEqual(matchingApplicabilities('men'), ['men', 'unisex']);
  assert.deepEqual(matchingApplicabilities('women'), ['women', 'unisex']);
  assert.deepEqual(matchingApplicabilities('unisex'), ['unisex']);
});

test('scope sentinels and category toggle aliases are explicit', () => {
  assert.equal(parseCatalogScope('all'), undefined);
  assert.equal(parseCatalogScope(undefined), undefined);
  assert.equal(parseCatalogScope(' legacy-id '), 'legacy-id');
  for (const value of ['', [], {}, null]) assert.throws(() => parseCatalogScope(value), GenderPolicyError);
  assert.equal(parseGenderToggle({}), undefined);
  assert.equal(parseGenderToggle({ requires_gender_selection: false }), false);
  assert.equal(parseGenderToggle({ requiresGenderSelection: true }), true);
  assert.throws(() => parseGenderToggle({ requiresGenderSelection: 'true' }), GenderPolicyError);
  assert.throws(() => parseGenderToggle({ requiresGenderSelection: true, requires_gender_selection: false }), GenderPolicyError);
});
