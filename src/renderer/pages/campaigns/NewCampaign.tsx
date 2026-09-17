import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { PageHeader } from '../../components/layout/PageHeader';
import { Panel } from '../../components/layout/Panel';
import { Alert } from '../../components/feedback/Alert';
import { Badge } from '../../components/feedback/Badge';
import { StatCard } from '../../components/cards/StatCard';
import { Field } from '../../components/forms/Field';
import { TextInput } from '../../components/forms/TextInput';
import { NumberInput } from '../../components/forms/NumberInput';
import { Toggle } from '../../components/forms/Toggle';
import { getApi, unwrap, errorMessage } from '../../api/client';
import type { CampaignAudiencePreview } from '../../../shared/types/campaigns';
import { LINKEDIN_HARD_DAILY_CEILING } from '../../../shared/constants/app';
import { fmtTime, TIMEZONE_OPTIONS } from '../../components/campaigns/campaign-labels';
import { describeActiveWindow, isOvernightWindow, validateActiveWindow } from '../../../shared/utils/active-hours';

const STEPS = ['Details', 'Audience', 'Schedule', 'Outreach rules', 'Review'] as const;

interface WizardForm {
  name: string;
  businessTimezone: string;
  activeHoursStart: string;
  activeHoursEnd: string;
  rampEnabled: boolean;
  rampStartLimit: number;
  rampDailyIncrement: number;
  rampMaximum: number;
  autoSendFirstMessage: boolean;
  autoSendFollowUps: boolean;
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

function scheduleProblems(f: WizardForm): string[] {
  const problems: string[] = [];
  const windowProblem = validateActiveWindow(f.activeHoursStart, f.activeHoursEnd);
  if (windowProblem) problems.push(windowProblem);
  if (!f.businessTimezone.trim()) problems.push('A business timezone is required.');
  if (f.rampStartLimit > f.rampMaximum) problems.push('The Day 1 limit cannot exceed the maximum.');
  if (f.rampMaximum < 1 || f.rampMaximum > LINKEDIN_HARD_DAILY_CEILING) problems.push(`The maximum must be between 1 and ${LINKEDIN_HARD_DAILY_CEILING}.`);
  return problems;
}

/** Five-step wizard. Creating the campaign never starts it; Start is a separate, confirmed action on the dashboard. */
export function NewCampaign(): JSX.Element {
  const navigate = useNavigate();
  const [step, setStep] = useState(0);
  const [form, setForm] = useState<WizardForm>({
    name: '',
    businessTimezone: 'Asia/Dubai',
    activeHoursStart: '09:00',
    activeHoursEnd: '18:00',
    rampEnabled: true,
    rampStartLimit: 50,
    rampDailyIncrement: 10,
    rampMaximum: LINKEDIN_HARD_DAILY_CEILING,
    autoSendFirstMessage: false,
    autoSendFollowUps: false
  });
  const [audience, setAudience] = useState<CampaignAudiencePreview | null>(null);
  const [audienceError, setAudienceError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = <K extends keyof WizardForm>(key: K, value: WizardForm[K]): void => setForm((f) => ({ ...f, [key]: value }));

  const loadAudience = async (): Promise<void> => {
    setAudienceError(null);
    try {
      setAudience(await unwrap(getApi().campaigns.previewAudience()));
    } catch (err) {
      setAudienceError(errorMessage(err));
    }
  };

  useEffect(() => {
    // Defaults come from the saved settings so the wizard starts from what the operator already configured.
    void (async () => {
      try {
        const s = await unwrap(getApi().settings.getAll());
        setForm((f) => ({ ...f, businessTimezone: s.businessTimezone, activeHoursStart: s.activeHoursStart, activeHoursEnd: s.activeHoursEnd }));
      } catch {
        /* keep built-in defaults */
      }
      await loadAudience();
    })();
  }, []);

  const problems = step >= 2 ? scheduleProblems(form) : [];
  const canNext = step === 0 ? form.name.trim().length > 0 : step === 2 ? problems.length === 0 : true;

  const create = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const created = await unwrap(
        getApi().campaigns.create({
          name: form.name.trim(),
          audienceType: 'EXISTING_CONNECTIONS',
          businessTimezone: form.businessTimezone.trim(),
          activeHoursStart: form.activeHoursStart,
          activeHoursEnd: form.activeHoursEnd,
          rampEnabled: form.rampEnabled,
          rampStartLimit: form.rampStartLimit,
          rampDailyIncrement: form.rampDailyIncrement,
          rampMaximum: form.rampMaximum,
          autoSendFirstMessage: form.autoSendFirstMessage,
          autoSendFollowUps: form.autoSendFollowUps
        })
      );
      navigate(`/campaigns/${created.id}`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader title="New Campaign" description="Five short steps. The campaign is saved as a draft - nothing is sent until you press Start on its dashboard." />
      <div className="wizard-steps">
        {STEPS.map((label, i) => (
          <div key={label} className={`wizard-step${i === step ? ' current' : i < step ? ' done' : ''}`}>
            <span className="wizard-step-index">{i + 1}</span>
            <span>{label}</span>
          </div>
        ))}
      </div>
      {error && <Alert kind="error" message={error} />}

      {step === 0 && (
        <Panel title="Details">
          <div className="form-grid">
            <Field label="Campaign name" htmlFor="name" span2>
              <TextInput id="name" value={form.name} onChange={(v) => set('name', v)} placeholder="e.g. Reconnect with existing connections - Q4" />
            </Field>
            <Field label="Audience" help="Version 1 works with the people you are already connected to on LinkedIn." span2>
              <div className="static-value">Existing LinkedIn Connections</div>
            </Field>
          </div>
        </Panel>
      )}

      {step === 1 && (
        <Panel
          title="Audience preview"
          hint="Built from the connections already discovered and classified on this computer. Nothing is fetched from LinkedIn here."
          actions={
            <button className="btn small" onClick={() => void loadAudience()}>
              Refresh audience
            </button>
          }
        >
          {audienceError && <Alert kind="error" message={audienceError} />}
          {audience && (
            <>
              <div className="stat-grid">
                <StatCard label="Total connections found" value={audience.totalAvailable} hint={`${audience.classified} checked · ${audience.pendingHistory} not yet checked`} />
                <StatCard label="Never contacted" value={audience.neverContacted} hint="Eligible for a conversation-first message" />
                <StatCard label="Messaged, no reply" value={audience.outboundNoReply} hint="Follow-ups only when the rules allow" />
                <StatCard label="Replied" value={audience.inboundReply} hint="Handled through conversations" />
                <StatCard label="Active conversation" value={audience.activeConversation} hint="Never auto-messaged" />
                <StatCard label="Opted out" value={audience.optedOut} hint="Never contacted again" />
                <StatCard label="Needs review" value={audience.needsReview} hint="Unclear history" />
              </div>
              <p className="muted small-text">Last connection check: {fmtTime(audience.lastSyncedAt)}. To include more connections, run the sync from Existing Connections first.</p>
            </>
          )}
        </Panel>
      )}

      {step === 2 && (
        <Panel title="Schedule" hint="These are this campaign's own settings. Changing them later is always an explicit, saved action.">
          <div className="form-grid">
            <Field label="Business timezone" htmlFor="tz" help="Active hours and the daily ramp follow this timezone.">
              <input id="tz" className="input" list="tz-options" value={form.businessTimezone} onChange={(e) => set('businessTimezone', e.target.value)} />
              <datalist id="tz-options">
                {TIMEZONE_OPTIONS.map((tz) => (
                  <option key={tz} value={tz} />
                ))}
              </datalist>
            </Field>
            <div />
            <Field label="Active hours start" htmlFor="start">
              <TextInput id="start" type="time" value={form.activeHoursStart} onChange={(v) => set('activeHoursStart', v)} />
            </Field>
            <Field label="Active hours end" htmlFor="end" help={HHMM.test(form.activeHoursStart) && HHMM.test(form.activeHoursEnd) && isOvernightWindow(form.activeHoursStart, form.activeHoursEnd) ? `Overnight window: active from ${form.activeHoursStart} until ${form.activeHoursEnd} the next day.` : 'An end earlier than the start makes an overnight window (e.g. 18:00 to 01:00).'}>
              <TextInput id="end" type="time" value={form.activeHoursEnd} onChange={(v) => set('activeHoursEnd', v)} />
            </Field>
            <Field label="Daily ramp" span2>
              <Toggle id="ramp" label="Ramp up gradually" checked={form.rampEnabled} onChange={(v) => set('rampEnabled', v)} help="Start small and increase the daily allowance each day. The allowance is a ceiling, never a target." />
            </Field>
            <Field label="Day 1 limit" htmlFor="d1">
              <NumberInput id="d1" value={form.rampStartLimit} onChange={(v) => set('rampStartLimit', v)} min={0} max={LINKEDIN_HARD_DAILY_CEILING} disabled={!form.rampEnabled} />
            </Field>
            <Field label="Daily increase" htmlFor="inc">
              <NumberInput id="inc" value={form.rampDailyIncrement} onChange={(v) => set('rampDailyIncrement', v)} min={0} max={LINKEDIN_HARD_DAILY_CEILING} disabled={!form.rampEnabled} />
            </Field>
            <Field label="Maximum per day" htmlFor="max" help={`Never above the global ceiling of ${LINKEDIN_HARD_DAILY_CEILING}.`}>
              <NumberInput id="max" value={form.rampMaximum} onChange={(v) => set('rampMaximum', v)} min={1} max={LINKEDIN_HARD_DAILY_CEILING} />
            </Field>
          </div>
          {problems.length > 0 && <Alert kind="warning" message={problems.join(' ')} />}
        </Panel>
      )}

      {step === 3 && (
        <Panel title="Outreach rules">
          <div className="form-grid">
            <Field label="First message strategy" span2>
              <div className="static-value">
                <Badge kind="info">Conversation First</Badge>
                <span className="muted" style={{ marginLeft: 10 }}>
                  First outreach starts a natural conversation. Services are introduced only when conversation context supports it.
                </span>
              </div>
            </Field>
            <Field label="Sending" span2>
              <Toggle id="autosend" label="Send first messages automatically while the campaign is running" checked={form.autoSendFirstMessage} onChange={(v) => set('autoSendFirstMessage', v)} help="Off: drafts wait for you to press Send Now. On: the campaign sends them gradually within the active hours, one at a time, never above the daily allowance." />
            </Field>
            <Field label="Auto-send no-reply follow-ups" span2>
              <Toggle id="autofollowups" label={form.autoSendFollowUps ? 'ON' : 'OFF'} checked={form.autoSendFollowUps} onChange={(v) => set('autoSendFollowUps', v)} help={form.autoSendFollowUps ? 'Automatically sends eligible follow-ups to contacts who have not replied. Replies still require handling.' : 'Follow-up drafts require approval before sending. Replies are always handled by you.'} />
            </Field>
          </div>
        </Panel>
      )}

      {step === 4 && (
        <Panel title="Review" hint="Creating the campaign saves it as a draft. Start it from the campaign page when you are ready.">
          <dl className="review-list">
            <dt>Name</dt>
            <dd>{form.name}</dd>
            <dt>Audience</dt>
            <dd>
              Existing LinkedIn Connections
              {audience && (
                <span className="muted">
                  {' '}
                  · {audience.classified} checked ({audience.neverContacted} never contacted, {audience.inboundReply + audience.activeConversation} replied, {audience.optedOut} opted out, {audience.needsReview} need review)
                </span>
              )}
            </dd>
            <dt>Timezone & hours</dt>
            <dd>
              {describeActiveWindow(form.activeHoursStart, form.activeHoursEnd, form.businessTimezone)}
            </dd>
            <dt>Daily ramp</dt>
            <dd>{form.rampEnabled ? `Day 1: ${form.rampStartLimit}, +${form.rampDailyIncrement}/day, up to ${form.rampMaximum}` : `Ramp off · up to ${form.rampMaximum} per day`}</dd>
            <dt>Auto-send first messages</dt>
            <dd>{form.autoSendFirstMessage ? 'On - gradual, within active hours' : 'Off - drafts wait for Send Now'}</dd>
            <dt>Auto-send no-reply follow-ups</dt>
            <dd>{form.autoSendFollowUps ? 'On - eligible follow-ups to contacts who have not replied are sent automatically; replies still require handling' : 'Off - follow-up drafts require approval before sending'}</dd>
          </dl>
        </Panel>
      )}

      <div className="btn-row wizard-nav">
        <button className="btn" onClick={() => navigate('/campaigns')} disabled={busy}>
          Cancel
        </button>
        <span className="spacer" />
        {step > 0 && (
          <button className="btn" onClick={() => setStep((s) => s - 1)} disabled={busy}>
            Back
          </button>
        )}
        {step < STEPS.length - 1 && (
          <button className="btn primary" onClick={() => setStep((s) => s + 1)} disabled={!canNext}>
            Next
          </button>
        )}
        {step === STEPS.length - 1 && (
          <button className="btn primary" onClick={() => void create()} disabled={busy || scheduleProblems(form).length > 0}>
            {busy ? 'Creating…' : 'Create Campaign'}
          </button>
        )}
      </div>
    </>
  );
}
