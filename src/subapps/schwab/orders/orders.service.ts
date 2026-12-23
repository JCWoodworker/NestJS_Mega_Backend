import { HttpService } from '@nestjs/axios';
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import { ConfigType } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';

import schwabConfig from '@schwab/config/schwab.config';
import {
  mapAccountPositions,
  PositionSnapshot,
} from '@schwab/shared/account-data.mapper';
import {
  currentUserId,
  requireUserId,
} from '@schwab/shared/schwab-user-context';

import { ClosePositionDto } from './dto/close-position.dto';
import { FastOrderDto } from './dto/fast-order.dto';
import { FlattenPositionDto } from './dto/flatten-position.dto';
import { ReversePositionDto } from './dto/reverse-position.dto';
import { OrderInstruction, OrderType } from './enums/order-instruction.enum';
import { applyMarketableLimitOffset } from './marketable-limit.util';
import {
  mapWorkingOrders,
  OrderUpdate,
  WorkingOrder,
} from './working-order.mapper';

export interface LinkedAccount {
  accountNumber: string;
  hashValue: string;
}

/** Statuses that represent a still-live order resting at the broker.
 * Schwab's `GET .../orders` only supports filtering by a single `status`
 * value, so "working" is computed client-side across the day's orders
 * instead — a resting STOP can sit in any of these before it fills. */
export const OPEN_ORDER_STATUSES = new Set([
  'WORKING',
  'QUEUED',
  'PENDING_ACTIVATION',
  'ACCEPTED',
  'NEW',
  'PENDING_ACKNOWLEDGEMENT',
  'AWAITING_STOP_CONDITION',
  'AWAITING_CONDITION',
  'AWAITING_PARENT_ORDER',
  'AWAITING_RELEASE_TIME',
  'AWAITING_MANUAL_REVIEW',
]);

/** Schwab's order-placement response has no body — the new order's id is only
 * available as the trailing path segment of the `Location` header, e.g.
 * `.../accounts/{hash}/orders/1003559649`. */
function extractOrderId(orderLocation: string | null): string | null {
  if (!orderLocation) return null;
  const match = orderLocation.match(/\/orders\/(\d+)\/?$/);
  return match?.[1] ?? null;
}

export interface OrderDispatchResult {
  status: 'SUBMITTED';
  statusCode: number;
  /** Schwab's own round trip for the order call, in ms. */
  latencyMs: number;
  orderLocation: string | null;
  /** Schwab order id, parsed from the `Location` response header when present
   * (frontend contract section 10a — needed to cancel/replace without a
   * `GET /orders/working` round trip immediately after placing). */
  orderId: string | null;
  /** Epoch ms this server started work on the order. */
  receivedAt: number;
  /** Epoch ms Schwab accepted it. `acceptedAt - receivedAt` is this server's
   * whole share of the order's delay, Schwab's round trip included. */
  acceptedAt: number;
}

export interface CloseDispatchResult extends OrderDispatchResult {
  /** Resting sell orders cancelled to free the contracts for this close. */
  canceledOrderIds: string[];
}

/** Fired after Schwab accepts an order, so the fill watcher can follow it. */
export interface OrderPlacedEvent {
  userId: string;
  accountHash: string;
  orderId: string;
  symbol: string;
  orderType: OrderType;
}

/**
 * How long a user's linked-account list is trusted before it is re-read.
 *
 * Every order used to ask Schwab for this list first, which doubled the
 * round trips on the one path where delay costs money. The list changes only
 * when the user links a different brokerage account; a hash missing from the
 * cached list is always re-checked against Schwab before it is refused.
 */
export interface OrderObservedEvent {
  accountHash: string;
  update: OrderUpdate;
}

const LINKED_ACCOUNTS_TTL_MS = 5 * 60_000;
/** Longest trade the desk allows is 120 days; a stop can rest that long. */
const RESTING_LOOKBACK_DAYS = 125;
/** Window Schwab documents for the orders endpoint. */
const RESTING_LOOKBACK_FALLBACK_DAYS = 59;

/**
 * Direct, un-reviewed order dispatch: no preview/confirmation round trip.
 * Mirrors the doc's OrdersController/OrdersService almost verbatim,
 * adapted to this repo's HttpService/DI conventions.
 */
@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);
  private readonly linkedAccounts = new Map<
    string,
    { hashes: Set<string>; expiresAt: number }
  >();
  private readonly placedListeners = new Set<
    (event: OrderPlacedEvent) => void
  >();
  private readonly observedListeners = new Set<
    (event: OrderObservedEvent) => void
  >();
  private restingLookbackDays = RESTING_LOOKBACK_DAYS;

  constructor(
    private readonly httpService: HttpService,
    @Inject(schwabConfig.KEY)
    private readonly config: ConfigType<typeof schwabConfig>,
  ) {}

  /**
   * Reject any hash not linked to the *calling user's* Schwab token.
   *
   * `listAccounts()` runs under the caller's AsyncLocalStorage context, so
   * this is inherently per-user: it can only ever return accounts reachable
   * by the token the caller connected.
   *
   * The `SCHWAB_ACCOUNT_HASH` short-circuit that used to live here was
   * removed deliberately. It is one deployment-wide value, so under
   * multi-tenant it would have let *any* signed-in user place orders on the
   * owner's brokerage account.
   */
  async assertAccountHashAllowed(accountHash: string): Promise<void> {
    if (!accountHash?.trim()) {
      throw new ForbiddenException('accountHash is required');
    }

    // Keyed by the calling user, so one user's cached list can never vouch
    // for another user's request.
    const cached = this.linkedAccounts.get(requireUserId());
    if (
      cached &&
      cached.expiresAt > Date.now() &&
      cached.hashes.has(accountHash)
    ) {
      return;
    }

    const linked = await this.listAccounts();
    if (linked.some((a) => a.hashValue === accountHash)) return;

    throw new ForbiddenException(
      'accountHash is not authorized for this Schwab session',
    );
  }

  /** Drops the cached account list, e.g. after Schwab refuses a call. */
  forgetLinkedAccounts(userId = currentUserId()): void {
    if (userId) this.linkedAccounts.delete(userId);
  }

  /** Hears every change the order watcher or the poll reads from Schwab. */
  onOrderObserved(listener: (event: OrderObservedEvent) => void): void {
    this.observedListeners.add(listener);
  }

  /** Called by the order watcher and the poll when an order changes. */
  noteObserved(event: OrderObservedEvent): void {
    for (const listener of this.observedListeners) {
      try {
        listener(event);
      } catch (error) {
        this.logger.warn(`Order listener failed: ${error?.message ?? error}`);
      }
    }
  }

  /** The fill watcher subscribes here. A listener must not throw. */
  onOrderPlaced(listener: (event: OrderPlacedEvent) => void): void {
    this.placedListeners.add(listener);
  }

  async sendDirectOrder(dto: FastOrderDto): Promise<OrderDispatchResult> {
    const receivedAt = Date.now();
    await this.assertAccountHashAllowed(dto.accountHash);
    return this.dispatchOrder(dto, receivedAt);
  }

  /** Sends one order. The caller has already checked the account hash. */
  private async dispatchOrder(
    dto: FastOrderDto,
    receivedAt: number,
  ): Promise<OrderDispatchResult> {
    const startTime = performance.now();

    // Marketable-limit walk only applies to plain LIMIT orders; STOP_LIMIT's
    // `price` is the resting limit leg once triggered, not a "fill me now"
    // price, so it's sent through unmodified.
    const executionPrice =
      dto.orderType === OrderType.LIMIT
        ? applyMarketableLimitOffset(
            dto.price,
            dto.instruction,
            dto.slippageTolerance,
          )
        : dto.price;

    const payload = {
      orderType: dto.orderType,
      session: 'NORMAL',
      duration:
        dto.orderType === OrderType.MARKET ? 'DAY' : dto.duration ?? 'DAY',
      orderStrategyType: 'SINGLE',
      ...((dto.orderType === OrderType.LIMIT ||
        dto.orderType === OrderType.STOP_LIMIT) && {
        price: executionPrice.toFixed(2),
      }),
      ...((dto.orderType === OrderType.STOP ||
        dto.orderType === OrderType.STOP_LIMIT) && {
        stopPrice: dto.stopPrice.toFixed(2),
      }),
      orderLegCollection: [
        {
          instruction: dto.instruction,
          quantity: dto.quantity,
          instrument: {
            symbol: dto.symbol,
            assetType: 'OPTION',
          },
        },
      ],
    };

    try {
      const response = await firstValueFrom(
        this.httpService.post(
          `/trader/v1/accounts/${dto.accountHash}/orders`,
          payload,
        ),
      );
      const latencyMs = Math.round(performance.now() - startTime);
      this.logger.log(`Order placed successfully in ${latencyMs}ms`);
      const orderLocation = response.headers['location'] ?? null;
      const orderId = extractOrderId(orderLocation);
      if (orderId) {
        this.announcePlaced({
          userId: requireUserId(),
          accountHash: dto.accountHash,
          orderId,
          symbol: dto.symbol,
          orderType: dto.orderType,
        });
      }

      return {
        status: 'SUBMITTED',
        statusCode: response.status,
        latencyMs,
        orderLocation,
        orderId,
        receivedAt,
        acceptedAt: Date.now(),
      };
    } catch (error) {
      const status = error?.response?.status;
      if (status === 401 || status === 403) this.forgetLinkedAccounts();
      this.logger.error(
        'Order execution failed',
        error?.response?.data || error.message,
      );
      throw new BadRequestException(
        error?.response?.data?.message || 'Order dispatch failed',
      );
    }
  }

  private announcePlaced(event: OrderPlacedEvent): void {
    for (const listener of this.placedListeners) {
      try {
        listener(event);
      } catch (err) {
        this.logger.warn(
          `order-placed listener failed: ${(err as Error).message}`,
        );
      }
    }
  }

  async flattenPosition(dto: FlattenPositionDto): Promise<OrderDispatchResult> {
    return this.sendDirectOrder({
      accountHash: dto.accountHash,
      symbol: dto.symbol,
      instruction: OrderInstruction.SELL_TO_CLOSE,
      quantity: dto.quantity,
      orderType: OrderType.MARKET,
    });
  }

  /**
   * Sells a long option in one server call: frees the contracts from a
   * resting stop, then sends the sell.
   *
   * The browser used to do this as two requests (cancel, wait, sell), which
   * put a full client round trip between the two Schwab calls. The cancel
   * has to land first either way, because Schwab will not accept a second
   * sell for contracts a working stop already holds.
   */
  async closePosition(dto: ClosePositionDto): Promise<CloseDispatchResult> {
    const receivedAt = Date.now();
    await this.assertAccountHashAllowed(dto.accountHash);

    const canceledOrderIds: string[] = [];
    if (dto.stopOrderId) {
      if (await this.cancelQuietly(dto.accountHash, dto.stopOrderId)) {
        canceledOrderIds.push(dto.stopOrderId);
      }
    }

    const sell = () =>
      this.dispatchOrder(
        {
          accountHash: dto.accountHash,
          symbol: dto.symbol,
          instruction: OrderInstruction.SELL_TO_CLOSE,
          quantity: dto.quantity,
          orderType: dto.orderType ?? OrderType.MARKET,
          price: dto.price,
          slippageTolerance: dto.slippageTolerance,
        },
        receivedAt,
      );

    try {
      return { ...(await sell()), canceledOrderIds };
    } catch (error) {
      // A stop the desk did not know about can still be holding the
      // contracts. Look once, free them, and send the sell again.
      const wanted = dto.symbol.trim();
      const resting = (await this.workingOrdersFor(dto.accountHash)).filter(
        (order) =>
          order.symbol.trim() === wanted &&
          order.instruction === OrderInstruction.SELL_TO_CLOSE &&
          !canceledOrderIds.includes(order.orderId),
      );
      if (!resting.length) throw error;

      for (const order of resting) {
        if (await this.cancelQuietly(dto.accountHash, order.orderId)) {
          canceledOrderIds.push(order.orderId);
        }
      }
      return { ...(await sell()), canceledOrderIds };
    }
  }

  /** True when Schwab cancelled it. A stop that already filled or was
   * already cancelled is not an error for the caller. */
  private async cancelQuietly(
    accountHash: string,
    orderId: string,
  ): Promise<boolean> {
    try {
      await firstValueFrom(
        this.httpService.delete(
          `/trader/v1/accounts/${accountHash}/orders/${orderId}`,
        ),
      );
      return true;
    } catch (error) {
      this.logger.warn(
        `Cancel before close did not go through for order ${orderId}: ${
          error?.response?.data?.message || error.message
        }`,
      );
      return false;
    }
  }

  async reversePosition(dto: ReversePositionDto): Promise<{
    status: 'REVERSED';
    closed: OrderDispatchResult;
    opened: OrderDispatchResult;
  }> {
    const closeOrder = this.sendDirectOrder({
      accountHash: dto.accountHash,
      symbol: dto.closeSymbol,
      instruction: OrderInstruction.SELL_TO_CLOSE,
      quantity: dto.quantity,
      orderType: OrderType.MARKET,
    });
    const openOrder = this.sendDirectOrder({
      accountHash: dto.accountHash,
      symbol: dto.openSymbol,
      instruction: OrderInstruction.BUY_TO_OPEN,
      quantity: dto.quantity,
      orderType: OrderType.MARKET,
    });

    const [closed, opened] = await Promise.all([closeOrder, openOrder]);
    return { status: 'REVERSED', closed, opened };
  }

  /** Lists Schwab account numbers linked to this app + their hash values
   * (the opaque `accountHash` every order/position endpoint expects), so
   * the frontend doesn't have to hardcode `SCHWAB_ACCOUNT_HASH`. */
  async listAccounts(): Promise<LinkedAccount[]> {
    const response = await firstValueFrom(
      this.httpService.get('/trader/v1/accounts/accountNumbers'),
    );
    const accounts: LinkedAccount[] = response.data ?? [];
    this.linkedAccounts.set(requireUserId(), {
      hashes: new Set(accounts.map((account) => account.hashValue)),
      expiresAt: Date.now() + LINKED_ACCOUNTS_TTL_MS,
    });
    return accounts;
  }

  /**
   * One order by id. The fill watcher reads this right after an order is
   * accepted, so a fill reaches the desk in a fraction of a second instead
   * of waiting for the next full poll of the day's orders.
   */
  async getRawOrder(accountHash: string, orderId: string): Promise<any> {
    await this.assertAccountHashAllowed(accountHash);
    const response = await firstValueFrom(
      this.httpService.get(
        `/trader/v1/accounts/${accountHash}/orders/${orderId}`,
      ),
    );
    return response.data;
  }

  async getPositions(accountHash: string): Promise<PositionSnapshot[]> {
    await this.assertAccountHashAllowed(accountHash);
    const response = await firstValueFrom(
      this.httpService.get(`/trader/v1/accounts/${accountHash}`, {
        params: { fields: 'positions' },
      }),
    );
    return mapAccountPositions(response.data);
  }

  /** Raw Schwab orders for "today so far" — Schwab requires an explicit
   * `fromEnteredTime`/`toEnteredTime` window on this endpoint, so this
   * always looks back to local midnight, which covers every order placed
   * this session. Used by the order-update poller (section 10d), which also
   * needs terminal statuses (FILLED/CANCELED) to detect fills. Orders resting
   * from an earlier day come from `getRestingRawOrders`. */
  async getRawOrders(accountHash: string): Promise<any[]> {
    await this.assertAccountHashAllowed(accountHash);
    const fromEnteredTime = new Date();
    fromEnteredTime.setHours(0, 0, 0, 0);
    return this.fetchRawOrders(accountHash, fromEnteredTime, 200);
  }

  /**
   * Orders Schwab still has open, however long ago they were entered.
   *
   * A good-till-cancelled stop on a contract months from expiry is entered
   * once and rests for weeks, so the window reaches back further than the
   * longest trade the desk allows. Schwab may refuse a window that long; the
   * first refusal drops this to `RESTING_LOOKBACK_FALLBACK_DAYS` for the life
   * of the process.
   */
  async getRestingRawOrders(accountHash: string): Promise<any[]> {
    await this.assertAccountHashAllowed(accountHash);
    const since = () =>
      new Date(Date.now() - this.restingLookbackDays * 24 * 60 * 60_000);
    let rawOrders: any[];
    try {
      rawOrders = await this.fetchRawOrders(accountHash, since());
    } catch (error) {
      const status = error?.response?.status;
      if (
        status !== 400 ||
        this.restingLookbackDays <= RESTING_LOOKBACK_FALLBACK_DAYS
      ) {
        throw error;
      }
      this.logger.warn(
        `Schwab refused a ${this.restingLookbackDays} day order window; using ${RESTING_LOOKBACK_FALLBACK_DAYS} days`,
      );
      this.restingLookbackDays = RESTING_LOOKBACK_FALLBACK_DAYS;
      rawOrders = await this.fetchRawOrders(accountHash, since());
    }
    return rawOrders.filter((order) =>
      OPEN_ORDER_STATUSES.has(String(order?.status)),
    );
  }

  private async fetchRawOrders(
    accountHash: string,
    fromEnteredTime: Date,
    maxResults?: number,
  ): Promise<any[]> {
    const response = await firstValueFrom(
      this.httpService.get(`/trader/v1/accounts/${accountHash}/orders`, {
        params: {
          ...(maxResults != null ? { maxResults } : {}),
          fromEnteredTime: fromEnteredTime.toISOString(),
          toEnteredTime: new Date().toISOString(),
        },
      }),
    );
    return response.data ?? [];
  }

  /** `GET /orders/working` (frontend contract section 10b) — resting orders
   * only, so the chart can redraw stop-price lines after a page refresh. */
  async getWorkingOrders(accountHash: string): Promise<WorkingOrder[]> {
    return this.workingOrdersFor(accountHash);
  }

  private async workingOrdersFor(accountHash: string): Promise<WorkingOrder[]> {
    const rawOrders = await this.getRestingRawOrders(accountHash);
    return mapWorkingOrders(rawOrders).filter((order) =>
      OPEN_ORDER_STATUSES.has(order.status),
    );
  }

  /** `DELETE /orders/:orderId` (section 10c) — cancels a resting order, e.g.
   * the prior stop when trailing (cancel + re-place via `fast-execute`). */
  async cancelOrder(
    accountHash: string,
    orderId: string,
  ): Promise<{ status: 'CANCELED'; statusCode: number }> {
    await this.assertAccountHashAllowed(accountHash);
    try {
      const response = await firstValueFrom(
        this.httpService.delete(
          `/trader/v1/accounts/${accountHash}/orders/${orderId}`,
        ),
      );
      return { status: 'CANCELED', statusCode: response.status };
    } catch (error) {
      this.logger.error(
        'Order cancel failed',
        error?.response?.data || error.message,
      );
      throw new BadRequestException(
        error?.response?.data?.message || 'Order cancel failed',
      );
    }
  }
}
