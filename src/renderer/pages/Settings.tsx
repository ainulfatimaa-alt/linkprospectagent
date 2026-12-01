import { useEffect, useState } from 'react';
import { PageHeader } from '../components/layout/PageHeader';
import { Panel } from '../components/layout/Panel';
import { Alert } from '../components/feedback/Alert';
import { Badge } from '../components/feedback/Badge';
import { Field } from '../components/forms/Field';
import { TextInput } from '../components/forms/TextInput';
import { NumberInput } from '../components/forms/NumberInput';
import { Toggle } from '../components/forms/Toggle';
import { ListInput } from '../components/forms/ListInput';
import { getApi, unwrap, errorMessage, ApiError } from '../api/client';
import type { AppSettings } from '../../shared/schemas/settings.schema';
import type { GroqStatus, GroqTestResult } from '../../shared/schemas/groq.schema';
import { DEFAULT_GROQ_MODEL } from '../../shared/constants/app';
import type { DailyRampStatus } from '../../shared/types/ramp';
import type { AppInfo } from '../../shared/types/ipc';
import type { SecretName, SecretsView } from '../../shared/types/api';
import type { WhatsAppLogEntry, WhatsAppStatusView } from '../../shared/types/whatsapp';
import { LINKEDIN_HARD_DAILY_CEILING } from '../../shared/constants/app';
import { LinkedInStatusPanel } from '../components/linkedin/LinkedInStatusPanel';
import { Select } from '../components/forms/Select';
import { fmtDate } from '../components/outreach/outreach-labels';
import { SocialConnections } from '../components/social/SocialConnections';
import type { SocialConnectionsSummary } from '../../shared/types/social';
import { MeetingAutomationPanel } from '../components/meetings/MeetingAutomationPanel';

type Section = 'general' | 'groq' | 'linkedin' | 'approvals' | 'meetings' | 'discovery' | 'security';
type Status = { kind: 'success' | 'error' | 'info' | 'warning'; message: string; details?: string[] } | null;

const SECTIONS: { id: Section; label: string }[] = [
  { id: 'general', label: 'General' },
  { id: 'groq', label: 'AI (Groq)' },
  { id: 'linkedin', label: 'LinkedIn automation' },
  { id: 'approvals', label: 'Approvals & WhatsApp' },
  { id: 'meetings', label: 'Meeting Automation' },
  { id: 'discovery', label: 'Lead discovery' },
  { id: 'security', label: 'Security & backup' }
];

const SECRET_LABEL: Record<SecretName, string> = {
  groqApiKey: 'Groq API key',
  redditClientId: 'Reddit app client id (retired)',
  redditClientSecret: 'Reddit app secret (retired)',
  metaAccessToken: 'Meta access token (retired)'
};
/** API credentials from the former Reddit / Instagram API integration: kept (encrypted) if saved earlier, never used, removable. */
const RETIRED_SECRETS: SecretName[] = ['redditClientId', 'redditClientSecret', 'metaAccessToken'];

/** Write-only credential field: the value is sent to Windows secure storage and never shown again. */
function SecretField({ name, view, help, onChange }: { name: SecretName; view: SecretsView | null; help: string; onChange: (v: SecretsView) => void }): JSX.Element {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const s = view?.secrets[name];
  const save = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      onChange(await unwrap(getApi().secrets.set(name, value)));
      setValue('');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const clear = async (): Promise<void> => {
    setBusy(true);
    try {
      onChange(await unwrap(getApi().secrets.clear(name)));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Field label={SECRET_LABEL[name]} htmlFor={`secret-${name}`} help={help}>
      <div className="btn-row">
        <input id={`secret-${name}`} className="input" type="password" autoComplete="off" value={value} placeholder={s?.configured ? `saved (${s.hint ?? 'hidden'})` : 'not set'} onChange={(e) => setValue(e.target.value)} disabled={busy || view?.available === false} />
        <button className="btn small" onClick={() => void save()} disabled={busy || !value.trim()}>
          Save
        </button>
        {s?.configured && (
          <button className="btn small" onClick={() => void clear()} disabled={busy}>
            Remove
          </button>
        )}
      </div>
      {s?.unreadable && <div className="help">Saved under another Windows user or machine and cannot be read here; save it again.</div>}
      {error && <div className="help" style={{ color: 'var(--danger, #e5534b)' }}>{error}</div>}
    </Field>
  );
}

export function SettingsPage(): JSX.Element {
  const [section, setSection] = useState<Section>('general');
  const [form, setForm] = useState<AppSettings | null>(null);
  const [saved, setSaved] = useState<AppSettings | null>(null);
  const [ramp, setRamp] = useState<DailyRampStatus | null>(null);
  const [groqStatus, setGroqStatus] = useState<GroqStatus | null>(null);
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [secrets, setSecrets] = useState<SecretsView | null>(null);
  const [whatsapp, setWhatsapp] = useState<WhatsAppStatusView | null>(null);
  const [waLog, setWaLog] = useState<WhatsAppLogEntry[]>([]);
  const [social, setSocial] = useState<SocialConnectionsSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<GroqTestResult | null>(null);
  const [status, setStatus] = useState<Status>(null);

  const load = async (): Promise<void> => {
    setLoading(true);
    try {
      const api = getApi();
      const [settings, rampStatus, groq, info, secretView, wa, log, socialView] = await Promise.all([
        unwrap(api.settings.getAll()),
        unwrap(api.settings.getRampStatus()),
        unwrap(api.groq.getStatus()),
        unwrap(api.app.getInfo()),
        unwrap(api.secrets.status()),
        unwrap(api.whatsapp.getStatus()),
        unwrap(api.whatsapp.log()),
        unwrap(api.social.connections())
      ]);
      setSocial(socialView);
      setSaved(settings);
      setForm(settings);
      setRamp(rampStatus);
      setGroqStatus(groq);
      setAppInfo(info);
      setSecrets(secretView);
      setWhatsapp(wa);
      setWaLog(log);
    } catch (err) {
      setStatus({ kind: 'error', message: errorMessage(err) });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const set = <K extends keyof AppSettings>(key: K, value: AppSettings[K]): void => {
    setForm((prev) => (prev ? { ...prev, [key]: value } : prev));
  };

  const dirty = form && saved ? JSON.stringify(form) !== JSON.stringify(saved) : false;

  const onSave = async (): Promise<void> => {
    if (!form || !saved) return;
    setSaving(true);
    setStatus(null);
    try {
      // Send only changed keys so validation errors point at what the user touched.
      const changes: Partial<AppSettings> = {};
      for (const key of Object.keys(form) as (keyof AppSettings)[]) {
        if (JSON.stringify(form[key]) !== JSON.stringify(saved[key])) {
          (changes as Record<string, unknown>)[key] = form[key];
        }
      }
      const api = getApi();
      const next = await unwrap(api.settings.update(changes));
      setSaved(next);
      setForm(next);
      setRamp(await unwrap(api.settings.getRampStatus()));
      setGroqStatus(await unwrap(api.groq.getStatus()));
      setWhatsapp(await unwrap(api.whatsapp.getStatus()));
      setStatus({ kind: 'success', message: 'Settings saved.' });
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

  const onReset = async (): Promise<void> => {
    setSaving(true);
    try {
      const next = await unwrap(getApi().settings.reset());
      setSaved(next);
      setForm(next);
      setRamp(await unwrap(getApi().settings.getRampStatus()));
      setStatus({ kind: 'warning', message: 'All settings reset to defaults (ramp start date preserved). Saved credentials are not affected.' });
    } catch (err) {
      setStatus({ kind: 'error', message: errorMessage(err) });
    } finally {
      setSaving(false);
    }
  };

  const onTestGroq = async (): Promise<void> => {
    setTesting(true);
    setTestResult(null);
    try {
      setTestResult(await unwrap(getApi().groq.testConnection()));
    } catch (err) {
      setTestResult({ ok: false, model: form?.groqModel ?? '', latencyMs: 0, message: errorMessage(err) });
    } finally {
      setTesting(false);
    }
  };

  const onSecrets = (v: SecretsView): void => {
    setSecrets(v);
    void unwrap(getApi().groq.getStatus()).then(setGroqStatus).catch(() => undefined);
  };

  const waAction = async (action: 'connect' | 'disconnect'): Promise<void> => {
    try {
      const api = getApi().whatsapp;
      setWhatsapp(await unwrap(action === 'connect' ? api.connect() : api.disconnect()));
    } catch (err) {
      setStatus({ kind: 'error', message: errorMessage(err) });
    }
  };

  const backup = async (): Promise<void> => {
    try {
      const r = await unwrap(getApi().backup.create());
      if (r.saved) setStatus({ kind: 'success', message: `Backup saved: ${r.path}` });
    } catch (err) {
      setStatus({ kind: 'error', message: errorMessage(err) });
    }
  };

  return (
    <>
      <PageHeader
        title="Settings"
        description="Application configuration. Credentials are stored encrypted with Windows secure storage and can never be read back on screen."
        actions={
          <>
            <button className="btn" onClick={() => saved && setForm(saved)} disabled={!dirty || saving}>
              Discard changes
            </button>
            <button className="btn danger" onClick={() => void onReset()} disabled={loading || saving}>
              Reset all
            </button>
            <button className="btn primary" onClick={() => void onSave()} disabled={!dirty || saving}>
              {saving ? 'Saving...' : 'Save'}
            </button>
          </>
        }
      />
      {status && <Alert kind={status.kind} message={status.message} details={status.details} />}
      {loading && !form && <div className="loading">Loading settings...</div>}

      {form && (
        <>
          <div className="section-tabs">
            {SECTIONS.map((s) => (
              <button key={s.id} className={section === s.id ? 'active' : ''} onClick={() => setSection(s.id)}>
                {s.label}
              </button>
            ))}
          </div>

          {section === 'general' && (
            <>
              <Panel title="General">
                <div className="form-grid">
                  <Field label="Business timezone" htmlFor="businessTimezone" help="Daily counters, active hours, discovery schedule and reports use this timezone (IANA name).">
                    <TextInput id="businessTimezone" value={form.businessTimezone} onChange={(v) => set('businessTimezone', v)} placeholder="Asia/Dubai" />
                  </Field>
                </div>
              </Panel>
              {appInfo && (
                <Panel title="Application">
                  <dl className="kv">
                    <dt>Version</dt>
                    <dd>{appInfo.version}</dd>
                    <dt>Database</dt>
                    <dd className="mono">{appInfo.databasePath}</dd>
                    <dt>Packaged</dt>
                    <dd>{appInfo.isPackaged ? 'yes' : 'no (development)'}</dd>
                  </dl>
                </Panel>
              )}
            </>
          )}

          {section === 'groq' && (
            <>
              <Panel
                title="Groq"
                hint="Used for first messages, follow-ups, reply suggestions and lead classification."
                actions={groqStatus && <Badge kind={groqStatus.configured ? 'success' : 'warning'}>{groqStatus.configured ? `key ${groqStatus.keyHint ?? 'set'}` : 'key missing'}</Badge>}
              >
                <div className="form-grid">
                  <SecretField name="groqApiKey" view={secrets} onChange={onSecrets} help="Saved encrypted. If none is saved here, GROQ_API_KEY from the .env file is used." />
                  <Field label="Model" htmlFor="groqModel" help="Overrides GROQ_MODEL from .env.">
                    <TextInput id="groqModel" value={form.groqModel} onChange={(v) => set('groqModel', v)} placeholder={DEFAULT_GROQ_MODEL} />
                  </Field>
                </div>
              </Panel>
              <Panel title="Connection test" hint="Sends a minimal harmless prompt and reports success or failure.">
                <div className="btn-row">
                  <button className="btn" onClick={() => void onTestGroq()} disabled={testing}>
                    {testing ? 'Testing...' : 'Test Groq connection'}
                  </button>
                  {dirty && <span className="dim">Save the model setting first to test it.</span>}
                </div>
                {testResult && (
                  <div style={{ marginTop: 12 }}>
                    <Alert kind={testResult.ok ? 'success' : 'error'} message={testResult.message} />
                  </div>
                )}
              </Panel>
            </>
          )}

          {section === 'linkedin' && (
            <>
              <LinkedInStatusPanel
                onStatusChange={(s) => {
                  // Challenge detection may have flipped pauseAutomation in the main process; mirror it.
                  if (saved && s.automationPausedSetting !== saved.pauseAutomation) void load();
                }}
              />
              <Panel title="Browser / session" hint="LinkProspect uses its own isolated browser profile. Your everyday Chrome or Edge profile is never touched.">
                <div className="form-grid">
                  <Field label="Browser channel" htmlFor="linkedinBrowserChannel" help="'auto' tries Google Chrome, then Microsoft Edge. Applies the next time the browser is opened.">
                    <Select id="linkedinBrowserChannel" value={form.linkedinBrowserChannel} options={[
                      { value: 'auto', label: 'Auto (Chrome, then Edge)' },
                      { value: 'chrome', label: 'Google Chrome' },
                      { value: 'msedge', label: 'Microsoft Edge' }
                    ]} onChange={(v) => set('linkedinBrowserChannel', v)} />
                  </Field>
                  <Field label="Navigation timeout (seconds)" htmlFor="linkedinNavigationTimeoutSeconds">
                    <NumberInput id="linkedinNavigationTimeoutSeconds" value={form.linkedinNavigationTimeoutSeconds} min={10} max={180} onChange={(v) => set('linkedinNavigationTimeoutSeconds', v)} />
                  </Field>
                  <Field label="Login watch window (minutes)" htmlFor="linkedinLoginWatchMinutes" help="How long the app watches the browser after 'Open LinkedIn Login' for you to finish signing in.">
                    <NumberInput id="linkedinLoginWatchMinutes" value={form.linkedinLoginWatchMinutes} min={1} max={60} onChange={(v) => set('linkedinLoginWatchMinutes', v)} />
                  </Field>
                </div>
              </Panel>
              <Panel title="Automation controls" hint="Scheduled sending runs only while a campaign is Running (Campaigns page). Every send passes all pre-send checks whatever these values are.">
                <div className="form-grid">
                  <div className="span-2">
                    <p className="muted">The emergency stop is the bar at the top of every page. It is also switched on automatically if LinkedIn shows any restriction or challenge, and saving or resetting settings never releases it.</p>
                    <Toggle id="autoDraftFirstMessages" label="Auto-draft messages" checked={form.autoDraftFirstMessages} onChange={(v) => set('autoDraftFirstMessages', v)} help="Let the scheduler generate first-message and follow-up drafts for the running campaign (max 2 each per cycle)." />
                  </div>
                  <Field label="Default active hours start" htmlFor="activeHoursStart" help="Business timezone; a running campaign's own hours take precedence">
                    <TextInput id="activeHoursStart" type="time" value={form.activeHoursStart} onChange={(v) => set('activeHoursStart', v)} />
                  </Field>
                  <Field label="Default active hours end" htmlFor="activeHoursEnd" help="Business timezone">
                    <TextInput id="activeHoursEnd" type="time" value={form.activeHoursEnd} onChange={(v) => set('activeHoursEnd', v)} />
                  </Field>
                  <Field label="Minimum delay between messages (seconds)" htmlFor="minimumDelayBetweenMessages" help="The interval between any two outbound messages. 100 messages at 300 s need about 8 h 20 min of active hours.">
                    <NumberInput id="minimumDelayBetweenMessages" value={form.minimumDelayBetweenMessages} min={30} max={86400} onChange={(v) => set('minimumDelayBetweenMessages', v)} />
                  </Field>
                  <Field label="Scheduler poll interval (seconds)" htmlFor="schedulerPollSeconds" help="Each cycle drafts at most 2 messages and sends at most 1.">
                    <NumberInput id="schedulerPollSeconds" value={form.schedulerPollSeconds} min={30} max={3600} onChange={(v) => set('schedulerPollSeconds', v)} />
                  </Field>
                </div>
              </Panel>

              <Panel title="First-message drafting" hint="Deterministic limits applied to every Groq draft. A draft outside these limits is rejected and regenerated once.">
                <div className="form-grid">
                  <Field label="Minimum length (characters)" htmlFor="firstMessageMinChars">
                    <NumberInput id="firstMessageMinChars" value={form.firstMessageMinChars} min={20} max={2000} onChange={(v) => set('firstMessageMinChars', v)} />
                  </Field>
                  <Field label="Maximum length (characters)" htmlFor="firstMessageMaxChars">
                    <NumberInput id="firstMessageMaxChars" value={form.firstMessageMaxChars} min={80} max={4000} onChange={(v) => set('firstMessageMaxChars', v)} />
                  </Field>
                  <Field label="Maximum paragraphs" htmlFor="firstMessageMaxParagraphs">
                    <NumberInput id="firstMessageMaxParagraphs" value={form.firstMessageMaxParagraphs} min={1} max={10} onChange={(v) => set('firstMessageMaxParagraphs', v)} />
                  </Field>
                  <div>
                    <Toggle id="firstMessageAllowEmoji" label="Allow emoji" checked={form.firstMessageAllowEmoji} onChange={(v) => set('firstMessageAllowEmoji', v)} help="Off by default; drafts containing emoji are rejected." />
                  </div>
                </div>
              </Panel>

              <Panel title="No-reply follow-ups and existing connections" hint="Automatic follow-ups are switched on per campaign (Auto-send no-reply follow-ups). A contact who has EVER replied never receives a generic follow-up, whatever these values are. The daily limit counts first messages, follow-ups and approved replies together.">
                <div className="form-grid">
                  <div className="span-2">
                    <Toggle id="followUpEnabled" label="Enable follow-up candidates" checked={form.followUpEnabled} onChange={(v) => set('followUpEnabled', v)} help="Off = no follow-up is ever eligible, in any campaign." />
                    <Toggle id="followUpRequireApproval" label="Follow-ups outside a campaign need a manual Send" checked={form.followUpRequireApproval} onChange={(v) => set('followUpRequireApproval', v)} help="Applies to prospects that are not in a live campaign; a campaign's own follow-up setting takes precedence." />
                  </div>
                  <Field label="Minimum hours after last outbound" htmlFor="followUpMinimumHoursAfterOutbound">
                    <NumberInput id="followUpMinimumHoursAfterOutbound" value={form.followUpMinimumHoursAfterOutbound} min={1} max={2160} onChange={(v) => set('followUpMinimumHoursAfterOutbound', v)} />
                  </Field>
                  <Field label="Maximum follow-ups per contact" htmlFor="followUpMaximumAttempts">
                    <NumberInput id="followUpMaximumAttempts" value={form.followUpMaximumAttempts} min={0} max={10} onChange={(v) => set('followUpMaximumAttempts', v)} />
                  </Field>
                  <Field label="Active conversation window (hours)" htmlFor="activeConversationWindowHours" help="A reply inside this window means the conversation is active: no cold follow-up.">
                    <NumberInput id="activeConversationWindowHours" value={form.activeConversationWindowHours} min={1} max={720} onChange={(v) => set('activeConversationWindowHours', v)} />
                  </Field>
                  <Field label="Connections per sync batch" htmlFor="connectionSyncBatchSize">
                    <NumberInput id="connectionSyncBatchSize" value={form.connectionSyncBatchSize} min={5} max={100} onChange={(v) => set('connectionSyncBatchSize', v)} />
                  </Field>
                  <Field label="Conversations per sync batch" htmlFor="conversationSyncBatchSize">
                    <NumberInput id="conversationSyncBatchSize" value={form.conversationSyncBatchSize} min={1} max={25} onChange={(v) => set('conversationSyncBatchSize', v)} />
                  </Field>
                  <Field label="Delay between sync batches (seconds)" htmlFor="connectionSyncBatchDelaySeconds">
                    <NumberInput id="connectionSyncBatchDelaySeconds" value={form.connectionSyncBatchDelaySeconds} min={10} max={3600} onChange={(v) => set('connectionSyncBatchDelaySeconds', v)} />
                  </Field>
                  <div className="span-2">
                    <Toggle
                      id="campaignTopUpMode"
                      label="Just-in-time campaign top-up (recommended)"
                      checked={form.campaignTopUpMode !== 'bulk'}
                      onChange={(v) => set('campaignTopUpMode', v ? 'just-in-time' : 'bulk')}
                      help="On: a running campaign reads nothing while it has people to message. When it has nobody left, it opens one unchecked conversation at a time (at least 3 minutes apart, up to the daily limit below) and never re-reads your connections list. Off: the older bulk top-up, which reads many conversations and more of the connections list."
                    />
                  </div>
                  <Field label="Conversation checks per day (just-in-time)" htmlFor="campaignDailyConversationChecks" help="LinkedIn reads the campaign may make per day to find never-contacted people; re-reading replied conversations counts too. 0 = none.">
                    <NumberInput id="campaignDailyConversationChecks" value={form.campaignDailyConversationChecks} min={0} max={200} onChange={(v) => set('campaignDailyConversationChecks', v)} />
                  </Field>
                </div>
              </Panel>

              <Panel title="Daily message limit and ramp" hint={`Hard ceiling: ${LINKEDIN_HARD_DAILY_CEILING} outbound messages per day (first messages + follow-ups + approved replies). A running campaign's ramp settings take precedence; this ceiling always applies.`}>
                <div className="form-grid">
                  <div className="span-2">
                    <Toggle id="messageRampEnabled" label="Enable ramp-up" checked={form.messageRampEnabled} onChange={(v) => set('messageRampEnabled', v)} help="Day 1 starts at the start limit and increases daily until the maximum." />
                  </div>
                  <Field label="Hard daily ceiling" htmlFor="maxFirstMessagesPerDay" help={`0-${LINKEDIN_HARD_DAILY_CEILING}. A target, never a quota: nothing is sent to reach it.`}>
                    <NumberInput id="maxFirstMessagesPerDay" value={form.maxFirstMessagesPerDay} min={0} max={LINKEDIN_HARD_DAILY_CEILING} onChange={(v) => set('maxFirstMessagesPerDay', v)} />
                  </Field>
                  <Field label="Ramp start limit (day 1)" htmlFor="messageRampStartLimit">
                    <NumberInput id="messageRampStartLimit" value={form.messageRampStartLimit} min={0} max={LINKEDIN_HARD_DAILY_CEILING} onChange={(v) => set('messageRampStartLimit', v)} />
                  </Field>
                  <Field label="Daily increment" htmlFor="messageRampDailyIncrement">
                    <NumberInput id="messageRampDailyIncrement" value={form.messageRampDailyIncrement} min={0} max={LINKEDIN_HARD_DAILY_CEILING} onChange={(v) => set('messageRampDailyIncrement', v)} />
                  </Field>
                  <Field label="Ramp maximum" htmlFor="messageRampMaximum">
                    <NumberInput id="messageRampMaximum" value={form.messageRampMaximum} min={0} max={LINKEDIN_HARD_DAILY_CEILING} onChange={(v) => set('messageRampMaximum', v)} />
                  </Field>
                  <Field label="Ramp start date" htmlFor="messageRampStartDate" help="Persisted so restarts never reset the ramp to day 1. Clear to restart the ramp.">
                    <TextInput id="messageRampStartDate" type="date" value={form.messageRampStartDate ?? ''} onChange={(v) => set('messageRampStartDate', v === '' ? null : v)} />
                  </Field>
                </div>
              </Panel>

              {ramp && (
                <Panel title="Today's counter" hint={`Business day ${ramp.businessDate} (${ramp.businessTimezone}), schedule from ${ramp.scheduleSource === 'campaign' ? 'the running campaign' : 'these settings'}. Only CONFIRMED sends count as sent.`}>
                  <dl className="kv">
                    <dt>Daily limit (ramp day {ramp.currentRampDay})</dt>
                    <dd>{ramp.dailyMessageLimit}</dd>
                    <dt>Sent today</dt>
                    <dd>
                      {ramp.messagesSentToday} ({ramp.firstMessagesSentToday} first, {ramp.followUpsSentToday} follow-up)
                    </dd>
                    <dt>Remaining today</dt>
                    <dd>{ramp.remainingMessagesToday}</dd>
                    <dt>Uncertain sends (need review)</dt>
                    <dd>{ramp.messagesUncertainToday}</dd>
                    <dt>Within active hours</dt>
                    <dd>{ramp.withinActiveHours ? 'yes' : 'no'}</dd>
                    <dt>Next send possible</dt>
                    <dd>{ramp.nextEligibleSendAt ? new Date(ramp.nextEligibleSendAt).toLocaleString() : 'not today'}</dd>
                    <dt>Last message sent</dt>
                    <dd>{ramp.lastMessageSentAt ? new Date(ramp.lastMessageSentAt).toLocaleString() : 'never'}</dd>
                    <dt>Automation</dt>
                    <dd>{ramp.automationPaused ? 'paused' : 'not paused (sends only while a campaign runs)'}</dd>
                  </dl>
                </Panel>
              )}
            </>
          )}

          {section === 'approvals' && (
            <>
              <Panel title="Reply approvals" hint="Once a contact replies, nothing is sent without a decision on the Approvals page (or by WhatsApp when it is linked).">
                <div className="form-grid">
                  <div className="span-2">
                    <Toggle id="autoReplyToInbound" label="Generate reply suggestions automatically" checked={form.autoReplyToInbound} onChange={(v) => set('autoReplyToInbound', v)} help="When on, the scheduler writes an AI suggestion for each new reply (sensitive or unclear messages get none - write those yourself). Suggestions are NEVER sent without approval." />
                  </div>
                  <Field label="Approval expires after (hours)" htmlFor="approvalExpiryHours" help="An undecided approval expires; nothing is sent.">
                    <NumberInput id="approvalExpiryHours" value={form.approvalExpiryHours} min={1} max={720} onChange={(v) => set('approvalExpiryHours', v)} />
                  </Field>
                  <Field label="Approved reply must be sent within (hours)" htmlFor="approvalSendWindowHours" help="If campaign hours, limits or pacing keep it waiting longer, it expires instead of going out stale.">
                    <NumberInput id="approvalSendWindowHours" value={form.approvalSendWindowHours} min={1} max={168} onChange={(v) => set('approvalSendWindowHours', v)} />
                  </Field>
                  <Field label="Max suggestion attempts" htmlFor="autoReplyMaxDraftAttempts">
                    <NumberInput id="autoReplyMaxDraftAttempts" value={form.autoReplyMaxDraftAttempts} min={1} max={5} onChange={(v) => set('autoReplyMaxDraftAttempts', v)} />
                  </Field>
                  <Field label="Conversation messages given to the model" htmlFor="autoReplyHistoryMessages">
                    <NumberInput id="autoReplyHistoryMessages" value={form.autoReplyHistoryMessages} min={2} max={40} onChange={(v) => set('autoReplyHistoryMessages', v)} />
                  </Field>
                </div>
              </Panel>
              <Panel title="WhatsApp" hint="Approve, reject or edit replies from WhatsApp: APPROVE LP-1042 / REJECT LP-1042 / EDIT LP-1042: your message." actions={whatsapp && <Badge kind={whatsapp.state === 'CONNECTED' ? 'success' : whatsapp.state === 'NOT_AVAILABLE' ? 'neutral' : 'warning'}>{whatsapp.state}</Badge>}>
                {whatsapp && <Alert kind={whatsapp.state === 'CONNECTED' ? 'success' : 'info'} message={whatsapp.detail} />}
                {whatsapp?.qrDataUrl && (
                  <div style={{ margin: '12px 0' }}>
                    <img src={whatsapp.qrDataUrl} alt="Scan this QR code with WhatsApp > Linked devices" width={240} height={240} />
                  </div>
                )}
                <div className="btn-row" style={{ margin: '8px 0 12px' }}>
                  <button className="btn" disabled={!whatsapp || whatsapp.state === 'NOT_AVAILABLE' || whatsapp.state === 'CONNECTED'} onClick={() => void waAction('connect')}>
                    Link / reconnect
                  </button>
                  <button className="btn" disabled={!whatsapp || whatsapp.state === 'NOT_AVAILABLE' || whatsapp.state === 'DISCONNECTED'} onClick={() => void waAction('disconnect')}>
                    Disconnect
                  </button>
                </div>
                <div className="form-grid">
                  <div className="span-2">
                    <Toggle id="whatsappEnabled" label="Use WhatsApp for approvals" checked={form.whatsappEnabled} onChange={(v) => set('whatsappEnabled', v)} help="Notifications and commands are only used when a provider is linked. The desktop Approvals page always works." />
                  </div>
                  <Field label="Authorized approver numbers" htmlFor="whatsappApproverNumbers" help="One international number per line (e.g. +971501234567). Messages from any other number are ignored without a reply.">
                    <ListInput id="whatsappApproverNumbers" value={form.whatsappApproverNumbers} onChange={(v) => set('whatsappApproverNumbers', v)} placeholder="+971501234567" />
                  </Field>
                  <Field label="Ignore commands older than (minutes)" htmlFor="whatsappCommandMaxAgeMinutes" help="Protects against history re-delivered after a reconnect.">
                    <NumberInput id="whatsappCommandMaxAgeMinutes" value={form.whatsappCommandMaxAgeMinutes} min={5} max={10080} onChange={(v) => set('whatsappCommandMaxAgeMinutes', v)} />
                  </Field>
                </div>
                {waLog.length > 0 && (
                  <div className="table-wrap" style={{ marginTop: 12 }}>
                    <table className="table">
                      <thead>
                        <tr>
                          <th>When</th>
                          <th>Direction</th>
                          <th>Number</th>
                          <th>Command</th>
                          <th>Approval</th>
                          <th>Outcome</th>
                        </tr>
                      </thead>
                      <tbody>
                        {waLog.slice(0, 30).map((e) => (
                          <tr key={e.id}>
                            <td className="nowrap">{fmtDate(e.createdAt)}</td>
                            <td>{e.direction}</td>
                            <td className="mono">{e.sender ?? '-'}</td>
                            <td>{e.command ?? '-'}</td>
                            <td className="mono">{e.approvalCode ?? '-'}</td>
                            <td>{e.outcome ?? e.status}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Panel>
            </>
          )}

          {section === 'discovery' && (
            <>
              <Panel title="Social research accounts" hint="Facebook, Instagram and Reddit are researched in your own signed-in browser windows, one separate profile each. No API keys, tokens, developer accounts or OAuth apps are needed. A closed window shows DISCONNECTED until you open it again.">
                {social ? <SocialConnections summary={social} /> : <div className="dim">Loading…</div>}
              </Panel>
              <Panel title="Daily discovery" hint="Separate from LinkedIn messaging. At the daily time, a research task is queued for each platform that has enabled sources (shown as AWAITING_USER_REVIEW): the platforms do not allow unattended collection, so nothing is read until you start it on that platform's page.">
                <div className="form-grid">
                  <div className="span-2">
                    <Toggle id="discoveryEnabled" label="Queue research every day" checked={form.discoveryEnabled} onChange={(v) => set('discoveryEnabled', v)} help="Off by default. Each platform's page can also turn its daily queue off. At the same time, posts still waiting for classification are classified." />
                    <Toggle id="discoveryAutoReport" label="Save an Excel report after each research run and daily job" checked={form.discoveryAutoReport} onChange={(v) => set('discoveryAutoReport', v)} />
                  </div>
                  <Field label="Daily time" htmlFor="discoveryDailyTime" help="Business timezone">
                    <TextInput id="discoveryDailyTime" type="time" value={form.discoveryDailyTime} onChange={(v) => set('discoveryDailyTime', v)} />
                  </Field>
                  <Field label="AI classifications per run" htmlFor="discoveryMaxClassificationsPerJob" help="Cost control; the rest wait for the next run.">
                    <NumberInput id="discoveryMaxClassificationsPerJob" value={form.discoveryMaxClassificationsPerJob} min={0} max={2000} onChange={(v) => set('discoveryMaxClassificationsPerJob', v)} />
                  </Field>
                  <Field label="Minimum score for imported posts" htmlFor="discoveryRelevanceThreshold" help="Each platform sets its own minimum on its research page.">
                    <NumberInput id="discoveryRelevanceThreshold" value={form.discoveryRelevanceThreshold} min={0} max={100} onChange={(v) => set('discoveryRelevanceThreshold', v)} />
                  </Field>
                  <Field label="High-priority score" htmlFor="discoveryHighPriorityThreshold">
                    <NumberInput id="discoveryHighPriorityThreshold" value={form.discoveryHighPriorityThreshold} min={0} max={100} onChange={(v) => set('discoveryHighPriorityThreshold', v)} />
                  </Field>
                  <Field label="Report folder" htmlFor="discoveryReportFolder" help="Leave empty for the app's own reports folder.">
                    <TextInput id="discoveryReportFolder" value={form.discoveryReportFolder ?? ''} onChange={(v) => set('discoveryReportFolder', v.trim() === '' ? null : v)} placeholder="(default)" />
                  </Field>
                </div>
              </Panel>
              {secrets && RETIRED_SECRETS.some((n) => secrets.secrets[n].configured) && (
                <Panel title="Retired API credentials" hint="Saved for the former Reddit / Instagram API integration. They are no longer used by anything; they stay encrypted until you remove them.">
                  <div className="form-grid">
                    {RETIRED_SECRETS.filter((n) => secrets.secrets[n].configured).map((n) => (
                      <SecretField key={n} name={n} view={secrets} onChange={onSecrets} help="Not used. Remove it if you no longer need it." />
                    ))}
                  </div>
                </Panel>
              )}
            </>
          )}

          {section === 'meetings' && saved && (
            <MeetingAutomationPanel
              form={form}
              saved={saved}
              set={set}
              onSettingsChanged={() =>
                void unwrap(getApi().settings.getAll())
                  .then((fresh) => {
                    // Keys written by the meeting actions themselves; the rest of the form keeps any unsaved edits.
                    const keys = ['googleCalendarId', 'googleCalendarName', 'meetingLinkVerifiedAt'] as const;
                    setSaved((prev) => (prev ? { ...prev, ...Object.fromEntries(keys.map((k) => [k, fresh[k]])) } : fresh));
                    setForm((prev) => (prev ? { ...prev, ...Object.fromEntries(keys.map((k) => [k, fresh[k]])) } : fresh));
                  })
                  .catch(() => undefined)
              }
            />
          )}

          {section === 'security' && (
            <>
              <Panel title="Credentials" hint="Encrypted with Windows secure storage (only this Windows user on this computer can decrypt them). Values are never shown again after saving.">
                {secrets && !secrets.available && <Alert kind="warning" message="Windows secure storage is not available, so credentials cannot be saved. GROQ_API_KEY in .env still works." />}
                <dl className="kv">
                  {secrets &&
                    (Object.keys(SECRET_LABEL) as SecretName[]).filter((name) => !RETIRED_SECRETS.includes(name) || secrets.secrets[name].configured).map((name) => (
                      <div key={name} style={{ display: 'contents' }}>
                        <dt>{SECRET_LABEL[name]}</dt>
                        <dd>{secrets.secrets[name].configured ? `saved ${secrets.secrets[name].hint ?? ''} · ${fmtDate(secrets.secrets[name].updatedAt)}${secrets.secrets[name].unreadable ? ' · unreadable here' : ''}` : 'not set'}</dd>
                      </div>
                    ))}
                </dl>
              </Panel>
              <Panel title="Backup" hint="A consistent copy of the whole database (connections, prospects, messages, campaigns, approvals, leads). Credentials inside it stay encrypted for this Windows user.">
                <div className="btn-row">
                  <button className="btn" onClick={() => void backup()}>
                    Save a backup…
                  </button>
                </div>
              </Panel>
            </>
          )}

          <div className="sticky-actions btn-row">
            <button className="btn primary" onClick={() => void onSave()} disabled={!dirty || saving}>
              {saving ? 'Saving...' : dirty ? 'Save changes' : 'Saved'}
            </button>
            {dirty && <span className="dim">You have unsaved changes.</span>}
          </div>
        </>
      )}
    </>
  );
}
