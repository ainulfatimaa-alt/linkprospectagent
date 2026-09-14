/**
 * Minimal RFC 4180 CSV parser (quoted fields, escaped quotes, CRLF/LF,
 * embedded newlines inside quotes). No dependency, no filesystem access:
 * the renderer reads the file with the File API and passes the text.
 */

export interface ParsedCsv {
  header: string[];
  /** Data rows with their 1-based line number in the file (for error reporting). */
  rows: { line: number; cells: string[] }[];
}

export function parseCsv(text: string): ParsedCsv {
  const records: { line: number; cells: string[] }[] = [];
  let cells: string[] = [];
  let cell = '';
  let inQuotes = false;
  let line = 1;
  let recordLine = 1;
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text; // strip BOM

  const endRecord = (): void => {
    cells.push(cell);
    cell = '';
    // Skip fully blank lines.
    if (cells.some((c) => c.trim() !== '')) records.push({ line: recordLine, cells });
    cells = [];
    recordLine = line + 1;
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === '\n') line++;
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      cells.push(cell);
      cell = '';
    } else if (ch === '\r') {
      // handled by the following \n (or ignored at end of file)
      if (src[i + 1] !== '\n') {
        endRecord();
        line++;
      }
    } else if (ch === '\n') {
      endRecord();
      line++;
    } else {
      cell += ch;
    }
  }
  if (cell !== '' || cells.length > 0) endRecord();

  const [first, ...rest] = records;
  return { header: first ? first.cells.map((h) => h.trim()) : [], rows: rest };
}

/** Column aliases recognised in the header, mapped to prospect fields. */
export const CSV_COLUMN_ALIASES: Record<string, readonly string[]> = {
  linkedinProfileUrl: ['linkedinprofileurl', 'linkedin_profile_url', 'linkedinurl', 'linkedin_url', 'linkedin', 'profileurl', 'profile_url', 'profile', 'url'],
  firstName: ['firstname', 'first_name', 'first', 'givenname', 'given_name'],
  lastName: ['lastname', 'last_name', 'last', 'surname', 'familyname', 'family_name'],
  fullName: ['fullname', 'full_name', 'name'],
  companyName: ['companyname', 'company_name', 'company', 'organisation', 'organization', 'employer'],
  jobTitle: ['jobtitle', 'job_title', 'title', 'position', 'role', 'headline'],
  industry: ['industry', 'sector'],
  location: ['location', 'city', 'country', 'region'],
  notes: ['notes', 'note', 'comments', 'comment', 'context']
};

export type CsvField = keyof typeof CSV_COLUMN_ALIASES;

/** Map header names to fields; unknown columns are ignored. Returns index per field. */
export function mapCsvHeader(header: string[]): Partial<Record<CsvField, number>> {
  const normalise = (h: string): string => h.toLowerCase().replace(/[^a-z0-9]/g, '');
  const map: Partial<Record<CsvField, number>> = {};
  header.forEach((raw, index) => {
    const key = normalise(raw);
    for (const [field, aliases] of Object.entries(CSV_COLUMN_ALIASES) as [CsvField, readonly string[]][]) {
      if (map[field] === undefined && aliases.map(normalise).includes(key)) {
        map[field] = index;
        break;
      }
    }
  });
  return map;
}
