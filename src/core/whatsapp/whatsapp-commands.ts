import type { ApprovalListItem } from '../../shared/types/approvals';

/**
 * The WhatsApp approval command language (pure, no I/O):
 *
 *   APPROVE LP-1042
 *   REJECT LP-1042
 *   EDIT LP-1042: <complete replacement message>
 *   HELP
 *
 * Commands are case-insensitive; the approval ID may be written "LP-1042",
 * "LP 1042" or "lp1042". EDIT is itself the approval of the exact
 * replacement text (everything after the first colon, surrounding whitespace
 * removed) - no second confirmation is asked for.
 */
export type ApprovalCommand =
  | { kind: 'APPROVE'; code: string }
  | { kind: 'REJECT'; code: string; reason: string | null }
  | { kind: 'EDIT'; code: string; text: string }
  | { kind: 'HELP' }
  | { kind: 'INVALID'; reason: string };

const CODE = String.raw`LP[\s-]?(\d{4,9})`;

export function parseApprovalCommand(raw: string): ApprovalCommand {
  const text = (raw ?? '').replace(/^\s+|\s+$/g, '');
  if (!text) return { kind: 'INVALID', reason: 'Empty message.' };
  if (/^(help|\?)$/i.test(text)) return { kind: 'HELP' };

  const edit = new RegExp(`^EDIT\\s+${CODE}\\s*:\\s*([\\s\\S]*)$`, 'i').exec(text);
  if (edit) {
    const replacement = edit[2].replace(/^\s+|\s+$/g, '');
    if (!replacement) return { kind: 'INVALID', reason: 'EDIT needs the complete replacement message after the colon.' };
    return { kind: 'EDIT', code: `LP-${edit[1]}`, text: replacement };
  }
  if (/^EDIT\b/i.test(text)) return { kind: 'INVALID', reason: 'Use: EDIT LP-1042: your complete message' };

  const approve = new RegExp(`^APPROVE\\s+${CODE}$`, 'i').exec(text);
  if (approve) return { kind: 'APPROVE', code: `LP-${approve[1]}` };

  const reject = new RegExp(`^REJECT\\s+${CODE}(?:\\s*[:\\-]\\s*([\\s\\S]+))?$`, 'i').exec(text);
  if (reject) return { kind: 'REJECT', code: `LP-${reject[1]}`, reason: reject[2]?.trim() || null };

  return { kind: 'INVALID', reason: 'Unknown command.' };
}

export const COMMAND_HELP = ['Commands:', 'APPROVE LP-1042', 'REJECT LP-1042', 'EDIT LP-1042: your complete message'].join('\n');

/** Keep one notification readable on a phone; the full text is always in the desktop app. */
function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** The approval notification sent to the client's WhatsApp. */
export function formatApprovalNotification(a: ApprovalListItem): string {
  const who = [a.prospectName ?? 'Unknown contact', a.company ? `(${a.company})` : null].filter(Boolean).join(' ');
  const lines = [`LinkProspect approval ${a.code}`, `Contact: ${who}`, '', 'Their message:', clip(a.inboundText ?? '-', 1200), ''];
  if (a.proposedContent.trim()) lines.push('Suggested reply:', clip(a.proposedContent, 3000), '');
  else lines.push('No suggested reply - write yours with EDIT.', '');
  lines.push('Reply with:');
  if (a.proposedContent.trim()) lines.push(`APPROVE ${a.code}`);
  lines.push(`REJECT ${a.code}`, `EDIT ${a.code}: your complete message`);
  if (a.expiresAt) lines.push('', `Expires: ${a.expiresAt.replace('T', ' ').slice(0, 16)} UTC`);
  return lines.join('\n');
}

/** +971501234567 -> canonical digits with a leading +, or null when it is not a plausible international number. */
export function normalizePhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  // Accept WhatsApp JIDs like 971501234567@s.whatsapp.net as well as typed numbers.
  const local = String(raw).split('@')[0].split(':')[0];
  const digits = local.replace(/[^\d]/g, '').replace(/^00/, '');
  if (digits.length < 8 || digits.length > 15) return null;
  return `+${digits}`;
}

/** +971501234567 -> +971*****567 (for logs and decided_by; never the full number). */
export function maskPhone(phone: string | null): string {
  const p = normalizePhone(phone);
  if (!p) return 'unknown';
  return `${p.slice(0, 4)}${'*'.repeat(Math.max(0, p.length - 7))}${p.slice(-3)}`;
}
