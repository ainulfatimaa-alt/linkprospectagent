import type { ProspectSource, ProspectStatus } from '../schemas/prospect.schema';
import type { MessageSendStatus } from './outreach';

/** A LinkedIn outreach prospect as shown to the renderer. */
export interface ProspectRecord {
  id: number;
  /** Canonical https://www.linkedin.com/in/<slug> form; unique. */
  linkedinProfileUrl: string;
  firstName: string;
  lastName: string;
  fullName: string;
  companyName: string;
  jobTitle: string;
  industry: string;
  location: string;
  notes: string;
  source: ProspectSource;
  status: ProspectStatus;
  /** 0 = nothing confirmed sent yet; 1 = first message confirmed; 2+ = subsequent confirmed outbound. */
  conversationStage: number;
  doNotContact: boolean;
  doNotContactReason: string | null;
  /** Set when history could not be classified confidently; blocks every automatic action. */
  requiresReview: boolean;
  reviewReason: string | null;
  connectionId: number | null;
  /** Most recent outreach action (activity action name) and when it happened. */
  lastAction: string | null;
  lastActionAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Compact view of the live first-message row, joined into list rows for the table. */
export interface ProspectMessageSummary {
  id: number;
  version: number;
  status: MessageSendStatus;
  sentAt: string | null;
  confirmedAt: string | null;
  errorCode: string | null;
}

export interface ProspectListItem extends ProspectRecord {
  message: ProspectMessageSummary | null;
}

export interface ProspectListResult {
  items: ProspectListItem[];
  total: number;
}

export interface CsvImportRowError {
  /** 1-based line number in the file (header is line 1). */
  line: number;
  reason: string;
}

export interface CsvImportSummary {
  imported: number;
  duplicates: number;
  invalid: number;
  /** Total data rows seen (excluding the header). */
  rows: number;
  errors: CsvImportRowError[];
  /** Columns the importer recognised in the header. */
  recognisedColumns: string[];
}
