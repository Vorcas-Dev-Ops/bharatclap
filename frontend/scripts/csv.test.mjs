import test from 'node:test';
import assert from 'node:assert/strict';
import { serializeCsv } from '../lib/csv.ts';

test('CSV quotes commas, quotes, and multiline cells', () => {
  assert.equal(
    serializeCsv(['Name', 'Notes'], [['Asha, Rao', 'Said "hello"\nTomorrow']]),
    '"Name","Notes"\r\n"Asha, Rao","Said ""hello""\nTomorrow"'
  );
});

test('CSV neutralizes spreadsheet formulas, including hidden leading whitespace', () => {
  const values = ['=1+1', '+SUM(A1:A2)', '-1+2', '@SUM(A1:A2)', '  =HYPERLINK("https://example.test")', '\t=1+1', '\r=1+1'];
  const csv = serializeCsv(['Value'], values.map((value) => [value]));
  for (const value of values) {
    assert.ok(csv.includes(`"'${value.replace(/"/g, '""')}"`));
  }
});

test('CSV keeps numeric values numeric and normalizes empty/non-finite cells', () => {
  assert.equal(
    serializeCsv(['Amount', 'Missing', 'Invalid'], [[-125.5, null, Number.POSITIVE_INFINITY]]),
    '"Amount","Missing","Invalid"\r\n"-125.5","",""'
  );
});

test('CSV headers receive the same formula protection as data cells', () => {
  // The header is its own CSV row, so the serialized output is a header line
  // followed by the data line, separated by CRLF.
  assert.equal(serializeCsv(['=danger'], [['safe']]), '"\'=danger"\r\n"safe"');
});
