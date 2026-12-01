import {
  LINKEDIN_CHALLENGE_STATES,
  LINKEDIN_RESTRICTION_STATES,
  type LinkedInAccountState
} from '../../shared/types/linkedin';

export type DetectionContext =
  /** The user clicked "Open LinkedIn Login" and is expected to complete 2FA etc. in the visible browser. */
  | 'login-flow'
  /** A connection check or any future automated pre-send check. */
  | 'check';

export interface PauseDecision {
  /** Block LinkedIn automation at runtime until a user-initiated check confirms CONNECTED. */
  pauseSession: boolean;
  /** Also persist `pauseAutomation = true` so the pause survives restarts and must be lifted manually. */
  persistPauseSetting: boolean;
  /** Keep the login watcher running so the user can finish resolving the challenge in the browser. */
  keepWaitingForUser: boolean;
  reason: string | null;
}

export function isChallengeState(state: LinkedInAccountState): boolean {
  return LINKEDIN_CHALLENGE_STATES.includes(state);
}

export function isRestrictionState(state: LinkedInAccountState): boolean {
  return LINKEDIN_RESTRICTION_STATES.includes(state);
}

/**
 * States in which RUNNING automation must stop and wait for the operator: every challenge, and also being signed out
 * while the LinkedIn browser is open. LinkedIn ends the session when it restricts an account (27 Nov 2026: the app saw
 * LOGIN_REQUIRED mid-sync, the restriction page appeared only at the next sign-in), so a sign-out during automation is
 * treated as a possible restriction: the campaign is safety-stopped and is never resumed by signing in again.
 */
export function isUnsafeAutomationState(state: LinkedInAccountState): boolean {
  return isChallengeState(state) || state === 'LOGIN_REQUIRED';
}

/**
 * Pure pause policy.
 *
 * - Any challenge state pauses the runtime session. Nothing may run until a
 *   user-initiated check sees CONNECTED again.
 * - Restrictions / suspicious-activity warnings ALWAYS persist
 *   `pauseAutomation = true`; the user must clear it manually in Settings.
 * - Captcha / verification / checkpoint during the interactive login flow are
 *   expected steps the user resolves by hand, so they pause the session but
 *   do not flip the persisted setting. Outside the login flow they do.
 * - Nothing here ever un-pauses; timers never un-pause either.
 */
export function decidePause(state: LinkedInAccountState, context: DetectionContext): PauseDecision {
  if (!isChallengeState(state)) {
    return { pauseSession: false, persistPauseSetting: false, keepWaitingForUser: false, reason: null };
  }
  if (isRestrictionState(state)) {
    return {
      pauseSession: true,
      persistPauseSetting: true,
      keepWaitingForUser: false,
      reason: `LinkedIn reported ${state}. Automation is paused until you resolve it and re-enable it manually.`
    };
  }
  if (context === 'login-flow') {
    return {
      pauseSession: true,
      persistPauseSetting: false,
      keepWaitingForUser: true,
      reason: `LinkedIn requires ${state.toLowerCase().replace(/_/g, ' ')}. Complete it in the LinkedIn browser window.`
    };
  }
  return {
    pauseSession: true,
    persistPauseSetting: true,
    keepWaitingForUser: false,
    reason: `LinkedIn requires ${state.toLowerCase().replace(/_/g, ' ')}. Automation is paused until you resolve it in the browser and re-enable it manually.`
  };
}
