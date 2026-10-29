import type { FacebookProvider } from '../providers';
import type { ActivityService } from '../activity/activity.service';
import { SocialSessionService, type SocialSessionServiceOptions } from '../social/social-session.service';

export type FacebookSessionServiceOptions = SocialSessionServiceOptions;

/**
 * The Facebook research session: the shared social session model (dedicated
 * profile, manual sign-in, login watcher, challenges never solved) bound to
 * the Facebook provider.
 */
export class FacebookSessionService extends SocialSessionService {
  constructor(provider: FacebookProvider, activity: ActivityService, options: FacebookSessionServiceOptions) {
    super('facebook', provider, activity, options);
  }
}
