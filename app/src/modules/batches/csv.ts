// CSV for bulk batches (spec section 5). Reading is strict RFC 4180: comma separated, fields either bare (no quote
// inside) or wrapped in double quotes with "" for a quote, records ending in CRLF (LF is accepted too), every record
// with as many fields as the header. Nothing is ever evaluated: a cell is text. Writing guards against CSV injection:
// a cell starting with = + - @ tab or CR is prefixed with ' so a spreadsheet shows it as text, never as a formula.

export class CsvError extends Error {
  constructor(
    /** 1-based line of the file where the problem is. */
    public readonly line: number,
    message: string,
  ) {
    super(`Line ${line}: ${message}`);
    this.name = 'CsvError';
  }
}

/** Parses CSV text into records of fields. Throws CsvError (with a plain reason and a line number). */
export function parseCsv(text: string): string[][] {
  let s = text;
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1); // a UTF-8 byte order mark from spreadsheet exports
  if (s.includes('\u0000'))
    throw new CsvError(1, 'the file contains a NUL character. Save it as plain CSV text.');
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let line = 1;
  let recordLine = 1;
  let i = 0;
  let quoted = false; // the current field started with a quote
  let afterQuote = false; // the quoted field just closed: only a comma or a line end may follow
  const endField = () => {
    record.push(field);
    field = '';
    quoted = false;
    afterQuote = false;
  };
  const endRecord = () => {
    endField();
    // a blank line (one empty field) is skipped
    if (!(record.length === 1 && record[0] === '')) records.push(record);
    record = [];
    recordLine = line;
  };
  while (i < s.length) {
    const ch = s[i] as string;
    if (quoted && !afterQuote) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        afterQuote = true;
        i += 1;
        continue;
      }
      if (ch === '\n') line += 1;
      field += ch;
      i += 1;
      continue;
    }
    if (ch === ',') {
      endField();
      i += 1;
      continue;
    }
    if (ch === '\r') {
      if (s[i + 1] !== '\n') throw new CsvError(line, 'a line ends with CR alone. Use CRLF or LF line ends.');
      line += 1;
      i += 2;
      endRecord();
      continue;
    }
    if (ch === '\n') {
      line += 1;
      i += 1;
      endRecord();
      continue;
    }
    if (afterQuote)
      throw new CsvError(line, 'text after a closing quote. Put the whole cell inside the quotes.');
    if (ch === '"') {
      if (field !== '')
        throw new CsvError(
          line,
          'a quote inside an unquoted cell. Wrap the cell in quotes and double the quote.',
        );
      quoted = true;
      i += 1;
      continue;
    }
    field += ch;
    i += 1;
  }
  if (quoted && !afterQuote) throw new CsvError(recordLine, 'a quoted cell is never closed.');
  if (field !== '' || record.length > 0 || quoted) endRecord();
  return records;
}

/** One cell for an exported CSV: injection-guarded, then quoted when it needs to be. */
export function csvCell(value: string | number | bigint | null | undefined): string {
  let v = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(v)) v = `'${v}`;
  return /[",\r\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v;
}

/** A whole CSV document (CRLF line ends, RFC 4180). */
export function toCsv(rows: (string | number | bigint | null | undefined)[][]): string {
  return `${rows.map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
}
