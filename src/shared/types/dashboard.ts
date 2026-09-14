export interface DashboardSummary {
  pendingApprovals: number;
  newLinkedInReplies: number;
  messagesSentToday: number;
  firstMessagesSent: number;
  postsDrafted: number;
  postsPublished: number;
  newUaeCompanies: number;
  newPropertyLeads: number;
  /** Which business day (YYYY-MM-DD, business timezone) the "today" values refer to. */
  businessDate: string;
}
