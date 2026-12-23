import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { OPTION_COMMISSION_PER_CONTRACT } from '@schwab/bot/bot-fees.const';
import { BotState } from '@schwab/bot/entities/bot-state.entity';
import { BotMode } from '@schwab/bot/enums/bot-mode.enum';
import { MarketDataService } from '@schwab/market-data/market-data.service';
import {
  OrderInstruction,
  OrderType,
} from '@schwab/orders/enums/order-instruction.enum';
import { OrdersService } from '@schwab/orders/orders.service';
import {
  mapOrderUpdate,
  OrderUpdate,
} from '@schwab/orders/working-order.mapper';
import { etDateKey } from '@schwab/pnl/et-date.util';
import { requireUserId } from '@schwab/shared/schwab-user-context';
import { schwabOptionRoot } from '@schwab/streaming/index-symbol.util';

import { UpDownOrderDto, UpDownPlanQueryDto } from './dto/up-down.dto';
import {
  buildUpDownPlan,
  contractsAffordable,
  readOsi,
  refuseUpDownLegs,
  UpDownPlan,
  UpDownSide,
  upDownHalf,
} from './up-down-plan.util';

/** Strikes asked of Schwab around the money: enough to reach cheap ones. */
const PLAN_STRIKE_COUNT = 60;

const FINAL_ORDER_STATUSES = new Set([
  'FILLED',
  'CANCELED',
  'REJECTED',
  'EXPIRED',
  'REPLACED',
]);

export type UpDownLegStatus = 'FILLED' | 'PARTIAL' | 'UNFILLED' | 'REJECTED';

export interface UpDownLegResult {
  side: UpDownSide;
  symbol: string;
  requestedQuantity: number;
  filledQuantity: number;
  averageFillPrice: number | null;
  /** Premium paid plus commission on the filled contracts. */
  cost: number;
  /** Highest limit this side was worked at. */
  lastLimit: number;
  /** Every Schwab order sent for this side, first to last. */
  orderIds: string[];
  status: UpDownLegStatus;
  message: string | null;
}

export interface UpDownResult {
  status: 'FILLED' | 'PARTIAL' | 'NONE';
  symbol: string;
  amount: number;
  half: number;
  legs: UpDownLegResult[];
  totalCost: number;
  /** Epoch ms Nest started work. */
  receivedAt: number;
  /** Epoch ms both first orders were accepted (or refused) by Schwab. */
  acceptedAt: number;
  /** Epoch ms the last side was filled or given up on. */
  finishedAt: number;
}

interface LegState {
  side: UpDownSide;
  symbol: string;
  plannedQuantity: number;
  budget: number;
  orderId: string | null;
  orderQuantity: number;
  limit: number;
  /** Contracts and dollars from orders that are already final. */
  filledQuantity: number;
  filledCost: number;
  filledPremium: number;
  orderIds: string[];
  reprices: number;
  lastActionAt: number;
  done: boolean;
  rejected: boolean;
  message: string | null;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
const round2 = (value: number) => Math.round(value * 100) / 100;

/**
 * UP & DOWN: buys a call and a put that expire today with one tap.
 *
 * Both sides go out together as limits at the ask the desk saw. A side that
 * does not fill is followed for a few seconds: when the ask has moved up, its
 * order is cancelled and sent again at the new ask for as many contracts as
 * its half still buys. A side that cannot be filled inside its half is
 * cancelled, and the result says so.
 */
@Injectable()
export class UpDownService implements OnModuleInit {
  private readonly logger = new Logger(UpDownService.name);
  /** `${accountHash}:${orderId}` -> latest state read from Schwab. */
  private readonly tracked = new Map<string, OrderUpdate | null>();

  /** Overridden in tests so a chase takes milliseconds. */
  timing = {
    chaseMs: 5_000,
    stepMs: 200,
    /** Least time between two price checks on one side. */
    repriceAfterMs: 700,
    maxReprices: 4,
    /** Waits for Schwab to confirm a cancel before reading the fill count. */
    cancelSettleMs: 150,
    cancelSettleTries: 4,
  };

  constructor(
    private readonly ordersService: OrdersService,
    private readonly marketDataService: MarketDataService,
    @InjectRepository(BotState)
    private readonly botStates: Repository<BotState>,
  ) {}

  onModuleInit(): void {
    this.ordersService.onOrderObserved(({ accountHash, update }) => {
      const key = `${accountHash}:${update.orderId}`;
      if (this.tracked.has(key)) this.tracked.set(key, update);
    });
  }

  /** The strikes and contract counts an amount buys right now. */
  async plan(query: UpDownPlanQueryDto): Promise<UpDownPlan> {
    const symbol = query.symbol.toUpperCase();
    const quotes = await this.marketDataService.getOptionChain({
      symbol,
      strikeCount: PLAN_STRIKE_COUNT,
    });
    return buildUpDownPlan({
      symbol,
      expiration: etDateKey(),
      amount: query.amount,
      underlyingPrice: this.marketDataService.getLastUnderlyingPrice(
        symbol,
        30_000,
      ),
      quotes,
      commissionPerContract: OPTION_COMMISSION_PER_CONTRACT,
    });
  }

  async execute(dto: UpDownOrderDto): Promise<UpDownResult> {
    const receivedAt = Date.now();
    const refusal = refuseUpDownLegs({
      symbol: dto.symbol,
      optionRoot: schwabOptionRoot(dto.symbol),
      amount: dto.amount,
      legs: dto.legs,
      todayEt: etDateKey(),
      commissionPerContract: OPTION_COMMISSION_PER_CONTRACT,
    });
    if (refusal) throw new BadRequestException(refusal);

    await Promise.all([
      this.ordersService.assertAccountHashAllowed(dto.accountHash),
      this.assertBotIsOff(),
    ]);

    const half = upDownHalf(dto.amount);
    const legs: LegState[] = dto.legs.map((leg) => ({
      side: readOsi(leg.symbol).side,
      symbol: leg.symbol,
      plannedQuantity: leg.quantity,
      budget: half,
      orderId: null,
      orderQuantity: leg.quantity,
      limit: leg.price,
      filledQuantity: 0,
      filledCost: 0,
      filledPremium: 0,
      orderIds: [],
      reprices: 0,
      lastActionAt: 0,
      done: false,
      rejected: false,
      message: null,
    }));

    try {
      // Both sides leave together; neither waits on the other.
      await Promise.all(
        legs.map((leg) => this.place(dto.accountHash, leg, leg.limit)),
      );
      const acceptedAt = Date.now();

      if (legs.every((leg) => leg.rejected)) {
        throw new BadRequestException(
          legs[0].message || 'Schwab refused both orders',
        );
      }

      await this.chase(dto, legs, receivedAt);
      return this.summarize(dto, half, legs, receivedAt, acceptedAt);
    } finally {
      for (const leg of legs) {
        for (const orderId of leg.orderIds) {
          this.tracked.delete(`${dto.accountHash}:${orderId}`);
        }
      }
    }
  }

  /** The bot and a manual order never trade the same account at once. */
  private async assertBotIsOff(): Promise<void> {
    const row = await this.botStates.findOne({
      where: { userId: requireUserId() },
    });
    if (row?.mode === BotMode.BOT) {
      throw new ConflictException(
        'The bot has the desk. Switch to Manual before UP & DOWN.',
      );
    }
  }

  private async place(
    accountHash: string,
    leg: LegState,
    price: number,
    quantity = leg.orderQuantity,
  ): Promise<void> {
    try {
      const result = await this.ordersService.sendDirectOrder({
        accountHash,
        symbol: leg.symbol,
        instruction: OrderInstruction.BUY_TO_OPEN,
        quantity,
        orderType: OrderType.LIMIT,
        price,
      });
      leg.orderId = result.orderId;
      leg.orderQuantity = quantity;
      leg.limit = price;
      leg.lastActionAt = Date.now();
      if (result.orderId) {
        leg.orderIds.push(result.orderId);
        this.tracked.set(`${accountHash}:${result.orderId}`, null);
      }
    } catch (error) {
      leg.orderId = null;
      leg.done = true;
      leg.rejected = leg.filledQuantity === 0;
      leg.message =
        error?.response?.message ||
        error?.message ||
        'Schwab refused the order';
    }
  }

  private async chase(
    dto: UpDownOrderDto,
    legs: LegState[],
    startedAt: number,
  ): Promise<void> {
    const { accountHash } = dto;
    const deadline = startedAt + this.timing.chaseMs;

    while (legs.some((leg) => !leg.done) && Date.now() < deadline) {
      await sleep(this.timing.stepMs);

      for (const leg of legs) {
        if (leg.done || !leg.orderId) continue;
        const seen = this.tracked.get(`${accountHash}:${leg.orderId}`);
        if (seen && FINAL_ORDER_STATUSES.has(seen.status)) {
          this.settle(leg, seen);
          leg.done = true;
          if (seen.status !== 'FILLED' && leg.filledQuantity === 0) {
            leg.rejected = seen.status === 'REJECTED';
            leg.message = seen.statusDescription || `Order ${seen.status}`;
          }
        }
      }

      const due = legs.filter(
        (leg) =>
          !leg.done &&
          leg.orderId &&
          leg.reprices < this.timing.maxReprices &&
          Date.now() - leg.lastActionAt >= this.timing.repriceAfterMs,
      );
      if (!due.length || Date.now() >= deadline) continue;

      const asks = await this.currentAsks(
        dto.symbol,
        due.map((leg) => leg.symbol),
      );
      for (const leg of due) {
        leg.lastActionAt = Date.now();
        const ask = asks.get(leg.symbol.trim());
        // At or under the limit the order is already first in line to fill.
        if (!(ask > leg.limit)) continue;
        await this.reprice(accountHash, leg, ask);
      }
    }

    // Out of time: whatever is still resting comes off.
    await Promise.all(
      legs
        .filter((leg) => !leg.done && leg.orderId)
        .map(async (leg) => {
          const final = await this.cancelAndRead(accountHash, leg.orderId);
          if (final) this.settle(leg, final);
          leg.done = true;
          if (leg.filledQuantity < leg.plannedQuantity) {
            leg.message = `Not filled inside $${leg.budget.toFixed(
              2,
            )} within ${Math.round(this.timing.chaseMs / 1000)}s`;
          }
        }),
    );
  }

  /** Moves a side's limit up to the ask, for as many contracts as still fit. */
  private async reprice(
    accountHash: string,
    leg: LegState,
    ask: number,
  ): Promise<void> {
    const seen = this.tracked.get(`${accountHash}:${leg.orderId}`);
    const filledNow = leg.filledQuantity + (seen?.filledQuantity ?? 0);
    const spentNow =
      leg.filledCost +
      (seen?.filledQuantity ?? 0) *
        ((seen?.averageFillPrice ?? leg.limit) * 100 +
          OPTION_COMMISSION_PER_CONTRACT);
    const affordable = Math.min(
      leg.plannedQuantity - filledNow,
      contractsAffordable(
        leg.budget - spentNow,
        ask,
        OPTION_COMMISSION_PER_CONTRACT,
      ),
    );
    // Past the half even for one contract: leave the order where it is in
    // case the price comes back before time runs out.
    if (affordable < 1) return;

    const final = await this.cancelAndRead(accountHash, leg.orderId);
    if (final) this.settle(leg, final);
    if (final?.status === 'FILLED') {
      leg.done = true;
      return;
    }

    const quantity = Math.min(
      leg.plannedQuantity - leg.filledQuantity,
      contractsAffordable(
        leg.budget - leg.filledCost,
        ask,
        OPTION_COMMISSION_PER_CONTRACT,
      ),
    );
    if (quantity < 1) {
      leg.done = true;
      leg.orderId = null;
      return;
    }
    leg.reprices += 1;
    await this.place(accountHash, leg, ask, quantity);
  }

  /** Cancels an order and returns what Schwab finally says about it. */
  private async cancelAndRead(
    accountHash: string,
    orderId: string,
  ): Promise<OrderUpdate | null> {
    try {
      await this.ordersService.cancelOrder(accountHash, orderId);
    } catch {
      // Already filled or already gone; the read below says which.
    }
    let latest: OrderUpdate | null = null;
    for (
      let attempt = 0;
      attempt < this.timing.cancelSettleTries;
      attempt += 1
    ) {
      try {
        latest = mapOrderUpdate(
          await this.ordersService.getRawOrder(accountHash, orderId),
        );
        if (FINAL_ORDER_STATUSES.has(latest.status)) return latest;
      } catch (error) {
        this.logger.warn(
          `Could not read order ${orderId} after cancel: ${error?.message}`,
        );
      }
      await sleep(this.timing.cancelSettleMs);
    }
    return latest;
  }

  /** Adds a finished order's fills to its side. */
  private settle(leg: LegState, order: OrderUpdate): void {
    const quantity = order.filledQuantity ?? 0;
    if (quantity > 0) {
      const price = order.averageFillPrice ?? leg.limit;
      leg.filledQuantity += quantity;
      leg.filledPremium += quantity * price;
      leg.filledCost +=
        quantity * (price * 100 + OPTION_COMMISSION_PER_CONTRACT);
    }
    leg.orderId = null;
  }

  private async currentAsks(
    symbol: string,
    optionSymbols: string[],
  ): Promise<Map<string, number>> {
    const asks = new Map<string, number>();
    try {
      const quotes = await this.marketDataService.getOptionChain({
        symbol: symbol.toUpperCase(),
        symbols: optionSymbols.join(','),
      });
      for (const quote of quotes) {
        if (quote.ask != null && quote.ask > 0) {
          asks.set(quote.symbol.trim(), quote.ask);
        }
      }
    } catch (error) {
      this.logger.warn(`UP & DOWN quote check failed: ${error?.message}`);
    }
    return asks;
  }

  private summarize(
    dto: UpDownOrderDto,
    half: number,
    legs: LegState[],
    receivedAt: number,
    acceptedAt: number,
  ): UpDownResult {
    const results: UpDownLegResult[] = legs.map((leg) => {
      const status: UpDownLegStatus =
        leg.filledQuantity >= leg.plannedQuantity
          ? 'FILLED'
          : leg.filledQuantity > 0
            ? 'PARTIAL'
            : leg.rejected
              ? 'REJECTED'
              : 'UNFILLED';
      return {
        side: leg.side,
        symbol: leg.symbol,
        requestedQuantity: leg.plannedQuantity,
        filledQuantity: leg.filledQuantity,
        averageFillPrice:
          leg.filledQuantity > 0
            ? round2(leg.filledPremium / leg.filledQuantity)
            : null,
        cost: round2(leg.filledCost),
        lastLimit: leg.limit,
        orderIds: leg.orderIds,
        status,
        message: status === 'FILLED' ? null : leg.message,
      };
    });
    const filledSides = results.filter((leg) => leg.filledQuantity > 0).length;
    return {
      status: results.every((leg) => leg.status === 'FILLED')
        ? 'FILLED'
        : filledSides > 0
          ? 'PARTIAL'
          : 'NONE',
      symbol: dto.symbol.toUpperCase(),
      amount: dto.amount,
      half,
      legs: results,
      totalCost: round2(results.reduce((sum, leg) => sum + leg.cost, 0)),
      receivedAt,
      acceptedAt,
      finishedAt: Date.now(),
    };
  }
}
