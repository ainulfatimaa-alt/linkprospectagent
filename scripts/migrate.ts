/**
 * CLI: `pnpm db:migrate` - opens the development database (or LINKPROSPECT_DB_PATH)
 * and applies pending migrations without launching Electron.
 */
import { resolve } from 'node:path';
import { config as loadDotenv } from 'dotenv';
import { openDatabase } from '../src/core/database/database';
import { resolveDatabasePath } from '../src/core/database/paths';

loadDotenv({ path: resolve(process.cwd(), '.env') });

const path = resolveDatabasePath({
  override: process.env.LINKPROSPECT_DB_PATH ?? null,
  userDataDir: null,
  isPackaged: false,
  projectRoot: process.cwd()
});

const { db, migrations } = openDatabase(path);
console.log(`Database: ${path}`);
if (migrations.applied.length === 0) {
  console.log(`No pending migrations. Schema version ${migrations.currentVersion}.`);
} else {
  for (const m of migrations.applied) console.log(`Applied ${m.version}_${m.name}`);
  console.log(`Schema version is now ${migrations.currentVersion}.`);
}
db.close();
