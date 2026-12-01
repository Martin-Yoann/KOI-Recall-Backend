import { parse } from 'csv-parse/sync';
import { ClaimValidationError } from '../../shared/errors.js';
export interface ParsedShipmentRow {
  case_reference: string;
  carrier_code: string;
  tracking_number: string;
  shipped_at: string;
}
export function parseShipmentCsv(csv: string): ParsedShipmentRow[] {
  if (Buffer.byteLength(csv, 'utf8') > 2 * 1024 * 1024)
    throw new ClaimValidationError('CSV exceeds 2 MiB.');
  let rows: string[][];
  try {
    rows = parse(csv, {
      bom: true,
      skip_empty_lines: true,
      max_record_size: 8192,
      relax_column_count: false,
    });
  } catch {
    throw new ClaimValidationError('Invalid CSV structure.');
  }
  const headers = rows.shift()?.map((h) => h.trim()) ?? [];
  const allowed = ['case_reference', 'carrier_code', 'tracking_number', 'shipped_at'];
  if (
    new Set(headers).size !== headers.length ||
    headers.some((h) => !allowed.includes(h)) ||
    !headers.includes('case_reference') ||
    !headers.includes('tracking_number')
  )
    throw new ClaimValidationError(
      'Use unique case_reference, carrier_code, tracking_number and shipped_at headers.',
    );
  if (rows.length < 1 || rows.length > 1000)
    throw new ClaimValidationError('Supply 1 to 1000 data rows.');
  const seen = new Set<string>();
  return rows.map((row) => {
    const result = Object.fromEntries(
      allowed.map((h) => [h, headers.includes(h) ? (row[headers.indexOf(h)]?.trim() ?? '') : '']),
    ) as unknown as ParsedShipmentRow;
    result.case_reference = result.case_reference.toUpperCase();
    if (seen.has(result.case_reference))
      throw new ClaimValidationError('Duplicate case references are not allowed.');
    seen.add(result.case_reference);
    return result;
  });
}
export function csvDocument(
  rows: Array<Array<string | number | boolean | null | undefined>>,
): string {
  return (
    '\ufeff' +
    rows
      .map((row) =>
        row
          .map((value) => {
            let s = String(value ?? '');
            if (/^[=+@\-\t\r\n]/.test(s)) s = "'" + s;
            return '"' + s.replace(/"/g, '""') + '"';
          })
          .join(','),
      )
      .join('\r\n') +
    '\r\n'
  );
}
