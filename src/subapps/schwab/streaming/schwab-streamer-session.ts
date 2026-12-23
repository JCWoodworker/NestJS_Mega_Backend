import { HttpService } from '@nestjs/axios';
import { Logger } from '@nestjs/common';
import { ConfigType } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';
import * as WebSocket from 'ws';

import {
  classifySchwabAuthFailure,
  SCHWAB_REAUTH_REASON,
} from '@schwab/auth/schwab-auth-failure.util';
import { SchwabAuthService } from '@schwab/auth/schwab-auth.service';
import schwabConfig from '@schwab/config/schwab.config';
import { runAsUser } from '@schwab/shared/schwab-user-context';

import {
  mapChartEquityCandle,
  mapChartOptionCandle,
} from './chart-candle.mapper';
import {
  CHART_EQUITY_FIELD_KEYS,
  CHART_OPTIONS_FIELD_KEYS,
} from './chart-fields';
import { schwabIndexQuoteSymbol, schwabOptionRoot } from './index-symbol.util';
import {
  chunkArray,
  computeNearestStrike,
  DEFAULT_LADDER_STRIKE_COUNT,
  ladderStrikeOffsets,
  normalizeLadderStrikeCount,
  OPTIONS_SUBSCRIBE_CHUNK_SIZE,
  resolveLadderSubscriptions,
  shouldRecenterLadder,
} from './ladder-recenter.util';
import {
  LEVEL_ONE_EQUITY_FIELD_KEYS,
  LEVEL_ONE_EQUITY_FIELDS,
  LEVEL_ONE_OPTIONS_FIELD_KEYS,
} from './level-one-fields';
import {
  MAX_OPTION_CHARTS,
  planOptionChartChange,
} from './option-chart-set.util';
import { mapOptionTicks, OptionTick } from './option-tick.mapper';
import { OptionsGateway } from './options.gateway';
import { buildOsiSymbol } from './osi-symbol.util';

interface StreamerInfo {
  streamerSocketUrl: string;
  schwabClientCustomerId: string;
  schwabClientCorrelId: string;
  schwabClientChannel: string;
  schwabClientFunctionId: string;
}

const RECONNECT_DELAY_MS = 2000;
const HEARTBEAT_CHECK_INTERVAL_MS = 5000;
const CONNECT_RETRY_WHEN_UNAUTHENTICATED_MS = 30000;

export interface SwitchUnderlyingResult {
  status: 'ok' | 'error';
  symbol: string;
  message?: string;
}

export interface OptionChartSubscribeResult {
  status: 'ok' | 'error';
  /** First streaming contract, kept for clients that track one. */
  symbol: string;
  /** Every contract streaming after this request. */
  symbols: string[];
  message?: string;
}

/**
 * Normalize + validate a US equity/ETF/index ticker for streamer subscribe.
 * Allows A–Z, digits, and `.` / `-` (e.g. BRK.B). Rejects spaces and OSI strings.
 */
export function normalizeUnderlyingSymbol(raw: string): string | null {
  const symbol = raw?.toUpperCase()?.trim() ?? '';
  if (!/^[A-Z][A-Z0-9.-]{0,9}$/.test(symbol)) return null;
  return symbol;
}

const STRIKE_INCREMENT_OVERRIDES: Record<string, number> = {
  SPX: 5,
  SPXW: 5,
};

/** `YYYYMMDD` key used to detect the 0DTE expiration date rolling over. */
function formatDateKey(date: Date): string {
  return date.toISOString().slice(0, 10).replace(/-/g, '');
}

/**
 * One user's connection to Schwab's LEVELONE streamer: login handshake,
 * heartbeat watchdog, subscription churn for the dynamic strike ladder, and
 * throttled relay of ticks to that user's socket room. The frontend never
 * talks to this socket directly.
 *
 * Deliberately a plain class rather than a Nest provider — there is one
 * instance per connected user, created and torn down by
 * `SchwabStreamerPool`. Schwab's streamer authenticates with the user's own
 * access token and its subscription set is a single namespace per socket, so
 * multiplexing several accounts onto one connection is not possible; nor
 * would it be entitlement-correct, since market data permissions are
 * per-user.
 *
 * NOTE: Schwab's streamer login payload/field semantics here follow the
 * publicly documented Streamer Guide; validate against a live account
 * before trading real money, since this hasn't been exercised against
 * Schwab's production streamer in this environment.
 */
export class SchwabStreamerSession {
  private readonly logger: Logger;

  private socket: WebSocket | null = null;
  private streamerInfo: StreamerInfo | null = null;
  private requestId = 1;
  private loggedIn = false;
  /**
   * Epoch ms when the current outage started, or null while connected.
   *
   * Reconnects on a 2s timer and normally succeeds within one or two
   * attempts, so the raw `loggedIn` flag flips false-then-true again well
   * inside a single bot heartbeat window. Tracking *when* the outage began
   * (rather than just whether it's currently down) is what lets a caller
   * distinguish a routine reconnect blip from a genuinely dead stream.
   */
  private disconnectedAt: number | null = null;

  private lastFrameAt: number | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private destroyed = false;
  /** One forced refresh per outage, so a rejected access token can recover
   * without an OAuth loop when the refresh token is still good. */
  private authRecoveryAttempted = false;
  /** Set when the stored Schwab grant is dead. Replayed to late joiners. */
  private streamStatusReason: string | null = null;

  private underlyingSymbol = 'SPY';
  /** Schwab key for the quote and candle stream. `$SPX` when the desk symbol is SPX or SPXW. */
  private quoteSymbol = 'SPY';
  /** Total strikes in the subscribed ladder, chosen by the desk. */
  private ladderStrikeCount = DEFAULT_LADDER_STRIKE_COUNT;
  /**
   * While set, a desk `subscribe-underlying` cannot leave this symbol.
   * The bot sets it to SPY for the whole time `mode === BOT`, because this
   * session is shared with the browser tab.
   */
  private feedLock: string | null = null;
  private optionRoot = 'SPY';
  private strikeIncrement = 1;

  /** Last equity price seen, independent of the throttled `pendingUnderlyingPrice`
   * buffer - used to force a same-price recenter on day rollover (see
   * `startHeartbeatWatchdog`) without waiting on the next actual tick. */
  private lastKnownSpotPrice: number | null = null;
  private centerStrike: number | null = null;
  /** `YYYYMMDD` key for the expiration date `currentWindowSymbols` was built
   * against - lets `recenterLadder` detect the day rolling over (0DTE
   * contracts expiring at today's close) even when the spot price hasn't
   * moved a full strike, which would otherwise leave the ladder subscribed
   * to yesterday's dead, already-expired symbols indefinitely. */
  private currentExpirationDateKey: string | null = null;
  private currentWindowSymbols = new Set<string>();
  /**
   * Option symbols kept subscribed regardless of where the ladder window has
   * drifted — currently the bot's open contract.
   *
   * The window follows spot while a held strike does not, so without this the
   * re-center unsubscribes the very contract whose bid the soft-exit loop
   * needs, and does it precisely when a large favourable move makes the stop
   * matter. Pinned symbols also survive `switchUnderlying`, because the bot's
   * position is independent of whichever chain the operator is looking at.
   */
  private pinnedOptionSymbols = new Set<string>();
  /** Who asked for each pin. A manual flatten must not drop the bot's pin. */
  private pinOwners = new Map<string, Set<string>>();
  private pendingOptionTicks: OptionTick[] = [];
  private pendingUnderlyingPrice: number | null = null;
  /** Last merged LEVELONE bid/ask per OSI — bot soft-exits read this instead of REST. */
  private lastOptionQuotes = new Map<
    string,
    { bid?: number; ask?: number; at: number }
  >();
  /** OSI symbol of the single tracked-option premium chart (`subscribe-
   * option-chart`, section 9b) - `null` when nothing is subscribed. */
  /** Option contracts with a live premium candle stream (up to four). */
  private readonly optionChartSymbols = new Set<string>();

  constructor(
    private readonly userId: string,
    private readonly httpService: HttpService,
    private readonly authService: SchwabAuthService,
    private readonly optionsGateway: OptionsGateway,
    private readonly config: ConfigType<typeof schwabConfig>,
  ) {
    this.logger = new Logger(`${SchwabStreamerSession.name}[${userId}]`);
  }

  /** Every Schwab HTTP call this session makes must authenticate as its own
   * user, so the shared Axios interceptor needs the context established. */
  private runAsSelf<T>(fn: () => Promise<T>): Promise<T> {
    return runAsUser(this.userId, fn);
  }

  /**
   * Snapshot of current streamer state for a client that just connected -
   * without this, a client joining after the ladder already stabilized
   * would see no `ladder-recentered`/`stream-status` until the next actual
   * change, which could be a long wait (or look identical to the streamer
   * being broken, as in the original bug report).
   */
  getSnapshotForNewClient(): {
    streamStatus: {
      connected: boolean;
      lastFrameAt: number | null;
      reason?: string;
    };
    ladder: { centerStrike: number; symbols: string[] } | null;
  } {
    return {
      streamStatus: {
        connected: this.loggedIn,
        lastFrameAt: this.lastFrameAt,
        ...(this.streamStatusReason ? { reason: this.streamStatusReason } : {}),
      },
      ladder:
        this.centerStrike !== null
          ? {
              centerStrike: this.centerStrike,
              symbols: [...this.currentWindowSymbols],
            }
          : null,
    };
  }

  /** Synchronous read of the last-seen SPY spot price for the bot loop's
   * soft-stop/profit checks — avoids requiring a second internal listener
   * just to cache the same value `AccountSnapshotService`-adjacent code
   * would otherwise have to maintain independently. */
  getLastKnownSpotPrice(): number | null {
    return this.lastKnownSpotPrice;
  }

  getUnderlyingSymbol(): string {
    return this.underlyingSymbol;
  }

  /** `null` clears the lock (manual mode). */
  setFeedLock(symbol: string | null): void {
    this.feedLock = symbol;
  }

  /** Last streamed option quote for soft-stop/target marks (partial merges). */
  getLastOptionQuote(
    symbol: string,
  ): { bid?: number; ask?: number; at: number } | null {
    return this.lastOptionQuotes.get(symbol) ?? null;
  }

  /**
   * Keeps `symbol` subscribed to `LEVELONE_OPTIONS` until it is unpinned,
   * even once the ladder window has re-centered away from it.
   *
   * Idempotent, so the bot can re-assert its open position's symbol on every
   * heartbeat without churning the subscription.
   */
  pinOptionSymbol(symbol: string, owner = 'bot'): void {
    const trimmed = symbol?.trim();
    if (!trimmed) return;
    let owners = this.pinOwners.get(trimmed);
    if (!owners) {
      owners = new Set();
      this.pinOwners.set(trimmed, owners);
    }
    owners.add(owner);
    if (this.pinnedOptionSymbols.has(trimmed)) return;
    this.pinnedOptionSymbols.add(trimmed);
    // Already streaming as part of the current window — the pin only has to
    // prevent a future UNSUBS, not start anything.
    if (this.currentWindowSymbols.has(trimmed)) return;
    if (this.loggedIn) this.addOptionSubscriptions([trimmed]);
  }

  /**
   * Drops one owner's pin. The contract stays subscribed while the bot or
   * the account still holds it, and while the ladder window still wants it.
   */
  unpinOptionSymbol(symbol: string, owner = 'bot'): void {
    const trimmed = symbol?.trim();
    if (!trimmed) return;
    const owners = this.pinOwners.get(trimmed);
    if (owners) {
      owners.delete(owner);
      if (owners.size > 0) return;
      this.pinOwners.delete(trimmed);
    }
    if (!this.pinnedOptionSymbols.delete(trimmed)) return;
    if (this.currentWindowSymbols.has(trimmed)) return;
    if (this.loggedIn) this.unsubscribeOptions([trimmed]);
  }

  /** Pin the long options on this user's account. Flat contracts lose only the account pin. */
  syncAccountOptionPins(symbols: string[]): void {
    const next = new Set(
      symbols
        .map((symbol) => symbol.trim())
        .filter((symbol) => symbol.length > 0),
    );
    for (const symbol of next) this.pinOptionSymbol(symbol, 'account');
    for (const symbol of [...this.pinOwners.keys()]) {
      if (this.pinOwners.get(symbol)?.has('account') && !next.has(symbol)) {
        this.unpinOptionSymbol(symbol, 'account');
      }
    }
  }

  isStreamConnected(): boolean {
    return this.loggedIn;
  }

  /**
   * How long the stream has been continuously disconnected, or 0 if it's
   * currently up.
   *
   * Exists so a caller deciding whether to force-flatten an open position
   * can require the outage to have outlasted a normal reconnect cycle,
   * rather than reacting to the first heartbeat tick that happens to land
   * inside a 2-second reconnect window.
   */
  getDisconnectedForMs(): number {
    return this.disconnectedAt == null ? 0 : Date.now() - this.disconnectedAt;
  }

  /** Epoch ms of the last streamed frame Schwab sent us, of any kind
   * (heartbeat or data) — lets callers reject decisions made on stale
   * quotes (e.g. the bot's ~2s freshness gate) even though the streamer
   * itself is still technically "connected". */
  getLastFrameAt(): number | null {
    return this.lastFrameAt;
  }

  start(): void {
    this.flushTimer = setInterval(
      () => this.flushBufferedUpdates(),
      this.config.tickEmitThrottleMs,
    );
    void this.connect();
  }

  stop(): void {
    this.destroyed = true;
    if (this.flushTimer) clearInterval(this.flushTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.socket?.close();
  }

  private async connect(): Promise<void> {
    if (this.destroyed) return;

    try {
      const accessToken = await this.authService.getValidAccessToken(
        this.userId,
      );
      this.streamerInfo = await this.fetchStreamerInfo();
      this.openSocket(accessToken);
    } catch (err) {
      if (await this.recoverAuthIfPossible(err)) {
        this.scheduleReconnect(0);
        return;
      }
      this.logger.warn(
        `Schwab streamer not started yet (${err.message}); retrying in ${
          CONNECT_RETRY_WHEN_UNAUTHENTICATED_MS / 1000
        }s`,
      );
      this.scheduleReconnect(CONNECT_RETRY_WHEN_UNAUTHENTICATED_MS);
    }
  }

  /**
   * A Schwab 400 while our access-token clock still looks valid is not fixed
   * by Resync. Try one refresh-token rotation first. A still-valid refresh
   * token keeps the account connected. Only a dead grant tells the desk to
   * reconnect.
   */
  private async recoverAuthIfPossible(err: unknown): Promise<boolean> {
    const kind = classifySchwabAuthFailure(err);
    if (!kind || this.authRecoveryAttempted) {
      this.emitReauthIfDead(err);
      return false;
    }
    this.authRecoveryAttempted = true;
    try {
      await this.authService.forceRefresh(this.userId);
      return true;
    } catch (refreshErr) {
      this.emitReauthIfDead(refreshErr);
      this.emitReauthIfDead(err);
      return false;
    }
  }

  private emitReauthIfDead(err: unknown): void {
    if (classifySchwabAuthFailure(err) !== 'dead_refresh') return;
    if (this.streamStatusReason === SCHWAB_REAUTH_REASON) return;
    this.streamStatusReason = SCHWAB_REAUTH_REASON;
    this.optionsGateway.emitStreamStatus(this.userId, {
      connected: false,
      lastFrameAt: this.lastFrameAt,
      reason: SCHWAB_REAUTH_REASON,
    });
  }

  private async fetchStreamerInfo(): Promise<StreamerInfo> {
    const response = await this.runAsSelf(() =>
      firstValueFrom(this.httpService.get('/trader/v1/userPreference')),
    );
    const streamerInfo = response.data?.streamerInfo?.[0];
    if (!streamerInfo) {
      throw new Error('Schwab userPreference response missing streamerInfo');
    }
    return streamerInfo;
  }

  private openSocket(accessToken: string): void {
    this.logger.log(
      `Opening Schwab streamer socket to ${this.streamerInfo.streamerSocketUrl}`,
    );
    this.socket = new WebSocket(this.streamerInfo.streamerSocketUrl);

    this.socket.on('open', () => {
      this.logger.log('Schwab streamer socket opened, sending LOGIN');
      this.sendLoginRequest(accessToken);
    });
    this.socket.on('message', (raw) => this.handleMessage(raw.toString()));
    this.socket.on('close', (code, reasonBuf) => {
      this.logger.warn(
        `Schwab streamer socket closed: code=${code} reason="${reasonBuf?.toString()}" wasLoggedIn=${
          this.loggedIn
        } msSinceLastFrame=${
          this.lastFrameAt ? Date.now() - this.lastFrameAt : 'n/a'
        }`,
      );
      this.handleSocketClosed();
    });
    this.socket.on('error', (err) => {
      this.logger.error(
        `Schwab streamer socket error: ${err.message}`,
        err.stack,
      );
    });

    this.startHeartbeatWatchdog();
  }

  private sendLoginRequest(accessToken: string): void {
    this.sendRequest({
      service: 'ADMIN',
      command: 'LOGIN',
      requestid: this.nextRequestId(),
      parameters: {
        Authorization: accessToken,
        SchwabClientChannel: this.streamerInfo.schwabClientChannel,
        SchwabClientFunctionId: this.streamerInfo.schwabClientFunctionId,
      },
    });
  }

  private handleMessage(raw: string): void {
    this.lastFrameAt = Date.now();

    let payload: {
      response?: Array<Record<string, any>>;
      data?: Array<Record<string, any>>;
      notify?: Array<Record<string, any>>;
    };
    try {
      payload = JSON.parse(raw);
    } catch {
      this.logger.warn(`Received non-JSON frame from Schwab streamer: ${raw}`);
      return;
    }

    for (const response of payload.response ?? []) {
      if (response.command === 'LOGIN') {
        if (response.content?.code === 0) {
          this.onLoggedIn();
        } else {
          this.logger.error(
            `Schwab streamer LOGIN failed: ${JSON.stringify(response.content)}`,
          );
        }
      } else if (response.content?.code && response.content.code !== 0) {
        // Any non-zero code on a SUBS/UNSUBS response indicates Schwab
        // rejected that request - logging this is the main way to catch a
        // malformed subscription payload silently killing the connection.
        this.logger.error(
          `Schwab streamer ${response.service}/${
            response.command
          } error: ${JSON.stringify(response.content)}`,
        );
      }
    }

    // ADMIN notifications (e.g. a server-initiated logoff/kick) show up here,
    // not in `response` - logging these is critical to diagnosing an
    // unexpected disconnect that isn't a plain socket "close".
    for (const notification of payload.notify ?? []) {
      if (notification.heartbeat === undefined) {
        this.logger.warn(
          `Schwab streamer notify: ${JSON.stringify(notification)}`,
        );
      }
    }

    for (const dataItem of payload.data ?? []) {
      if (dataItem.service === 'LEVELONE_EQUITIES') {
        this.handleEquityTicks(dataItem.content ?? []);
      } else if (dataItem.service === 'LEVELONE_OPTIONS') {
        const mapped = mapOptionTicks(dataItem.content ?? []);
        for (const tick of mapped) {
          const prev = this.lastOptionQuotes.get(tick.symbol);
          this.lastOptionQuotes.set(tick.symbol, {
            bid: tick.bid ?? prev?.bid,
            ask: tick.ask ?? prev?.ask,
            at: Date.now(),
          });
        }
        this.pendingOptionTicks.push(...mapped);
      } else if (dataItem.service === 'CHART_EQUITY') {
        this.handleChartEquityCandles(dataItem.content ?? []);
      } else if (dataItem.service === 'CHART_OPTIONS') {
        this.handleChartOptionCandles(dataItem.content ?? []);
      }
    }
  }

  private async onLoggedIn(): Promise<void> {
    this.loggedIn = true;
    this.disconnectedAt = null;
    this.authRecoveryAttempted = false;
    this.streamStatusReason = null;
    this.logger.log('Schwab streamer LOGIN succeeded');
    this.optionsGateway.emitStreamStatus(this.userId, {
      connected: true,
      lastFrameAt: this.lastFrameAt,
    });

    this.sendRequest({
      service: 'LEVELONE_EQUITIES',
      command: 'SUBS',
      requestid: this.nextRequestId(),
      parameters: {
        keys: this.quoteSymbol,
        fields: LEVEL_ONE_EQUITY_FIELD_KEYS,
      },
    });
    // Piggybacked per section 9b: the underlying's 1m candle stream starts
    // automatically alongside its quote stream, no separate client event.
    this.sendRequest({
      service: 'CHART_EQUITY',
      command: 'SUBS',
      requestid: this.nextRequestId(),
      parameters: {
        keys: this.quoteSymbol,
        fields: CHART_EQUITY_FIELD_KEYS,
      },
    });

    // Schwab subscriptions don't survive a socket reconnect - re-arm the
    // tracked option chart (if any) here rather than relying on the client
    // to re-send `subscribe-option-chart`, mirroring how LEVELONE_EQUITIES/
    // CHART_EQUITY above are unconditionally re-subscribed on every login.
    if (this.optionChartSymbols.size > 0) {
      this.sendRequest({
        service: 'CHART_OPTIONS',
        command: 'SUBS',
        requestid: this.nextRequestId(),
        parameters: {
          keys: [...this.optionChartSymbols].join(','),
          fields: CHART_OPTIONS_FIELD_KEYS,
        },
      });
    }

    // Schwab subscriptions don't survive a reconnect, and a pin is the bot's
    // only guarantee of bids for a contract the ladder has drifted away from.
    // Without re-adding here the soft-exit loop would go quiet after a blip
    // with nothing to indicate it, so this is unconditional like the equity
    // re-subscribes above. `recenterLadder` below re-adds the window itself.
    const pinnedOutsideWindow = [...this.pinnedOptionSymbols].filter(
      (symbol) => !this.currentWindowSymbols.has(symbol),
    );
    if (pinnedOutsideWindow.length) {
      this.addOptionSubscriptions(pinnedOutsideWindow);
    }

    try {
      const initialPrice = await this.fetchInitialUnderlyingPrice();
      if (initialPrice > 0) this.recenterLadder(initialPrice);
    } catch (err) {
      this.logger.error(
        `Failed to fetch initial ${this.quoteSymbol} quote for ladder seed`,
        err.message,
      );
    }
  }

  private async fetchInitialUnderlyingPrice(): Promise<number> {
    const response = await this.runAsSelf(() =>
      firstValueFrom(
        this.httpService.get('/marketdata/v1/quotes', {
          params: { symbols: this.quoteSymbol },
        }),
      ),
    );
    const quote = response.data?.[this.quoteSymbol]?.quote;
    return quote?.lastPrice ?? quote?.mark ?? 0;
  }

  /**
   * Handles a frontend-requested underlying change (`subscribe-underlying`
   * socket event): unsubscribes the current equity quote + option ladder,
   * switches root/strike-increment, and resubscribes around the new
   * underlying's current price.
   */
  async switchUnderlying(
    requestedSymbol: string,
    opts?: { force?: boolean; ignoreLock?: boolean; strikeCount?: number },
  ): Promise<SwitchUnderlyingResult> {
    const symbol = normalizeUnderlyingSymbol(requestedSymbol ?? '');
    if (!symbol) {
      return {
        status: 'error',
        symbol: requestedSymbol,
        message: `Invalid underlying "${requestedSymbol}" — use a US ticker like AAPL, SPY, or BRK.B`,
      };
    }

    if (this.feedLock && symbol !== this.feedLock && !opts?.ignoreLock) {
      return {
        status: 'error',
        symbol,
        message: `The underlying is for manual trading only. The bot is on, so this feed stays on ${this.feedLock}.`,
      };
    }

    const nextCount =
      opts?.strikeCount != null
        ? normalizeLadderStrikeCount(opts.strikeCount)
        : this.ladderStrikeCount;
    const countChanged = nextCount !== this.ladderStrikeCount;
    this.ladderStrikeCount = nextCount;

    // Re-emitting the current symbol is how the desk reconnects. Resync passes
    // force so a stalled feed is torn down and subscribed again.
    if (symbol === this.underlyingSymbol && !opts?.force) {
      if (
        countChanged &&
        this.loggedIn &&
        this.lastKnownSpotPrice != null &&
        this.lastKnownSpotPrice > 0
      ) {
        this.centerStrike = null;
        this.recenterLadder(this.lastKnownSpotPrice);
      }
      return { status: 'ok', symbol };
    }

    if (!this.loggedIn) {
      return {
        status: 'error',
        symbol,
        message: 'Streamer not connected to Schwab yet',
      };
    }

    this.sendRequest({
      service: 'LEVELONE_EQUITIES',
      command: 'UNSUBS',
      requestid: this.nextRequestId(),
      parameters: { keys: this.quoteSymbol },
    });
    this.sendRequest({
      service: 'CHART_EQUITY',
      command: 'UNSUBS',
      requestid: this.nextRequestId(),
      parameters: { keys: this.quoteSymbol },
    });
    // Pinned symbols outlive the switch: the operator changing which chain
    // they are watching says nothing about the bot's open position, and
    // dropping its quotes here would blind the soft-exit loop.
    this.unsubscribeOptions(
      [...this.currentWindowSymbols].filter(
        (s) => !this.pinnedOptionSymbols.has(s),
      ),
    );

    this.underlyingSymbol = symbol;
    this.quoteSymbol = schwabIndexQuoteSymbol(symbol);
    this.optionRoot = schwabOptionRoot(symbol);
    this.strikeIncrement = STRIKE_INCREMENT_OVERRIDES[symbol] ?? 1;
    this.centerStrike = null;
    this.currentExpirationDateKey = null;
    this.currentWindowSymbols = new Set();

    this.sendRequest({
      service: 'LEVELONE_EQUITIES',
      command: 'SUBS',
      requestid: this.nextRequestId(),
      parameters: {
        keys: this.quoteSymbol,
        fields: LEVEL_ONE_EQUITY_FIELD_KEYS,
      },
    });
    this.sendRequest({
      service: 'CHART_EQUITY',
      command: 'SUBS',
      requestid: this.nextRequestId(),
      parameters: {
        keys: this.quoteSymbol,
        fields: CHART_EQUITY_FIELD_KEYS,
      },
    });

    try {
      const initialPrice = await this.fetchInitialUnderlyingPrice();
      if (!(initialPrice > 0)) {
        return {
          status: 'error',
          symbol,
          message: `Could not quote ${symbol} from Schwab — check the ticker is optionable / listed`,
        };
      }
      this.recenterLadder(initialPrice);
    } catch (err) {
      this.logger.error(
        `Failed to fetch initial ${this.underlyingSymbol} quote after underlying switch`,
        err.message,
      );
      return {
        status: 'error',
        symbol,
        message: `Could not quote ${symbol} from Schwab — check the ticker is optionable / listed`,
      };
    }

    return {
      status: 'ok',
      symbol,
      message:
        symbol === 'SPX' || symbol === 'SPXW'
          ? 'Index underlying price feed via LEVELONE_EQUITIES is unverified against live Schwab data - confirm before trading real money'
          : opts?.force
            ? `Resubscribed to ${symbol}`
            : undefined,
    };
  }

  /**
   * Sets which option contracts have a premium candle stream
   * (`subscribe-option-chart`, section 9b): one per open position, up to four.
   * The request replaces the whole set. Contracts already streaming are left
   * running and only the difference goes to Schwab. Independent of the
   * underlying's own `CHART_EQUITY` stream.
   */
  async subscribeOptionCharts(
    requestedSymbols: ReadonlyArray<string | null | undefined>,
  ): Promise<OptionChartSubscribeResult> {
    const plan = planOptionChartChange(
      this.optionChartSymbols,
      requestedSymbols,
    );
    const answer = (
      status: 'ok' | 'error',
      symbols: string[],
      message?: string,
    ): OptionChartSubscribeResult => ({
      status,
      symbol: symbols[0] ?? '',
      symbols,
      ...(message ? { message } : {}),
    });

    if (!plan.add.length && !plan.remove.length) {
      return answer(
        'ok',
        plan.next,
        plan.dropped.length
          ? `Only ${MAX_OPTION_CHARTS} option charts stream at once`
          : undefined,
      );
    }

    if (!this.loggedIn) {
      return answer(
        'error',
        [...this.optionChartSymbols],
        'Streamer not connected to Schwab yet',
      );
    }

    if (plan.remove.length) {
      this.sendRequest({
        service: 'CHART_OPTIONS',
        command: 'UNSUBS',
        requestid: this.nextRequestId(),
        parameters: { keys: plan.remove.join(',') },
      });
    }

    if (plan.add.length) {
      // ADD leaves the contracts already streaming untouched; SUBS would
      // replace the whole list.
      this.sendRequest({
        service: 'CHART_OPTIONS',
        command:
          this.optionChartSymbols.size > plan.remove.length ? 'ADD' : 'SUBS',
        requestid: this.nextRequestId(),
        parameters: {
          keys: plan.add.join(','),
          fields: CHART_OPTIONS_FIELD_KEYS,
        },
      });
    }

    this.optionChartSymbols.clear();
    for (const symbol of plan.next) this.optionChartSymbols.add(symbol);
    return answer(
      'ok',
      plan.next,
      plan.dropped.length
        ? `Only ${MAX_OPTION_CHARTS} option charts stream at once`
        : undefined,
    );
  }

  private handleChartEquityCandles(candles: Array<Record<string, any>>): void {
    for (const raw of candles) {
      const candle = mapChartEquityCandle(raw, this.underlyingSymbol);
      if (!candle) {
        this.logger.warn(
          `Dropped structurally invalid CHART_EQUITY candle: ${JSON.stringify(
            raw,
          )}`,
        );
        continue;
      }
      this.optionsGateway.emitChartCandle(this.userId, candle);
    }
  }

  private handleChartOptionCandles(candles: Array<Record<string, any>>): void {
    for (const raw of candles) {
      // Every candle carries its own contract key; the fallback only matters
      // when exactly one contract is streaming.
      const candle = mapChartOptionCandle(
        raw,
        this.optionChartSymbols.size === 1
          ? [...this.optionChartSymbols][0]
          : '',
      );
      if (!candle) {
        this.logger.warn(
          `Dropped structurally invalid CHART_OPTIONS candle: ${JSON.stringify(
            raw,
          )}`,
        );
        continue;
      }
      this.optionsGateway.emitChartCandle(this.userId, candle);
    }
  }

  private handleEquityTicks(ticks: Array<Record<string, any>>): void {
    for (const tick of ticks) {
      const price = tick[LEVEL_ONE_EQUITY_FIELDS.LAST_PRICE];
      if (typeof price === 'number' && price > 0) {
        this.pendingUnderlyingPrice = price;
        this.lastKnownSpotPrice = price;
        this.recenterLadder(price);
      }
    }
  }

  /**
   * Re-centers the desk ladder whenever the spot price
   * drifts `RECENTER_BUFFER_STRIKES` increments away from the current
   * center, OR the calendar day has rolled over since the window was last
   * built (0DTE contracts expire at today's close, so yesterday's symbols
   * are dead and must be replaced with today's even if price hasn't moved)
   * - diffing old vs. new symbol sets to issue minimal UNSUBS/SUBS calls
   * either way. The buffer (rather than rebuilding on *any* strike change)
   * is deliberate hysteresis - see `ladder-recenter.util.ts` for why a
   * tighter threshold thrashes the subscription and blanks out the chain.
   */
  private recenterLadder(spotPrice: number): void {
    const nearestStrike = computeNearestStrike(spotPrice, this.strikeIncrement);
    const expiration = new Date();
    const todayKey = formatDateKey(expiration);
    const dayRolledOver =
      this.currentExpirationDateKey !== null &&
      this.currentExpirationDateKey !== todayKey;

    if (
      !shouldRecenterLadder({
        nearestStrike,
        centerStrike: this.centerStrike,
        strikeIncrement: this.strikeIncrement,
        dayRolledOver,
      })
    ) {
      return;
    }

    const { min, max } = ladderStrikeOffsets(this.ladderStrikeCount);
    const newSymbols = new Set<string>();
    for (let offset = min; offset <= max; offset += 1) {
      const strike = nearestStrike + offset * this.strikeIncrement;
      newSymbols.add(
        buildOsiSymbol({
          root: this.optionRoot,
          expiration,
          right: 'C',
          strike,
        }),
      );
      newSymbols.add(
        buildOsiSymbol({
          root: this.optionRoot,
          expiration,
          right: 'P',
          strike,
        }),
      );
    }

    const { toSub, toUnsub } = resolveLadderSubscriptions({
      newWindowSymbols: newSymbols,
      currentWindowSymbols: this.currentWindowSymbols,
      pinnedSymbols: this.pinnedOptionSymbols,
    });

    this.unsubscribeOptions(toUnsub);
    this.addOptionSubscriptions(toSub);

    this.centerStrike = nearestStrike;
    this.currentExpirationDateKey = todayKey;
    this.currentWindowSymbols = newSymbols;
    this.optionsGateway.emitLadderRecentered(this.userId, {
      centerStrike: nearestStrike,
      symbols: [...newSymbols],
    });
  }

  /**
   * Removes symbols from the `LEVELONE_OPTIONS` subscription, chunked to
   * `OPTIONS_SUBSCRIBE_CHUNK_SIZE` per request - see `addOptionSubscriptions`
   * for why chunking matters even though `UNSUBS` doesn't have `SUBS`'s
   * "replaces everything" semantics; kept the same size for consistency and
   * because a long `keys` string is the shared suspect either way.
   */
  private unsubscribeOptions(symbols: string[]): void {
    for (const chunk of chunkArray(symbols, OPTIONS_SUBSCRIBE_CHUNK_SIZE)) {
      this.sendRequest({
        service: 'LEVELONE_OPTIONS',
        command: 'UNSUBS',
        requestid: this.nextRequestId(),
        parameters: { keys: chunk.join(',') },
      });
    }
  }

  /**
   * Adds symbols to the `LEVELONE_OPTIONS` subscription via chunked `ADD`
   * requests - **never** a bare multi-symbol `SUBS`. Frontend reproduced 3/3
   * that building the 32-symbol ladder via one `SUBS` request listing all 32
   * keys left only the trailing 6 (a contiguous slice, every time) actually
   * receiving ticks - every near-the-money strike went permanently silent
   * with zero errors and zero subscription churn to explain it. Schwab's own
   * Streamer Guide documents `SUBS` as replacing the entire subscription set
   * for a service and explicitly says `ADD` is fine to use even for the
   * first subscription, so growing the ladder via small `ADD` batches avoids
   * relying on Schwab correctly registering one request with a long `keys`
   * string, regardless of whether the exact failure mode was `SUBS`
   * semantics or an undocumented request-size limit.
   */
  private addOptionSubscriptions(symbols: string[]): void {
    for (const chunk of chunkArray(symbols, OPTIONS_SUBSCRIBE_CHUNK_SIZE)) {
      this.sendRequest({
        service: 'LEVELONE_OPTIONS',
        command: 'ADD',
        requestid: this.nextRequestId(),
        parameters: {
          keys: chunk.join(','),
          fields: LEVEL_ONE_OPTIONS_FIELD_KEYS,
        },
      });
    }
  }

  private flushBufferedUpdates(): void {
    if (this.pendingOptionTicks.length > 0) {
      this.optionsGateway.emitOptionTicks(this.userId, this.pendingOptionTicks);
      this.pendingOptionTicks = [];
    }
    if (this.pendingUnderlyingPrice !== null) {
      this.optionsGateway.emitUnderlyingPrice(this.userId, {
        symbol: this.underlyingSymbol,
        price: this.pendingUnderlyingPrice,
        timestamp: Date.now(),
      });
      this.pendingUnderlyingPrice = null;
    }
  }

  private startHeartbeatWatchdog(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);

    this.heartbeatTimer = setInterval(() => {
      if (
        this.lastFrameAt !== null &&
        Date.now() - this.lastFrameAt > this.config.heartbeatTimeoutMs
      ) {
        this.logger.warn(
          'No frames received from Schwab streamer within heartbeat window; forcing reconnect',
        );
        this.optionsGateway.emitStreamStatus(this.userId, {
          connected: false,
          lastFrameAt: this.lastFrameAt,
        });
        this.socket?.close();
        return;
      }

      // Piggyback the day-rollover check on this same interval: overnight,
      // there can be long gaps with zero equity ticks (options don't trade
      // after hours at all), so don't wait on the next tick to notice the
      // 0DTE expiration date changed - proactively rebuild with the last
      // known price as soon as the calendar day rolls over.
      if (
        this.loggedIn &&
        this.lastKnownSpotPrice !== null &&
        this.currentExpirationDateKey !== null &&
        this.currentExpirationDateKey !== formatDateKey(new Date())
      ) {
        this.logger.log(
          '0DTE expiration date rolled over; forcing option ladder rebuild',
        );
        this.recenterLadder(this.lastKnownSpotPrice);
      }
    }, HEARTBEAT_CHECK_INTERVAL_MS);
  }

  private handleSocketClosed(): void {
    this.loggedIn = false;
    // Only stamp the start of an outage once - a failed reconnect attempt
    // closes the socket again and re-enters this handler, and resetting the
    // clock there would make a stream that never recovers look perpetually
    // "just disconnected" to getDisconnectedForMs().
    if (this.disconnectedAt == null) this.disconnectedAt = Date.now();
    this.optionsGateway.emitStreamStatus(this.userId, {
      connected: false,
      lastFrameAt: this.lastFrameAt,
    });
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.scheduleReconnect(RECONNECT_DELAY_MS);
  }

  private scheduleReconnect(delayMs: number): void {
    if (this.destroyed) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => void this.connect(), delayMs);
  }

  private sendRequest(request: Record<string, unknown>): void {
    // WebSocket.OPEN is a valid static on the `ws` class; the
    // import/namespace rule mis-resolves it for this CJS-interop import
    // style, so it's disabled just for this line.
    // eslint-disable-next-line import/namespace
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      this.logger.warn(
        `Dropped ${request.service}/${
          request.command
        } request: socket not open (readyState=${
          this.socket?.readyState ?? 'null'
        })`,
      );
      return;
    }
    // Schwab requires SchwabClientCustomerId/SchwabClientCorrelId on *every*
    // request, not just LOGIN - omitting them on SUBS/UNSUBS gets rejected
    // with `{"code":21,"msg":"Bad command formatting"}`, which Schwab
    // follows by closing the socket outright. That was the entire root
    // cause of the streamer connect→login→SUBS→kicked loop: LOGIN built its
    // own request object with these fields, but every other call went
    // through this shared helper without them. Centralizing it here means
    // no future caller can hit the same bug again.
    const fullRequest = {
      ...request,
      SchwabClientCustomerId: this.streamerInfo?.schwabClientCustomerId,
      SchwabClientCorrelId: this.streamerInfo?.schwabClientCorrelId,
    };

    this.logger.debug(`-> ${request.service}/${request.command}`);
    this.socket.send(JSON.stringify({ requests: [fullRequest] }));
  }

  private nextRequestId(): string {
    return String(this.requestId++);
  }
}
