import type { ReactNode } from 'react';

interface FieldProps {
  label: string;
  help?: string;
  htmlFor?: string;
  span2?: boolean;
  children: ReactNode;
}

export function Field({ label, help, htmlFor, span2, children }: FieldProps): JSX.Element {
  return (
    <div className={`field${span2 ? ' span-2' : ''}`}>
      <label htmlFor={htmlFor}>{label}</label>
      {children}
      {help && <span className="help">{help}</span>}
    </div>
  );
}
