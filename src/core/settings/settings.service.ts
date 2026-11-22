import { SettingsRepository } from '../database/repositories/settings.repository';
import {
  AppSettingsSchema,
  AppSettingsUpdateSchema,
  DEFAULT_SETTINGS,
  validateSettingsInvariants,
  type AppSettings,
  type AppSettingsKey,
  type AppSettingsUpdate
} from '../../shared/schemas/settings.schema';
import { isValidTimeZone } from '../../shared/utils/time';
import { ValidationError } from '../errors';
import type { ActivityService } from '../activity/activity.service';

/**
 * Typed access to application settings. Nothing else in the app should read
 * the settings table directly.
 *
 * - Missing/corrupt values fall back to schema defaults.
 * - Updates are validated field-by-field (Zod) and cross-field (invariants).
 * - Every successful change is written to the activity log.
 */
export class SettingsService {
  private cache: AppSettings | null = null;

  constructor(
    private readonly repo: SettingsRepository,
    private readonly activity: ActivityService
  ) {}

  /** Write defaults for any keys not yet stored. Called once at startup. */
  /** Write any missing defaults. Returns the keys that were newly written (so callers can seed first-run values). */
  ensureDefaults(): string[] {
    const stored = this.repo.getAll();
    const missing: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
      if (!(key in stored)) missing[key] = value;
    }
    if (Object.keys(missing).length > 0) {
      this.repo.setMany(missing);
      this.activity.info('settings', 'defaults_written', `Initialised ${Object.keys(missing).length} default setting(s).`, {
        metadata: { keys: Object.keys(missing) }
      });
    }
    this.cache = null;
    return Object.keys(missing);
  }

  getAll(): AppSettings {
    if (this.cache) return this.cache;
    const raw = this.repo.getAll();
    const parsed = AppSettingsSchema.safeParse(raw);
    if (parsed.success) {
      this.cache = parsed.data;
      return parsed.data;
    }
    // Repair invalid individual values by falling back to defaults per key.
    const repaired: Record<string, unknown> = { ...raw };
    const badKeys = new Set(parsed.error.issues.map((i) => String(i.path[0])));
    for (const key of badKeys) {
      repaired[key] = DEFAULT_SETTINGS[key as AppSettingsKey];
    }
    const result = AppSettingsSchema.parse(repaired);
    this.activity.warning('settings', 'invalid_values_repaired', 'Some stored settings were invalid and reset to defaults.', {
      metadata: { keys: [...badKeys] }
    });
    this.repo.setMany(Object.fromEntries([...badKeys].map((k) => [k, result[k as AppSettingsKey]])));
    this.cache = result;
    return result;
  }

  get<K extends AppSettingsKey>(key: K): AppSettings[K] {
    return this.getAll()[key];
  }

  update(input: unknown): AppSettings {
    const parsed = AppSettingsUpdateSchema.safeParse(input);
    if (!parsed.success) {
      throw new ValidationError(
        'Some settings are invalid.',
        parsed.error.issues.map((i) => `${i.path.join('.') || 'value'}: ${i.message}`)
      );
    }
    const update: AppSettingsUpdate = parsed.data;
    const merged: AppSettings = { ...this.getAll(), ...update };

    const problems = validateSettingsInvariants(merged);
    if (!isValidTimeZone(merged.businessTimezone)) {
      problems.push(`Unknown timezone "${merged.businessTimezone}".`);
    }
    if (!isValidTimeZone(merged.meetingTimezone)) {
      problems.push(`Unknown meeting timezone "${merged.meetingTimezone}".`);
    }
    if (problems.length > 0) {
      throw new ValidationError('Settings conflict with each other.', problems);
    }

    const changedKeys = (Object.keys(update) as AppSettingsKey[]).filter(
      (k) => JSON.stringify(update[k]) !== JSON.stringify(this.getAll()[k])
    );
    if (changedKeys.length === 0) return merged;

    this.repo.setMany(Object.fromEntries(changedKeys.map((k) => [k, merged[k]])));
    this.cache = merged;
    this.activity.info('settings', 'updated', `Updated ${changedKeys.length} setting(s): ${changedKeys.join(', ')}.`, {
      metadata: { changes: Object.fromEntries(changedKeys.map((k) => [k, merged[k]])) }
    });
    return merged;
  }

  /** Reset every setting to its default, preserving the ramp start date so the ramp is not restarted. */
  resetToDefaults(): AppSettings {
    const current = this.getAll();
    const next: AppSettings = { ...DEFAULT_SETTINGS, messageRampStartDate: current.messageRampStartDate };
    this.repo.setMany(next);
    this.cache = next;
    this.activity.warning('settings', 'reset', 'All settings were reset to defaults.');
    return next;
  }

  /**
   * Persist the ramp start date once (idempotent). Called by the ramp
   * calculator the first time a business day is evaluated so restarting the
   * app never returns the ramp to Day 1.
   */
  ensureRampStartDate(businessDate: string): string {
    const current = this.getAll();
    if (current.messageRampStartDate) return current.messageRampStartDate;
    this.repo.set('messageRampStartDate', businessDate);
    this.cache = { ...current, messageRampStartDate: businessDate };
    this.activity.info('linkedin', 'ramp_started', `LinkedIn message ramp start date recorded as ${businessDate}.`);
    return businessDate;
  }
}
