import type { Migration } from '../migrator';
import { migration001 } from './001_initial_schema';
import { migration002 } from './002_phase3_outreach';
import { migration003 } from './003_existing_connections';

/** Ordered list of all migrations. Add new migrations at the end. */
export const migrations: Migration[] = [migration001, migration002, migration003];
