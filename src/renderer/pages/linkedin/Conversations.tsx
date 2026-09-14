import { PlaceholderPage } from '../../components/layout/PlaceholderPage';

export function Conversations(): JSX.Element {
  return (
    <PlaceholderPage
      title="LinkedIn Conversations"
      description="Prospects, message threads, AI-generated first messages and reply drafts."
      phase="Planned for Phase 2"
      plannedFeatures={[
        'LinkedInBrowserProvider with persistent Chrome login',
        'First-message generation using the persona',
        'Reply polling and reply drafting',
        'Daily ramp, pacing and safety stop conditions'
      ]}
    />
  );
}
