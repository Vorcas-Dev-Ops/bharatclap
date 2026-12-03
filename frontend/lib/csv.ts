export type CsvCell = string | number | boolean | null | undefined;

const FORMULA_PREFIX = /^(?:[\s]*[=+\-@]|[\t\r\n])/;

function encodeCell(value: CsvCell): string {
  let text = value === null || value === undefined ? '' : String(value);
  if (typeof value === 'number' && !Number.isFinite(value)) {
    text = '';
  }
  // Spreadsheet applications evaluate quoted CSV cells too. Prefix dangerous
  // text with an apostrophe while leaving real numeric values numeric.
  if (typeof value === 'string' && FORMULA_PREFIX.test(text)) {
    text = `'${text}`;
  }
  return `"${text.replace(/"/g, '""')}"`;
}

export function serializeCsv(
  headers: readonly CsvCell[],
  rows: ReadonlyArray<readonly CsvCell[]>
): string {
  if (headers.length === 0) {
    throw new Error('CSV headers are required');
  }
  rows.forEach((row, index) => {
    if (row.length !== headers.length) {
      throw new Error(`CSV row ${index + 1} has ${row.length} cells; expected ${headers.length}`);
    }
  });
  return [headers, ...rows]
    .map((row) => row.map(encodeCell).join(','))
    .join('\r\n');
}

function safeFilename(filename: string): string {
  return filename.replace(/[^a-zA-Z0-9._-]/g, '_');
}

function downloadBlob(filename: string, content: BlobPart, type: string): void {
  if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') return;
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = safeFilename(filename);
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Safari needs the object URL to survive the current event loop.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function downloadCsv(
  filename: string,
  headers: readonly CsvCell[],
  rows: ReadonlyArray<readonly CsvCell[]>
): void {
  downloadBlob(filename, serializeCsv(headers, rows), 'text/csv;charset=utf-8');
}

export function downloadTextFile(
  filename: string,
  content: string,
  type = 'text/plain;charset=utf-8'
): void {
  downloadBlob(filename, content, type);
}
