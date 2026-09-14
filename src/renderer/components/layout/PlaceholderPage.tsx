import { PageHeader } from './PageHeader';

interface PlaceholderPageProps {
  title: string;
  description: string;
  phase: string;
  plannedFeatures?: string[];
}

/** Shown for modules that are scheduled for a later phase. Keeps every route valid. */
export function PlaceholderPage({ title, description, phase, plannedFeatures = [] }: PlaceholderPageProps): JSX.Element {
  return (
    <>
      <PageHeader title={title} description={description} />
      <div className="placeholder">
        <h2>This module will be implemented in a later phase.</h2>
        <p>The database tables and architecture boundaries for it already exist.</p>
        <div className="phase">{phase}</div>
        {plannedFeatures.length > 0 && (
          <ul>
            {plannedFeatures.map((f) => (
              <li key={f}>{f}</li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}
