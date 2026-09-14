interface SelectOption<T extends string> {
  value: T;
  label: string;
}

interface SelectProps<T extends string> {
  id: string;
  value: T;
  options: readonly SelectOption<T>[] | readonly T[];
  onChange: (value: T) => void;
  disabled?: boolean;
}

function normalise<T extends string>(options: readonly SelectOption<T>[] | readonly T[]): SelectOption<T>[] {
  return options.map((o) => (typeof o === 'string' ? { value: o, label: o } : o));
}

export function Select<T extends string>({ id, value, options, onChange, disabled }: SelectProps<T>): JSX.Element {
  return (
    <select id={id} className="select" value={value} disabled={disabled} onChange={(e) => onChange(e.target.value as T)}>
      {normalise(options).map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}
