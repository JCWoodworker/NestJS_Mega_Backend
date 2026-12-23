import {
  buildUpDownPlan,
  contractsAffordable,
  planSide,
  refuseUpDownLegs,
  upDownHalf,
} from './up-down-plan.util';

const TODAY = '2026-12-22';
const FEE = 0.65;

const osi = (right: 'C' | 'P', strike: number, date = '261222') =>
  `SPY   ${date}${right}${String(Math.round(strike * 1000)).padStart(8, '0')}`;

const call = (
  strike: number,
  ask: number | null,
  bid: number | null = ask,
) => ({
  symbol: osi('C', strike),
  bid: bid == null ? null : Math.max(0, +(bid - 0.01).toFixed(2)),
  ask,
});
const put = (strike: number, ask: number | null, bid: number | null = ask) => ({
  symbol: osi('P', strike),
  bid: bid == null ? null : Math.max(0, +(bid - 0.01).toFixed(2)),
  ask,
});

describe('contractsAffordable', () => {
  it('counts the commission on every contract', () => {
    // 0.49 ask is $49 + $0.65 = $49.65, inside $50.
    expect(contractsAffordable(50, 0.49, FEE)).toBe(1);
    // 0.50 ask is $50.65, over $50.
    expect(contractsAffordable(50, 0.5, FEE)).toBe(0);
    // 0.24 ask is $24.65 each: two fit, three do not.
    expect(contractsAffordable(50, 0.24, FEE)).toBe(2);
    expect(contractsAffordable(50, 0.25, FEE)).toBe(1);
  });

  it('buys nothing on a missing or zero ask', () => {
    expect(contractsAffordable(50, 0, FEE)).toBe(0);
    expect(contractsAffordable(0, 0.1, FEE)).toBe(0);
  });
});

describe('upDownHalf', () => {
  it('splits in half and never rounds a cent up', () => {
    expect(upDownHalf(100)).toBe(50);
    expect(upDownHalf(75.01)).toBe(37.5);
  });
});

describe('planSide', () => {
  const spot = 720.4;
  const calls = [
    call(721, 1.2),
    call(722, 0.8),
    call(723, 0.55),
    call(724, 0.45), // first the half buys: 1 contract
    call(725, 0.3), //  still 1 contract (two would be $61.30)
    call(726, 0.24), // 2 contracts
    call(727, 0.17), // still 2 ($17.65 x 3 = $52.95)
    call(728, 0.12), // 3 contracts
    call(729, 0.05), // 8 contracts
    call(730, 0.03), // 13 contracts, past the last chip
  ].map((row) => ({ ...row, strike: Number(row.symbol.slice(13)) / 1000 }));

  it('takes the closest strike the half buys, then steps only where the count rises', () => {
    const legs = planSide('CALL', calls, spot, 50, FEE);
    expect(legs.map((leg) => [leg.strike, leg.quantity])).toEqual([
      [724, 1],
      [726, 2],
      [728, 3],
      [729, 8],
    ]);
    expect(legs.map((leg) => leg.strikesPastNearest)).toEqual([0, 2, 4, 5]);
    expect(legs[0].strikesFromMoney).toBe(4);
    expect(legs[0].cost).toBe(45.65);
    expect(legs[1].cost).toBe(49.3);
  });

  it('walks puts downward from the underlying', () => {
    const puts = [
      put(722, 2.1),
      put(720, 0.6),
      put(719, 0.4),
      put(718, 0.2),
    ].map((row) => ({ ...row, strike: Number(row.symbol.slice(13)) / 1000 }));
    const legs = planSide('PUT', puts, spot, 50, FEE);
    expect(legs.map((leg) => [leg.strike, leg.quantity])).toEqual([
      [719, 1],
      [718, 2],
    ]);
    expect(legs[1].strikesPastNearest).toBe(1);
  });

  it('skips a strike with no bid but still counts it as a strike', () => {
    const rows = [
      { symbol: osi('C', 721), strike: 721, bid: 0.4, ask: 0.45 },
      { symbol: osi('C', 722), strike: 722, bid: 0, ask: 0.05 },
      { symbol: osi('C', 723), strike: 723, bid: null, ask: 0.04 },
      { symbol: osi('C', 724), strike: 724, bid: 0.02, ask: 0.03 },
    ];
    const legs = planSide('CALL', rows, spot, 50, FEE);
    expect(legs.map((leg) => leg.strike)).toEqual([721, 724]);
    expect(legs[1].strikesPastNearest).toBe(3);
  });
});

describe('buildUpDownPlan', () => {
  const quotes = [
    call(721, 0.9),
    call(722, 0.45),
    call(723, 0.2),
    call(724, 0.1),
    put(720, 0.7),
    put(719, 0.48),
    put(718, 0.3),
    put(717, 0.22),
    put(716, 0.05),
    // Another day's contract must never be picked.
    { symbol: osi('C', 722, '261223'), bid: 0.01, ask: 0.02 },
  ];

  it('plans each side on its own and labels the chips by strikes past nearest', () => {
    const plan = buildUpDownPlan({
      symbol: 'spy',
      expiration: TODAY,
      amount: 100,
      underlyingPrice: 720.4,
      quotes,
      commissionPerContract: FEE,
      asOf: 1,
    });

    expect(plan.half).toBe(50);
    expect(plan.reason).toBeNull();
    expect(plan.levels.map((level) => level.label)).toEqual([
      'Nearest',
      // The 718 put is cheaper but still buys one, so the put steps to 717.
      '+1 / +2',
      '+2 / +3',
    ]);

    const [nearest, second, third] = plan.levels;
    expect([nearest.call.strike, nearest.call.quantity]).toEqual([722, 1]);
    expect([nearest.put.strike, nearest.put.quantity]).toEqual([719, 1]);
    expect(nearest.totalCost).toBe(45.65 + 48.65);

    expect([second.call.strike, second.call.quantity]).toEqual([723, 2]);
    expect([second.put.strike, second.put.quantity]).toEqual([717, 2]);

    expect([third.call.strike, third.call.quantity]).toEqual([724, 4]);
    expect([third.put.strike, third.put.quantity]).toEqual([716, 8]);

    for (const level of plan.levels) {
      expect(level.call.cost).toBeLessThanOrEqual(50);
      expect(level.put.cost).toBeLessThanOrEqual(50);
      expect(level.call.symbol.slice(6, 12)).toBe('261222');
    }
  });

  it('says why when a side cannot be bought', () => {
    const plan = buildUpDownPlan({
      symbol: 'SPY',
      expiration: TODAY,
      amount: 20,
      underlyingPrice: 720.4,
      quotes: [call(721, 0.9), put(720, 0.05)],
      commissionPerContract: FEE,
    });
    expect(plan.levels).toEqual([]);
    expect(plan.reason).toBe('$10.00 a side does not buy a call right now');
  });

  it('says so when nothing expires today', () => {
    const plan = buildUpDownPlan({
      symbol: 'AAPL',
      expiration: TODAY,
      amount: 100,
      underlyingPrice: 250,
      quotes: [],
      commissionPerContract: FEE,
    });
    expect(plan.reason).toBe('AAPL has no contracts expiring today');
  });
});

describe('refuseUpDownLegs', () => {
  const base = {
    symbol: 'SPY',
    optionRoot: 'SPY',
    amount: 100,
    todayEt: TODAY,
    commissionPerContract: FEE,
  };
  const good = [
    { symbol: osi('C', 722), quantity: 1, price: 0.45 },
    { symbol: osi('P', 719), quantity: 1, price: 0.48 },
  ];

  it('passes one call and one put inside their halves', () => {
    expect(refuseUpDownLegs({ ...base, legs: good })).toBeNull();
  });

  it('refuses a side over its half, commission included', () => {
    const legs = [{ ...good[0], price: 0.5 }, good[1]];
    expect(refuseUpDownLegs({ ...base, legs })).toMatch(
      /call side costs \$50\.65/,
    );
  });

  it('refuses two calls, another underlying, and another day', () => {
    expect(
      refuseUpDownLegs({ ...base, legs: [good[0], { ...good[0] }] }),
    ).toMatch(/one call and one put/);
    expect(
      refuseUpDownLegs({
        ...base,
        legs: [{ ...good[0], symbol: 'QQQ   261222C00722000' }, good[1]],
      }),
    ).toMatch(/not a SPY contract/);
    expect(
      refuseUpDownLegs({
        ...base,
        legs: [{ ...good[0], symbol: osi('C', 722, '261223') }, good[1]],
      }),
    ).toMatch(/does not expire today/);
  });

  it('accepts the SPXW root for SPX', () => {
    const legs = [
      { symbol: 'SPXW  261222C07250000', quantity: 1, price: 0.4 },
      { symbol: 'SPXW  261222P07150000', quantity: 1, price: 0.4 },
    ];
    expect(
      refuseUpDownLegs({ ...base, symbol: 'SPX', optionRoot: 'SPXW', legs }),
    ).toBeNull();
  });
});
