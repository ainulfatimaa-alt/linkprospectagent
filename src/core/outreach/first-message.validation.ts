import type { Persona } from '../../shared/schemas/persona.schema';
import type { ProspectRecord } from '../../shared/types/prospect';
import { FACT_KEYS, type FactKey, type FirstMessageGrounding } from './first-message.grounding';

export interface FirstMessageRules {
  minChars: number;
  maxChars: number;
  maxParagraphs: number;
  allowEmoji: boolean;
  prohibitedWording: string[];
}

/** Machine-readable reasons a Stage-0 draft is rejected (surfaced in FIRST_MESSAGE_DRAFT_REJECTED metadata). */
export type FirstMessageRejectionCode =
  | 'FORMAT'
  | 'FAKE_FAMILIARITY'
  | 'SPAM'
  | 'PROHIBITED_WORDING'
  | 'NAME_MISMATCH'
  | 'SERVICE_PITCH'
  | 'COMMERCIAL_CTA'
  | 'UNSUPPORTED_BENEFIT_CLAIM'
  | 'INFERRED_CLAIM'
  | 'UNSUPPORTED_ACHIEVEMENT'
  | 'UNSUPPORTED_DURATION_CLAIM'
  | 'UNSUPPORTED_PERSONALIZATION'
  | 'MODEL_REPORTED_INFERENCE';

export interface DraftValidationResult {
  ok: boolean;
  problems: string[];
  /** Distinct rejection codes, in the order first hit. */
  codes: FirstMessageRejectionCode[];
}

/** What the model reported alongside the draft (checked against the grounding; never trusted on its own). */
export interface StageZeroStructuredClaims {
  prospectFactsUsed: string[];
  inferredClaims: string[];
}

// Phrases that imply a relationship or prior contact the sender does not have.
const FAKE_FAMILIARITY = [
  /\b(we|i)\s+(met|spoke|talked|chatted)\b/i,
  /\bgreat (meeting|speaking|talking|chatting) (with )?you\b/i,
  /\bas (we )?discussed\b/i,
  /\bfollowing up on our\b/i,
  /\bper (my|our) (last|previous)\b/i,
  /\bour (conversation|chat|call|meeting)\b/i,
  /\bmutual (friend|connection|contact|acquaintance)s?\b/i,
  /\bwe both know\b/i,
  /\b(a )?friend of mine (mentioned|told|said)\b/i,
  /\b(your|their) (recent )?post (about|on)\b/i,
  /\bi (saw|noticed|read) (your|that you) (recent )?(post|article|comment|update)\b/i,
  /\blong time no\b/i,
  /\bcongrat(ulation)?s on (your|the) (new|recent)\b/i
];

const SPAM = [
  /!{2,}/,
  /\b100 ?% (free|guaranteed)\b/i,
  /\bguaranteed\b/i,
  /\bact now\b/i,
  /\blimited[- ]time\b/i,
  /\bclick (here|below)\b/i,
  /\bno obligation\b/i,
  /\bonce[- ]in[- ]a[- ]lifetime\b/i,
  /\bdon'?t miss (out|this)\b/i,
  /\brisk[- ]free\b/i
];

const PLACEHOLDER = [/\[[^\]]{1,40}\]/, /\{\{[^}]*\}\}/, /<\s*(name|first ?name|company|title)\s*>/i, /\b(insert|your) (name|company) here\b/i];
const LINK = /\b(https?:\/\/|www\.)\S+/i;
const EMAIL = /[\w.+-]+@[\w-]+\.[\w.-]+/;
const PHONE = /(\+?\d[\d\s().-]{8,}\d)/;
const EMOJI = /\p{Extended_Pictographic}/u;

// ---------------------------------------------------------------------------
// Stage 0 (existing connection, no prior conversation): conversation-first rules
// ---------------------------------------------------------------------------

/** Any mention of what the sender sells, does for clients, or offers. Message 1 must contain none of it. */
const SERVICE_PITCH = [
  /\blead[- ]?gen(eration)?\b/i,
  /\bleads\b/i,
  /\btele-?sales\b/i,
  /\bvoip\b/i,
  /\bdialer\b/i,
  /\bprospect(ing)?\s+(data|lists?)\b/i,
  /\boutreach\b/i,
  /\boutbound\b/i,
  /\bcold[- ]?call/i,
  /\bdashboards?\b/i,
  /\breporting\b/i,
  /\bcall (recording|monitoring)\b/i,
  /\bqa scoring\b/i,
  /\bpipeline\b/i,
  /\bICP\b/,
  /\b(our|my) (services?|offer(ing)?s?|solutions?|platform|team|agency|company|clients?|capabilit(y|ies)|approach)\b/i,
  /\b(i|we)\s+(help|assist|provide|offer|deliver|specialis|specializ|work with|partner with|support)\w*\b/i,
  /\bwe('| a)?re a\b/i,
  /\bpricing\b/i,
  /\bproposal\b/i,
  /\bcase stud(y|ies)\b/i
];

/** Meeting / demo / call asks and other commercial calls to action. */
const COMMERCIAL_CTA = [
  /\bopen to (a|an)\b/i,
  /\b(quick|short|brief|intro|introductory|discovery|15[- ]?min\w*|20[- ]?min\w*|30[- ]?min\w*)\s+(call|chat|meeting|conversation|sync)\b/i,
  /\b(a|the) call\b/i,
  /\b(book|schedule|set up|arrange|hop on|jump on|grab)\b/i,
  /\bdemo\b/i,
  /\bmeeting\b/i,
  /\bcalendar\b/i,
  /\bworth (a|an) (chat|conversation|call|look)\b/i,
  /\b(interested|curious) (in|to) (hear|learn|see|know) (more|how)\b/i,
  /\bshould we\b/i,
  /\blet'?s (talk|connect|discuss)\b/i
];

/** Benefits, outcomes and results nobody has verified. */
const BENEFIT_CLAIM = [
  /\bso (that )?you can\b/i,
  /\bhelp(s|ing)? you\b/i,
  /\b(allow|enable|empower)(s|ing)? you\b/i,
  /\bfree(s|ing)? up\b/i,
  /\bsave[sd]? (you )?(time|money|hours)\b/i,
  /\b(boost|increase|improve|streamline|accelerate|maximi[sz]e|optimi[sz]e|scale|double|triple)\b/i,
  /\b(growth|revenue|results?|ROI|conversion|efficiency|productivity)\b/i,
  /\bwithout (added|extra|the) (overhead|hassle|cost)\b/i,
  /\bfocus on\b/i
];

/** Guesses about the prospect's situation. Hedging ("likely", "probably") does not make them facts. */
const INFERRED_CLAIM = [
  /\b(you|you'?re|you’re|your (team|company|role|work|business))\s+(likely|probably|must|surely|certainly|no doubt|presumably|obviously|clearly)\b/i,
  /\bi('?m| am)? (imagine|bet|guess|assume|suspect|expect|sure|figure|reckon)\b/i,
  /\bi can imagine\b/i,
  /\b(juggl|balanc)(e|es|ing)\b/i,
  /\b(pain ?points?|challenges?|struggl\w*|headaches?|bottlenecks?|pressures?|workload|targets?|quotas?|priorit(y|ies)|goals?|KPIs?|overhead|bandwidth|busy season|hectic)\b/i,
  /\b(you )?(deal|dealing) with\b/i,
  /\bmust be\b/i,
  /\bin your (line of work|industry|field|space|role)\b/i
];

/** Specific accomplishments we have no record of. */
const ACHIEVEMENT_CLAIM = [
  /\bcongrat\w*/i,
  /\b(impressive|remarkable|outstanding|great)\s+(work|results?|growth|numbers|achievements?|success|track record|milestone|launch|win)\b/i,
  /\byour (recent |latest )?(achievements?|accomplishments?|success(es)?|award|promotion|milestone|launch|win|growth|results?|track record)\b/i,
  /\bwhat you('ve| have) (built|achieved|accomplished|done)\b/i,
  /\byou('ve| have) (built|grown|scaled|led|achieved|accomplished)\b/i
];

/** Broad compliments allowed only when a verified role/company/industry exists. */
const BROAD_COMPLIMENT = /\bimpressed (by|with) your (experience|background|career|profile|work|journey|expertise)\b/i;
const NARROW_COMPLIMENT = /\bimpressed (by|with) your (results?|growth|achievements?|success|numbers|track record|wins?|launch)\b/i;

/** Wording that claims how long the two people have been connected. */
const DURATION_CLAIM = [
  /\bfor (quite )?(a|some|such a) (while|time|bit|long time)\b/i,
  /\bfor (a few|several|many|a couple of|some) (months|years|weeks)\b/i,
  /\bfor (over|more than|almost|nearly|about|around)? ?(a|an|\d+) (month|year|week)s?\b/i,
  /\b(a )?long time\b/i,
  /\bfor ages\b/i,
  /\b(years|months) now\b/i,
  /\bsince (19|20)\d{2}\b/i,
  /\bconnected (here )?(for|since)\b/i
];

/** Personalisation on a field that is not on record. */
const ROLE_REFERENCE = [/\bas an? [a-z]/i, /\byour (role|position|work|job) (as|in|at)\b/i, /\bin (your role|the) [a-z]+ (space|sector|industry|world)\b/i];
const COMPANY_REFERENCE = [/\b(at|with|over at) [A-Z][\w&.-]*( [A-Z][\w&.-]*)*\b(?! \|)/, /\byour (company|firm|business|organi[sz]ation|team)\b/i];
const LOCATION_REFERENCE = /\b(in|from|based in|out of|here in) (dubai|abu dhabi|sharjah|ajman|riyadh|jeddah|doha|the uae|uae|the emirates|saudi( arabia)?|qatar|bahrain|kuwait|oman|the gulf|gcc|mena)\b/i;
const INDUSTRY_REFERENCE = /\b(the )?(fintech|proptech|real estate|construction|hospitality|healthcare|logistics|retail|e-?commerce|saas|banking|insurance|energy|oil and gas|education|manufacturing|architecture|engineering) (space|sector|industry|world|scene|market)\b/i;

const CAPITALISED_NAME_TOKEN = /^[A-Z][\w'-]*$/;

function first(text: string, patterns: RegExp[]): string | null {
  for (const re of patterns) {
    const m = text.match(re);
    if (m) return m[0];
  }
  return null;
}

/**
 * Stage-0 conversation-first checks. Deterministic; runs in addition to the
 * general rules. The message may only start or reopen a conversation:
 * no pitch, no CTA, no benefit claims, no guesses about the person, no
 * duration wording unless the verified connection date supports it, and
 * no personalisation on fields we do not hold. The model's own
 * `prospectFactsUsed` / `inferredClaims` are cross-checked, never trusted.
 */
export function validateStageZeroMessage(text: string, prospect: ProspectRecord, persona: Persona, grounding: FirstMessageGrounding, claims: StageZeroStructuredClaims | null): { problems: string[]; codes: FirstMessageRejectionCode[] } {
  const problems: string[] = [];
  const codes: FirstMessageRejectionCode[] = [];
  const add = (code: FirstMessageRejectionCode, problem: string): void => {
    problems.push(`${code}: ${problem}`);
    if (!codes.includes(code)) codes.push(code);
  };

  const company = persona.companyName.trim();
  if (company && text.toLowerCase().includes(company.toLowerCase())) add('SERVICE_PITCH', `Message 1 must not mention the sender's company ("${company}").`);
  const pitch = first(text, SERVICE_PITCH);
  if (pitch) add('SERVICE_PITCH', `Message 1 must not mention services, offers or what the sender does for clients ("${pitch}").`);
  const cta = first(text, COMMERCIAL_CTA);
  if (cta) add('COMMERCIAL_CTA', `Message 1 must not ask for a call, meeting, demo or any commercial next step ("${cta}").`);
  const benefit = first(text, BENEFIT_CLAIM);
  if (benefit) add('UNSUPPORTED_BENEFIT_CLAIM', `Message 1 must not promise benefits or outcomes ("${benefit}").`);
  const inferred = first(text, INFERRED_CLAIM);
  if (inferred) add('INFERRED_CLAIM', `Message 1 must not guess at the person's situation, workload or goals ("${inferred}").`);
  const achievement = first(text, ACHIEVEMENT_CLAIM);
  if (achievement) add('UNSUPPORTED_ACHIEVEMENT', `Message 1 must not cite achievements that are not on record ("${achievement}").`);
  if (NARROW_COMPLIMENT.test(text)) add('UNSUPPORTED_ACHIEVEMENT', `A compliment about results or growth is not supported by the verified profile ("${text.match(NARROW_COMPLIMENT)?.[0]}").`);
  if (BROAD_COMPLIMENT.test(text) && !(grounding.facts.jobTitle || grounding.facts.companyName || grounding.facts.industry)) {
    add('UNSUPPORTED_PERSONALIZATION', 'A compliment about the person\'s experience needs a verified role, company or industry on record; none is.');
  }

  const duration = first(text, DURATION_CLAIM);
  if (duration && !grounding.durationClaimAllowed) {
    add('UNSUPPORTED_DURATION_CLAIM', grounding.connectedOn ? `The verified connection date (${grounding.connectedOn}, ${grounding.daysConnected} day(s) ago) does not support "${duration}".` : `No verified connection date is on record, so "${duration}" cannot be claimed.`);
  }

  if (!grounding.facts.jobTitle) {
    const role = first(text, ROLE_REFERENCE);
    if (role) add('UNSUPPORTED_PERSONALIZATION', `Message refers to the person's role ("${role}") but no job title is on record.`);
  }
  if (!grounding.facts.companyName) {
    // Skip the greeting name and the sender's own name when looking for "at <Company>".
    const body = text.replace(/^(?:hi|hello|hey|dear)\s+[A-Z][\w'-]+,?/i, '');
    const ref = first(body, COMPANY_REFERENCE);
    if (ref) add('UNSUPPORTED_PERSONALIZATION', `Message refers to a company or team ("${ref}") but none is on record.`);
  }
  if (!grounding.facts.location && LOCATION_REFERENCE.test(text)) add('UNSUPPORTED_PERSONALIZATION', `Message places the person somewhere ("${text.match(LOCATION_REFERENCE)?.[0]}") but no location is on record.`);
  if (!grounding.facts.industry && INDUSTRY_REFERENCE.test(text)) add('UNSUPPORTED_PERSONALIZATION', `Message refers to an industry ("${text.match(INDUSTRY_REFERENCE)?.[0]}") but none is on record.`);

  // Any capitalised proper noun that is not the prospect's or sender's name and not a sentence start is suspect.
  const knownNames = new Set([prospect.firstName, prospect.lastName, ...prospect.fullName.split(/\s+/), ...persona.senderName.split(/\s+/)].filter(Boolean).map((n) => n.toLowerCase()));
  const sentences = text.split(/(?<=[.!?])\s+|\n+/);
  for (const sentence of sentences) {
    const tokens = sentence.replace(/[",;:()]/g, ' ').split(/\s+/).filter(Boolean);
    tokens.slice(1).forEach((tok, i) => {
      const clean = tok.replace(/[.!?'’]+$/, '');
      if (!CAPITALISED_NAME_TOKEN.test(clean) || clean.length < 3 || /^I['’]/.test(clean)) return;
      const prevRaw = tokens[i];
      if (/^(hi|hello|hey|dear)$/i.test(prevRaw)) return;
      if (knownNames.has(clean.toLowerCase())) return;
      if (/^(LinkedIn|How|Hope|Would|Also|Anyway|Thanks|Best|Regards|Cheers|Hi|Hello|Hey|Dear|Just|Still|Great|Good|Nice)$/.test(clean)) return;
      const onRecord = [grounding.facts.jobTitle, grounding.facts.companyName, grounding.facts.industry, grounding.facts.location, grounding.facts.operatorNotes].filter(Boolean).join(' ').toLowerCase();
      if (onRecord.includes(clean.toLowerCase())) return;
      add('UNSUPPORTED_PERSONALIZATION', `Message names "${clean}", which is not in the verified facts.`);
    });
  }

  if (claims) {
    if (claims.inferredClaims.some((c) => c.trim())) add('MODEL_REPORTED_INFERENCE', `The model reported inferred claims: ${claims.inferredClaims.map((c) => `"${c.trim()}"`).join(', ')}.`);
    for (const fact of claims.prospectFactsUsed) {
      const key = fact.trim() as FactKey;
      if (!FACT_KEYS.includes(key)) add('UNSUPPORTED_PERSONALIZATION', `The model cited "${fact}", which is not a known fact field.`);
      else if (!grounding.facts[key]) add('UNSUPPORTED_PERSONALIZATION', `The model cited "${key}" but that fact is not on record for this prospect.`);
    }
  }
  return { problems, codes };
}

export function countParagraphs(text: string): number {
  return text
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean).length;
}

/**
 * Deterministic guard rails applied to every model output before it is
 * persisted. The model never gets the final say: a draft that fails here is
 * rejected (and, at most once, regenerated with the problems fed back).
 */
export function validateFirstMessage(
  message: string,
  prospect: ProspectRecord,
  persona: Persona,
  rules: FirstMessageRules,
  stageZero?: { grounding: FirstMessageGrounding; claims: StageZeroStructuredClaims | null }
): DraftValidationResult {
  const problems: string[] = [];
  const codes: FirstMessageRejectionCode[] = [];
  const add = (code: FirstMessageRejectionCode, problem: string): void => {
    problems.push(problem);
    if (!codes.includes(code)) codes.push(code);
  };
  const text = message.replace(/\r\n?/g, '\n').trim();

  if (!text) add('FORMAT', 'Message is empty.');
  if (text.length < rules.minChars) add('FORMAT', `Message is shorter than ${rules.minChars} characters.`);
  if (text.length > rules.maxChars) add('FORMAT', `Message is longer than ${rules.maxChars} characters (${text.length}).`);
  const paragraphs = countParagraphs(text);
  if (paragraphs > rules.maxParagraphs) add('FORMAT', `Message has ${paragraphs} paragraphs; the maximum is ${rules.maxParagraphs}.`);
  if (!rules.allowEmoji && EMOJI.test(text)) add('FORMAT', 'Message contains emoji.');
  if (LINK.test(text)) add('FORMAT', 'Message contains a link; first messages must not include URLs.');
  if (EMAIL.test(text)) add('FORMAT', 'Message contains an email address.');
  if (PHONE.test(text)) add('FORMAT', 'Message contains a phone number.');
  for (const re of PLACEHOLDER) if (re.test(text)) add('FORMAT', 'Message contains an unfilled placeholder.');
  for (const re of FAKE_FAMILIARITY) {
    if (re.test(text)) {
      add('FAKE_FAMILIARITY', `Message implies prior contact or familiarity that is not supported by the data ("${text.match(re)?.[0]}").`);
      break;
    }
  }
  for (const re of SPAM) {
    if (re.test(text)) {
      add('SPAM', `Message uses spam-like phrasing ("${text.match(re)?.[0]}").`);
      break;
    }
  }
  const upper = text.replace(/[^A-Za-z]/g, '');
  if (upper.length > 30 && upper.replace(/[^A-Z]/g, '').length / upper.length > 0.5) add('FORMAT', 'Message is mostly upper-case.');

  for (const phrase of rules.prohibitedWording) {
    const p = phrase.trim();
    if (p && text.toLowerCase().includes(p.toLowerCase())) add('PROHIBITED_WORDING', `Message uses prohibited wording "${p}".`);
  }

  // Names: never address someone by a name we do not have; never invent a company.
  const greetingName = text.match(/^(?:hi|hello|hey|dear)\s+([A-Z][\w'-]+)/i)?.[1];
  if (greetingName) {
    const known = [prospect.firstName, prospect.fullName.split(/\s+/)[0]].filter(Boolean).map((n) => n.toLowerCase());
    if (known.length > 0 && !known.includes(greetingName.toLowerCase())) add('NAME_MISMATCH', `Message greets "${greetingName}" but the prospect's first name is "${prospect.firstName || prospect.fullName}".`);
    if (known.length === 0) add('NAME_MISMATCH', `Message greets "${greetingName}" but no name is on record for this prospect.`);
  }
  const introduced = text.match(/\b(?:my name is|this is)\s+([A-Z][\w'-]+)/i)?.[1];
  if (introduced && persona.senderName) {
    const senderFirst = persona.senderName.split(/\s+/)[0].toLowerCase();
    if (introduced.toLowerCase() !== senderFirst) {
      add('NAME_MISMATCH', `Message introduces the sender as "${introduced}" but the persona sender is "${persona.senderName}".`);
    }
  }

  if (stageZero) {
    const z = validateStageZeroMessage(text, prospect, persona, stageZero.grounding, stageZero.claims);
    problems.push(...z.problems);
    for (const c of z.codes) if (!codes.includes(c)) codes.push(c);
  }

  return { ok: problems.length === 0, problems: [...new Set(problems)], codes };
}
