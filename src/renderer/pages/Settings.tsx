import { useEffect, useState } from 'react';
import { PageHeader } from '../components/layout/PageHeader';
import { Panel } from '../components/layout/Panel';
import { Alert } from '../components/feedback/Alert';
import { Badge } from '../components/feedback/Badge';
import { Field } from '../components/forms/Field';
import { TextInput } from '../components/forms/TextInput';
import { NumberInput } from '../components/forms/NumberInput';
import { Toggle } from '../components/forms/Toggle';
import { getApi, unwrap, errorMessage, ApiError } from '../api/client';
import type { AppSettings } from '../../shared/schemas/settings.schema';
import type { GroqStatus, GroqTestResult } from '../../shared/schemas/groq.schema';
import { DEFAULT_GROQ_MODEL } from '../../shared/constants/app';
import type { DailyRampStatus } from '../../shared/types/ramp';
import type { AppInfo } from '../../shared/types/ipc';
import { LINKEDIN_HARD_DAILY_CEILING } from '../../shared/constants/app';
import { LinkedInStatusPanel } from '../components/linkedin/LinkedInStatusPanel';
import { Select } from '../components/forms/Select';

type Section = 'general' | 'groq' | 'linkedin' | 'whatsapp' | 'scheduler' | 'intelligence';
type Status = { kind: 'success' | 'error' | 'info' | 'warning'; message: string; details?: string[] } | null;

const SECTIONS: { id: Section; label: string }[] = [
  { id: 'general', label: 'General' },
  { id: 'groq', label: 'Groq' },
  { id: 'linkedin', label: 'LinkedIn Automation' },
  { id: 'whatsapp', label: 'WhatsApp' },
  { id: 'scheduler', label: 'Scheduler' },
  { id: 'intelligence', label: 'Intelligence' }
];

export function SettingsPage(): JSX.Element {
  const [section, setSection] = useState<Section>('general');
  const [form, setForm] = useState<AppSettings | null>(null);
  const [saved, setSaved] = useState<AppSettings | null>(null);
  const [ramp, setRamp] = useState<DailyRampStatus | null>(null);
  const [groqStatus, setGroqStatus] = useState<GroqStatus | null>(null);
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<GroqTestResult | null>(null);
  const [status, setStatus] = useState<Status>(null);

  const load = async (): Promise<void> => {
    setLoading(true);
    try {
      const api = getApi();
      const [settings, rampStatus, groq, info] = await Promise.all([
        unwrap(api.settings.getAll()),
        unwrap(api.settings.getRampStatus()),
        unwrap(api.groq.getStatus()),
        unwrap(api.app.getInfo())
      ]);
      setSaved(settings);
      setForm(settings);
      setRamp(rampStatus);
      setGroqStatus(groq);
      setAppInfo(info);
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
      setStatus({ kind: 'warning', message: 'All settings reset to defaults (ramp start date preserved).' });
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

  return (
    <>
      <PageHeader
        title="Settings"
        description="Application configuration. Secrets (API keys) live only in the .env file and never in this screen."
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
                  <Field label="Business timezone" htmlFor="businessTimezone" help="Daily counters and active hours use this timezone (IANA name).">
                    <TextInput id="businessTimezone" value={form.businessTimezone} onChange={(v) => set('businessTimezone', v)} placeholder="Asia/Dubai" />
                  </Field>
                </div>
              </Panel>
              {appInfo && (
                <Panel title="Application">
                  <dl className="kv">
                    <dt>Version</dt>
                    <dd>{appInfo.version} ({appInfo.phase})</dd>
                    <dt>Database</dt>
                    <dd>{appInfo.databasePath}</dd>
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
                hint="The API key is read from GROQ_API_KEY in .env by the main process only."
                actions={
                  groqStatus && (
                    <Badge kind={groqStatus.configured ? 'success' : 'warning'}>
                      {groqStatus.configured ? `key ${groqStatus.keyHint ?? 'set'}` : 'key missing'}
                    </Badge>
                  )
                }
              >
                <div className="form-grid">
                  <Field label="Model" htmlFor="groqModel" help="Overrides GROQ_MODEL from .env.">
                    <TextInput id="groqModel" value={form.groqModel} onChange={(v) => set('groqModel', v)} placeholder={DEFAULT_GROQ_MODEL} />
                  </Field>
                </div>
              </Panel>
              <Panel title="Developer test" hint="Sends a minimal harmless prompt and reports success or failure.">
                <div className="btn-row">
                  <button className="btn" onClick={() => void onTestGroq()} disabled={testing}>
                    {testing ? 'Testing...' : 'Test Groq Connection'}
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
              <Panel title="Automation controls" hint="Master controls for the Phase 3 first-message pipeline. Every send passes the pre-send checks regardless of these values.">
                <div className="form-grid">
                  <div className="span-2">
                    <Toggle id="pauseAutomation" label="Pause automation" checked={form.pauseAutomation} onChange={(v) => set('pauseAutomation', v)} help="Master switch. Also set automatically if LinkedIn shows any restriction or challenge." />
                    <Toggle id="autoSendFirstMessage" label="Auto-send first messages" checked={form.autoSendFirstMessage} onChange={(v) => set('autoSendFirstMessage', v)} help="When off, the scheduler only drafts; every send needs a manual 'Send now'. When on, the scheduler may send drafts - still only after all pre-send checks pass." />
                    <Toggle id="autoDraftFirstMessages" label="Auto-draft first messages" checked={form.autoDraftFirstMessages} onChange={(v) => set('autoDraftFirstMessages', v)} help="Let the scheduler generate drafts for new prospects (max 2 per cycle)." />
                  </div>
                  <Field label="Approval trigger stage" htmlFor="approvalTriggerStage" help="Conversation stage from which replies require approval (0 = always).">
                    <NumberInput id="approvalTriggerStage" value={form.approvalTriggerStage} min={0} max={10} onChange={(v) => set('approvalTriggerStage', v)} />
                  </Field>
                  <Field label="Reply poll interval (minutes)" htmlFor="linkedinReplyPollMinutes">
                    <NumberInput id="linkedinReplyPollMinutes" value={form.linkedinReplyPollMinutes} min={1} max={1440} onChange={(v) => set('linkedinReplyPollMinutes', v)} />
                  </Field>
                  <Field label="Active hours start" htmlFor="activeHoursStart" help="Business timezone">
                    <TextInput id="activeHoursStart" type="time" value={form.activeHoursStart} onChange={(v) => set('activeHoursStart', v)} />
                  </Field>
                  <Field label="Active hours end" htmlFor="activeHoursEnd" help="Business timezone">
                    <TextInput id="activeHoursEnd" type="time" value={form.activeHoursEnd} onChange={(v) => set('activeHoursEnd', v)} />
                  </Field>
                  <Field label="Minimum delay between messages (seconds)" htmlFor="minimumDelayBetweenMessages">
                    <NumberInput id="minimumDelayBetweenMessages" value={form.minimumDelayBetweenMessages} min={30} max={86400} onChange={(v) => set('minimumDelayBetweenMessages', v)} />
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

              <Panel
                title="Replies to inbound messages"
                hint="Separate from auto-send first messages and from auto-send no-reply follow-ups. Inbound messages are always detected and reconciled - if you have already replied on LinkedIn yourself, that conversation is closed and never answered again."
              >
                <div className="form-grid">
                  <div className="span-2">
                    <Toggle
                      id="autoReplyToInbound"
                      label="Auto-reply to inbound messages"
                      checked={form.autoReplyToInbound}
                      onChange={(v) => set('autoReplyToInbound', v)}
                      help="When enabled, eligible inbound LinkedIn messages may be replied to automatically without approval. Only safe, clearly unanswered messages qualify: opt-outs stop outreach instead of being answered, and anything sensitive, ambiguous or needing facts that are not configured is routed to review. Replies share the same daily limit, active hours and send interval as all other outbound messages."
                    />
                  </div>
                  <Field label="Max reply generation attempts" htmlFor="autoReplyMaxDraftAttempts">
                    <NumberInput id="autoReplyMaxDraftAttempts" value={form.autoReplyMaxDraftAttempts} min={1} max={5} onChange={(v) => set('autoReplyMaxDraftAttempts', v)} />
                  </Field>
                  <Field label="Conversation messages given to the model" htmlFor="autoReplyHistoryMessages">
                    <NumberInput id="autoReplyHistoryMessages" value={form.autoReplyHistoryMessages} min={2} max={40} onChange={(v) => set('autoReplyHistoryMessages', v)} />
                  </Field>
                </div>
              </Panel>

              <Panel title="Follow-ups and existing connections" hint="Follow-ups are never sent automatically in this phase; these rules decide which candidates may be drafted and sent by you. The daily ramp below counts first messages AND follow-ups together.">
                <div className="form-grid">
                  <div className="span-2">
                    <Toggle id="followUpEnabled" label="Enable follow-up candidates" checked={form.followUpEnabled} onChange={(v) => set('followUpEnabled', v)} help="Off = no follow-up candidate is ever eligible." />
                    <Toggle id="followUpRequireApproval" label="Follow-ups require operator approval" checked={form.followUpRequireApproval} onChange={(v) => set('followUpRequireApproval', v)} help="Kept on. Automatic follow-up sending is not implemented in this phase either way." />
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
                </div>
              </Panel>

              <Panel title="Daily message ramp" hint={`Hard ceiling for this client: ${LINKEDIN_HARD_DAILY_CEILING} outbound messages per day (first messages + follow-ups combined).`}>
                <div className="form-grid">
                  <div className="span-2">
                    <Toggle id="messageRampEnabled" label="Enable ramp-up" checked={form.messageRampEnabled} onChange={(v) => set('messageRampEnabled', v)} help="Day 1 starts at the start limit and increases daily until the maximum." />
                  </div>
                  <Field label="Hard daily ceiling (maxFirstMessagesPerDay)" htmlFor="maxFirstMessagesPerDay">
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
                <Panel title="Today's counter" hint={`Business day ${ramp.businessDate} (${ramp.businessTimezone}). Read-only; only CONFIRMED sends increment the sent counter.`}>
                  <dl className="kv">
                    <dt>Current ramp day</dt>
                    <dd>{ramp.currentRampDay}{ramp.rampStartDate ? ` (since ${ramp.rampStartDate})` : ''}</dd>
                    <dt>Daily message limit</dt>
                    <dd>{ramp.dailyMessageLimit}</dd>
                    <dt>Messages eligible today</dt>
                    <dd>{ramp.messagesEligibleToday}</dd>
                    <dt>Messages sent today</dt>
                    <dd>{ramp.messagesSentToday}</dd>
                    <dt>Uncertain sends (manual review)</dt>
                    <dd>{ramp.messagesUncertainToday}</dd>
                    <dt>Remaining today</dt>
                    <dd>{ramp.remainingMessagesToday}</dd>
                    <dt>Within active hours</dt>
                    <dd>{ramp.withinActiveHours ? 'yes' : 'no'}</dd>
                    <dt>Pacing interval</dt>
                    <dd>{ramp.pacingIntervalSeconds != null ? `${ramp.pacingIntervalSeconds}s` : 'n/a'}</dd>
                    <dt>Next eligible send</dt>
                    <dd>{ramp.nextEligibleSendAt ? new Date(ramp.nextEligibleSendAt).toLocaleString() : 'blocked'}</dd>
                    <dt>Last message sent</dt>
                    <dd>{ramp.lastMessageSentAt ? new Date(ramp.lastMessageSentAt).toLocaleString() : 'never'}</dd>
                    <dt>Automation</dt>
                    <dd>{ramp.automationPaused ? 'paused' : 'active (no LinkedIn provider yet)'}</dd>
                  </dl>
                </Panel>
              )}
            </>
          )}

          {section === 'whatsapp' && (
            <Panel title="WhatsApp approvals" hint="Placeholder. The WhatsApp integration is implemented in a later phase.">
              <div className="form-grid">
                <Field label="Approver phone number" htmlFor="whatsappApprover" help="Not yet active.">
                  <TextInput id="whatsappApprover" value="" onChange={() => undefined} disabled placeholder="+971..." />
                </Field>
                <Field label="Provider" htmlFor="whatsappProvider" help="Meta Cloud API credentials will be configured via .env, never stored here.">
                  <TextInput id="whatsappProvider" value="Not configured" onChange={() => undefined} disabled />
                </Field>
              </div>
            </Panel>
          )}

          {section === 'scheduler' && (
            <Panel title="Scheduler" hint="The local outreach scheduler runs only while the app is open. Pacing spreads sends across active hours; it never bursts and never catches up.">
              <div className="form-grid">
                <div className="span-2">
                  <Alert kind="info" message="Scheduled sending is controlled by campaigns: it runs only while a campaign is Running. Start, pause and resume campaigns from the Campaigns page." />
                </div>
                <Field label="Poll interval (seconds)" htmlFor="schedulerPollSeconds" help="Each cycle drafts at most 2 messages and evaluates at most 1 send.">
                  <NumberInput id="schedulerPollSeconds" value={form.schedulerPollSeconds} min={30} max={3600} onChange={(v) => set('schedulerPollSeconds', v)} />
                </Field>
                <Field label="Active hours start" htmlFor="schedActiveStart">
                  <TextInput id="schedActiveStart" type="time" value={form.activeHoursStart} onChange={(v) => set('activeHoursStart', v)} />
                </Field>
                <Field label="Active hours end" htmlFor="schedActiveEnd">
                  <TextInput id="schedActiveEnd" type="time" value={form.activeHoursEnd} onChange={(v) => set('activeHoursEnd', v)} />
                </Field>
                <Field label="Minimum delay between messages (seconds)" htmlFor="schedMinDelay">
                  <NumberInput id="schedMinDelay" value={form.minimumDelayBetweenMessages} min={30} max={86400} onChange={(v) => set('minimumDelayBetweenMessages', v)} />
                </Field>
                <Field label="LinkedIn reply poll (minutes)" htmlFor="schedPoll">
                  <NumberInput id="schedPoll" value={form.linkedinReplyPollMinutes} min={1} max={1440} onChange={(v) => set('linkedinReplyPollMinutes', v)} />
                </Field>
              </div>
            </Panel>
          )}

          {section === 'intelligence' && (
            <Panel title="Intelligence scans" hint="Scan intervals for the future UAE company and property-lead sources. No scanning happens in Phase 1.">
              <div className="form-grid">
                <Field label="Company scan interval (hours)" htmlFor="companyScanIntervalHours">
                  <NumberInput id="companyScanIntervalHours" value={form.companyScanIntervalHours} min={1} max={168} onChange={(v) => set('companyScanIntervalHours', v)} />
                </Field>
                <Field label="Property lead scan interval (hours)" htmlFor="propertyLeadScanIntervalHours">
                  <NumberInput id="propertyLeadScanIntervalHours" value={form.propertyLeadScanIntervalHours} min={1} max={168} onChange={(v) => set('propertyLeadScanIntervalHours', v)} />
                </Field>
              </div>
            </Panel>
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
