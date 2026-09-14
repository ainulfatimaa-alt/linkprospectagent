import type { ProspectRepository } from '../database/repositories/prospect.repository';
import type { ActivityService } from '../activity/activity.service';
import {
  ProspectCreateSchema,
  ProspectListQuerySchema,
  ProspectUpdateSchema,
  type ProspectCreate,
  type ProspectListQuery
} from '../../shared/schemas/prospect.schema';
import type { CsvImportSummary, ProspectListResult, ProspectRecord } from '../../shared/types/prospect';
import { AppError, NotFoundError, ValidationError } from '../errors';
import { OUTREACH_ACTIONS } from '../../shared/constants/app';
import { mapCsvHeader, parseCsv, type CsvField } from './csv';

export class DuplicateProspectError extends AppError {
  constructor(readonly existing: ProspectRecord) {
    super('DUPLICATE_PROSPECT', `A prospect with this LinkedIn profile already exists (${existing.fullName || existing.linkedinProfileUrl}).`);
    this.name = 'DuplicateProspectError';
  }
}

const MAX_CSV_ROWS = 5000;

/**
 * Prospect records. Identity is the normalised LinkedIn profile URL; every
 * create path (manual, CSV) goes through the same validation + dedupe.
 * Nothing here touches LinkedIn: Phase 3 does not scrape or crawl.
 */
export class ProspectService {
  constructor(
    private readonly repo: ProspectRepository,
    private readonly activity: ActivityService
  ) {}

  get(id: number): ProspectRecord {
    const p = this.repo.get(id);
    if (!p) throw new NotFoundError(`Prospect #${id} was not found.`);
    return p;
  }

  list(query: Partial<ProspectListQuery> = {}): ProspectListResult {
    const parsed = ProspectListQuerySchema.safeParse(query);
    if (!parsed.success) throw new ValidationError('Invalid prospect query.', parsed.error.issues.map((i) => i.message));
    return this.repo.list(parsed.data);
  }

  /** Validate, normalise, dedupe and insert one prospect. */
  create(input: unknown): ProspectRecord {
    const data = this.validate(input);
    const created = this.insertUnique(data);
    this.activity.info('linkedin', OUTREACH_ACTIONS.PROSPECT_CREATED, `Prospect added: ${created.fullName || created.linkedinProfileUrl}.`, {
      entityType: 'prospect',
      entityId: String(created.id),
      metadata: { prospectId: created.id, source: created.source, url: created.linkedinProfileUrl }
    });
    return created;
  }

  update(id: number, input: unknown): ProspectRecord {
    const parsed = ProspectUpdateSchema.safeParse(input);
    if (!parsed.success) {
      throw new ValidationError('Prospect contains invalid values.', parsed.error.issues.map((i) => `${i.path.join('.') || 'value'}: ${i.message}`));
    }
    const existing = this.get(id);
    const update = { ...parsed.data };
    if ((update.firstName !== undefined || update.lastName !== undefined) && update.fullName === undefined) {
      const first = update.firstName ?? existing.firstName;
      const last = update.lastName ?? existing.lastName;
      if (!existing.fullName || existing.fullName === `${existing.firstName} ${existing.lastName}`.trim()) {
        update.fullName = `${first} ${last}`.trim();
      }
    }
    const saved = this.repo.update(id, update);
    if (!saved) throw new NotFoundError(`Prospect #${id} was not found.`);
    const fields = Object.keys(parsed.data);
    this.activity.info('linkedin', OUTREACH_ACTIONS.PROSPECT_UPDATED, `Prospect updated (${fields.join(', ')}).`, {
      entityType: 'prospect',
      entityId: String(id),
      metadata: { prospectId: id, fields }
    });
    return saved;
  }

  /**
   * CSV import. Each row is validated independently; invalid rows and
   * duplicates are counted and reported, never thrown, so one bad line can
   * not abort the file. Duplicates inside the same file are also caught.
   */
  importCsv(csvText: string, fileName?: string): CsvImportSummary {
    const summary: CsvImportSummary = { imported: 0, duplicates: 0, invalid: 0, rows: 0, errors: [], recognisedColumns: [] };
    const parsed = parseCsv(csvText);
    const columns = mapCsvHeader(parsed.header);
    summary.recognisedColumns = Object.keys(columns);
    if (columns.linkedinProfileUrl === undefined) {
      throw new ValidationError('The CSV header has no LinkedIn profile URL column.', [
        'Add a column named linkedinProfileUrl (or linkedin_url / profile / url).',
        `Columns found: ${parsed.header.join(', ') || '(none)'}`
      ]);
    }
    if (parsed.rows.length > MAX_CSV_ROWS) {
      throw new ValidationError(`The CSV has ${parsed.rows.length} rows; the maximum per import is ${MAX_CSV_ROWS}.`);
    }

    const seenInFile = new Set<string>();
    const cell = (cells: string[], field: CsvField): string => {
      const idx = columns[field];
      return idx === undefined ? '' : (cells[idx] ?? '').trim();
    };

    for (const row of parsed.rows) {
      summary.rows++;
      const candidate = {
        linkedinProfileUrl: cell(row.cells, 'linkedinProfileUrl'),
        firstName: cell(row.cells, 'firstName'),
        lastName: cell(row.cells, 'lastName'),
        fullName: cell(row.cells, 'fullName'),
        companyName: cell(row.cells, 'companyName'),
        jobTitle: cell(row.cells, 'jobTitle'),
        industry: cell(row.cells, 'industry'),
        location: cell(row.cells, 'location'),
        notes: cell(row.cells, 'notes'),
        source: 'csv' as const
      };
      const validated = ProspectCreateSchema.safeParse(candidate);
      if (!validated.success) {
        summary.invalid++;
        if (summary.errors.length < 200) summary.errors.push({ line: row.line, reason: validated.error.issues[0]?.message ?? 'Invalid row.' });
        continue;
      }
      const data = this.fillNames(validated.data);
      if (seenInFile.has(data.linkedinProfileUrl)) {
        summary.duplicates++;
        if (summary.errors.length < 200) summary.errors.push({ line: row.line, reason: 'Duplicate of an earlier row in this file.' });
        continue;
      }
      seenInFile.add(data.linkedinProfileUrl);
      try {
        this.insertUnique(data);
        summary.imported++;
      } catch (err) {
        if (err instanceof DuplicateProspectError) {
          summary.duplicates++;
          if (summary.errors.length < 200) summary.errors.push({ line: row.line, reason: 'Already in the prospect list.' });
        } else {
          summary.invalid++;
          if (summary.errors.length < 200) summary.errors.push({ line: row.line, reason: err instanceof AppError ? err.userMessage : 'Could not save this row.' });
        }
      }
    }

    this.activity.info(
      'linkedin',
      OUTREACH_ACTIONS.PROSPECT_IMPORTED,
      `CSV import${fileName ? ` (${fileName})` : ''}: ${summary.imported} imported, ${summary.duplicates} duplicate(s), ${summary.invalid} invalid of ${summary.rows} row(s).`,
      { metadata: { fileName: fileName ?? null, ...summary, errors: summary.errors.slice(0, 20) } }
    );
    return summary;
  }

  // ---------------------------------------------------------------------------

  private validate(input: unknown): ProspectCreate {
    const parsed = ProspectCreateSchema.safeParse(input);
    if (!parsed.success) {
      throw new ValidationError('Prospect contains invalid values.', parsed.error.issues.map((i) => `${i.path.join('.') || 'value'}: ${i.message}`));
    }
    return this.fillNames(parsed.data);
  }

  /** Derive fullName from first/last (or the reverse) so both are always usable for verification. */
  private fillNames(data: ProspectCreate): ProspectCreate {
    const out = { ...data };
    if (!out.fullName && (out.firstName || out.lastName)) out.fullName = `${out.firstName} ${out.lastName}`.trim();
    if (out.fullName && !out.firstName && !out.lastName) {
      const parts = out.fullName.split(/\s+/);
      out.firstName = parts[0] ?? '';
      out.lastName = parts.slice(1).join(' ');
    }
    return out;
  }

  private insertUnique(data: ProspectCreate): ProspectRecord {
    const existing = this.repo.getByUrl(data.linkedinProfileUrl);
    if (existing) throw new DuplicateProspectError(existing);
    try {
      return this.repo.insert(data);
    } catch (err) {
      // Unique index race (should not happen with a single writer) - surface as a duplicate, never as a crash.
      if (err instanceof Error && /UNIQUE constraint failed/i.test(err.message)) {
        const again = this.repo.getByUrl(data.linkedinProfileUrl);
        if (again) throw new DuplicateProspectError(again);
      }
      throw err;
    }
  }
}
