import { ForbiddenException } from '@nestjs/common';
import { of, throwError } from 'rxjs';

import { runAsUser } from '@schwab/shared/schwab-user-context';

import { OrderInstruction, OrderType } from './enums/order-instruction.enum';
import { OrderPlacedEvent, OrdersService } from './orders.service';

const HASH = 'HASH-A';
const SYMBOL = 'SPY   261222P00719000';

function build() {
  const http = {
    get: jest.fn(),
    post: jest.fn(),
    delete: jest.fn(),
  };
  http.get.mockImplementation((url: string) => {
    if (url.endsWith('/accountNumbers')) {
      return of({ data: [{ accountNumber: '1', hashValue: HASH }] });
    }
    return of({ data: [] });
  });
  http.post.mockImplementation(() =>
    of({
      status: 201,
      headers: { location: `https://x/accounts/${HASH}/orders/555` },
    }),
  );
  http.delete.mockImplementation(() => of({ status: 200 }));
  const service = new OrdersService(http as any, {} as any);
  return { http, service };
}

const accountCalls = (http: { get: jest.Mock }) =>
  http.get.mock.calls.filter(([url]) => String(url).endsWith('/accountNumbers'))
    .length;

describe('OrdersService', () => {
  const buy = {
    accountHash: HASH,
    symbol: SYMBOL,
    instruction: OrderInstruction.BUY_TO_OPEN,
    quantity: 1,
    orderType: OrderType.MARKET,
  };

  it('asks Schwab for the linked accounts once, then sends orders in one round trip', async () => {
    const { http, service } = build();
    await runAsUser('user-1', async () => {
      await service.sendDirectOrder(buy);
      await service.sendDirectOrder(buy);
    });
    expect(accountCalls(http)).toBe(1);
    expect(http.post).toHaveBeenCalledTimes(2);
  });

  it('keeps the cached account list per user', async () => {
    const { http, service } = build();
    await runAsUser('user-1', () => service.sendDirectOrder(buy));
    await runAsUser('user-2', () => service.sendDirectOrder(buy));
    expect(accountCalls(http)).toBe(2);
  });

  it('re-checks Schwab before refusing a hash that is not in the cached list', async () => {
    const { http, service } = build();
    await runAsUser('user-1', async () => {
      await service.sendDirectOrder(buy);
      await expect(
        service.sendDirectOrder({ ...buy, accountHash: 'SOMEONE-ELSE' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
    expect(accountCalls(http)).toBe(2);
    expect(http.post).toHaveBeenCalledTimes(1);
  });

  it('reports the accepted order to the fill watcher with the calling user', async () => {
    const { service } = build();
    const seen: OrderPlacedEvent[] = [];
    service.onOrderPlaced((event) => seen.push(event));
    const result = await runAsUser('user-1', () =>
      service.sendDirectOrder(buy),
    );
    expect(result.orderId).toBe('555');
    expect(result.acceptedAt).toBeGreaterThanOrEqual(result.receivedAt);
    expect(seen).toEqual([
      {
        userId: 'user-1',
        accountHash: HASH,
        orderId: '555',
        symbol: SYMBOL,
        orderType: OrderType.MARKET,
      },
    ]);
  });

  it('cancels the known stop before it sells', async () => {
    const { http, service } = build();
    const order: string[] = [];
    http.delete.mockImplementation(() => {
      order.push('cancel');
      return of({ status: 200 });
    });
    http.post.mockImplementation(() => {
      order.push('sell');
      return of({ status: 201, headers: { location: '/orders/777' } });
    });

    const result = await runAsUser('user-1', () =>
      service.closePosition({
        accountHash: HASH,
        symbol: SYMBOL,
        quantity: 2,
        stopOrderId: '42',
      }),
    );

    expect(order).toEqual(['cancel', 'sell']);
    expect(result.canceledOrderIds).toEqual(['42']);
    expect(http.post.mock.calls[0][1]).toMatchObject({
      orderType: 'MARKET',
      orderLegCollection: [{ instruction: 'SELL_TO_CLOSE', quantity: 2 }],
    });
  });

  it('still sells when the stop is already gone', async () => {
    const { http, service } = build();
    http.delete.mockImplementation(() =>
      throwError(() => ({ response: { data: { message: 'not cancelable' } } })),
    );
    const result = await runAsUser('user-1', () =>
      service.closePosition({
        accountHash: HASH,
        symbol: SYMBOL,
        quantity: 1,
        stopOrderId: '42',
      }),
    );
    expect(result.orderId).toBe('555');
    expect(result.canceledOrderIds).toEqual([]);
    expect(http.post).toHaveBeenCalledTimes(1);
  });

  it('finds and cancels a stop the desk did not know about, then sells again', async () => {
    const { http, service } = build();
    let attempts = 0;
    http.post.mockImplementation(() => {
      attempts += 1;
      if (attempts === 1) {
        return throwError(() => ({
          response: {
            status: 400,
            data: { message: 'quantity exceeds position' },
          },
        }));
      }
      return of({ status: 201, headers: { location: '/orders/900' } });
    });
    http.get.mockImplementation((url: string) => {
      if (url.endsWith('/accountNumbers')) {
        return of({ data: [{ accountNumber: '1', hashValue: HASH }] });
      }
      return of({
        data: [
          {
            orderId: 61,
            status: 'WORKING',
            orderType: 'STOP',
            quantity: 1,
            orderLegCollection: [
              { instruction: 'SELL_TO_CLOSE', instrument: { symbol: SYMBOL } },
            ],
          },
          {
            orderId: 62,
            status: 'WORKING',
            orderType: 'STOP',
            quantity: 1,
            orderLegCollection: [
              {
                instruction: 'SELL_TO_CLOSE',
                instrument: { symbol: 'SPY   261222C00752000' },
              },
            ],
          },
        ],
      });
    });

    const result = await runAsUser('user-1', () =>
      service.closePosition({ accountHash: HASH, symbol: SYMBOL, quantity: 1 }),
    );

    expect(http.delete).toHaveBeenCalledTimes(1);
    expect(String(http.delete.mock.calls[0][0])).toContain('/orders/61');
    expect(result.canceledOrderIds).toEqual(['61']);
    expect(result.orderId).toBe('900');
  });
});
