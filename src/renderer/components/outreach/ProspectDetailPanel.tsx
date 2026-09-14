import { useEffect, useState } from 'react';
import { Panel } from '../layout/Panel';
import { Alert } from '../feedback/Alert';
import { Badge } from '../feedback/Badge';
import { TextArea } from '../forms/TextArea';
import { ActivityTable } from '../tables/ActivityTable';
import { ConversationThread } from '../connections/ConversationThread';
import { getApi, unwrap, errorMessage, ApiError } from '../../api/client';
import type { FirstMessageSendResult, MessageRecord, ProspectDetail } from '../../../shared/types/outreach';
import { PROSPECT_STATUS_LABEL, SEND_STATUS_LABEL, displayName, fmtDate, outcomeKind, sendStatusKind } from './outreach-labels';

interface ProspectDetailPanelProps {
  prospectId: number;
  /** Called after any change so the table can refresh. */
  onChanged: () => void;
  onClose: () => void;
}

type Busy = 'draft' | 'send' | 'notes' | 'resolve' | null;
type Notice = { kind: 'success' | 'error' | 'warning' | 'info'; message: string; details?: string[] } | null;

export function ProspectDetailPanel({ prospectId, onChanged, onClose }: ProspectDetailPanelProps): JSX.Element {
  const [detail, setDetail] = useState<ProspectDetail | null>(null);
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState<Busy>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [lastSend, setLastSend] = useState<FirstMessageSendResult | null>(null);
  const [showVersions, setShowVersions] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = async (): Promise<void> => {
    try {
      const d = await unwrap(getApi().outreach.getDetail(prospectId));
      setDetail(d);
      setNotes(d.prospect.notes);
      setLoadError(null);
    } catch (err) {
      setLoadError(errorMessage(err));
    }
  };

  useEffect(() => {
    setDetail(null);
    setNotice(null);
    setLastSend(null);
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prospectId]);

  const run = async (kind: Exclude<Busy, null>, fn: () => Promise<Notice>): Promise<void> => {
    setBusy(kind);
    setNotice(null);
    try {
      const n = await fn();
      setNotice(n);
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err), details: err instanceof ApiError ? err.details : undefined });
    } finally {
      setBusy(null);
      await load();
      onChanged();
    }
  };

  const saveNotes = (): Promise<void> =>
    run('notes', async () => {
      await unwrap(getApi().prospects.update(prospectId, { notes }));
      return { kind: 'success', message: 'Notes saved. Regenerate the draft to use them.' };
    });

  const draft = (regenerate: boolean): Promise<void> =>
    run('draft', async () => {
      const api = getApi().outreach;
      const m = regenerate ? await unwrap(api.regenerate(prospectId)) : await unwrap(api.draft(prospectId));
      return { kind: 'success', message: `Draft v${m.version} generated (${m.approach}, ${m.openerStyle}).` };
    });

  const sendNow = (): Promise<void> =>
    run('send', async () => {
      const result = await unwrap(getApi().outreach.sendNow(prospectId));
      setLastSend(result);
      const kind = result.outcome === 'CONFIRMED' ? 'success' : result.outcome === 'UNCERTAIN' ? 'warning' : result.outcome === 'FAILED' ? 'error' : 'warning';
      return { kind, message: `${result.outcome} (${result.code}): ${result.message}` };
    });

  const resolve = (resolution: 'sent' | 'not_sent'): Promise<void> =>
    run('resolve', async () => {
      const current = detail?.currentMessage;
      if (!current) return { kind: 'error', message: 'No message to resolve.' };
      const m = await unwrap(getApi().outreach.resolveUncertain({ messageId: current.id, resolution }));
      return { kind: resolution === 'sent' ? 'success' : 'warning', message: `Marked as ${SEND_STATUS_LABEL[m.status]}.` };
    });

  if (loadError) return <Panel title="Prospect"><Alert kind="error" message={loadError} /></Panel>;
  if (!detail) return <Panel title="Prospect"><div className="loading">Loading…</div></Panel>;

  const { prospect, currentMessage, versions, history, activity, canRegenerate, canSend } = detail;
  const sent = currentMessage?.status === 'sent';
  const uncertain = currentMessage?.status === 'uncertain';
  const notesDirty = notes !== prospect.notes;

  return (
    <div className="detail-stack">
      <Panel
        title={displayName(prospect)}
        hint={`${prospect.jobTitle || 'No title'}${prospect.companyName ? ` at ${prospect.companyName}` : ''}${prospect.location ? ` · ${prospect.location}` : ''}`}
        actions={
          <div className="btn-row">
            <Badge kind={prospect.conversationStage > 0 ? 'success' : 'neutral'}>{`Stage ${prospect.conversationStage}`}</Badge>
            <Badge kind="neutral">{PROSPECT_STATUS_LABEL[prospect.status]}</Badge>
            <button className="btn small" onClick={onClose}>
              Close
            </button>
          </div>
        }
      >
        {notice && <Alert kind={notice.kind} message={notice.message} details={notice.details} />}
        {uncertain && (
          <Alert
            kind="warning"
            message="This send is UNCERTAIN: the message may or may not have been delivered. Open LinkedIn, check the conversation, then resolve it below. It will never be retried automatically."
          />
        )}
        {prospect.doNotContact && <Alert kind="error" message={`Do not contact${prospect.doNotContactReason ? `: ${prospect.doNotContactReason}` : ''}. No message will ever be sent to this contact automatically.`} />}
        {prospect.requiresReview && <Alert kind="warning" message={`Requires review${prospect.reviewReason ? `: ${prospect.reviewReason}` : ''}. Review the conversation on the Existing Connections page and mark it eligible before any automatic action.`} />}
        <dl className="kv">
          <dt>LinkedIn profile</dt>
          <dd className="mono">{prospect.linkedinProfileUrl}</dd>
          <dt>Industry</dt>
          <dd>{prospect.industry || '-'}</dd>
          <dt>Source</dt>
          <dd>{prospect.source}</dd>
          <dt>Created</dt>
          <dd>{fmtDate(prospect.createdAt)}</dd>
          <dt>Last action</dt>
          <dd>{prospect.lastAction ? `${prospect.lastAction} · ${fmtDate(prospect.lastActionAt)}` : '-'}</dd>
        </dl>

        <div className="field" style={{ marginTop: 12 }}>
          <label htmlFor="pd-notes">Notes (used for personalisation; editable before sending)</label>
          <TextArea id="pd-notes" value={notes} onChange={setNotes} rows={3} disabled={sent || busy !== null} />
          {!sent && (
            <div className="btn-row">
              <button className="btn small" onClick={() => void saveNotes()} disabled={!notesDirty || busy !== null}>
                {busy === 'notes' ? 'Saving…' : 'Save notes'}
              </button>
            </div>
          )}
        </div>
      </Panel>

      <Panel
        title={currentMessage ? `First message · v${currentMessage.version}` : 'First message'}
        hint={sent ? 'Sent and confirmed. The message is read-only.' : 'Generated by Groq from the persona and the facts above only. Every send runs all pre-send checks; there is no force-send.'}
        actions={currentMessage ? <Badge kind={sendStatusKind(currentMessage.status)}>{SEND_STATUS_LABEL[currentMessage.status]}</Badge> : undefined}
      >
        {currentMessage ? (
          <>
            <pre className={`message-body${sent ? ' sent' : ''}`} data-testid="draft-text">
              {currentMessage.messageText}
            </pre>
            <dl className="kv">
              <dt>Opener style</dt>
              <dd>{currentMessage.openerStyle ?? '-'}</dd>
              <dt>Approach</dt>
              <dd>{currentMessage.approach ?? '-'}</dd>
              <dt>Why this angle</dt>
              <dd>{currentMessage.reasoningSummary ?? '-'}</dd>
              <dt>Model</dt>
              <dd>
                {currentMessage.generation?.model ?? '-'}
                {currentMessage.generation ? ` · ${currentMessage.generation.latencyMs ?? '?'} ms · ${currentMessage.generation.attempts} attempt(s)` : ''}
              </dd>
              <dt>Fingerprint</dt>
              <dd className="mono">{currentMessage.sendFingerprint ?? '-'}</dd>
              <dt>Created</dt>
              <dd>{fmtDate(currentMessage.createdAt)}</dd>
              <dt>Submitted</dt>
              <dd>{fmtDate(currentMessage.submittedAt)}</dd>
              <dt>Sent</dt>
              <dd>{fmtDate(currentMessage.sentAt)}</dd>
              <dt>Confirmed</dt>
              <dd>{fmtDate(currentMessage.confirmedAt)}</dd>
              {currentMessage.errorCode && (
                <>
                  <dt>Last error / block</dt>
                  <dd>
                    <span className="mono">{currentMessage.errorCode}</span> {currentMessage.errorMessage}
                  </dd>
                </>
              )}
            </dl>
          </>
        ) : (
          <div className="empty">No draft yet. Generate one from the persona and the prospect facts.</div>
        )}

        {lastSend && (
          <div style={{ marginTop: 10 }}>
            <Badge kind={outcomeKind(lastSend.outcome)}>{`Last send: ${lastSend.outcome}`}</Badge> <span className="dim">{lastSend.code} · {fmtDate(lastSend.at)}</span>
          </div>
        )}

        <div className="btn-row" style={{ marginTop: 14 }}>
          {!currentMessage && (
            <button className="btn primary" onClick={() => void draft(false)} disabled={busy !== null || !canRegenerate}>
              {busy === 'draft' ? 'Generating…' : 'Generate draft'}
            </button>
          )}
          {currentMessage && canRegenerate && (
            <button className="btn" onClick={() => void draft(true)} disabled={busy !== null}>
              {busy === 'draft' ? 'Generating…' : 'Regenerate draft'}
            </button>
          )}
          {currentMessage && canSend && (
            <button className="btn primary" onClick={() => void sendNow()} disabled={busy !== null} data-testid="send-now">
              {busy === 'send' ? 'Sending…' : 'Send now'}
            </button>
          )}
          {uncertain && (
            <>
              <button className="btn" onClick={() => void resolve('sent')} disabled={busy !== null}>
                It was delivered
              </button>
              <button className="btn danger" onClick={() => void resolve('not_sent')} disabled={busy !== null}>
                It was NOT delivered
              </button>
            </>
          )}
          {versions.length > 0 && (
            <button className="btn small" onClick={() => setShowVersions((v) => !v)}>
              {showVersions ? 'Hide history' : `History (${versions.length})`}
            </button>
          )}
        </div>

        {showVersions && (
          <div style={{ marginTop: 12 }}>
            {versions.map((v: MessageRecord) => (
              <div key={v.id} className="version-row">
                <div className="version-head">
                  <Badge kind={sendStatusKind(v.status)}>{`v${v.version} · ${SEND_STATUS_LABEL[v.status]}`}</Badge>
                  <span className="dim">
                    {fmtDate(v.createdAt)} · {v.approach ?? '-'} · {v.openerStyle ?? '-'}
                  </span>
                </div>
                <pre className="message-body small">{v.messageText}</pre>
              </div>
            ))}
          </div>
        )}
      </Panel>

      {history.length > 0 && (
        <Panel title="Conversation history" hint="Everything recorded for this contact: imported LinkedIn history and messages sent by the app.">
          <ConversationThread messages={history} />
        </Panel>
      )}

      <Panel title="Related activity">
        <ActivityTable items={activity} compact />
      </Panel>
    </div>
  );
}
