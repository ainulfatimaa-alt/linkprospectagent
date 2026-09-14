import type { MessageRecord } from '../../../shared/types/outreach';
import { fmtDate } from '../outreach/outreach-labels';

interface ConversationThreadProps {
  messages: MessageRecord[];
  emptyText?: string;
}

/** Read-only rendering of a conversation (imported history + app-sent messages), oldest first. */
export function ConversationThread({ messages, emptyText = 'No messages recorded.' }: ConversationThreadProps): JSX.Element {
  if (messages.length === 0) return <div className="empty">{emptyText}</div>;
  return (
    <div className="thread">
      {messages.map((m) => (
        <div key={m.id} className={`thread-msg ${m.direction}${m.status === 'uncertain' ? ' uncertain' : ''}`}>
          <div className="thread-meta">
            <span>{m.direction === 'inbound' ? 'Contact' : 'You'}</span>
            <span className="dim">
              {fmtDate(m.sentAt ?? m.createdAt)}
              {m.imported ? ' · imported' : ''}
              {m.direction === 'outbound' ? ` · stage ${m.stage} · ${m.status}` : ''}
            </span>
          </div>
          <pre className="message-body small">{m.messageText}</pre>
        </div>
      ))}
    </div>
  );
}
