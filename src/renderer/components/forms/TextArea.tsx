interface TextAreaProps {
  id: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  rows?: number;
  mono?: boolean;
  disabled?: boolean;
}

export function TextArea({ id, value, onChange, placeholder, rows = 4, mono, disabled }: TextAreaProps): JSX.Element {
  return (
    <textarea
      id={id}
      className={`textarea${mono ? ' mono' : ''}`}
      value={value}
      rows={rows}
      placeholder={placeholder}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}
