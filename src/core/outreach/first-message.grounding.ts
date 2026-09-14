import type { ProspectRecord } from '../../shared/types/prospect';

/**
 * Stage-0 grounding: the verified facts a first message may draw on, and
 * whether the connection is old enough to say "we've been connected for a
 * while". Everything here is derived from stored, verified data - never
 * from the model.
 */

/** A connection younger than this may not be described with duration wording ("for a while", "for some time"). */
export const MIN_DAYS_FOR_DURATION_CLAIM = 60;

/** Fact keys the model may cite in `prospectFactsUsed`. */
export const FACT_KEYS = ['firstName', 'lastName', 'fullName', 'jobTitle', 'companyName', 'industry', 'location', 'operatorNotes', 'connectedOn'] as const;
export type FactKey = (typeof FACT_KEYS)[number];

export interface FirstMessageGrounding {
  /** Verified "Connected on" date (YYYY-MM-DD) from the connections list, or null when unknown. */
  connectedOn: string | null;
  /** Whole days since connectedOn as of `now`, or null when unknown/invalid. */
  daysConnected: number | null;
  /** True only when the verified date supports "for a while"-style wording. */
  durationClaimAllowed: boolean;
  /** Verified facts with a non-empty value; the ONLY things the message may personalise on. */
  facts: Partial<Record<FactKey, string>>;
}

export function daysBetween(connectedOn: string | null, now: Date): number | null {
  if (!connectedOn || !/^\d{4}-\d{2}-\d{2}$/.test(connectedOn)) return null;
  const then = Date.parse(`${connectedOn}T00:00:00.000Z`);
  if (Number.isNaN(then)) return null;
  const days = Math.floor((now.getTime() - then) / 86_400_000);
  return days < 0 ? null : days; // a future date is unreliable
}

export function buildFirstMessageGrounding(prospect: ProspectRecord, connectedOn: string | null, now: Date): FirstMessageGrounding {
  const facts: Partial<Record<FactKey, string>> = {};
  if (prospect.firstName) facts.firstName = prospect.firstName;
  if (prospect.lastName) facts.lastName = prospect.lastName;
  if (prospect.fullName) facts.fullName = prospect.fullName;
  if (prospect.jobTitle) facts.jobTitle = prospect.jobTitle;
  if (prospect.companyName) facts.companyName = prospect.companyName;
  if (prospect.industry) facts.industry = prospect.industry;
  if (prospect.location) facts.location = prospect.location;
  if (prospect.notes) facts.operatorNotes = prospect.notes;
  const daysConnected = daysBetween(connectedOn, now);
  const verifiedDate = daysConnected === null ? null : connectedOn;
  if (verifiedDate) facts.connectedOn = verifiedDate;
  return { connectedOn: verifiedDate, daysConnected, durationClaimAllowed: daysConnected !== null && daysConnected >= MIN_DAYS_FOR_DURATION_CLAIM, facts };
}
