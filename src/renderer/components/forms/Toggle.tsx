interface ToggleProps {
  id: string;
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  help?: string;
  disabled?: boolean;
}

export function Toggle({ id, label, checked, onChange, help, disabled }: ToggleProps): JSX.Element {
  return (
    <label className="toggle" htmlFor={id}>
      <input id={id} type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span>
        <div className="toggle-label">{label}</div>
        {help && <div className="help">{help}</div>}
      </span>
    </label>
  );
}
