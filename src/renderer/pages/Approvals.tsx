import { PlaceholderPage } from '../components/layout/PlaceholderPage';

export function Approvals(): JSX.Element {
  return (
    <PlaceholderPage
      title="Approvals"
      description="Review and approve AI-drafted LinkedIn replies and posts before they are sent."
      phase="Planned for Phase 3"
      plannedFeatures={['Desktop approval queue', 'WhatsApp approve / reject / edit commands', 'Approval history']}
    />
  );
}
