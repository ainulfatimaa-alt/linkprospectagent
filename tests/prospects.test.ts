import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, JANE, type Harness } from './helpers/outreach-harness';
import { DuplicateProspectError } from '../src/core/prospects/prospect.service';
import { ValidationError } from '../src/core/errors';
import { parseCsv, mapCsvHeader } from '../src/core/prospects/csv';

let h: Harness;
beforeEach(() => {
  h = createHarness();
});
afterEach(async () => {
  await h.cleanup();
});

describe('ProspectService - manual creation', () => {
  it('creates a prospect with a normalised URL, stage 0 and an activity entry', () => {
    const p = h.ctx.prospects.create({ ...JANE, linkedinProfileUrl: 'linkedin.com/in/Jane-Doe-123/?trk=x' });
    expect(p.linkedinProfileUrl).toBe('https://www.linkedin.com/in/jane-doe-123');
    expect(p.conversationStage).toBe(0);
    expect(p.status).toBe('new');
    expect(p.fullName).toBe('Jane Doe');
    const acts = h.ctx.activity.forEntity('prospect', p.id).map((a) => a.action);
    expect(acts).toContain('PROSPECT_CREATED');
  });

  it('derives full name from first/last and vice versa', () => {
    const a = h.ctx.prospects.create({ linkedinProfileUrl: 'linkedin.com/in/a-b-c', firstName: 'Ada', lastName: 'Lovelace' });
    expect(a.fullName).toBe('Ada Lovelace');
    const b = h.ctx.prospects.create({ linkedinProfileUrl: 'linkedin.com/in/d-e-f', fullName: 'Grace Brewster Hopper' });
    expect(b.firstName).toBe('Grace');
    expect(b.lastName).toBe('Brewster Hopper');
  });

  it('blocks duplicates by normalised URL regardless of spelling', () => {
    h.ctx.prospects.create(JANE);
    expect(() => h.ctx.prospects.create({ ...JANE, linkedinProfileUrl: 'http://ae.linkedin.com/in/JANE-DOE-123/?x=1' })).toThrow(DuplicateProspectError);
    expect(h.ctx.prospectRepo.count()).toBe(1);
  });

  it('rejects invalid URLs and unknown fields with readable details', () => {
    expect(() => h.ctx.prospects.create({ ...JANE, linkedinProfileUrl: 'https://www.linkedin.com/company/acme' })).toThrow(ValidationError);
    expect(() => h.ctx.prospects.create({ ...JANE, bogus: 1 } as unknown)).toThrow(ValidationError);
  });

  it('updates notes and names; the URL is immutable', () => {
    const p = h.ctx.prospects.create(JANE);
    const u = h.ctx.prospects.update(p.id, { notes: 'Met at GITEX? No - never claim that.', jobTitle: 'VP Growth' });
    expect(u.notes).toContain('never claim');
    expect(u.jobTitle).toBe('VP Growth');
    expect(() => h.ctx.prospects.update(p.id, { linkedinProfileUrl: 'x' } as unknown)).toThrow(ValidationError);
  });

  it('lists with search and status filters and joins the current message summary', () => {
    h.ctx.prospects.create(JANE);
    h.ctx.prospects.create({ ...JANE, linkedinProfileUrl: 'linkedin.com/in/bob-b', firstName: 'Bob', lastName: 'B', fullName: 'Bob B', companyName: 'Other Co' });
    expect(h.ctx.prospects.list({}).total).toBe(2);
    expect(h.ctx.prospects.list({ search: 'acme' }).items.map((i) => i.fullName)).toEqual(['Jane Doe']);
    expect(h.ctx.prospects.list({ status: 'new' }).total).toBe(2);
    expect(h.ctx.prospects.list({ status: 'messaged' }).total).toBe(0);
    expect(h.ctx.prospects.list({}).items[0].message).toBeNull();
  });
});

describe('CSV parsing', () => {
  it('handles quotes, escaped quotes, CRLF, embedded newlines, BOM and blank lines', () => {
    const csv = '﻿name,url,notes\r\n"Doe, Jane",linkedin.com/in/jane,"said ""hi""\nsecond line"\r\n\r\nBob,linkedin.com/in/bob,\r\n';
    const parsed = parseCsv(csv);
    expect(parsed.header).toEqual(['name', 'url', 'notes']);
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0].cells).toEqual(['Doe, Jane', 'linkedin.com/in/jane', 'said "hi"\nsecond line']);
    expect(parsed.rows[0].line).toBe(2);
    expect(parsed.rows[1].line).toBe(5);
  });

  it('maps header aliases case- and punctuation-insensitively', () => {
    const map = mapCsvHeader(['LinkedIn URL', 'First Name', 'Last_Name', 'Company', 'Title', 'Ignored']);
    expect(map).toEqual({ linkedinProfileUrl: 0, firstName: 1, lastName: 2, companyName: 3, jobTitle: 4 });
  });
});

describe('ProspectService - CSV import', () => {
  const csv = [
    'linkedinProfileUrl,firstName,lastName,companyName,jobTitle,industry,location,notes',
    'https://www.linkedin.com/in/jane-doe-123,Jane,Doe,Acme Fintech,Head of Growth,Fintech,Dubai,',
    'linkedin.com/in/bob-builder,Bob,Builder,BuildCo,CEO,Construction,Abu Dhabi,"Likes ""concrete"" numbers"',
    'https://www.linkedin.com/company/acme,Bad,Row,,,,,',
    'https://www.linkedin.com/in/JANE-DOE-123/?trk=dup,Jane,Doe,Acme,,,,',
    ',Missing,Url,,,,,',
    'linkedin.com/in/carol-c,Carol,C,,,,,'
  ].join('\n');

  it('imports valid rows, counts duplicates (in-file and existing) and invalid rows without aborting', () => {
    h.ctx.prospects.create({ linkedinProfileUrl: 'linkedin.com/in/carol-c', firstName: 'Carol', lastName: 'C' });
    const summary = h.ctx.prospects.importCsv(csv, 'leads.csv');
    expect(summary.rows).toBe(6);
    expect(summary.imported).toBe(2);
    expect(summary.duplicates).toBe(2);
    expect(summary.invalid).toBe(2);
    expect(summary.errors.map((e) => e.line).sort()).toEqual([4, 5, 6, 7]);
    expect(h.ctx.prospectRepo.count()).toBe(3);
    const bob = h.ctx.prospectRepo.getByUrl('https://www.linkedin.com/in/bob-builder');
    expect(bob?.notes).toBe('Likes "concrete" numbers');
    expect(bob?.source).toBe('csv');
    expect(h.ctx.activity.list({ limit: 5, offset: 0, category: 'linkedin' }).items[0].action).toBe('PROSPECT_IMPORTED');
  });

  it('fails clearly when there is no URL column', () => {
    expect(() => h.ctx.prospects.importCsv('name,company\nJane,Acme')).toThrow(ValidationError);
  });

  it('is idempotent: importing the same file twice adds nothing', () => {
    h.ctx.prospects.importCsv(csv);
    const again = h.ctx.prospects.importCsv(csv);
    expect(again.imported).toBe(0);
    expect(again.duplicates).toBe(4);
  });
});
