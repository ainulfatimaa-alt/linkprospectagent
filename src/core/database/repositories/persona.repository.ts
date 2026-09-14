import type { AppDatabase } from '../database';
import type { Persona, PersonaRecord } from '../../../shared/schemas/persona.schema';

interface PersonaRow {
  id: number;
  sender_name: string;
  company_name: string;
  role: string;
  target_customer: string;
  industries_json: string;
  geographic_focus_json: string;
  tone: string;
  message_length: string;
  preferred_opener_style: string;
  approach_type: string;
  prohibited_wording_json: string;
  cta_rules: string;
  examples_json: string;
  followup_style: string;
  posting_style: string;
  raw_persona_text: string;
  created_at: string;
  updated_at: string;
}

function parseList(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

/** Raw row mapping; the returned object is re-validated by PersonaService. */
function rowToRecord(row: PersonaRow): PersonaRecord {
  return {
    id: row.id,
    senderName: row.sender_name,
    companyName: row.company_name,
    role: row.role,
    targetCustomer: row.target_customer,
    industries: parseList(row.industries_json),
    geographicFocus: parseList(row.geographic_focus_json),
    tone: row.tone as PersonaRecord['tone'],
    messageLength: row.message_length as PersonaRecord['messageLength'],
    preferredOpenerStyle: row.preferred_opener_style as PersonaRecord['preferredOpenerStyle'],
    approachType: row.approach_type as PersonaRecord['approachType'],
    prohibitedWording: parseList(row.prohibited_wording_json),
    ctaRules: row.cta_rules,
    examples: parseList(row.examples_json),
    followupStyle: row.followup_style as PersonaRecord['followupStyle'],
    postingStyle: row.posting_style as PersonaRecord['postingStyle'],
    rawPersonaText: row.raw_persona_text,
    updatedAt: row.updated_at
  };
}

export class PersonaRepository {
  constructor(private readonly db: AppDatabase) {}

  get(): PersonaRecord | null {
    const row = this.db.prepare('SELECT * FROM persona WHERE id = 1').get() as PersonaRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  /** Insert or fully replace the single persona row. */
  save(persona: Persona): PersonaRecord {
    this.db
      .prepare(
        `
      INSERT INTO persona (
        id, sender_name, company_name, role, target_customer, industries_json, geographic_focus_json,
        tone, message_length, preferred_opener_style, approach_type, prohibited_wording_json,
        cta_rules, examples_json, followup_style, posting_style, raw_persona_text, updated_at
      ) VALUES (
        1, @sender_name, @company_name, @role, @target_customer, @industries_json, @geographic_focus_json,
        @tone, @message_length, @preferred_opener_style, @approach_type, @prohibited_wording_json,
        @cta_rules, @examples_json, @followup_style, @posting_style, @raw_persona_text,
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      )
      ON CONFLICT(id) DO UPDATE SET
        sender_name = excluded.sender_name,
        company_name = excluded.company_name,
        role = excluded.role,
        target_customer = excluded.target_customer,
        industries_json = excluded.industries_json,
        geographic_focus_json = excluded.geographic_focus_json,
        tone = excluded.tone,
        message_length = excluded.message_length,
        preferred_opener_style = excluded.preferred_opener_style,
        approach_type = excluded.approach_type,
        prohibited_wording_json = excluded.prohibited_wording_json,
        cta_rules = excluded.cta_rules,
        examples_json = excluded.examples_json,
        followup_style = excluded.followup_style,
        posting_style = excluded.posting_style,
        raw_persona_text = excluded.raw_persona_text,
        updated_at = excluded.updated_at
    `
      )
      .run({
        sender_name: persona.senderName,
        company_name: persona.companyName,
        role: persona.role,
        target_customer: persona.targetCustomer,
        industries_json: JSON.stringify(persona.industries),
        geographic_focus_json: JSON.stringify(persona.geographicFocus),
        tone: persona.tone,
        message_length: persona.messageLength,
        preferred_opener_style: persona.preferredOpenerStyle,
        approach_type: persona.approachType,
        prohibited_wording_json: JSON.stringify(persona.prohibitedWording),
        cta_rules: persona.ctaRules,
        examples_json: JSON.stringify(persona.examples),
        followup_style: persona.followupStyle,
        posting_style: persona.postingStyle,
        raw_persona_text: persona.rawPersonaText
      });
    const saved = this.get();
    if (!saved) throw new Error('Persona row missing after save');
    return saved;
  }
}
