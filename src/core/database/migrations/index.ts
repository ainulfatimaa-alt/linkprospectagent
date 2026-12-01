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
import { migration011 } from './011_reply_approvals';
import { migration012 } from './012_social_discovery';
import { migration013 } from './013_secure_secrets';
import { migration014 } from './014_facebook_research';
import { migration015 } from './015_social_research_tasks';
import { migration016 } from './016_ai_research';
import { migration017 } from './017_daily_research_schedule';
import { migration018 } from './018_meetings';
import { migration019 } from './019_meeting_reminders';
import { migration020 } from './020_install_state';
import { migration021 } from './021_read_budget';

/** Ordered list of all migrations. Add new migrations at the end. */
export const migrations: Migration[] = [migration001, migration002, migration003, migration004, migration005, migration006, migration007, migration008, migration009, migration010, migration011, migration012, migration013, migration014, migration015, migration016, migration017, migration018, migration019, migration020, migration021];
