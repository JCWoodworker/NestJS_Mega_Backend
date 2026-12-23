import { BadRequestException, ConflictException } from '@nestjs/common';

import { BotMode } from '@schwab/bot/enums/bot-mode.enum';
import { OrderObservedEvent } from '@schwab/orders/orders.service';
import { etDateKey } from '@schwab/pnl/et-date.util';
import { runAsUser } from '@schwab/shared/schwab-user-context';

import { UpDownService } from './up-down.service';

const HASH = 'HASH-A';
const yymmdd = etDateKey().slice(2).replace(/-/g, '');
const CALL = `SPY   ${yymmdd}C00722000`;
const PUT = `SPY   ${yymmdd}P00719000`;

interface BookOrder {
  orderId: string;
  symbol: string;
  quantity: number;
  price: number;
  status: string;
  filledQuantity: number;
}

/**
 * A stand-in for Schwab: an order fills on the next look when its limit is at
 * or above the ask set for its contract, and rests otherwise.
 */
function build(options: { botMode?: BotMode } = {}) {
  const orders = new Map<string, BookOrder>();
  const asks = new Map<string, number>();
  let nextId = 100;
  let observe: (event: OrderObservedEvent) => void = () => undefined;

  const raw = (order: BookOrder) => ({
    orderId: order.orderId,
    status: order.status,
    orderType: 'LIMIT',
    price: order.price,
    filledQuantity: order.filledQuantity,
    orderLegCollection: [{ instrument: { symbol: order.symbol } }],
    orderActivityCollection: order.filledQuantity
      ? [
          {
            executionLegs: [
              { quantity: order.filledQuantity, price: order.price },
            ],
          },
        ]
      : [],
  });

  const match = (order: BookOrder) => {
    if (order.status !== 'WORKING') return;
    const ask = asks.get(order.symbol);
    if (ask != null && order.price >= ask) {
      order.status = 'FILLED';
      order.filledQuantity = order.quantity;
    }
  };

  const ordersService = {
    assertAccountHashAllowed: jest.fn().mockResolvedValue(undefined),
    onOrderObserved: jest.fn((listener) => {
      observe = listener;
    }),
    sendDirectOrder: jest.fn(async (dto: any) => {
      const orderId = String((nextId += 1));
      orders.set(orderId, {
        orderId,
        symbol: dto.symbol,
        quantity: dto.quantity,
        price: dto.price,
        status: 'WORKING',
        filledQuantity: 0,
      });
      return { orderId };
    }),
    cancelOrder: jest.fn(async (_hash: string, orderId: string) => {
      const order = orders.get(orderId);
      if (order.status !== 'WORKING') throw new Error('not cancelable');
      order.status = 'CANCELED';
      return { status: 'CANCELED', statusCode: 200 };
    }),
    getRawOrder: jest.fn(async (_hash: string, orderId: string) =>
      raw(orders.get(orderId)),
    ),
  };
  const marketDataService = {
    getOptionChain: jest.fn(async (query: any) =>
      String(query.symbols)
        .split(',')
        .map((symbol) => ({
          symbol,
          bid: 0.01,
          ask: asks.get(symbol) ?? null,
        })),
    ),
    getLastUnderlyingPrice: jest.fn(),
  };
  const botStates = {
    findOne: jest
      .fn()
      .mockResolvedValue(options.botMode ? { mode: options.botMode } : null),
  };

  const service = new UpDownService(
    ordersService as any,
    marketDataService as any,
    botStates as any,
  );
  service.timing = {
    chaseMs: 160,
    stepMs: 5,
    repriceAfterMs: 15,
    maxReprices: 4,
    cancelSettleMs: 1,
    cancelSettleTries: 3,
  };
  service.onModuleInit();

  // The order watcher: looks at every open order a few times a second.
  const watcher = setInterval(() => {
    for (const order of orders.values()) {
      match(order);
      observe({
        accountHash: HASH,
        update: {
          orderId: order.orderId,
          symbol: order.symbol,
          status: order.status,
          orderType: 'LIMIT',
          stopPrice: null,
          price: order.price,
          filledQuantity: order.filledQuantity,
          averageFillPrice: order.filledQuantity ? order.price : null,
          statusDescription: null,
        },
      });
    }
  }, 4);

  return {
    service,
    ordersService,
    asks,
    orders,
    stop: () => clearInterval(watcher),
  };
}

const order = (callPrice = 0.45, callQuantity = 1) => ({
  accountHash: HASH,
  symbol: 'SPY',
  amount: 100,
  legs: [
    { symbol: CALL, quantity: callQuantity, price: callPrice },
    { symbol: PUT, quantity: 1, price: 0.48 },
  ],
});

describe('UpDownService', () => {
  let desk: ReturnType<typeof build>;
  afterEach(() => desk?.stop());

  it('sends both sides together and reports both fills', async () => {
    desk = build();
    desk.asks.set(CALL, 0.45);
    desk.asks.set(PUT, 0.48);

    const result = await runAsUser('user-1', () =>
      desk.service.execute(order()),
    );

    expect(result.status).toBe('FILLED');
    expect(desk.ordersService.sendDirectOrder).toHaveBeenCalledTimes(2);
    expect(result.legs.map((leg) => [leg.side, leg.filledQuantity])).toEqual([
      ['CALL', 1],
      ['PUT', 1],
    ]);
    // 45 + 0.65 and 48 + 0.65.
    expect(result.totalCost).toBe(94.3);
    expect(result.finishedAt - result.receivedAt).toBeLessThan(120);
  });

  it('follows a side up to the new ask while it stays inside its half', async () => {
    desk = build();
    desk.asks.set(CALL, 0.47);
    desk.asks.set(PUT, 0.48);

    const result = await runAsUser('user-1', () =>
      desk.service.execute(order()),
    );

    const call = result.legs[0];
    expect(result.status).toBe('FILLED');
    expect(call.orderIds).toHaveLength(2);
    expect(call.lastLimit).toBe(0.47);
    expect(call.averageFillPrice).toBe(0.47);
    expect(call.cost).toBe(47.65);
    expect(desk.orders.get(call.orderIds[0]).status).toBe('CANCELED');
  });

  it('drops a contract when the new ask no longer buys the planned count', async () => {
    desk = build();
    // Two at 0.24 is $49.30. At 0.30 one contract is $30.65 and two are over.
    desk.asks.set(CALL, 0.3);
    desk.asks.set(PUT, 0.48);

    const result = await runAsUser('user-1', () =>
      desk.service.execute(order(0.24, 2)),
    );

    const call = result.legs[0];
    expect(call.requestedQuantity).toBe(2);
    expect(call.filledQuantity).toBe(1);
    expect(call.status).toBe('PARTIAL');
    expect(call.cost).toBe(30.65);
    expect(result.status).toBe('PARTIAL');
  });

  it('cancels a side that cannot be bought inside its half and says so', async () => {
    desk = build();
    desk.asks.set(CALL, 0.6);
    desk.asks.set(PUT, 0.48);

    const result = await runAsUser('user-1', () =>
      desk.service.execute(order()),
    );

    const [call, put] = result.legs;
    expect(put.status).toBe('FILLED');
    expect(call.status).toBe('UNFILLED');
    expect(call.filledQuantity).toBe(0);
    expect(call.orderIds).toHaveLength(1);
    expect(call.message).toMatch(/Not filled inside \$50\.00/);
    expect(desk.orders.get(call.orderIds[0]).status).toBe('CANCELED');
    expect(result.status).toBe('PARTIAL');
    expect(result.totalCost).toBe(48.65);
  });

  it('sends nothing while the bot has the desk', async () => {
    desk = build({ botMode: BotMode.BOT });
    await expect(
      runAsUser('user-1', () => desk.service.execute(order())),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(desk.ordersService.sendDirectOrder).not.toHaveBeenCalled();
  });

  it('sends nothing when a side is over its half', async () => {
    desk = build();
    await expect(
      runAsUser('user-1', () => desk.service.execute(order(0.5))),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(desk.ordersService.sendDirectOrder).not.toHaveBeenCalled();
  });
});
