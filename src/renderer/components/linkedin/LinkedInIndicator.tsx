import { Link } from 'react-router-dom';
import type { LinkedInSessionStatus } from '../../../shared/types/linkedin';
import { Badge } from '../feedback/Badge';
import { summarizeStatus } from './linkedin-status';

/** Compact Dashboard indicator. Links to Settings where the controls live. */
export function LinkedInIndicator({ status }: { status: LinkedInSessionStatus }): JSX.Element {
  const { text, kind } = summarizeStatus(status);
  return (
    <div className="indicator">
      <Badge kind={kind}>{text}</Badge>
      <span className="dim">{status.lastCheckedAt ? `checked ${new Date(status.lastCheckedAt).toLocaleTimeString()}` : 'not checked yet'}</span>
      <Link to="/settings" className="dim">
        Manage
      </Link>
    </div>
  );
}
