import type { DashboardRepository } from '../database/repositories/dashboard.repository';
import type { SettingsService } from '../settings/settings.service';
import type { DashboardSummary } from '../../shared/types/dashboard';
import { toBusinessDate } from '../../shared/utils/time';

/**
 * Aggregates dashboard counts. Values come from the real tables, so they are
 * currently zero for modules that are not implemented yet.
 */
export class DashboardService {
  constructor(
    private readonly repo: DashboardRepository,
    private readonly settings: SettingsService
  ) {}

  getSummary(now: Date = new Date()): DashboardSummary {
    const businessDate = toBusinessDate(now, this.settings.get('businessTimezone'));
    return {
      pendingApprovals: this.repo.pendingApprovals(),
      newLinkedInReplies: this.repo.newLinkedInReplies(),
      messagesSentToday: this.repo.outboundSentOn(businessDate),
      firstMessagesSent: this.repo.firstMessagesSentOn(businessDate),
      postsDrafted: this.repo.postsDrafted(),
      postsPublished: this.repo.postsPublished(),
      newUaeCompanies: this.repo.newUaeCompanies(),
      newPropertyLeads: this.repo.newPropertyLeads(),
      businessDate
    };
  }
}
