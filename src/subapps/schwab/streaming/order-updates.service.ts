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
import {
  OPEN_ORDER_STATUSES,
  OrderPlacedEvent,
  OrdersService,
} from '@schwab/orders/orders.service';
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

/**
 * Orders entered on an earlier day (a good-till-cancelled stop) are outside
 * the regular poll's window. They are found once a day and then read one by
 * one on every fifth poll, so a fill on one still reaches the desk.
 */
const CARRIED_CHECK_EVERY_POLLS = 5;
const CARRIED_RETRY_MS = 60_000;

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
  /** userId -> ids of open orders entered before today's poll window. */
  private readonly carried = new Map<string, Set<string>>();
  /** userId -> local day the carried orders were last looked up. */
  private readonly carriedFoundOn = new Map<string, string>();
  private readonly carriedRetryAt = new Map<string, number>();
  private pollCount = 0;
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
    this.ordersService.noteObserved({ accountHash, update });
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
    this.pollCount += 1;
    try {
      for (const userId of this.streamerPool.activeUserIds()) {
        await runAsUser(userId, () => this.pollAndEmit(userId));
      }
    } finally {
      this.polling = false;
    }
  }

  /** Keeps orders from earlier days in step with Schwab. */
  private async followCarriedOrders(
    userId: string,
    accountHash: string,
    todayIds: Set<string>,
  ): Promise<void> {
    if ((this.carriedRetryAt.get(userId) ?? 0) > Date.now()) return;
    const today = new Date().toDateString();
    let carried = this.carried.get(userId);

    if (this.carriedFoundOn.get(userId) !== today || !carried) {
      const resting = await this.ordersService.getRestingRawOrders(accountHash);
      carried = new Set<string>();
      for (const rawOrder of resting) {
        const update = mapOrderUpdate(rawOrder);
        if (!update.orderId || todayIds.has(update.orderId)) continue;
        carried.add(update.orderId);
        this.publish(userId, accountHash, rawOrder, update);
      }
      this.carried.set(userId, carried);
      this.carriedFoundOn.set(userId, today);
      return;
    }

    if (!carried.size || this.pollCount % CARRIED_CHECK_EVERY_POLLS !== 0) {
      return;
    }
    for (const orderId of [...carried]) {
      if (todayIds.has(orderId)) {
        carried.delete(orderId);
        continue;
      }
      const rawOrder = await this.ordersService.getRawOrder(
        accountHash,
        orderId,
      );
      const update = mapOrderUpdate(rawOrder);
      if (!update.orderId) continue;
      this.publish(userId, accountHash, rawOrder, update);
      if (!OPEN_ORDER_STATUSES.has(update.status)) carried.delete(orderId);
    }
  }

  private async pollAndEmit(userId: string): Promise<void> {
    try {
      const accountHash = await this.accountResolver.resolve();
      const rawOrders = await this.ordersService.getRawOrders(accountHash);

      const todayIds = new Set<string>();
      for (const rawOrder of rawOrders) {
        const update = mapOrderUpdate(rawOrder);
        if (!update.orderId) continue;
        todayIds.add(update.orderId);
        this.publish(userId, accountHash, rawOrder, update);
      }
      try {
        await this.followCarriedOrders(userId, accountHash, todayIds);
      } catch (err) {
        // Today's orders are already out; try the older ones again in a minute
        // so a refusal here does not cost a Schwab call on every poll.
        this.carriedRetryAt.set(userId, Date.now() + CARRIED_RETRY_MS);
        this.logger.warn(
          `Resting-order check failed for user ${userId}: ${
            err?.response?.data?.message || err.message
          }`,
        );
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
