import assert from 'node:assert/strict';
import test from 'node:test';
import { serializeCsv } from './csv.ts';

test('CSV escapes quotes, commas, and line breaks', () => {
  const csv = serializeCsv(
    ['Name', 'Notes'],
    [['Asha, Patil', 'Line one\nLine "two"']]
  );

  assert.equal(
    csv,
    '"Name","Notes"\r\n"Asha, Patil","Line one\nLine ""two"""'
  );
});

test('CSV neutralizes spreadsheet formulas in string cells', () => {
  const csv = serializeCsv(
    ['Value'],
    [
      ['=1+1'],
      ['+SUM(A1:A2)'],
      ['-2+3'],
      ['@SUM(A1:A2)'],
      ['  =1+1'],
      ['\tcmd'],
      ['\r\n=1+1'],
    ]
  );

  for (const dangerous of [
    "'=1+1",
    "'+SUM(A1:A2)",
    "'-2+3",
    "'@SUM(A1:A2)",
    "'  =1+1",
    "'\tcmd",
    "'\r\n=1+1",
  ]) {
    assert.ok(csv.includes(`"${dangerous}"`), `missing neutralized value: ${dangerous}`);
  }
});

test('CSV preserves real numeric values and blanks non-finite numbers', () => {
  const csv = serializeCsv(['Amount', 'Missing'], [[12.5, Number.NaN], [-3, null]]);

  assert.equal(csv, '"Amount","Missing"\r\n"12.5",""\r\n"-3",""');
});

test('CSV rejects malformed row widths instead of exporting shifted columns', () => {
  assert.throws(
    () => serializeCsv(['A', 'B'], [['only-one']]),
    /CSV row 1 has 1 cells; expected 2/
  );
  assert.throws(
    () => serializeCsv(['A', 'B'], [['one', 'two', 'extra']]),
    /CSV row 1 has 3 cells; expected 2/
  );
  assert.throws(() => serializeCsv([], []), /CSV headers are required/);
});
