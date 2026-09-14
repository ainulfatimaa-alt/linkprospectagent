import { useEffect, useState } from 'react';
import { PageHeader } from '../components/layout/PageHeader';
import { Panel } from '../components/layout/Panel';
import { Alert } from '../components/feedback/Alert';
import { Field } from '../components/forms/Field';
import { TextInput } from '../components/forms/TextInput';
import { TextArea } from '../components/forms/TextArea';
import { Select } from '../components/forms/Select';
import { ListInput } from '../components/forms/ListInput';
import { getApi, unwrap, errorMessage, ApiError } from '../api/client';
import {
  ApproachTypeSchema,
  FollowupStyleSchema,
  MessageLengthSchema,
  OpenerStyleSchema,
  PersonaToneSchema,
  PostingStyleSchema,
  type Persona,
  type PersonaRecord
} from '../../shared/schemas/persona.schema';

type Status = { kind: 'success' | 'error' | 'info'; message: string; details?: string[] } | null;

function toForm(record: PersonaRecord): Persona {
  const { id: _id, updatedAt: _updatedAt, ...persona } = record;
  return persona;
}

export function PersonaPage(): JSX.Element {
  const [form, setForm] = useState<Persona | null>(null);
  const [saved, setSaved] = useState<PersonaRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<Status>(null);

  const load = async (): Promise<void> => {
    setLoading(true);
    try {
      const record = await unwrap(getApi().persona.get());
      setSaved(record);
      setForm(toForm(record));
      setStatus(null);
    } catch (err) {
      setStatus({ kind: 'error', message: errorMessage(err) });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const set = <K extends keyof Persona>(key: K, value: Persona[K]): void => {
    setForm((prev) => (prev ? { ...prev, [key]: value } : prev));
  };

  const onSave = async (): Promise<void> => {
    if (!form) return;
    setSaving(true);
    setStatus(null);
    try {
      const record = await unwrap(getApi().persona.update(form));
      setSaved(record);
      setForm(toForm(record));
      setStatus({ kind: 'success', message: `Persona saved at ${new Date(record.updatedAt).toLocaleTimeString()}.` });
    } catch (err) {
      setStatus({
        kind: 'error',
        message: err instanceof ApiError ? err.message : errorMessage(err),
        details: err instanceof ApiError ? err.details : undefined
      });
    } finally {
      setSaving(false);
    }
  };

  const onReload = (): void => {
    if (saved) {
      setForm(toForm(saved));
      setStatus({ kind: 'info', message: 'Unsaved changes discarded; showing the last saved persona.' });
    } else {
      void load();
    }
  };

  const onResetDefaults = async (): Promise<void> => {
    setSaving(true);
    try {
      const record = await unwrap(getApi().persona.reset());
      setSaved(record);
      setForm(toForm(record));
      setStatus({ kind: 'success', message: 'Persona reset to defaults.' });
    } catch (err) {
      setStatus({ kind: 'error', message: errorMessage(err) });
    } finally {
      setSaving(false);
    }
  };

  const dirty = form && saved ? JSON.stringify(form) !== JSON.stringify(toForm(saved)) : false;

  return (
    <>
      <PageHeader
        title="Persona"
        description="Who the agent writes as. Every generated LinkedIn message and post uses these rules."
        actions={
          <>
            <button className="btn" onClick={onReload} disabled={loading || saving}>
              Reload
            </button>
            <button className="btn danger" onClick={() => void onResetDefaults()} disabled={loading || saving}>
              Reset to defaults
            </button>
            <button className="btn primary" onClick={() => void onSave()} disabled={loading || saving || !form}>
              {saving ? 'Saving...' : 'Save'}
            </button>
          </>
        }
      />
      {status && <Alert kind={status.kind} message={status.message} details={status.details} />}
      {loading && !form && <div className="loading">Loading persona...</div>}
      {form && (
        <>
          <Panel title="Identity">
            <div className="form-grid">
              <Field label="Sender name" htmlFor="senderName">
                <TextInput id="senderName" value={form.senderName} onChange={(v) => set('senderName', v)} placeholder="e.g. Sarah Ahmed" />
              </Field>
              <Field label="Company name" htmlFor="companyName">
                <TextInput id="companyName" value={form.companyName} onChange={(v) => set('companyName', v)} />
              </Field>
              <Field label="Role" htmlFor="role">
                <TextInput id="role" value={form.role} onChange={(v) => set('role', v)} placeholder="e.g. Business Development Manager" />
              </Field>
              <Field label="Geographic focus" htmlFor="geographicFocus" help="One per line">
                <ListInput id="geographicFocus" value={form.geographicFocus} onChange={(v) => set('geographicFocus', v)} placeholder={'UAE\nDubai'} />
              </Field>
              <Field label="Target customer" htmlFor="targetCustomer" span2>
                <TextArea id="targetCustomer" value={form.targetCustomer} onChange={(v) => set('targetCustomer', v)} rows={3} placeholder="Who are we reaching out to and why?" />
              </Field>
              <Field label="Industries" htmlFor="industries" help="One per line" span2>
                <ListInput id="industries" value={form.industries} onChange={(v) => set('industries', v)} placeholder={'Real estate\nFintech'} />
              </Field>
            </div>
          </Panel>

          <Panel title="Messaging style">
            <div className="form-grid">
              <Field label="Tone" htmlFor="tone">
                <Select id="tone" value={form.tone} options={PersonaToneSchema.options} onChange={(v) => set('tone', v)} />
              </Field>
              <Field label="Message length" htmlFor="messageLength">
                <Select id="messageLength" value={form.messageLength} options={MessageLengthSchema.options} onChange={(v) => set('messageLength', v)} />
              </Field>
              <Field label="Preferred opener style" htmlFor="preferredOpenerStyle">
                <Select id="preferredOpenerStyle" value={form.preferredOpenerStyle} options={OpenerStyleSchema.options} onChange={(v) => set('preferredOpenerStyle', v)} />
              </Field>
              <Field label="Approach type" htmlFor="approachType">
                <Select id="approachType" value={form.approachType} options={ApproachTypeSchema.options} onChange={(v) => set('approachType', v)} />
              </Field>
              <Field label="Follow-up style" htmlFor="followupStyle">
                <Select id="followupStyle" value={form.followupStyle} options={FollowupStyleSchema.options} onChange={(v) => set('followupStyle', v)} />
              </Field>
              <Field label="Posting style" htmlFor="postingStyle">
                <Select id="postingStyle" value={form.postingStyle} options={PostingStyleSchema.options} onChange={(v) => set('postingStyle', v)} />
              </Field>
              <Field label="Prohibited wording" htmlFor="prohibitedWording" help="Words or phrases the agent must never use. One per line." span2>
                <ListInput id="prohibitedWording" value={form.prohibitedWording} onChange={(v) => set('prohibitedWording', v)} placeholder={'guaranteed\nlimited time offer'} />
              </Field>
              <Field label="CTA rules" htmlFor="ctaRules" help="How and when to ask for a call, meeting or reply." span2>
                <TextArea id="ctaRules" value={form.ctaRules} onChange={(v) => set('ctaRules', v)} rows={3} />
              </Field>
            </div>
          </Panel>

          <Panel title="Examples and raw persona">
            <div className="form-grid">
              <Field label="Example messages" htmlFor="examples" help="One example per line. These anchor the AI's style." span2>
                <ListInput id="examples" value={form.examples} onChange={(v) => set('examples', v)} rows={6} />
              </Field>
              <Field label="Raw persona text" htmlFor="rawPersonaText" help="Free-form description appended to every prompt." span2>
                <TextArea id="rawPersonaText" value={form.rawPersonaText} onChange={(v) => set('rawPersonaText', v)} rows={8} mono />
              </Field>
            </div>
          </Panel>

          <div className="sticky-actions btn-row">
            <button className="btn primary" onClick={() => void onSave()} disabled={saving || !dirty}>
              {saving ? 'Saving...' : dirty ? 'Save changes' : 'Saved'}
            </button>
            {saved && <span className="dim">Last saved: {new Date(saved.updatedAt).toLocaleString()}</span>}
          </div>
        </>
      )}
    </>
  );
}
