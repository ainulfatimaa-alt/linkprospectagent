interface BadgeProps {
  kind: 'info' | 'warning' | 'error' | 'success' | 'neutral';
  children: string;
}

export function Badge({ kind, children }: BadgeProps): JSX.Element {
  return <span className={`badge ${kind}`}>{children}</span>;
}
