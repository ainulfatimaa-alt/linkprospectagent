import { PlaceholderPage } from '../../components/layout/PlaceholderPage';

export function PostingCalendar(): JSX.Element {
  return (
    <PlaceholderPage
      title="Posting Calendar"
      description="Plan post themes and scheduled publishing slots."
      phase="Planned for a later phase"
      plannedFeatures={['Weekly/monthly calendar view', 'Theme planning', 'Scheduled publishing']}
    />
  );
}
