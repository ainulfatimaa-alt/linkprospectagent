import type { Migration } from '../migrator';
import { migration001 } from './001_initial_schema';
import { migration002 } from './002_phase3_outreach';
import { migration003 } from './003_existing_connections';
import { migration004 } from './004_connection_metadata';
import { migration005 } from './005_message_timing';
import { migration006 } from './006_message_rejected_status';
import { migration007 } from './007_campaigns';
import { migration008 } from './008_settled_history_reverify';
import { migration009 } from './009_scheduler_halt_state';
import { migration010 } from './010_reply_candidates';

/** Ordered list of all migrations. Add new migrations at the end. */
export const migrations: Migration[] = [migration001, migration002, migration003, migration004, migration005, migration006, migration007, migration008, migration009, migration010];
