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
import { EMERGENCY_STOP_RELEASE_PHRASE } from '../../shared/constants/app';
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

  /**
   * Emergency stop, read from the database EVERY time and fail-closed: it is OFF only when the stored value is
   * exactly `false`. A missing row, a corrupt value or an unreadable database all mean ON.
   */
  isEmergencyStopOn(): boolean {
    try {
      return this.repo.get('pauseAutomation') !== false;
    } catch {
      return true;
    }
  }

  /**
   * The ONLY way to switch the emergency stop off. An ordinary settings save, a reset and a repair of a corrupt
   * value can switch it on but never off. Use AppContext.releaseEmergencyStop from the app: it pauses any running
   * campaign first, so releasing the stop never restarts sending by itself.
   */
  releaseEmergencyStop(confirmation: string): AppSettings {
    if (confirmation !== EMERGENCY_STOP_RELEASE_PHRASE) throw new ValidationError(`Type "${EMERGENCY_STOP_RELEASE_PHRASE}" to release the emergency stop.`);
    if (!this.isEmergencyStopOn()) return this.getAll();
    this.repo.set('pauseAutomation', false);
    this.cache = null;
    this.activity.warning('settings', 'EMERGENCY_STOP_RELEASED', 'The emergency stop was RELEASED by the operator. Sending still needs a campaign to be resumed (or a reply approved) explicitly.');
    return this.getAll();
  }

  getAll(): AppSettings {
    const s = this.loadAll();
    const stop = this.isEmergencyStopOn();
    return s.pauseAutomation === stop ? s : { ...s, pauseAutomation: stop };
  }

  private loadAll(): AppSettings {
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
    const update: AppSettingsUpdate = { ...parsed.data };
    if (update.pauseAutomation === false && this.isEmergencyStopOn()) {
      throw new ValidationError('The emergency stop cannot be released by saving settings. Use Release in the emergency-stop bar at the top of the window and type the confirmation.');
    }
    // A new meeting link has not been opened by anyone yet: its verification starts again (meetings refuse an
    // unverified link, so a typo can never be sent to a contact as "our meeting link").
    if (update.meetingLink !== undefined && update.meetingLink !== this.getAll().meetingLink && update.meetingLinkVerifiedAt === undefined) {
      update.meetingLinkVerifiedAt = null;
    }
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
    // The default is ON: a reset can never release the emergency stop.
    const next: AppSettings = { ...DEFAULT_SETTINGS, messageRampStartDate: current.messageRampStartDate, pauseAutomation: true };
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
