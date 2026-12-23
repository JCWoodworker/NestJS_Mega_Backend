import {
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';

export type SchwabAuthFailure = 'dead_refresh' | 'rejected_access';

/**
 * Schwab refused a refresh, and the stored login is being kept and retried.
 *
 * 503 rather than 401: the desk treats a 401 as its own sign-in having
 * expired. Not an auth failure for `classifySchwabAuthFailure` either, so
 * the streamer does not tell the user to reconnect while a retry is due.
 */
export class SchwabRefreshRefusedError extends ServiceUnavailableException {
  constructor(detail: string) {
    super(`Schwab refused to renew the login (${detail}). Trying again.`);
  }
}

/**
 * The stored Schwab login was given up on and removed. Only the consent
 * screen brings it back.
 *
 * The words "not connected" are there on purpose: the pollers skip quietly
 * on that phrase instead of logging a warning every few seconds.
 */
export class SchwabReauthRequiredError extends UnauthorizedException {
  constructor(detail: string) {
    super(
      `Schwab login ended and the account is not connected (${detail}). Reconnect Schwab in Settings.`,
    );
  }
}

/**
 * Shown on `stream-status.reason` when live data cannot start because the
 * stored Schwab grant is gone. Refreshing the desk or Resync does not mint
 * a new grant — only Settings → Reconnect Schwab does.
 */
export const SCHWAB_REAUTH_REASON =
  'Schwab authorization expired. Open Settings and use Reconnect Schwab — refreshing the page or Resync will not fix this.';

function collectText(value: unknown, depth = 0): string {
  if (depth > 4 || value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value !== 'object') return '';
  return Object.values(value as Record<string, unknown>)
    .map((entry) => collectText(entry, depth + 1))
    .join(' ');
}

/**
 * Schwab signals a spent refresh token in more than one shape. The token
 * endpoint returns `{ error: "invalid_grant" }`. The trader API, when handed
 * an access token from that same dead family, returns
 * `{ error: "unsupported_token_type", error_description: "400 Bad Request:
 * \"{...invalid_grant...}\"" }` — seen in prod 2026-09-28. Matching only the
 * top-level `invalid_grant` left the token row in place, so `/auth/status`
 * stayed `connected: true` while the streamer could not log in.
 */
export function classifySchwabAuthFailure(
  err: unknown,
): SchwabAuthFailure | null {
  // Checked before the text match below: both messages quote Schwab's own
  // words, which would otherwise read as a dead grant.
  if (err instanceof SchwabRefreshRefusedError) return null;
  if (err instanceof SchwabReauthRequiredError) return 'dead_refresh';

  const data = (err as { response?: { data?: unknown } })?.response?.data as
    | { error?: unknown }
    | undefined;
  const errorCode = typeof data?.error === 'string' ? data.error : '';
  const message =
    err instanceof Error
      ? err.message
      : typeof (err as { message?: unknown })?.message === 'string'
        ? (err as { message: string }).message
        : '';
  const text = `${errorCode} ${collectText(data)} ${message}`;

  if (
    errorCode === 'invalid_grant' ||
    /refresh token is invalid|invalid_grant|expired or revoked/i.test(text)
  ) {
    return 'dead_refresh';
  }
  if (errorCode === 'unsupported_token_type' || errorCode === 'invalid_token') {
    return 'rejected_access';
  }
  return null;
}

/**
 * True when Schwab's token endpoint answered a refresh with a refusal, as
 * opposed to no usable answer at all. A 400 or 401 is a refusal whatever the
 * error code: an over-age token has been seen as `invalid_grant` and as
 * `invalid_client`.
 */
export function isRefusedRefresh(err: unknown): boolean {
  if (classifySchwabAuthFailure(err) === 'dead_refresh') return true;
  const status = (err as { response?: { status?: unknown } })?.response?.status;
  return status === 400 || status === 401;
}

/**
 * Schwab's status and error text for the event log and `/auth/status`.
 *
 * Schwab's error bodies carry no credential, but this text is stored and
 * shown, so any run of 40 or more token-like characters is removed anyway.
 */
export function describeSchwabAuthError(err: unknown): string {
  const response = (err as { response?: { status?: unknown; data?: unknown } })
    ?.response;
  const data = response?.data as
    | { error?: unknown; error_description?: unknown }
    | undefined;
  const parts = [
    typeof response?.status === 'number' ? String(response.status) : '',
    typeof data?.error === 'string' ? data.error : '',
    typeof data?.error_description === 'string' ? data.error_description : '',
  ].filter(Boolean);
  const message =
    err instanceof Error
      ? err.message
      : typeof (err as { message?: unknown })?.message === 'string'
        ? (err as { message: string }).message
        : '';
  const text = parts.length ? parts.join(' ') : message || 'no reply';
  return text
    .replace(/[A-Za-z0-9_\-+/=.~]{40,}/g, '[removed]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}
