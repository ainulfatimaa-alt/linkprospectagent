import { PlaceholderPage } from '../../components/layout/PlaceholderPage';

export function Content(): JSX.Element {
  return (
    <PlaceholderPage
      title="LinkedIn Content"
      description="Draft, review and publish LinkedIn posts in the persona's voice."
      phase="Planned for a later phase"
      plannedFeatures={['AI post drafting', 'Post approval flow', 'Publishing via LinkedInProvider']}
    />
  );
}
