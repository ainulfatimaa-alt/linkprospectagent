import type { ReactNode } from 'react';

interface PanelProps {
  title?: string;
  hint?: string;
  actions?: ReactNode;
  children: ReactNode;
}

export function Panel({ title, hint, actions, children }: PanelProps): JSX.Element {
  return (
    <section className="panel">
      {(title || actions) && (
        <div className="panel-header">
          <div>
            {title && <h2>{title}</h2>}
            {hint && <div className="panel-hint">{hint}</div>}
          </div>
          {actions}
        </div>
      )}
      {children}
    </section>
  );
}
