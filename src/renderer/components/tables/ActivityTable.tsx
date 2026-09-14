import type { ActivityEntry } from '../../../shared/types/activity';
import { Badge } from '../feedback/Badge';

interface ActivityTableProps {
  items: ActivityEntry[];
  compact?: boolean;
}

function formatTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
}

export function ActivityTable({ items, compact }: ActivityTableProps): JSX.Element {
  if (items.length === 0) return <div className="empty">No activity recorded yet.</div>;
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th>Timestamp</th>
            <th>Category</th>
            <th>Action</th>
            <th>Severity</th>
            <th>Summary</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => (
            <tr key={item.id}>
              <td className="mono">{formatTimestamp(item.createdAt)}</td>
              <td className="nowrap">{item.category}</td>
              <td className="mono">{item.action}</td>
              <td>
                <Badge kind={item.severity === 'info' ? 'info' : item.severity}>{item.severity}</Badge>
              </td>
              <td>{compact && item.summary.length > 120 ? `${item.summary.slice(0, 120)}...` : item.summary}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
