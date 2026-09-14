import { useState } from 'react';
import { Panel } from '../layout/Panel';
import { Alert } from '../feedback/Alert';
import { Field } from '../forms/Field';
import { TextInput } from '../forms/TextInput';
import { TextArea } from '../forms/TextArea';
import { getApi, unwrap, errorMessage, ApiError } from '../../api/client';
import type { ProspectCreateInput } from '../../../shared/schemas/prospect.schema';
import type { ProspectRecord } from '../../../shared/types/prospect';
import { normalizeLinkedInProfileUrl } from '../../../shared/utils/linkedin-url';

interface AddProspectFormProps {
  onCreated: (prospect: ProspectRecord) => void;
  onCancel: () => void;
}

const EMPTY: ProspectCreateInput = {
  linkedinProfileUrl: '',
  firstName: '',
  lastName: '',
  fullName: '',
  companyName: '',
  jobTitle: '',
  industry: '',
  location: '',
  notes: '',
  source: 'manual'
};

export function AddProspectForm({ onCreated, onCancel }: AddProspectFormProps): JSX.Element {
  const [form, setForm] = useState<ProspectCreateInput>(EMPTY);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ message: string; details?: string[] } | null>(null);

  const set = <K extends keyof ProspectCreateInput>(key: K, value: ProspectCreateInput[K]): void => setForm((f) => ({ ...f, [key]: value }));
  const urlCheck = form.linkedinProfileUrl ? normalizeLinkedInProfileUrl(form.linkedinProfileUrl) : null;

  const submit = async (): Promise<void> => {
    setSaving(true);
    setError(null);
    try {
      const created = await unwrap(getApi().prospects.create(form));
      setForm(EMPTY);
      onCreated(created);
    } catch (err) {
      setError({ message: errorMessage(err), details: err instanceof ApiError ? err.details : undefined });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Panel title="Add prospect" hint="Only personal profile URLs (linkedin.com/in/...) are accepted. The URL is normalised and used to prevent duplicates.">
      {error && <Alert kind="error" message={error.message} details={error.details} />}
      <div className="form-grid">
        <Field label="LinkedIn profile URL" htmlFor="np-url" span2 help={urlCheck ? (urlCheck.ok ? `Will be stored as ${urlCheck.value.url}` : urlCheck.message) : 'e.g. https://www.linkedin.com/in/jane-doe'}>
          <TextInput id="np-url" value={form.linkedinProfileUrl} onChange={(v) => set('linkedinProfileUrl', v)} placeholder="https://www.linkedin.com/in/..." />
        </Field>
        <Field label="First name" htmlFor="np-first">
          <TextInput id="np-first" value={form.firstName ?? ''} onChange={(v) => set('firstName', v)} />
        </Field>
        <Field label="Last name" htmlFor="np-last">
          <TextInput id="np-last" value={form.lastName ?? ''} onChange={(v) => set('lastName', v)} />
        </Field>
        <Field label="Full name" htmlFor="np-full" help="Optional; derived from first + last when empty. Used to verify the profile page before sending.">
          <TextInput id="np-full" value={form.fullName ?? ''} onChange={(v) => set('fullName', v)} />
        </Field>
        <Field label="Company" htmlFor="np-company">
          <TextInput id="np-company" value={form.companyName ?? ''} onChange={(v) => set('companyName', v)} />
        </Field>
        <Field label="Job title" htmlFor="np-title">
          <TextInput id="np-title" value={form.jobTitle ?? ''} onChange={(v) => set('jobTitle', v)} />
        </Field>
        <Field label="Industry" htmlFor="np-industry">
          <TextInput id="np-industry" value={form.industry ?? ''} onChange={(v) => set('industry', v)} />
        </Field>
        <Field label="Location" htmlFor="np-location">
          <TextInput id="np-location" value={form.location ?? ''} onChange={(v) => set('location', v)} />
        </Field>
        <Field label="Notes (context for the first message)" htmlFor="np-notes" span2 help="Only facts written here can be used for personalisation. Nothing else is invented.">
          <TextArea id="np-notes" value={form.notes ?? ''} onChange={(v) => set('notes', v)} rows={3} />
        </Field>
      </div>
      <div className="btn-row" style={{ marginTop: 14 }}>
        <button className="btn primary" onClick={() => void submit()} disabled={saving || !urlCheck?.ok}>
          {saving ? 'Saving…' : 'Add prospect'}
        </button>
        <button className="btn" onClick={onCancel} disabled={saving}>
          Cancel
        </button>
      </div>
    </Panel>
  );
}
