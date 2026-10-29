import type { ActivityService } from '../activity/activity.service';
import type { SettingsService } from '../settings/settings.service';
import type { DiscoveryRepository } from '../database/repositories/discovery.repository';
import type { SocialResearchRepository } from '../database/repositories/social-research.repository';
import type { DiscoveryService } from '../discovery/discovery.service';
import type { FacebookProvider } from '../providers';
import type { SocialSessionService } from '../social/social-session.service';
import type { NormalizedPost } from '../discovery/lead-classifier';
import { SocialResearchService, type SocialSourceReader } from '../social/social-research.service';
import { normalizeFacebookArticle } from './facebook-page';

export interface FacebookResearchDeps {
  repo: SocialResearchRepository;
  discoveryRepo: DiscoveryRepository;
  discovery: DiscoveryService;
  provider: FacebookProvider;
  session: SocialSessionService;
  settings: SettingsService;
  activity: ActivityService;
  now?: () => Date;
}

/** One Facebook group, read in the signed-in window (bounded feed scrolls), as normalized posts. */
export function facebookGroupReader(provider: FacebookProvider): SocialSourceReader {
  return async (group, o) => {
    const read = await provider.readGroupPosts(group.target, {
      maxPosts: o.maxPosts,
      maxScrolls: Math.ceil(o.maxPosts / 3) + 5,
      scrollPauseMs: o.pauseMs,
      shouldStop: o.shouldStop,
      onProgress: o.onProgress
    });
    const posts = read.articles.map((a) => normalizeFacebookArticle(a, group.target, { now: o.now, timeZone: o.timeZone })).filter((p): p is NormalizedPost => p !== null);
    return { outcome: read.outcome, state: read.state, posts, seen: read.articles.length, detail: read.detail };
  };
}

/**
 * Supervised Facebook group research: the shared social research model
 * (queue-only daily schedule, operator-started runs in the visible window,
 * honest end states) reading Facebook groups.
 */
export class FacebookResearchService extends SocialResearchService {
  constructor(deps: FacebookResearchDeps) {
    super({
      platform: 'facebook',
      sourceKinds: ['facebook_group'],
      sourceNoun: 'Facebook group',
      pageName: 'Lead discovery > Facebook Groups',
      read: facebookGroupReader(deps.provider),
      repo: deps.repo,
      discoveryRepo: deps.discoveryRepo,
      discovery: deps.discovery,
      session: deps.session,
      settings: deps.settings,
      activity: deps.activity,
      now: deps.now
    });
  }
}
