import type { AppDatabase } from '../database';
import { SocialResearchRepository } from './social-research.repository';

/** Facebook's research tasks (the shared social_research_tasks table, platform 'facebook'). */
export class FacebookResearchRepository extends SocialResearchRepository {
  constructor(db: AppDatabase) {
    super(db, 'facebook');
  }
}
