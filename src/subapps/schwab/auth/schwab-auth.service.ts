import { HttpService } from '@nestjs/axios';
import {
  forwardRef,
  Inject,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigType } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { randomBytes, createHash } from 'crypto';
import { firstValueFrom } from 'rxjs';
import { LessThan, Repository } from 'typeorm';

import schwabConfig from '@schwab/config/schwab.config';
import { OrdersService } from '@schwab/orders/orders.service';
import { SchwabAccountResolver } from '@schwab/shared/schwab-account-resolver.service';
import { runAsUser } from '@schwab/shared/schwab-user-context';

import { getAllowedOrigins } from '@utils/allowed-origins';

import {
  SchwabAuthEvent,
  SchwabAuthEventKind,
} from './entities/schwab-auth-event.entity';
import { SchwabToken } from './entities/schwab-token.entity';
import {
  describeSchwabAuthError,
  isRefusedRefresh,
  SchwabReauthRequiredError,
  SchwabRefreshRefusedError,
} from './schwab-auth-failure.util';
import { decryptToken, encryptToken } from './token-encryption.util';

interface StatePayload {
  codeVerifier: string;
  exp: number;
  /**
   * Which app user this authorization is for. `/auth/callback` is public —
   * Schwab redirects the browser there with no JWT — so the encrypted state
   * is the only tamper-proof way to carry the tenant across the round trip.
   */
  userId: string;
  /** Overrides `config.redirectSuccessUrl` for this one flow - used by web
   * clients that can't handle an Expo deep link (see `returnTo` handling
   * in `buildAuthorizationUrl`/`decodeState`). */
  returnTo?: string;
}

interface SchwabTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  token_type: string;
  scope?: string;
}

/**
 * Schwab ends a login 7 days after the user authorized it. Refreshing the
 * access token does not move that date.
 */
const SCHWAB_LOGIN_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * A refresh refused this close to the 7-day date is the login ending, not a
 * passing fault, so it is not retried.
 */
const LOGIN_DEADLINE_MARGIN_MS = 5 * 60 * 1000;
/**
 * A stored login is given up on only after this many refusals in a row,
 * spread over at least this long. One refusal used to delete it.
 */
const REFUSALS_BEFORE_REAUTH = 3;
const REFUSAL_WINDOW_MS = 2 * 60 * 1000;
/** Wait between refresh attempts after a refusal. */
const REFUSAL_RETRY_MS = 60 * 1000;
/** At most one `refresh_failed` event per user in this long. */
const FAILED_EVENT_SPACING_MS = 5 * 60 * 1000;
const AUTH_EVENT_RETENTION_MS = 60 * 24 * 60 * 60 * 1000;
const AUTH_EVENT_PRUNE_SPACING_MS = 24 * 60 * 60 * 1000;

const NOT_CONNECTED_MESSAGE =
  'Schwab account is not connected yet. Visit /auth/connect first.';

const ERROR_EVENT_KINDS: ReadonlySet<SchwabAuthEventKind> = new Set([
  'refresh_refused',
  'refresh_failed',
  'reauth_required',
]);

interface RefusalState {
  count: number;
  firstAt: number;
  nextAttemptAt: number;
  detail: string;
}

export interface SchwabConnectionStatus {
  connected: boolean;
  /** When the current 30-minute access token ends. Not the login. */
  expiresAt: string | null;
  accountHash: string | null;
  /**
   * When Schwab will end this login: 7 days after it was authorized. Null
   * when not connected, and for a login authorized before this was recorded.
   */
  reauthBy: string | null;
  /** The most recent refresh problem that has not since been cleared. */
  lastRefreshError: { at: string; message: string } | null;
}
/** How long a user has to complete the Schwab login/consent screen before
 * the `state` round-trip is rejected as expired. */
const PENDING_AUTHORIZATION_TTL_MS = 10 * 60 * 1000;

/** Expo/dev-client deep link schemes that don't need to appear in
 * ALLOWED_ORIGINS (that env var is for browser CORS, which doesn't apply
 * to these custom schemes at all). */
const RETURN_TO_ALLOWED_SCHEMES = new Set(['exp:', 'myapp:']);

@Injectable()
export class SchwabAuthService {
  private readonly logger = new Logger(SchwabAuthService.name);

  /**
   * All three caches are keyed by user id. Sharing any of them across
   * tenants would serve one user's Schwab credentials to another — for
   * `refreshPromise` in particular, a shared promise would resolve to
   * whichever user's refresh happened to be in flight and place orders on
   * the wrong brokerage account.
   */
  private readonly cachedAccessTokens = new Map<
    string,
    { value: string; expiresAt: number }
  >();
  /** Single-flight guard — see `refreshAccessTokenOnce` for why this exists. */
  private readonly refreshPromises = new Map<string, Promise<string>>();
  private readonly cachedAccountHashes = new Map<string, string>();
  /** Refusals in a row per user, cleared by the next refresh that works. */
  private readonly refusals = new Map<string, RefusalState>();
  private readonly lastFailedEventAt = new Map<string, number>();
  private lastEventPruneAt = 0;

  constructor(
    @InjectRepository(SchwabToken)
    private readonly tokenRepository: Repository<SchwabToken>,
    @InjectRepository(SchwabAuthEvent)
    private readonly eventRepository: Repository<SchwabAuthEvent>,
    private readonly httpService: HttpService,
    @Inject(forwardRef(() => OrdersService))
    private readonly ordersService: OrdersService,
    @Inject(forwardRef(() => SchwabAccountResolver))
    private readonly accountResolver: SchwabAccountResolver,
    @Inject(schwabConfig.KEY)
    private readonly config: ConfigType<typeof schwabConfig>,
  ) {}

  /**
   * The PKCE `code_verifier` + expiry are packed into the `state` param
   * itself (AES-256-GCM encrypted) rather than kept in an in-memory map, so
   * the flow survives dyno restarts/redeploys between `/connect` and
   * `/callback` (Heroku config changes, cycling, etc. would otherwise wipe a
   * server-side pending-authorization store mid-flow).
   */
  /**
   * `returnTo` lets a web client (Expo web, browser tab - anywhere the
   * Expo deep link scheme can't be handled) override where `/auth/callback`
   * redirects to on success, instead of the configured
   * `SCHWAB_REDIRECT_SUCCESS_URL` deep link. Validated against
   * `ALLOWED_ORIGINS`/`ALLOWED_ORIGINS_DEVELOPMENT` (same allowlist used for
   * CORS) plus the `exp://`/`myapp://` custom schemes, so this can't be
   * used as an open redirect to an arbitrary host.
   */
  buildAuthorizationUrl(userId: string, returnTo?: string): string {
    if (returnTo && !this.isAllowedReturnTo(returnTo)) {
      throw new UnauthorizedException(
        `returnTo "${returnTo}" is not an allowed redirect target`,
      );
    }

    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256')
      .update(codeVerifier)
      .digest('base64url');

    const statePayload: StatePayload = {
      codeVerifier,
      exp: Date.now() + PENDING_AUTHORIZATION_TTL_MS,
      userId,
      returnTo,
    };
    const state = encryptToken(
      JSON.stringify(statePayload),
      this.config.tokenEncryptionKey,
    );

    const params = new URLSearchParams({
      response_type: 'code',
      client_id: this.config.clientId,
      redirect_uri: this.config.redirectUri,
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });

    return `${this.config.authorizeUrl}?${params.toString()}`;
  }

  /** Returns the URL the controller should redirect the browser to on
   * success: the flow's `returnTo` override if one was set, else the
   * configured `SCHWAB_REDIRECT_SUCCESS_URL` deep link. */
  async handleCallback(code: string, state: string): Promise<string> {
    const pending = this.decodeState(state);

    const tokenResponse = await this.requestToken({
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.config.redirectUri,
      code_verifier: pending.codeVerifier,
    });

    // Reuse this user's existing row id (if any) instead of blindly
    // inserting a fresh one. Without this, re-running the connect flow
    // (e.g. to fix a dead/revoked refresh token) leaves the *old* row
    // behind, and a later refresh could read the stale orphaned row and
    // redeem an already-invalid refresh_token, which is exactly what
    // happened in production (see `refreshAccessTokenOnce`).
    const existing = await this.getTokenRow(pending.userId);
    await this.persistTokenResponse(
      pending.userId,
      tokenResponse,
      'authorization',
      existing?.id,
    );
    this.refusals.delete(pending.userId);
    await this.recordEvent(pending.userId, 'connected', null);

    return pending.returnTo || this.config.redirectSuccessUrl;
  }

  private isAllowedReturnTo(url: string): boolean {
    try {
      const parsed = new URL(url);
      if (RETURN_TO_ALLOWED_SCHEMES.has(parsed.protocol)) {
        return true;
      }

      return getAllowedOrigins().includes(parsed.origin);
    } catch {
      return false;
    }
  }

  private decodeState(state: string): StatePayload {
    let payload: StatePayload;
    try {
      payload = JSON.parse(decryptToken(state, this.config.tokenEncryptionKey));
    } catch {
      throw new UnauthorizedException(
        'Unknown or expired OAuth state parameter',
      );
    }

    if (!payload?.codeVerifier || !payload.userId || payload.exp < Date.now()) {
      throw new UnauthorizedException(
        'Unknown or expired OAuth state parameter',
      );
    }

    return payload;
  }

  /**
   * Runs every 10 minutes; proactively rotates the access token once it's
   * within 5 minutes of expiring so order/streaming calls never hit a live
   * 401 mid-trade.
   */
  @Cron(CronExpression.EVERY_10_MINUTES)
  async proactivelyRefreshIfNearExpiry(): Promise<void> {
    const cutoff = Date.now() + this.config.refreshBufferSeconds * 1000;
    const tokens = await this.tokenRepository.find();

    // One user's dead refresh token must not stop the others from rotating,
    // so each is refreshed independently and failures are logged per user.
    for (const token of tokens) {
      if (token.accessTokenExpiresAt.getTime() > cutoff) {
        continue;
      }
      try {
        // By user id, not with this row: a refresh on the request path may
        // have replaced the row's refresh token since `find()` read it.
        await this.refreshAccessTokenOnce(token.userId);
        this.logger.log(
          `Proactively refreshed Schwab access token for user ${token.userId}`,
        );
      } catch (err) {
        this.logger.error(
          `Failed to proactively refresh Schwab access token for user ${token.userId}`,
          err?.response?.data || err.message,
        );
      }
    }

    await this.pruneOldEvents();
  }

  async getValidAccessToken(userId: string): Promise<string> {
    const cached = this.cachedAccessTokens.get(userId);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }

    const token = await this.getTokenRow(userId);
    if (!token) {
      throw new UnauthorizedException(NOT_CONNECTED_MESSAGE);
    }

    if (this.isNearExpiry(token)) {
      return this.refreshAccessTokenOnce(userId);
    }

    return this.useStoredAccessToken(token);
  }

  private isNearExpiry(token: SchwabToken): boolean {
    const msUntilExpiry = token.accessTokenExpiresAt.getTime() - Date.now();
    return msUntilExpiry <= this.config.refreshBufferSeconds * 1000;
  }

  private useStoredAccessToken(token: SchwabToken): string {
    const accessToken = decryptToken(
      token.accessToken,
      this.config.tokenEncryptionKey,
    );
    this.cacheAccessToken(
      token.userId,
      accessToken,
      token.accessTokenExpiresAt,
    );
    return accessToken;
  }

  /**
   * Rotate the access token even when our stored expiry still looks fine.
   *
   * Schwab can revoke a grant while the access token's `expires_in` clock
   * has time left. Callers that receive `unsupported_token_type` /
   * `invalid_grant` use this once before asking the user to reconnect. A
   * still-valid refresh token recovers the session; a dead one is given up
   * on inside `refreshAccessToken` after repeated refusals.
   */
  async forceRefresh(userId: string): Promise<string> {
    this.cachedAccessTokens.delete(userId);
    return this.refreshAccessTokenOnce(userId, true);
  }

  /**
   * Ensures only one `grant_type=refresh_token` call per user is ever in
   * flight at a time. `getValidAccessToken()` is called independently by
   * every outgoing Schwab HTTP request (the Bearer interceptor in
   * `SchwabHttpModule`, on a ~4s poll from `AccountSnapshotService` alone)
   * *and* by the raw WS streamer's reconnect path, with no coordination
   * between them. Without this guard, two callers landing in the same
   * near-expiry window would each redeem the *same* refresh_token
   * concurrently — Schwab (like most OAuth providers) rotates the refresh
   * token on every use and revokes the whole token family if it detects the
   * same one reused, which is almost certainly what silently killed the
   * connection in production: every refresh after that point fails with
   * `invalid_grant` and the user has to reconnect from scratch.
   *
   * Keyed by user id, not global: a single shared promise would resolve one
   * user's `getValidAccessToken` to another user's access token.
   */
  private refreshAccessTokenOnce(
    userId: string,
    force = false,
  ): Promise<string> {
    const inFlight = this.refreshPromises.get(userId);
    if (inFlight) {
      return inFlight;
    }

    const promise = this.refreshFromStoredRow(userId, force).finally(() => {
      this.refreshPromises.delete(userId);
    });
    this.refreshPromises.set(userId, promise);
    return promise;
  }

  /**
   * Reads the row here, inside the single-flight guard, and redeems what it
   * finds.
   *
   * Callers used to read the row first and pass it in. A caller whose read
   * was slow could arrive after another refresh had finished and left the
   * guard, still holding the old row, and redeem a refresh token that had
   * already been replaced. Schwab refuses that, and one refusal deleted the
   * login.
   */
  private async refreshFromStoredRow(
    userId: string,
    force: boolean,
  ): Promise<string> {
    const token = await this.getTokenRow(userId);
    if (!token) {
      throw new UnauthorizedException(NOT_CONNECTED_MESSAGE);
    }

    // Another caller refreshed while this one was waiting for the row.
    if (!force && !this.isNearExpiry(token)) {
      return this.useStoredAccessToken(token);
    }

    const refusal = this.refusals.get(userId);
    if (refusal && Date.now() < refusal.nextAttemptAt) {
      throw new SchwabRefreshRefusedError(refusal.detail);
    }

    return this.refreshAccessToken(token);
  }

  async getConnectionStatus(userId: string): Promise<SchwabConnectionStatus> {
    const token = await this.getTokenRow(userId);
    if (!token) {
      return {
        connected: false,
        expiresAt: null,
        accountHash: null,
        reauthBy: null,
        lastRefreshError: await this.lastRefreshError(userId, null),
      };
    }
    return {
      // A stored row is a login that has not been given up on. It is removed
      // when Schwab keeps refusing it, so the 7-day date is not consulted
      // here: Schwab has been seen to end a login a little early or late.
      connected: true,
      expiresAt: token.accessTokenExpiresAt.toISOString(),
      accountHash: await this.resolveAccountHash(userId),
      reauthBy: token.authorizedAt
        ? new Date(
            token.authorizedAt.getTime() + SCHWAB_LOGIN_LIFETIME_MS,
          ).toISOString()
        : null,
      lastRefreshError: await this.lastRefreshError(userId, token),
    };
  }

  /**
   * The newest event, when it is a problem and nothing has fixed it since.
   * Best-effort: a fault reading the log must not break `/auth/status`.
   */
  private async lastRefreshError(
    userId: string,
    token: SchwabToken | null,
  ): Promise<{ at: string; message: string } | null> {
    try {
      const latest = await this.eventRepository.findOne({
        where: { userId },
        order: { createdAt: 'DESC' },
      });
      if (!latest || !ERROR_EVENT_KINDS.has(latest.kind)) {
        return null;
      }
      // The row was saved after the problem, so a refresh has worked since.
      if (
        token?.updatedAt &&
        token.updatedAt.getTime() > latest.createdAt.getTime()
      ) {
        return null;
      }
      return {
        at: latest.createdAt.toISOString(),
        message: latest.detail ?? '',
      };
    } catch {
      return null;
    }
  }

  /** There's no per-request caller to supply this on a status-check
   * endpoint, so it's resolved via `/accounts/accountNumbers` and cached per
   * user. Returns `null` rather than throwing if Schwab isn't connected or
   * the lookup fails, since this is best-effort metadata on a status
   * endpoint, not something that should break `/auth/status` itself.
   *
   * `config.accountHash` is deliberately not consulted: it is a single
   * deployment-wide value, so honouring it here would report the owner's
   * account to every user. */
  private async resolveAccountHash(userId: string): Promise<string | null> {
    const cached = this.cachedAccountHashes.get(userId);
    if (cached) return cached;

    try {
      const accounts = await runAsUser(userId, () =>
        this.ordersService.listAccounts(),
      );
      if (!accounts.length) return null;
      this.cachedAccountHashes.set(userId, accounts[0].hashValue);
      return accounts[0].hashValue;
    } catch {
      return null;
    }
  }

  private async getTokenRow(userId: string): Promise<SchwabToken | null> {
    const token = await this.tokenRepository.findOneBy({ userId });
    return token ?? null;
  }

  private async refreshAccessToken(token: SchwabToken): Promise<string> {
    const { userId } = token;
    const refreshToken = decryptToken(
      token.refreshToken,
      this.config.tokenEncryptionKey,
    );

    let tokenResponse: SchwabTokenResponse;
    try {
      tokenResponse = await this.requestToken({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      });
    } catch (err) {
      if (!isRefusedRefresh(err)) {
        // No usable answer: timeout, 5xx, network. Says nothing about the
        // login, so it is neither counted nor removed.
        await this.recordFailedRefresh(userId, err);
        throw err;
      }
      throw await this.handleRefusedRefresh(token, err);
    }

    await this.persistTokenResponse(userId, tokenResponse, 'refresh', token.id);
    const hadRefusal = this.refusals.delete(userId);
    const hadFailure = this.lastFailedEventAt.delete(userId);
    if (hadRefusal || hadFailure) {
      await this.recordEvent(userId, 'refresh_recovered', null);
    }
    return tokenResponse.access_token;
  }

  /**
   * Schwab said no to a refresh.
   *
   * One refusal is not proof the login is gone, and removing it on the first
   * one sent the user back through the consent screen for what may have been
   * a passing fault. The login is kept and retried a minute apart. It is
   * given up on after three refusals in a row over at least two minutes, or
   * at once when the 7-day date has arrived, since that refusal is expected.
   *
   * Returns the error to throw.
   */
  private async handleRefusedRefresh(
    token: SchwabToken,
    err: unknown,
  ): Promise<Error> {
    const { userId } = token;
    const detail = describeSchwabAuthError(err);
    const now = Date.now();
    const previous = this.refusals.get(userId);
    const refusal: RefusalState = {
      count: (previous?.count ?? 0) + 1,
      firstAt: previous?.firstAt ?? now,
      nextAttemptAt: now + REFUSAL_RETRY_MS,
      detail,
    };

    const deadlineReached =
      token.authorizedAt != null &&
      now >=
        token.authorizedAt.getTime() +
          SCHWAB_LOGIN_LIFETIME_MS -
          LOGIN_DEADLINE_MARGIN_MS;
    const refusedEnough =
      refusal.count >= REFUSALS_BEFORE_REAUTH &&
      now - refusal.firstAt >= REFUSAL_WINDOW_MS;

    if (!deadlineReached && !refusedEnough) {
      this.refusals.set(userId, refusal);
      await this.recordEvent(userId, 'refresh_refused', detail);
      this.logger.warn(
        `Schwab refused a refresh for user ${userId} (${detail}) — refusal ${refusal.count}, login kept, retrying`,
      );
      return new SchwabRefreshRefusedError(detail);
    }

    this.refusals.delete(userId);
    // Clear the row so `/auth/status` stops reporting "connected" and the
    // user is clearly prompted to reconnect via /auth/connect instead of
    // silently getting no live data.
    await this.forgetStoredToken(userId, token.id);
    await this.recordEvent(userId, 'reauth_required', detail);
    this.logger.error(
      `Schwab refresh token for user ${userId} was rejected (${detail}) — cleared stored token, user must reconnect via /auth/connect`,
    );
    return new SchwabReauthRequiredError(detail);
  }

  private async recordFailedRefresh(
    userId: string,
    err: unknown,
  ): Promise<void> {
    const now = Date.now();
    const last = this.lastFailedEventAt.get(userId) ?? 0;
    if (now - last < FAILED_EVENT_SPACING_MS) {
      return;
    }
    this.lastFailedEventAt.set(userId, now);
    await this.recordEvent(
      userId,
      'refresh_failed',
      describeSchwabAuthError(err),
    );
  }

  /** Best-effort. The log must never be the reason a login stops working. */
  private async recordEvent(
    userId: string,
    kind: SchwabAuthEventKind,
    detail: string | null,
  ): Promise<void> {
    try {
      await this.eventRepository.insert({ userId, kind, detail });
    } catch (err) {
      this.logger.warn(
        `Could not record Schwab auth event ${kind} for user ${userId}: ${err?.message}`,
      );
    }
  }

  private async pruneOldEvents(): Promise<void> {
    const now = Date.now();
    if (now - this.lastEventPruneAt < AUTH_EVENT_PRUNE_SPACING_MS) {
      return;
    }
    this.lastEventPruneAt = now;
    try {
      await this.eventRepository.delete({
        createdAt: LessThan(new Date(now - AUTH_EVENT_RETENTION_MS)),
      });
    } catch (err) {
      this.logger.warn(`Could not prune Schwab auth events: ${err?.message}`);
    }
  }

  private async forgetStoredToken(
    userId: string,
    tokenId: string,
  ): Promise<void> {
    await this.tokenRepository.delete({ id: tokenId });
    this.cachedAccessTokens.delete(userId);
    this.cachedAccountHashes.delete(userId);
    this.lastFailedEventAt.delete(userId);
  }

  private async requestToken(
    body: Record<string, string>,
  ): Promise<SchwabTokenResponse> {
    const basicAuth = Buffer.from(
      `${this.config.clientId}:${this.config.clientSecret}`,
    ).toString('base64');

    const response = await firstValueFrom(
      this.httpService.post<SchwabTokenResponse>(
        this.config.tokenUrl,
        new URLSearchParams(body).toString(),
        {
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Authorization: `Basic ${basicAuth}`,
          },
        },
      ),
    );

    return response.data;
  }

  private async persistTokenResponse(
    userId: string,
    tokenResponse: SchwabTokenResponse,
    source: 'authorization' | 'refresh',
    existingId?: string,
  ): Promise<void> {
    // Schwab rotates the refresh token on every use, so the one we just sent
    // is already spent. A success response without a replacement therefore
    // leaves us holding a dead string, and without this check the failure
    // would surface as an opaque TypeError from inside `encryptToken` —
    // *after* the old token was spent but before anything was saved, so the
    // next refresh would fail with `invalid_grant` days later and far from
    // the cause.
    if (!tokenResponse?.access_token || !tokenResponse?.refresh_token) {
      const detail =
        'Schwab token response was missing access_token or refresh_token';
      // The refresh token we just sent is already spent. Leaving the row
      // would keep `/auth/status` at connected:true with a credential that
      // can never work again.
      if (existingId) {
        await this.forgetStoredToken(userId, existingId);
        await this.recordEvent(userId, 'reauth_required', detail);
        this.logger.error(
          `Schwab token response for user ${userId} omitted the rotated refresh token — cleared stored token, user must reconnect via /auth/connect`,
        );
      }
      throw new SchwabReauthRequiredError(detail);
    }

    const now = Date.now();
    const accessTokenExpiresAt = new Date(
      now + tokenResponse.expires_in * 1000,
    );

    const encryptedAccessToken = encryptToken(
      tokenResponse.access_token,
      this.config.tokenEncryptionKey,
    );
    const encryptedRefreshToken = encryptToken(
      tokenResponse.refresh_token,
      this.config.tokenEncryptionKey,
    );

    await this.tokenRepository.save({
      id: existingId,
      userId,
      accessToken: encryptedAccessToken,
      refreshToken: encryptedRefreshToken,
      accessTokenExpiresAt,
      // Only the consent screen starts the 7-day clock. A refresh leaves
      // both dates alone: writing "7 days from now" on every refresh, as
      // this used to, meant the real date was never known and the desk
      // could not warn before the login ended.
      ...(source === 'authorization'
        ? {
            authorizedAt: new Date(now),
            refreshTokenExpiresAt: new Date(now + SCHWAB_LOGIN_LIFETIME_MS),
          }
        : {}),
    });

    this.cacheAccessToken(
      userId,
      tokenResponse.access_token,
      accessTokenExpiresAt,
    );
    // A reconnect can point at a different Schwab account. Both hash caches
    // otherwise keep the first account until the process restarts.
    this.cachedAccountHashes.delete(userId);
    this.accountResolver.invalidate(userId);
  }

  private cacheAccessToken(
    userId: string,
    value: string,
    expiresAt: Date,
  ): void {
    this.cachedAccessTokens.set(userId, {
      value,
      expiresAt: expiresAt.getTime(),
    });
  }
}
