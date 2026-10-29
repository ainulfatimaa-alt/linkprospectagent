import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import { createHarness, type Harness } from './helpers/outreach-harness';
import { cellText, safeLink } from '../src/core/reports/excel-report.service';

/**
 * The Excel workbook is generated from leads imported through the normal
 * pipeline (rules classification, temporary database) and read back with
 * exceljs to check what a client would open.
 */

const NOW = '2026-10-26T08:00:00.000Z';
let h: Harness;
let dir: string;
beforeEach(() => {
  h = createHarness({ groqKey: null, nowIso: NOW });
  dir = mkdtempSync(join(tmpdir(), 'lp-xlsx-'));
});
afterEach(async () => {
  await h.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

async function read(path: string): Promise<ExcelJS.Workbook> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(path);
  return wb;
}
const headers = (ws: ExcelJS.Worksheet): string[] => (ws.getRow(1).values as unknown[]).slice(1).map(String);

const SAMPLE = [
  { platform: 'facebook' as const, url: 'https://www.facebook.com/groups/dxb/posts/1', text: 'Looking for a 2BR apartment to rent in JLT, Dubai, budget AED 95k, moving in December' },
  { platform: 'manual' as const, url: null, text: '=HYPERLINK("http://evil.example","click") looking for a villa to rent in Mirdif, Dubai' },
  { platform: 'instagram' as const, url: 'https://www.instagram.com/p/xyz/', text: 'Bloom Cafe opening soon in Al Barsha, Dubai! https://bloomcafe.ae' }
];

describe('Excel lead workbook', () => {
  it('has exactly the five required sheets with headers, frozen header row and filters', async () => {
    await h.ctx.discovery.importPosts(SAMPLE);
    const path = join(dir, 'leads.xlsx');
    const counts = await h.ctx.reports.writeFile(path, { from: '2026-10-26', to: '2026-10-26' });
    expect(counts.realEstate).toBe(2);
    expect(counts.businesses).toBe(1);
    const wb = await read(path);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Real Estate Leads', 'New Business Openings', 'High Priority Leads', 'Source Summary', 'Search History']);
    const re = wb.getWorksheet('Real Estate Leads')!;
    // The client's mandatory lead columns come first, in this order, on both lead sheets.
    const mandatory = ['Lead ID', 'Date discovered', 'Time discovered', 'Publication date', 'Publication time', 'Publication timezone', 'Platform', 'Person or business', 'Category', 'Emirate', 'Area', 'Lead details', 'Evidence', 'Original post link', 'Confidence', 'Verification status', 'Research run ID'];
    expect(headers(re)).toEqual([...mandatory, 'Buy or rent', 'Property type', 'Bedrooms', 'Budget', 'Move-in', 'Score', 'Lead status', 'Mentions']);
    expect(headers(wb.getWorksheet('New Business Openings')!)).toEqual([...mandatory, 'Opening status', 'Opening date', 'Posted by', 'Public website', 'Social profile', 'Score', 'Lead status', 'Mentions']);
    expect(headers(wb.getWorksheet('High Priority Leads')!)).toEqual(expect.arrayContaining(['Publication date', 'Publication time', 'Publication timezone', 'Original post link']));
    expect(headers(wb.getWorksheet('Search History')!)).toContain('Job ID');
    for (const ws of wb.worksheets) {
      expect(ws.views[0]).toMatchObject({ state: 'frozen', ySplit: 1 });
      expect(ws.autoFilter).toBeTruthy();
      expect(ws.getRow(1).font?.bold).toBe(true);
    }
  });

  it('dates are real date cells, URLs are clickable links, data rows match the leads', async () => {
    await h.ctx.discovery.importPosts(SAMPLE);
    const path = join(dir, 'leads.xlsx');
    await h.ctx.reports.writeFile(path, {});
    const re = (await read(path)).getWorksheet('Real Estate Leads')!;
    const rows: ExcelJS.Row[] = [];
    re.eachRow((row, n) => n > 1 && rows.push(row));
    const jlt = rows.find((r) => r.getCell(11).value === 'JLT')!;
    // Discovery date and time are real Excel date / time cells in Asia/Dubai (08:00Z = 12:00 GST).
    expect(jlt.getCell(2).value).toBeInstanceOf(Date);
    expect(jlt.getCell(2).numFmt).toBe('yyyy-mm-dd');
    expect((jlt.getCell(2).value as Date).toISOString().slice(0, 10)).toBe('2026-10-26');
    expect(jlt.getCell(3).numFmt).toBe('hh:mm');
    // A real Excel time value (day fraction); exceljs reads it back as a time of day on Excel's epoch date.
    expect((jlt.getCell(3).value as Date).toISOString()).toBe('1899-12-30T12:00:00.000Z');
    // The imported post had no publication date: it is "Unknown", never the discovery time.
    expect(jlt.getCell(4).value).toBe('Unknown');
    expect(jlt.getCell(5).value).toBe('Unknown');
    expect(jlt.getCell(6).value).toBe('Unknown');
    expect(jlt.getCell(7).value).toBe('Facebook');
    expect(jlt.getCell(9).value).toBe('Apartment renter');
    expect(jlt.getCell(10).value).toBe('Dubai');
    expect(jlt.getCell(14).value).toMatchObject({ hyperlink: 'https://www.facebook.com/groups/dxb/posts/1' });
    expect(jlt.getCell(16).value).toBe('Unverified – keyword rules only');
    expect(jlt.getCell(18).value).toBe('Rent');
    expect(jlt.getCell(21).value).toBe('AED 95k');
    const nb = (await read(path)).getWorksheet('New Business Openings')!;
    expect(nb.getRow(2).getCell(8).value).toBe('Bloom Cafe');
    expect(nb.getRow(2).getCell(9).value).toBe('Café');
    expect(nb.getRow(2).getCell(18).value).toBe('Opening soon');
    expect(nb.getRow(2).getCell(21).value).toMatchObject({ hyperlink: 'https://bloomcafe.ae/' });
  });

  it('formula injection: text starting with "=" stays an inert string; no cell in the workbook is a formula', async () => {
    await h.ctx.discovery.importPosts(SAMPLE);
    const path = join(dir, 'leads.xlsx');
    await h.ctx.reports.writeFile(path, {});
    const wb = await read(path);
    let formulas = 0;
    let injected = false;
    wb.eachSheet((ws) =>
      ws.eachRow((row) =>
        row.eachCell((cell) => {
          if (cell.type === ExcelJS.ValueType.Formula || (typeof cell.value === 'object' && cell.value && 'formula' in cell.value)) formulas++;
          if (typeof cell.value === 'string' && cell.value.startsWith('=HYPERLINK')) {
            injected = true;
            expect(cell.type).toBe(ExcelJS.ValueType.String);
          }
        })
      )
    );
    expect(formulas).toBe(0);
    expect(injected).toBe(true); // the evidence quote kept the text, as plain text
  });

  it('special characters and control characters are safe; only http(s) links are clickable', () => {
    expect(cellText('Arabic: شقة للإيجار في دبي ✓ emoji 🏠')).toBe('Arabic: شقة للإيجار في دبي ✓ emoji 🏠');
    expect(cellText('bad\u0000chars\u0007here')).toBe('badcharshere');
    expect(cellText('x'.repeat(40_000)).length).toBe(32_767);
    expect(safeLink('javascript:alert(1)')).toBe('javascript:alert(1)');
    expect(safeLink('file:///C:/Windows/system32')).toBe('file:///C:/Windows/system32');
    expect(safeLink('https://example.com/a b')).toMatchObject({ hyperlink: 'https://example.com/a%20b' });
  });

  it('empty results give five sheets with headers and no rows (no sample data)', async () => {
    const path = join(dir, 'empty.xlsx');
    const counts = await h.ctx.reports.writeFile(path, { from: '2026-01-01', to: '2026-01-02' });
    expect(counts).toMatchObject({ realEstate: 0, businesses: 0, highPriority: 0, jobs: 0 });
    const wb = await read(path);
    for (const name of ['Real Estate Leads', 'New Business Openings', 'High Priority Leads', 'Search History']) expect(wb.getWorksheet(name)!.actualRowCount, name).toBe(1);
  });

  it('handles a large dataset (2,000 leads) in reasonable time', async () => {
    const items = Array.from({ length: 2000 }, (_, i) => ({ platform: 'manual' as const, url: `https://example.com/post/${i}`, text: `Looking for a ${1 + (i % 4)}BR apartment to rent in JVC, Dubai, budget AED ${60 + i}k ref ${i}` }));
    await h.ctx.discovery.importPosts(items);
    const started = Date.now();
    const path = join(dir, 'big.xlsx');
    const counts = await h.ctx.reports.writeFile(path, {});
    expect(counts.realEstate).toBe(2000);
    expect(Date.now() - started).toBeLessThan(30_000);
    expect((await read(path)).getWorksheet('Real Estate Leads')!.actualRowCount).toBe(2001);
  }, 60_000);

  it('filters: high priority only, platform, city and category are honoured', async () => {
    await h.ctx.discovery.importPosts([...SAMPLE, { platform: 'manual', url: null, text: 'We need a 2BR apartment to rent in Al Nahda, Sharjah' }]);
    const path = join(dir, 'f.xlsx');
    expect((await h.ctx.reports.writeFile(path, { city: 'Sharjah' })).realEstate).toBe(1);
    expect((await h.ctx.reports.writeFile(path, { platforms: ['facebook'] })).realEstate).toBe(1);
    expect((await h.ctx.reports.writeFile(path, { category: 'PROPERTY_BUYER' })).realEstate).toBe(0);
    h.ctx.settings.update({ discoveryHighPriorityThreshold: 100 }); // rules-only leads are capped at 70
    expect((await h.ctx.reports.writeFile(path, { highPriorityOnly: true })).realEstate).toBe(0);
  });

  it('publication date/time/timezone come from the post, converted to Asia/Dubai; publication filters use them', async () => {
    await h.ctx.discovery.importPosts([
      { platform: 'manual', url: 'https://example.com/a', text: 'Looking for a 1BR apartment to rent in JVC, Dubai', postedAt: '2026-10-25T21:30:00Z' },
      { platform: 'manual', url: 'https://example.com/b', text: 'We need a villa to rent in Mirdif, Dubai, urgently', postedAt: '2026-10-20T06:00:00Z' }
    ]);
    const path = join(dir, 'p.xlsx');
    await h.ctx.reports.writeFile(path, {});
    const re = (await read(path)).getWorksheet('Real Estate Leads')!;
    const rows: ExcelJS.Row[] = [];
    re.eachRow((row, n) => n > 1 && rows.push(row));
    const jvc = rows.find((r) => r.getCell(11).value === 'JVC')!;
    // 21:30Z on the 25th is 01:30 on the 26th in Dubai.
    expect((jvc.getCell(4).value as Date).toISOString().slice(0, 10)).toBe('2026-10-26');
    expect((jvc.getCell(5).value as Date).toISOString()).toBe('1899-12-30T01:30:00.000Z');
    expect(jvc.getCell(6).value).toBe('Asia/Dubai (UTC+04:00)');
    // Both were discovered today, but only one was PUBLISHED today.
    expect((await h.ctx.reports.writeFile(path, { from: '2026-10-26', to: '2026-10-26' })).realEstate).toBe(2);
    expect((await h.ctx.reports.writeFile(path, { from: '2026-10-26', to: '2026-10-26', dateField: 'published' })).realEstate).toBe(1);
    expect((await h.ctx.reports.writeFile(path, { from: '2026-10-19', to: '2026-10-21', dateField: 'published' })).realEstate).toBe(1);
  });

  it('the High Priority sheet lists exactly the high-priority leads (actionable openings only), with their links', async () => {
    await h.ctx.discovery.importPosts(SAMPLE);
    const path = join(dir, 'hp.xlsx');
    const codesOf = (ws: ExcelJS.Worksheet): string[] => {
      const out: string[] = [];
      ws.eachRow((row, n) => n > 1 && out.push(String(row.getCell(2).value)));
      return out.sort();
    };
    // Default threshold (75): rules-only leads are capped below it, so nothing is high priority - and the sheet says so by being empty.
    expect((await h.ctx.reports.writeFile(path, {})).highPriority).toBe(0);
    expect(codesOf((await read(path)).getWorksheet('High Priority Leads')!)).toEqual([]);
    h.ctx.settings.update({ discoveryHighPriorityThreshold: 1 });
    const property = h.ctx.discovery.listPropertyLeads({}).items.filter((l) => l.highPriority);
    const business = h.ctx.discovery.listBusinessLeads({}).items.filter((b) => b.highPriority && ['COMING_SOON', 'NEWLY_OPENED', 'NEW_BRANCH'].includes(b.openingStatus));
    expect(property.length).toBeGreaterThan(0);
    const counts = await h.ctx.reports.writeFile(path, {});
    const ws = (await read(path)).getWorksheet('High Priority Leads')!;
    expect(counts.highPriority).toBe(property.length + business.length);
    expect(codesOf(ws)).toEqual([...property, ...business].map((l) => l.code).sort());
    const jlt = property.find((l) => l.sourceUrl === 'https://www.facebook.com/groups/dxb/posts/1')!;
    let link: unknown = null;
    ws.eachRow((row) => {
      if (row.getCell(2).value === jlt.code) link = row.getCell(11).value;
    });
    expect(link).toMatchObject({ hyperlink: jlt.sourceUrl });
  });

  it('export by lead type, selected leads, verification and property kind', async () => {
    await h.ctx.discovery.importPosts(SAMPLE);
    const path = join(dir, 't.xlsx');
    expect(await h.ctx.reports.writeFile(path, { leadTypes: ['property'] })).toMatchObject({ realEstate: 2, businesses: 0 });
    expect(await h.ctx.reports.writeFile(path, { leadTypes: ['business'] })).toMatchObject({ realEstate: 0, businesses: 1 });
    const wb = await read(path);
    expect(wb.worksheets.length).toBe(5); // still five sheets
    const first = h.ctx.discovery.listPropertyLeads({}).items[0];
    expect((await h.ctx.reports.writeFile(path, { ids: [first.id], leadTypes: ['property'] })).realEstate).toBe(1);
    expect((await h.ctx.reports.writeFile(path, { verification: ['EVIDENCED'] })).realEstate).toBe(0); // rules-only leads are never "verified"
    expect((await h.ctx.reports.writeFile(path, { propertyKind: 'villa_renter' })).realEstate).toBe(1);
    expect((await h.ctx.reports.writeFile(path, { propertyKind: 'office_buyer' })).realEstate).toBe(0);
  });

  it('a group, profile, hashtag or search link is never written as the original post link', async () => {
    await h.ctx.discovery.importPosts([{ platform: 'manual', url: 'https://example.com/x', text: 'Looking for an office to rent in Business Bay, Dubai' }]);
    const repoLead = h.ctx.discovery.listPropertyLeads({}).items[0];
    expect(repoLead.sourceUrl).toBe('https://example.com/x');
    const { isPostPermalink } = await import('../src/shared/utils/leads');
    expect(isPostPermalink('facebook', 'https://www.facebook.com/groups/dxb/')).toBe(false);
    expect(isPostPermalink('facebook', 'https://www.facebook.com/groups/dxb/posts/pfbid02abc/')).toBe(true);
    expect(isPostPermalink('instagram', 'https://www.instagram.com/explore/tags/dubaicafe/')).toBe(false);
    expect(isPostPermalink('instagram', 'https://www.instagram.com/bloomcafe/')).toBe(false);
    expect(isPostPermalink('instagram', 'https://www.instagram.com/p/De1VePUqG_n/')).toBe(true);
    expect(isPostPermalink('reddit', 'https://old.reddit.com/r/dubai/search/?q=flat')).toBe(false);
    expect(isPostPermalink('reddit', 'https://www.reddit.com/r/dubai/comments/1abcde/looking_for_flat/')).toBe(true);
  });

  it('daily reports never overwrite an existing file; non-.xlsx names are refused', async () => {
    const a = await h.ctx.reports.writeDailyReport('2026-10-26', dir);
    const b = await h.ctx.reports.writeDailyReport('2026-10-26', dir);
    expect(a).not.toBe(b);
    expect(readdirSync(dir).sort()).toEqual(['LinkProspect-Leads-2026-10-26-2.xlsx', 'LinkProspect-Leads-2026-10-26.xlsx']);
    await expect(h.ctx.reports.writeFile(join(dir, 'x.csv'), {})).rejects.toThrow(/\.xlsx/);
    expect(existsSync(join(dir, 'x.csv'))).toBe(false);
  });
});
