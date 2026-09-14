interface TextInputProps {
  id: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  type?: 'text' | 'time' | 'date';
}

export function TextInput({ id, value, onChange, placeholder, disabled, type = 'text' }: TextInputProps): JSX.Element {
  return (
    <input
      id={id}
      className="input"
      type={type}
      value={value}
      placeholder={placeholder}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}
