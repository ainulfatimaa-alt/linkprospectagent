import type { AppDatabase } from '../database';

type SettingValueType = 'string' | 'number' | 'boolean' | 'json' | 'null';

interface SettingRow {
  key: string;
  value_json: string;
  value_type: SettingValueType;
  updated_at: string;
}

function typeOf(value: unknown): SettingValueType {
  if (value === null || value === undefined) return 'null';
  switch (typeof value) {
    case 'string':
      return 'string';
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    default:
      return 'json';
  }
}

/**
 * Raw key/value persistence for settings. Type coercion and validation live
 * in SettingsService; this class only stores JSON-encoded values.
 */
export class SettingsRepository {
  constructor(private readonly db: AppDatabase) {}

  getAll(): Record<string, unknown> {
    const rows = this.db.prepare('SELECT key, value_json, value_type, updated_at FROM settings').all() as SettingRow[];
    const out: Record<string, unknown> = {};
    for (const row of rows) {
      try {
        out[row.key] = JSON.parse(row.value_json);
      } catch {
        // Corrupt value: skip so the service falls back to the default.
      }
    }
    return out;
  }

  get(key: string): unknown {
    const row = this.db.prepare('SELECT value_json FROM settings WHERE key = ?').get(key) as
      | Pick<SettingRow, 'value_json'>
      | undefined;
    if (!row) return undefined;
    try {
      return JSON.parse(row.value_json);
    } catch {
      return undefined;
    }
  }

  setMany(values: Record<string, unknown>): void {
    const upsert = this.db.prepare(`
      INSERT INTO settings (key, value_json, value_type, updated_at)
      VALUES (@key, @value_json, @value_type, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT(key) DO UPDATE SET
        value_json = excluded.value_json,
        value_type = excluded.value_type,
        updated_at = excluded.updated_at
    `);
    const tx = this.db.transaction((entries: [string, unknown][]) => {
      for (const [key, value] of entries) {
        upsert.run({ key, value_json: JSON.stringify(value ?? null), value_type: typeOf(value) });
      }
    });
    tx(Object.entries(values));
  }

  set(key: string, value: unknown): void {
    this.setMany({ [key]: value });
  }

  deleteAll(): void {
    this.db.prepare('DELETE FROM settings').run();
  }
}
