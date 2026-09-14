import { PersonaRepository } from '../database/repositories/persona.repository';
import {
  DEFAULT_PERSONA,
  PersonaSchema,
  PersonaUpdateSchema,
  type Persona,
  type PersonaRecord
} from '../../shared/schemas/persona.schema';
import { ValidationError } from '../errors';
import type { ActivityService } from '../activity/activity.service';

export class PersonaService {
  constructor(
    private readonly repo: PersonaRepository,
    private readonly activity: ActivityService
  ) {}

  /** Returns the stored persona, creating the default row on first access. */
  getPersona(): PersonaRecord {
    const stored = this.repo.get();
    if (!stored) {
      const created = this.repo.save(DEFAULT_PERSONA);
      this.activity.info('persona', 'created', 'Default persona created.');
      return created;
    }
    // Re-validate stored data; repair any invalid enum values with defaults.
    const parsed = PersonaSchema.safeParse(stored);
    if (parsed.success) return { ...stored, ...parsed.data };

    const repaired: Record<string, unknown> = { ...stored };
    const badKeys = new Set(parsed.error.issues.map((i) => String(i.path[0])));
    for (const key of badKeys) repaired[key] = DEFAULT_PERSONA[key as keyof Persona];
    const fixed = this.repo.save(PersonaSchema.parse(repaired));
    this.activity.warning('persona', 'invalid_values_repaired', 'Some stored persona values were invalid and reset.', {
      metadata: { keys: [...badKeys] }
    });
    return fixed;
  }

  updatePersona(input: unknown): PersonaRecord {
    const parsed = PersonaUpdateSchema.safeParse(input);
    if (!parsed.success) {
      throw new ValidationError(
        'Persona contains invalid values.',
        parsed.error.issues.map((i) => `${i.path.join('.') || 'value'}: ${i.message}`)
      );
    }
    const current = this.getPersona();
    const { id: _id, updatedAt: _updatedAt, ...currentPersona } = current;
    const merged = PersonaSchema.parse({ ...currentPersona, ...parsed.data });
    const saved = this.repo.save(merged);
    const changed = (Object.keys(parsed.data) as (keyof Persona)[]).filter(
      (k) => JSON.stringify(currentPersona[k]) !== JSON.stringify(merged[k])
    );
    this.activity.info('persona', 'updated', `Persona updated (${changed.length} field(s) changed).`, {
      metadata: { fields: changed }
    });
    return saved;
  }

  resetPersona(): PersonaRecord {
    const saved = this.repo.save(DEFAULT_PERSONA);
    this.activity.warning('persona', 'reset', 'Persona was reset to defaults.');
    return saved;
  }
}
