/**
 * Edits a string[] as one item per line. Keeps the persona form simple while
 * mapping cleanly onto the array fields in the schema.
 */
interface ListInputProps {
  id: string;
  value: string[];
  onChange: (value: string[]) => void;
  placeholder?: string;
  rows?: number;
  disabled?: boolean;
}

export function ListInput({ id, value, onChange, placeholder, rows = 3, disabled }: ListInputProps): JSX.Element {
  return (
    <textarea
      id={id}
      className="textarea"
      rows={rows}
      placeholder={placeholder}
      disabled={disabled}
      value={value.join('\n')}
      onChange={(e) => onChange(e.target.value.split('\n'))}
      onBlur={(e) =>
        onChange(
          e.target.value
            .split('\n')
            .map((s) => s.trim())
            .filter((s) => s.length > 0)
        )
      }
    />
  );
}
