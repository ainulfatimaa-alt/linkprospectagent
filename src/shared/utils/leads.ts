import type { BusinessLead, DiscoveryPlatform, LeadVerification, OpeningStatus, PropertyLead } from '../types/discovery';
import { getZonedParts } from './time';

/**
 * Lead presentation shared by the lead tabs, the dashboard and the Excel
 * workbook, so every surface uses the same category names, the same
 * verification wording and the same publication-time rules.
 */

// --- property demand categories -------------------------------------------------

export type PropertyLeadKind = 'apartment_buyer' | 'apartment_renter' | 'villa_buyer' | 'villa_renter' | 'office_buyer' | 'office_renter' | 'commercial_seeker' | 'property_buyer' | 'property_renter' | 'property_seeker';

export const PROPERTY_KIND_LABEL: Record<PropertyLeadKind, string> = {
  apartment_buyer: 'Apartment buyer',
  apartment_renter: 'Apartment renter',
  villa_buyer: 'Villa buyer',
  villa_renter: 'Villa renter',
  office_buyer: 'Office buyer',
  office_renter: 'Office renter',
  commercial_seeker: 'Commercial property seeker',
  property_buyer: 'Property buyer (type not stated)',
  property_renter: 'Property renter (type not stated)',
  property_seeker: 'Property seeker (type not stated)'
};

/** The client-facing category of a property lead, from what the post stated (type and buy/rent). */
export function propertyLeadKind(l: Pick<PropertyLead, 'category' | 'intent' | 'propertyType' | 'requirements'>): PropertyLeadKind {
  const type = `${l.propertyType ?? ''} ${l.requirements ?? ''}`.toLowerCase();
  const intent = l.intent ?? (l.category === 'PROPERTY_BUYER' ? 'BUY' : l.category === 'PROPERTY_RENTER' ? 'RENT' : null);
  const side = intent === 'BUY' ? 'buyer' : intent === 'RENT' ? 'renter' : null;
  if (/\boffices?\b|workspace|co-?working/.test(type)) return side ? (`office_${side}` as PropertyLeadKind) : 'commercial_seeker';
  if (l.category === 'COMMERCIAL_PROPERTY_SEEKER' || /commercial|warehouse|showroom|retail|shop/.test(type)) return 'commercial_seeker';
  if (/villa|townhouse/.test(type)) return side ? (`villa_${side}` as PropertyLeadKind) : 'property_seeker';
  if (/apartment|flat|studio|\bbhk\b|\d\s*br\b|bedroom|penthouse/.test(type)) return side ? (`apartment_${side}` as PropertyLeadKind) : 'property_seeker';
  return side ? (`property_${side}` as PropertyLeadKind) : 'property_seeker';
}

// --- business openings ------------------------------------------------------------

export const OPENING_STATUS_LABEL: Record<OpeningStatus, string> = {
  NEWLY_OPENED: 'Confirmed new opening',
  COMING_SOON: 'Opening soon',
  NEW_BRANCH: 'New branch',
  POSSIBLE_OPENING_UNVERIFIED: 'Possible opening – unverified',
  ESTABLISHED_BUSINESS: 'Established business (not an opening)',
  IRRELEVANT: 'Not relevant'
};

export const BUSINESS_CATEGORY_LABEL: Record<string, string> = {
  restaurant: 'Restaurant',
  cafe: 'Café',
  bakery: 'Bakery',
  spa: 'Spa',
  salon: 'Salon',
  clinic: 'Clinic',
  gym: 'Gym',
  retail: 'Retail store'
};

export function businessCategoryLabel(b: Pick<BusinessLead, 'category' | 'openingStatus'>): string {
  if (b.category && BUSINESS_CATEGORY_LABEL[b.category]) return BUSINESS_CATEGORY_LABEL[b.category];
  if (b.openingStatus === 'NEW_BRANCH') return 'New branch';
  return b.category ? b.category.charAt(0).toUpperCase() + b.category.slice(1) : 'Other new business';
}

// --- verification -------------------------------------------------------------------

/** One wording everywhere (tabs, dashboard, Excel). */
export const VERIFICATION_LABEL: Record<LeadVerification, string> = {
  EVIDENCED: 'Verified – evidence quoted',
  NEEDS_REVIEW: 'Unverified – needs review',
  RULES_ONLY: 'Unverified – keyword rules only'
};

export const isVerified = (v: LeadVerification): boolean => v === 'EVIDENCED';

// --- original post links ------------------------------------------------------------

/**
 * True only for a link to ONE post. Group, profile, hashtag and search pages
 * are never accepted as a lead's original post link. Manual imports are the
 * operator's own links and are accepted when they are http(s).
 */
export function isPostPermalink(platform: DiscoveryPlatform, url: string | null | undefined): boolean {
  if (!url) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  const host = u.hostname.toLowerCase().replace(/^(www|m|old|new|web|mbasic)\./, '');
  const path = u.pathname;
  switch (platform) {
    case 'reddit':
      return /(^|\.)reddit\.com$/.test(host) && /^\/r\/[A-Za-z0-9_]{2,21}\/comments\/[a-z0-9]+(\/|$)/i.test(path);
    case 'instagram':
      return host === 'instagram.com' && /^\/(?:[A-Za-z0-9_.]+\/)?(p|reel|tv)\/[A-Za-z0-9_-]{5,}\/?$/.test(path);
    case 'facebook':
      if (host !== 'facebook.com' && host !== 'fb.com') return false;
      return (
        /^\/groups\/[^/]+\/(posts|permalink)\/[A-Za-z0-9]+\/?$/.test(path) ||
        /^\/[^/]+\/posts\/[A-Za-z0-9]+\/?$/.test(path) ||
        (/^\/(permalink|story)\.php$/.test(path) && u.searchParams.has('story_fbid')) ||
        (/^\/(photo|photo\.php)$/.test(path) && u.searchParams.has('fbid')) ||
        /^\/reel\/\d+\/?$/.test(path) ||
        (/^\/watch\/?$/.test(path) && u.searchParams.has('v')) ||
        /^\/share\/p\/[A-Za-z0-9]+\/?$/.test(path)
      );
    case 'manual':
      return true;
    default:
      return false;
  }
}

/** The lead's original-post link, or null (shown as "Unknown") when the stored link is not a single post. */
export function postLinkOrNull(platform: DiscoveryPlatform, url: string | null | undefined): string | null {
  return url && isPostPermalink(platform, url) ? url : null;
}

// --- publication / discovery time ---------------------------------------------------

export interface ZonedStamp {
  /** YYYY-MM-DD in the reporting time zone, or null when unknown. */
  date: string | null;
  /** HH:MM in the reporting time zone, or null when unknown. */
  time: string | null;
  /** e.g. "Asia/Dubai (UTC+04:00)", or null when the time is unknown. */
  zone: string | null;
}

function offsetLabel(d: Date, tz: string): string {
  const p = getZonedParts(d, tz);
  const diff = Math.round((Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(d.getTime() / 60_000) * 60_000) / 60_000);
  const sign = diff >= 0 ? '+' : '-';
  const a = Math.abs(diff);
  return `UTC${sign}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
}

/** An instant shown in the reporting time zone (Asia/Dubai by default). Never invents a time: unknown stays null. */
export function zonedStamp(iso: string | null | undefined, tz: string): ZonedStamp {
  if (!iso) return { date: null, time: null, zone: null };
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return { date: null, time: null, zone: null };
  const p = getZonedParts(d, tz);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return { date: `${p.year}-${pad(p.month)}-${pad(p.day)}`, time: `${pad(p.hour)}:${pad(p.minute)}`, zone: `${tz} (${offsetLabel(d, tz)})` };
}

export const UNKNOWN = 'Unknown';
