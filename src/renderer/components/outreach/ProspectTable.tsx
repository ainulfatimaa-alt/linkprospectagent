import type { ProspectListItem } from '../../../shared/types/prospect';
import { Badge } from '../feedback/Badge';
import { PROSPECT_STATUS_LABEL, SEND_STATUS_LABEL, actionLabel, displayName, draftLabel, fmtDate, sendStatusKind } from './outreach-labels';

interface ProspectTableProps {
  items: ProspectListItem[];
  selectedId: number | null;
  onSelect: (id: number) => void;
}

export function ProspectTable({ items, selectedId, onSelect }: ProspectTableProps): JSX.Element {
  if (items.length === 0) return <div className="empty">No prospects yet. Add one manually or import a CSV.</div>;
  return (
    <div className="table-wrap">
      <table className="table prospects">
        <thead>
          <tr>
            <th>Prospect</th>
            <th>Company</th>
            <th>Job title</th>
            <th>LinkedIn profile</th>
            <th>Stage</th>
            <th>Draft</th>
            <th>Send status</th>
            <th>Last action</th>
            <th>Created</th>
          </tr>
        </thead>
        <tbody>
          {items.map((p) => {
            const draft = draftLabel(p.message);
            const send = p.message ? SEND_STATUS_LABEL[p.message.status] : '-';
            return (
              <tr key={p.id} className={p.id === selectedId ? 'selected' : undefined} onClick={() => onSelect(p.id)} data-testid={`prospect-row-${p.id}`}>
                <td>
                  <div className="cell-title">{displayName(p)}</div>
                  <div className="dim">{PROSPECT_STATUS_LABEL[p.status]}</div>
                </td>
                <td>{p.companyName || '-'}</td>
                <td>{p.jobTitle || '-'}</td>
                <td className="mono nowrap">{p.linkedinProfileUrl.replace('https://www.linkedin.com/in/', '/in/')}</td>
                <td className="nowrap">{p.conversationStage}</td>
                <td>
                  <Badge kind={draft.kind}>{draft.text}</Badge>
                </td>
                <td>{p.message ? <Badge kind={sendStatusKind(p.message.status)}>{send}</Badge> : <span className="dim">-</span>}</td>
                <td className="nowrap">
                  <div>{actionLabel(p.lastAction)}</div>
                  <div className="dim">{fmtDate(p.lastActionAt)}</div>
                </td>
                <td className="mono nowrap">{fmtDate(p.createdAt)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
