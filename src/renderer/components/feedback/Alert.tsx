interface AlertProps {
  kind: 'success' | 'error' | 'warning' | 'info';
  message: string;
  details?: string[];
}

export function Alert({ kind, message, details }: AlertProps): JSX.Element {
  return (
    <div className={`alert ${kind}`} role={kind === 'error' ? 'alert' : 'status'}>
      {message}
      {details && details.length > 0 && (
        <ul>
          {details.map((d) => (
            <li key={d}>{d}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
