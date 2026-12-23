import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Logger,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';

import { OrderSource } from '@schwab/pnl/enums/order-source.enum';
import { OrderSourceTagService } from '@schwab/pnl/order-source-tag.service';
import {
  UpDownOrderDto,
  UpDownPlanQueryDto,
} from '@schwab/up-down/dto/up-down.dto';
import { UpDownService } from '@schwab/up-down/up-down.service';

import { ClosePositionDto } from './dto/close-position.dto';
import { FastOrderDto } from './dto/fast-order.dto';
import { FlattenPositionDto } from './dto/flatten-position.dto';
import { ReversePositionDto } from './dto/reverse-position.dto';
import { OrdersService } from './orders.service';

/**
 * Overrides this app's global default rate limit (10 req/60s, from the
 * `ThrottlerModule` APP_GUARD in `ScrapersModule`) to match the 120
 * orders/min per-account limit approved for this app in the Schwab
 * Developer Portal - the global default would otherwise throttle a
 * scalping workflow almost immediately. Schwab enforces its own 120/min
 * cap upstream regardless; this just keeps our own guard from being
 * stricter than that for no reason.
 */
@Throttle({ default: { limit: 120, ttl: 60000 } })
@Controller('orders')
export class OrdersController {
  private readonly logger = new Logger(OrdersController.name);

  constructor(
    private readonly ordersService: OrdersService,
    private readonly orderSourceTagService: OrderSourceTagService,
    private readonly upDownService: UpDownService,
  ) {}

  /** What an amount buys on each side right now, for the desk preview. */
  @Get('up-down/plan')
  async upDownPlan(@Query() query: UpDownPlanQueryDto) {
    return this.upDownService.plan(query);
  }

  /**
   * Buys a call and a put that expire today. Answers once both sides are
   * filled or given up on, which takes up to five seconds.
   */
  @Post('up-down')
  @HttpCode(HttpStatus.OK)
  async upDown(@Body() dto: UpDownOrderDto) {
    const result = await this.upDownService.execute(dto);
    for (const leg of result.legs) {
      for (const orderId of leg.orderIds) {
        this.tagLater(orderId, dto.accountHash);
      }
    }
    return result;
  }

  @Post('fast-execute')
  @HttpCode(HttpStatus.OK)
  async executeFastOrder(@Body() dto: FastOrderDto) {
    const result = await this.ordersService.sendDirectOrder(dto);
    this.tagLater(result.orderId, dto.accountHash);
    return result;
  }

  @Post('flatten')
  @HttpCode(HttpStatus.OK)
  async flattenPosition(@Body() dto: FlattenPositionDto) {
    const result = await this.ordersService.flattenPosition(dto);
    this.tagLater(result.orderId, dto.accountHash);
    return result;
  }

  /** Cancels the working stop on a contract and sells it, in one call. */
  @Post('close')
  @HttpCode(HttpStatus.OK)
  async closePosition(@Body() dto: ClosePositionDto) {
    const result = await this.ordersService.closePosition(dto);
    this.tagLater(result.orderId, dto.accountHash);
    return result;
  }

  @Post('reverse')
  @HttpCode(HttpStatus.OK)
  async reversePosition(@Body() dto: ReversePositionDto) {
    const result = await this.ordersService.reversePosition(dto);
    this.tagLater(result.closed?.orderId, dto.accountHash);
    this.tagLater(result.opened?.orderId, dto.accountHash);
    return result;
  }

  /**
   * Records who placed the order without holding the reply for it.
   *
   * The tag is bookkeeping for History. The trader is waiting on the order
   * result, so the database write runs after the response has gone out. An
   * untagged order already reads as MANUAL_LIVE, which is what this writes.
   */
  private tagLater(
    orderId: string | null | undefined,
    accountHash: string,
  ): void {
    if (!orderId) return;
    this.orderSourceTagService
      .tag(orderId, accountHash, OrderSource.MANUAL_LIVE)
      .catch((err) =>
        this.logger.warn(
          `Order ${orderId} was placed; its source tag was not saved: ${
            (err as Error).message
          }`,
        ),
      );
  }

  /** Lists Schwab account numbers linked to this app + their `hashValue`
   * (the opaque `accountHash` every order/position endpoint expects). */
  @Get('accounts')
  async listAccounts() {
    return this.ordersService.listAccounts();
  }

  @Get('positions')
  async getPositions(@Query('accountHash') accountHash: string) {
    return this.ordersService.getPositions(accountHash);
  }

  /** Resting orders (frontend contract section 10b) — lets the chart redraw
   * stop-price lines for the tracked OSI after a page refresh. */
  @Get('working')
  async getWorkingOrders(@Query('accountHash') accountHash: string) {
    return this.ordersService.getWorkingOrders(accountHash);
  }

  /** Cancels a resting order (section 10c). Trailing a stop is cancel +
   * re-place via `fast-execute` with the new `stopPrice` — no separate
   * replace endpoint, per the doc's "cancel+re-place is enough for v1". */
  @Delete(':orderId')
  @HttpCode(HttpStatus.OK)
  async cancelOrder(
    @Param('orderId') orderId: string,
    @Query('accountHash') accountHash: string,
  ) {
    return this.ordersService.cancelOrder(accountHash, orderId);
  }
}
