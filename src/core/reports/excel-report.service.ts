import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ExcelJS from 'exceljs';
import type { SettingsService } from '../settings/settings.service';
import type { DiscoveryService, DiscoveryReportWriter } from '../discovery/discovery.service';
import type { BusinessLead, DiscoveryJob, DiscoveryPlatform, LeadFilter, LeadVerification, PropertyLead, SourceRunResult } from '../../shared/types/discovery';
import { OPENING_ACTIONABLE, PROPERTY_ACTIONABLE } from '../../shared/types/discovery';
import { getZonedParts } from '../../shared/utils/time';
import { OPENING_STATUS_LABEL, PROPERTY_KIND_LABEL, UNKNOWN, VERIFICATION_LABEL, businessCategoryLabel, propertyLeadKind, zonedStamp, type ZonedStamp } from '../../shared/utils/leads';
import { ValidationError } from '../errors';

export interface ReportCounts {
  realEstate: number;
  businesses: number;
  highPriority: number;
  sources: number;
  jobs: number;
}

/** Excel's hard limit per cell. */
const MAX_CELL = 32_767;
const HEADER_FILL: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F3A5F' } };

type CellFormat = 'date' | 'time' | 'datetime' | 'percent';
type Column = [header: string, width: number, format?: CellFormat];
const NUM_FMT: Record<CellFormat, string> = { date: 'yyyy-mm-dd', time: 'hh:mm', datetime: 'yyyy-mm-dd hh:mm', percent: '0%' };
const PLATFORM_NAME: Record<DiscoveryPlatform, string> = { facebook: 'Facebook', instagram: 'Instagram', reddit: 'Reddit', manual: 'Manual import' };

/** A real Excel date (no time part) for a YYYY-MM-DD wall-clock date. */
const dateValue = (ymd: string): Date => new Date(`${ymd}T00:00:00.000Z`);
/** A real Excel time: the fraction of a day for HH:MM. */
const timeValue = (hhmm: string): number => {
  const [h, m] = hhmm.split(':').map(Number);
  return (h * 60 + m) / 1440;
};
const excerpt = (text: string | null, max = 400): string => {
  const t = (text ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/**
 * Text as a STRING cell: XML-invalid control characters removed, Excel's
 * length limit respected. Strings are never written as formulas (exceljs only
 * writes a formula for an explicit { formula } value), so a post beginning
 * with "=", "+", "-" or "@" stays inert text.
 */
export function cellText(v: string | null | undefined): string {
  if (v === null || v === undefined) return '';
  // eslint-disable-next-line no-control-regex
  const clean = String(v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '');
  return clean.length > MAX_CELL ? `${clean.slice(0, MAX_CELL - 1)}…` : clean;
}

/** Only real web links become clickable; anything else (javascript:, file:, data:) stays plain text. */
export function safeLink(url: string | null | undefined): ExcelJS.CellHyperlinkValue | string {
  if (!url) return '';
  try {
    const u = new URL(url);
    if (u.protocol === 'https:' || u.protocol === 'http:') return { text: cellText(url), hyperlink: u.toString() };
  } catch {
    // fall through
  }
  return cellText(url);
}

/**
 * The lead workbook (five sheets): Real Estate Leads, New Business Openings,
 * High Priority Leads, Source Summary, Search History. Built only from stored
 * discovery data for the requested filter - an empty period gives empty
 * sheets with headers, never sample rows.
 */
export class ExcelReportService implements DiscoveryReportWriter {
  constructor(
    private readonly deps: {
      discovery: DiscoveryService;
      settings: SettingsService;
      now?: () => Date;
    }
  ) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /** ISO instant -> a Date whose wall clock is the business-timezone time (Excel has no time zones). */
  private localDate(iso: string | null): Date | null {
    if (!iso) return null;
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return null;
    const p = getZonedParts(d, this.deps.settings.get('businessTimezone'));
    return new Date(Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute));
  }

  async build(filter: LeadFilter): Promise<{ buffer: Buffer; counts: ReportCounts }> {
    if (filter.from && filter.to && filter.from > filter.to) throw new ValidationError('The start date is after the end date.');
    const tz = this.deps.settings.get('businessTimezone');
    const big = { ...filter, limit: 100_000, offset: 0 };
    // Both lead types by default; "Export Real Estate Leads" / "Export New Business Leads" leave the other sheet empty (headers only).
    const types = filter.leadTypes?.length ? filter.leadTypes : ['property', 'business'];
    const realEstate = types.includes('property') ? this.deps.discovery.listPropertyLeads(big).items.filter((l) => PROPERTY_ACTIONABLE.includes(l.category)) : [];
    const businesses = types.includes('business') ? this.deps.discovery.listBusinessLeads(big).items : [];
    const q = this.deps.discovery.toLeadQuery(filter);
    // Search History / Source Summary describe the research behind this export: the jobs in the discovery window,
    // or - for a publication-date or selected-leads export - exactly the jobs that found the exported leads.
    const byLeads = filter.dateField === 'published' || Boolean(filter.ids?.length);
    const leadJobs = new Set([...realEstate, ...businesses].map((l) => l.jobId).filter((id): id is number => id !== null));
    const jobs = byLeads ? this.deps.discovery.listJobs({ limit: 10_000 }).filter((j) => leadJobs.has(j.id)) : this.deps.discovery.listJobs({ fromIso: q.fromIso, toIso: q.toIso, limit: 10_000 });

    const wb = new ExcelJS.Workbook();
    wb.creator = 'LinkProspect Agent';
    wb.created = this.now();
    wb.title = 'LinkProspect lead report';

    const stamp = (iso: string | null): ZonedStamp => zonedStamp(iso, tz);
    // Mandatory lead columns, in the order the client asked for; extra detail follows.
    const leadHead: Column[] = [
      ['Lead ID', 10], ['Date discovered', 14, 'date'], ['Time discovered', 10, 'time'], ['Publication date', 14, 'date'], ['Publication time', 11, 'time'], ['Publication timezone', 24],
      ['Platform', 11], ['Person or business', 26], ['Category', 26], ['Emirate', 13], ['Area', 18], ['Lead details', 46], ['Evidence', 60], ['Original post link', 45],
      ['Confidence', 11, 'percent'], ['Verification status', 26], ['Research run ID', 14]
    ];
    const timeCells = (iso: string | null, known: boolean): [Date | string, number | string] => {
      const t = stamp(iso);
      return known && t.date && t.time ? [dateValue(t.date), timeValue(t.time)] : [UNKNOWN, UNKNOWN];
    };
    const zoneCell = (iso: string | null): string => stamp(iso).zone ?? UNKNOWN;

    const re = this.sheet(wb, 'Real Estate Leads', [...leadHead, ['Buy or rent', 11], ['Property type', 14], ['Bedrooms', 10], ['Budget', 16], ['Move-in', 16], ['Score', 8], ['Lead status', 11], ['Mentions', 9]]);
    for (const l of realEstate) {
      this.addRow(re, [
        l.code, ...timeCells(l.discoveredAt, true), ...timeCells(l.postedAt, Boolean(l.postedAt)), zoneCell(l.postedAt),
        PLATFORM_NAME[l.platform], cellText(l.author), PROPERTY_KIND_LABEL[propertyLeadKind(l)], cellText(l.city), cellText(l.area), cellText(l.requirements ?? excerpt(l.postText)), cellText(l.evidence), safeLink(l.sourceUrl) || UNKNOWN,
        l.confidence ?? '', VERIFICATION_LABEL[l.verification], l.researchRunCode ?? '',
        l.intent === 'BUY' ? 'Buy' : l.intent === 'RENT' ? 'Rent' : '', cellText(l.propertyType), cellText(l.bedrooms), cellText(l.budget), cellText(l.moveIn), l.score, l.status, l.mentions
      ]);
    }

    const nb = this.sheet(wb, 'New Business Openings', [...leadHead, ['Opening status', 26], ['Opening date', 16], ['Posted by', 22], ['Public website', 34], ['Social profile', 34], ['Score', 8], ['Lead status', 11], ['Mentions', 9]]);
    for (const b of businesses) {
      this.addRow(nb, [
        b.code, ...timeCells(b.discoveredAt, true), ...timeCells(b.postedAt, Boolean(b.postedAt)), zoneCell(b.postedAt),
        PLATFORM_NAME[b.platform], cellText(b.businessName), businessCategoryLabel(b), cellText(b.city), cellText(b.area), cellText(excerpt(b.postText) || b.evidence), cellText(b.evidence), safeLink(b.sourceUrl) || UNKNOWN,
        b.confidence ?? '', VERIFICATION_LABEL[b.verification], b.researchRunCode ?? '',
        OPENING_STATUS_LABEL[b.openingStatus], cellText(b.openingDate), cellText(b.author), safeLink(b.website), safeLink(b.socialProfile), b.score, b.status, b.mentions
      ]);
    }

    const high = this.highPriority(realEstate, businesses);
    const hp = this.sheet(wb, 'High Priority Leads', [
      ['Type', 13], ['Lead ID', 10], ['Score', 8], ['Summary', 46], ['Emirate', 13], ['Area', 18], ['Platform', 11], ['Publication date', 14, 'date'], ['Publication time', 11, 'time'], ['Publication timezone', 24],
      ['Original post link', 45], ['Evidence', 60], ['Date discovered', 14, 'date'], ['Time discovered', 10, 'time'], ['Verification status', 26], ['Lead status', 11]
    ]);
    for (const h of high) {
      this.addRow(hp, [h.type, h.code, h.score, cellText(h.summary), cellText(h.city), cellText(h.area), PLATFORM_NAME[h.platform as DiscoveryPlatform] ?? h.platform, ...timeCells(h.postedAt, Boolean(h.postedAt)), zoneCell(h.postedAt), safeLink(h.sourceUrl) || UNKNOWN, cellText(h.evidence), ...timeCells(h.discoveredAt, true), VERIFICATION_LABEL[h.verification], h.status]);
    }

    const sources = this.sourceSummary(jobs);
    const ss = this.sheet(wb, 'Source Summary', [['Source', 34], ['Platform', 11], ['Current health', 15], ['Runs', 7], ['Retrieved', 10], ['New posts', 10], ['Duplicates', 11], ['Qualified leads', 15], ['Failed runs', 11], ['Last error', 60], ['Last success', 17, 'datetime']]);
    for (const s of sources) this.addRow(ss, [cellText(s.name), PLATFORM_NAME[s.platform as DiscoveryPlatform] ?? s.platform, s.health, s.runs, s.retrieved, s.newPosts, s.duplicates, s.qualified, s.failedRuns, cellText(s.lastError), this.localDate(s.lastSuccessAt)]);

    const sh = this.sheet(wb, 'Search History', [['Job ID', 9], ['Started', 17, 'datetime'], ['Trigger', 10], ['Platform', 11], ['Sources', 46], ['Categories', 30], ['Duration (s)', 12], ['Retrieved', 10], ['New posts', 10], ['Duplicates', 11], ['Classified', 11], ['Qualified', 10], ['Property leads', 14], ['Business leads', 14], ['Status', 11], ['Errors', 60], ['Research run ID', 14]]);
    for (const j of jobs) {
      const duration = j.finishedAt ? Math.round((Date.parse(j.finishedAt) - Date.parse(j.startedAt)) / 1000) : null;
      const platform = typeof j.params?.platform === 'string' ? PLATFORM_NAME[j.params.platform as DiscoveryPlatform] ?? j.params.platform : j.trigger === 'import' ? 'Manual import' : 'All enabled sources';
      // The categories the job actually searched for (AI research stores them); older jobs searched every category.
      const cats = Array.isArray(j.params?.categories) && j.params.categories.length ? (j.params.categories as string[]).map((c) => c.replace(/_/g, ' ')).join(', ') : 'All property demand and business opening categories';
      this.addRow(sh, [j.code, this.localDate(j.startedAt), j.trigger, platform, cellText(j.sourceResults.map((r) => r.name).join('; ')), cellText(cats), duration, j.retrieved, j.newPosts, j.duplicates, j.classified, j.qualified, j.propertyLeads, j.businessLeads, j.status, cellText(j.errors.join(' | ')), researchRunOf(j)]);
    }

    for (const ws of [re, nb, hp, ss, sh]) this.finish(ws, tz);
    const buffer = Buffer.from(await wb.xlsx.writeBuffer());
    return { buffer, counts: { realEstate: realEstate.length, businesses: businesses.length, highPriority: high.length, sources: sources.length, jobs: jobs.length } };
  }

  async writeFile(path: string, filter: LeadFilter): Promise<ReportCounts> {
    if (!/\.xlsx$/i.test(path)) throw new ValidationError('The file name must end in .xlsx.');
    const { buffer, counts } = await this.build(filter);
    writeFileSync(path, buffer);
    return counts;
  }

  /** Daily automatic report; never overwrites an existing file. */
  async writeDailyReport(businessDate: string, folder: string): Promise<string> {
    const dir = resolve(folder);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    let path = join(dir, `LinkProspect-Leads-${businessDate}.xlsx`);
    for (let i = 2; existsSync(path); i++) path = join(dir, `LinkProspect-Leads-${businessDate}-${i}.xlsx`);
    await this.writeFile(path, { from: businessDate, to: businessDate });
    return path;
  }

  private readonly formats = new WeakMap<ExcelJS.Worksheet, (CellFormat | undefined)[]>();

  private sheet(wb: ExcelJS.Workbook, name: string, columns: Column[]): ExcelJS.Worksheet {
    const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = columns.map(([header, width]) => ({ header, width }));
    this.formats.set(ws, columns.map((c) => c[2]));
    const head = ws.getRow(1);
    head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    head.fill = HEADER_FILL;
    head.alignment = { vertical: 'middle' };
    head.height = 20;
    return ws;
  }

  /** Add a data row and give its date / time / percentage cells their Excel number format. */
  private addRow(ws: ExcelJS.Worksheet, values: unknown[]): void {
    const row = ws.addRow(values);
    (this.formats.get(ws) ?? []).forEach((fmt, i) => {
      const cell = row.getCell(i + 1);
      if (!fmt || typeof cell.value === 'string' || cell.value === null) return;
      cell.numFmt = NUM_FMT[fmt];
    });
  }

  private finish(ws: ExcelJS.Worksheet, tz: string): void {
    const cols = ws.columnCount;
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: Math.max(1, ws.rowCount), column: cols } };
    ws.eachRow((row, n) => {
      if (n === 1) return;
      row.eachCell((cell) => {
        if (cell.value instanceof Date && !cell.numFmt) cell.numFmt = NUM_FMT.datetime;
        if (typeof cell.value === 'object' && cell.value && 'hyperlink' in cell.value) cell.font = { color: { argb: 'FF0563C1' }, underline: true };
        cell.alignment = { vertical: 'top', wrapText: typeof cell.value === 'string' && cell.value.length > 40 };
      });
    });
    // Time-zone note as a header comment (not a data row, so filters stay clean).
    ws.getCell('A1').note = `Times are shown in ${tz}. Publication date/time is when the post was published ("Unknown" when the platform did not show it); discovery date/time is when LinkProspect found it. Generated from stored research data only.`;
  }

  private highPriority(realEstate: PropertyLead[], businesses: BusinessLead[]): { type: string; code: string; score: number; summary: string; city: string | null; area: string | null; platform: string; sourceUrl: string | null; evidence: string | null; discoveredAt: string; postedAt: string | null; verification: LeadVerification; status: string }[] {
    const rows = [
      ...realEstate.filter((l) => l.highPriority).map((l) => ({ type: 'Real estate', code: l.code, score: l.score, summary: `${PROPERTY_KIND_LABEL[propertyLeadKind(l)]}${l.requirements ? ` - ${l.requirements}` : ''}`, city: l.city, area: l.area, platform: l.platform, sourceUrl: l.sourceUrl, evidence: l.evidence, discoveredAt: l.discoveredAt, postedAt: l.postedAt, verification: l.verification, status: l.status })),
      ...businesses.filter((b) => b.highPriority && OPENING_ACTIONABLE.includes(b.openingStatus)).map((b) => ({ type: 'New business', code: b.code, score: b.score, summary: `${b.businessName} - ${OPENING_STATUS_LABEL[b.openingStatus]} (${businessCategoryLabel(b)})`, city: b.city, area: b.area, platform: b.platform, sourceUrl: b.sourceUrl, evidence: b.evidence, discoveredAt: b.discoveredAt, postedAt: b.postedAt, verification: b.verification, status: b.status }))
    ];
    return rows.sort((a, b) => b.score - a.score || b.discoveredAt.localeCompare(a.discoveredAt));
  }

  private sourceSummary(jobs: DiscoveryJob[]): { name: string; platform: string; health: string; runs: number; retrieved: number; newPosts: number; duplicates: number; qualified: number; failedRuns: number; lastError: string | null; lastSuccessAt: string | null }[] {
    const current = new Map(this.deps.discovery.listSources().map((s) => [s.id, s]));
    const agg = new Map<string, { name: string; platform: string; health: string; runs: number; retrieved: number; newPosts: number; duplicates: number; qualified: number; failedRuns: number; lastError: string | null; lastSuccessAt: string | null }>();
    // Oldest first so "last error" is the newest one.
    for (const job of [...jobs].reverse()) {
      for (const r of job.sourceResults as SourceRunResult[]) {
        const key = `${r.sourceId ?? 'x'}|${r.name}`;
        const src = r.sourceId ? current.get(r.sourceId) : undefined;
        const a = agg.get(key) ?? { name: r.name, platform: r.platform, health: src?.health ?? r.health, runs: 0, retrieved: 0, newPosts: 0, duplicates: 0, qualified: 0, failedRuns: 0, lastError: null, lastSuccessAt: src?.lastSuccessAt ?? null };
        a.runs++;
        a.retrieved += r.retrieved;
        a.newPosts += r.newPosts;
        a.duplicates += r.duplicates;
        a.qualified += r.qualified;
        if (r.error) {
          a.failedRuns++;
          a.lastError = r.error;
        }
        agg.set(key, a);
      }
    }
    // Configured sources that have not run in this period still appear, with their current health.
    for (const s of current.values()) {
      if (![...agg.keys()].some((k) => k.startsWith(`${s.id}|`))) agg.set(`${s.id}|${s.name}`, { name: s.name, platform: s.platform, health: s.health, runs: 0, retrieved: 0, newPosts: 0, duplicates: 0, qualified: 0, failedRuns: 0, lastError: s.healthDetail, lastSuccessAt: s.lastSuccessAt });
    }
    return [...agg.values()].sort((a, b) => a.platform.localeCompare(b.platform) || a.name.localeCompare(b.name));
  }
}

/** The research run a discovery job belongs to: the AI research code (AR-n) when it has one, else the job's own code. */
export function researchRunOf(job: Pick<DiscoveryJob, 'code' | 'params'>): string {
  const code = job.params?.researchRunCode;
  return typeof code === 'string' && code ? code : job.code;
}
