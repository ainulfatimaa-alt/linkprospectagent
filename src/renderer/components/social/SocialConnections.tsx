import { Link } from 'react-router-dom';
import { Badge } from '../feedback/Badge';
import { fmtDate } from '../outreach/outreach-labels';
import { SOCIAL_PLATFORMS, SOCIAL_PLATFORM_LABEL, type SocialAccountState, type SocialConnectionsSummary, type SocialPlatform } from '../../../shared/types/social';

export const SOCIAL_PAGE: Record<SocialPlatform, string> = {
  facebook: '/intelligence/facebook',
  instagram: '/intelligence/instagram',
  reddit: '/intelligence/reddit'
};

function kind(s: SocialAccountState): 'success' | 'warning' | 'error' | 'neutral' {
  return s === 'CONNECTED' ? 'success' : s === 'CHECKPOINT' || s === 'CAPTCHA' || s === 'TWO_FACTOR' || s === 'RESTRICTED' ? 'error' : s === 'DISCONNECTED' ? 'neutral' : 'warning';
}

/**
 * FACEBOOK / INSTAGRAM / REDDIT connection status, as the platforms' own
 * windows last showed it. A closed window is reported as DISCONNECTED (it
 * cannot be checked without opening it), never as connected.
 */
export function SocialConnections({ summary, compact = false }: { summary: SocialConnectionsSummary; compact?: boolean }): JSX.Element {
  return (
    <div className="table-wrap">
      <table className="table">
        {!compact && (
          <thead>
            <tr>
              <th>Platform</th>
              <th>Status</th>
              <th>Details</th>
              <th>Sources</th>
              <th />
            </tr>
          </thead>
        )}
        <tbody>
          {SOCIAL_PLATFORMS.map((p) => {
            const e = summary.platforms[p];
            const s = e.session;
            return (
              <tr key={p}>
                <td>{SOCIAL_PLATFORM_LABEL[p].toUpperCase()}</td>
                <td>
                  <Badge kind={kind(s.state)}>{s.state}</Badge>
                  {e.running && <Badge kind="info">research running</Badge>}
                  {e.queued > 0 && !e.running && <Badge kind="info">AWAITING_USER_REVIEW</Badge>}
                </td>
                <td className="small-text">
                  {s.reason}
                  {s.state !== 'CONNECTED' && s.lastConnectedAt ? ` Last seen signed in ${fmtDate(s.lastConnectedAt)}.` : ''}
                </td>
                <td>{e.enabledSources}</td>
                <td className="cell-actions">
                  <Link className="btn small" to={SOCIAL_PAGE[p]}>
                    {s.state === 'CONNECTED' ? 'Open' : `Connect ${SOCIAL_PLATFORM_LABEL[p]}`}
                  </Link>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
