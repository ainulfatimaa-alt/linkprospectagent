/**
 * Facebook names for the shared social-research types (see ./social). Facebook
 * was the first browser-session platform; Instagram and Reddit use the same
 * session, task and outcome model.
 */
export {
  RESEARCH_CATEGORIES as FACEBOOK_RESEARCH_CATEGORIES,
  RESEARCH_CATEGORY_LABEL as FACEBOOK_CATEGORY_LABEL,
  type ResearchCategory as FacebookResearchCategory,
  type SocialAccountState as FacebookAccountState,
  type SocialStateResult as FacebookStateResult,
  type SocialSessionStatus as FacebookSessionStatus,
  type SourceReadOutcome as FacebookGroupOutcome,
  type SocialSourceResult as FacebookGroupResult,
  type SocialTaskStatus as FacebookTaskStatus,
  type SocialResearchTask as FacebookResearchTask,
  type SocialResearchProgress as FacebookResearchProgress,
  type SocialResearchOverview as FacebookResearchOverview
} from './social';
