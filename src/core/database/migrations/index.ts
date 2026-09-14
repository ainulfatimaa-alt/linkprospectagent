import type { Migration } from '../migrator';
import { migration001 } from './001_initial_schema';

/** Ordered list of all migrations. Add new migrations at the end. */
export const migrations: Migration[] = [migration001];
