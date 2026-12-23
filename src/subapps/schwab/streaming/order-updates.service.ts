import {
  forwardRef,
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigType } from '@nestjs/config';

import schwabConfig from '@schwab/config/schwab.config';
import { OrderType } from '@schwab/orders/enums/order-instruction.enum';
import { OrderPlacedEvent, OrdersService } from '@schwab/orders/orders.service';
import {
  mapOrderUpdate,
  OrderUpdate,
  orderUpdateFingerprint,
} from '@schwab/orders/working-order.mapper';
import { OrderHistoryService } from '@schwab/pnl/order-history.service';
import { SchwabAccountResolver } from '@schwab/shared/schwab-account-resolver.service';
import { runAsUser } from '@schwab/shared/schwab-user-context';

import { AccountSnapshotService } from './account-snapshot.service';
import { OptionsGateway } from './options.gateway';
import { SchwabStreamerPool } from './schwab-streamer-pool.service';

/** Schwab statuses after which an order cannot change again. */
const FINAL_ORDER_STATUSES = new Set([
  'FILLED',
  'CANCELED',
  'REJECTED',
  'EXPIRED',
  'REPLACED',
]);

/**
 * How a just-placed order is followed. A marketable order is normally final
 * inside a second, so it is read every 300 ms for the first three seconds and
 * once a second after that. Ten seconds in, the regular poll takes over; an
 * order still open by then is resting, and Schwab's request budget is better
 * spent elsewhere.
 */
const FAST_WATCH_STEP_MS = 300;
const FAST_WATCH_FAST_FOR_MS = 3_000;
const FAST_WATCH_SLOW_STEP_MS = 1_000;
const FAST_WATCH_MAX_MS = 10_000;
/** Schwab can post the position a moment after it reports the fill. */
const POSITION_RECHECK_MS = 800;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Optional but high-value addition from the frontend's contract ask (section
 * 10d): polls Schwab's orders endpoint (already fetched for
 * `GET /orders/working`) and diffs against the previous poll so the chart
 * can flip entry→closed and clear stop lines on a fill/cancel without
 * itself polling `GET /orders/working`. Mirrors `AccountSnapshotService`'s
 * poll-and-cache-accountHash shape rather than sharing it directly, since
 * the two poll on independent cadences and either one failing shouldn't
 * affect the other.
 */
@Injectable()
export class OrderUpdatesService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OrderUpdatesService.name);
  private pollTimer: NodeJS.Timeout | null = null;
  private polling = false;
  /** `${accountHash}:${orderId}` -> fingerprint of the fields the frontend
   * cares about, from the previous successful poll. Keyed by account as well
   * as order because Schwab order ids are only unique within an account, so
   * a bare orderId key could suppress one user's update as a duplicate of
   * another user's. */
  private lastSeen = new Map<string, string>();
  /** `${accountHash}:${orderId}` for orders the fast watcher is following. */
  private readonly watching = new Set<string>();
  private destroyed = false;

  constructor(
    private readonly ordersService: OrdersService,
    @Inject(forwardRef(() => OptionsGateway))
    private readonly optionsGateway: OptionsGateway,
    @Inject(forwardRef(() => SchwabStreamerPool))
    private readonly streamerPool: SchwabStreamerPool,
    private readonly accountResolver: SchwabAccountResolver,
    private readonly orderHistoryService: OrderHistoryService,
    private readonly accountSnapshotService: AccountSnapshotService,
    @Inject(schwabConfig.KEY)
    private readonly config: ConfigType<typeof schwabConfig>,
  ) {}

  onModuleInit(): void {
    this.ordersService.onOrderPlaced((event) => this.watchOrder(event));
    this.scheduleNextTick();
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    if (this.pollTimer) clearTimeout(this.pollTimer);
  }

  /**
   * Follows one just-placed order until it is final, so the desk learns of a
   * fill in a fraction of a second. The regular poll reads the whole day's
   * orders every few seconds, which is too slow for a trader waiting on a
   * market order.
   */
  private watchOrder(event: OrderPlacedEvent): void {
    // A stop is meant to rest. The regular poll reports it.
    if (
      event.orderType === OrderType.STOP ||
      event.orderType === OrderType.STOP_LIMIT
    ) {
      return;
    }
    const key = `${event.accountHash}:${event.orderId}`;
    if (this.watching.has(key)) return;
    this.watching.add(key);

    void runAsUser(event.userId, () => this.followUntilFinal(event)).finally(
      () => this.watching.delete(key),
    );
  }

  private async followUntilFinal(event: OrderPlacedEvent): Promise<void> {
    const startedAt = Date.now();
    try {
      while (!this.destroyed) {
        const elapsed = Date.now() - startedAt;
        if (elapsed >= FAST_WATCH_MAX_MS) return;
        await sleep(
          elapsed < FAST_WATCH_FAST_FOR_MS
            ? FAST_WATCH_STEP_MS
            : FAST_WATCH_SLOW_STEP_MS,
        );

        const rawOrder = await this.ordersService.getRawOrder(
          event.accountHash,
          event.orderId,
        );
        const update = mapOrderUpdate(rawOrder);
        if (!update.orderId) continue;
        this.publish(event.userId, event.accountHash, rawOrder, update);

        if (!FINAL_ORDER_STATUSES.has(update.status)) continue;
        if (update.filledQuantity > 0) {
          await this.accountSnapshotService.pushNow(event.userId);
          await sleep(POSITION_RECHECK_MS);
          await this.accountSnapshotService.pushNow(event.userId);
        }
        return;
      }
    } catch (err) {
      const message = err?.response?.data?.message || err.message;
      this.logger.warn(
        `Fill watch stopped for order ${event.orderId}: ${message}`,
      );
    }
  }

  /** Emits an order update once per change, from either the poll or the
   * fast watcher, and keeps the order history row current. */
  private publish(
    userId: string,
    accountHash: string,
    rawOrder: any,
    update: OrderUpdate,
  ): void {
    const seenKey = `${accountHash}:${update.orderId}`;
    const fingerprint = orderUpdateFingerprint(update);
    if (this.lastSeen.get(seenKey) === fingerprint) return;

    this.lastSeen.set(seenKey, fingerprint);
    this.optionsGateway.emitOrderUpdate(userId, {
      ...update,
      accountHash,
      asOf: Date.now(),
    });
    void this.orderHistoryService.upsertFromRawOrder(
      accountHash,
      rawOrder,
      update,
    );
  }

  /** Same rate-budget reasoning as `AccountSnapshotService` — see the
   * `accountPollMinSpacingMs` config comment. */
  private scheduleNextTick(): void {
    const watchers = Math.max(1, this.streamerPool.activeUserIds().length);
    const spacing = Math.max(
      this.config.orderUpdatePollMs,
      watchers * this.config.accountPollMinSpacingMs,
    );
    this.pollTimer = setTimeout(() => {
      void this.pollAllWatchers().finally(() => this.scheduleNextTick());
    }, spacing);
  }

  private async pollAllWatchers(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      for (const userId of this.streamerPool.activeUserIds()) {
        await runAsUser(userId, () => this.pollAndEmit(userId));
      }
    } finally {
      this.polling = false;
    }
  }

  private async pollAndEmit(userId: string): Promise<void> {
    try {
      const accountHash = await this.accountResolver.resolve();
      const rawOrders = await this.ordersService.getRawOrders(accountHash);

      for (const rawOrder of rawOrders) {
        const update = mapOrderUpdate(rawOrder);
        if (!update.orderId) continue;
        this.publish(userId, accountHash, rawOrder, update);
      }
    } catch (err) {
      const message = err?.response?.data?.message || err.message;
      if (message?.includes('not connected')) {
        this.logger.debug(
          `Skipping order-update poll for user ${userId}: Schwab account not connected yet`,
        );
      } else {
        this.accountResolver.invalidate(userId);
        this.logger.warn(
          `Order-update poll failed for user ${userId}: ${message}`,
        );
      }
    }
  }
}
