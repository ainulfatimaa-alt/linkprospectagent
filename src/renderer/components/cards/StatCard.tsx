interface StatCardProps {
  label: string;
  value: number | string;
  hint?: string;
  /** Visually de-emphasise cards for modules not implemented yet. */
  muted?: boolean;
}

export function StatCard({ label, value, hint, muted }: StatCardProps): JSX.Element {
  return (
    <div className={`stat-card${muted ? ' muted' : ''}`}>
      <div className="label">{label}</div>
      <div className="value">{value}</div>
      {hint && <div className="hint">{hint}</div>}
    </div>
  );
}
