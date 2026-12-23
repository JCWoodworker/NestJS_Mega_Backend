/**
 * UP & DOWN: one amount, split in half, buys a call and a put that expire
 * today. This file is the arithmetic only, so the desk preview, the Sim fill,
 * and the live order all come from the same numbers.
 */

export type UpDownSide = 'CALL' | 'PUT';

export interface UpDownQuote {
  /** 21-character OSI symbol. */
  symbol: string;
  bid: number | null;
  ask: number | null;
}

export interface UpDownLeg {
  side: UpDownSide;
  symbol: string;
  strike: number;
  bid: number;
  ask: number;
  quantity: number;
  /** Ask x 100 plus commission, for one contract. */
  costPerContract: number;
  /** `costPerContract` x `quantity`. */
  cost: number;
  /** Listed strikes between the underlying and this one, counting this one. */
  strikesFromMoney: number;
  /** Listed strikes past this side's nearest affordable strike. */
  strikesPastNearest: number;
}

export interface UpDownLevel {
  /** 0 is Nearest; 1 to 3 are the steps where a side buys more contracts. */
  level: number;
  /** Chip text: `Nearest`, `+2`, or `+2 / +3` when the sides differ. */
  label: string;
  call: UpDownLeg;
  put: UpDownLeg;
  totalCost: number;
  contracts: number;
}

export interface UpDownPlan {
  symbol: string;
  /** Today's date in New York, `YYYY-MM-DD`. */
  expiration: string;
  amount: number;
  /** What each side may spend. */
  half: number;
  commissionPerContract: number;
  underlyingPrice: number | null;
  levels: UpDownLevel[];
  /** Why there is nothing to buy, when `levels` is empty. */
  reason: string | null;
  asOf: number;
}

/** Chips after Nearest. */
export const UP_DOWN_EXTRA_LEVELS = 3;

const round2 = (value: number) => Math.round(value * 100) / 100;

export function upDownHalf(amount: number): number {
  return Math.floor((amount / 2) * 100) / 100;
}

/** Contracts one side's half buys at this ask, commission included. */
export function contractsAffordable(
  budget: number,
  ask: number,
  commissionPerContract: number,
): number {
  if (!(ask > 0) || !(budget > 0)) return 0;
  const costPerContract = ask * 100 + commissionPerContract;
  // A cent of slack keeps 49.995 from reading as under 50.
  return Math.floor((budget + 1e-6) / costPerContract);
}

interface ListedStrike {
  symbol: string;
  strike: number;
  bid: number | null;
  ask: number | null;
}

/** Strike and side from an OSI symbol, or null when it is not one. */
export function readOsi(
  symbol: string,
): { root: string; dateKey: string; side: UpDownSide; strike: number } | null {
  if (typeof symbol !== 'string' || symbol.length !== 21) return null;
  const right = symbol[12];
  if (right !== 'C' && right !== 'P') return null;
  const strike = Number(symbol.slice(13)) / 1000;
  const yy = symbol.slice(6, 8);
  const mm = symbol.slice(8, 10);
  const dd = symbol.slice(10, 12);
  if (!Number.isFinite(strike) || !/^\d{6}$/.test(yy + mm + dd)) return null;
  return {
    root: symbol.slice(0, 6).trim(),
    dateKey: `20${yy}-${mm}-${dd}`,
    side: right === 'C' ? 'CALL' : 'PUT',
    strike,
  };
}

/**
 * One side's choices, nearest first.
 *
 * Walks out-of-the-money strikes away from the underlying. The first strike
 * the half can buy is Nearest. Each later entry is the next strike where the
 * half buys more contracts than the entry before it, so a strike that costs
 * less but still buys the same count is passed over. A strike with no bid has
 * no buyer to sell back to and is skipped, though it still counts as a strike
 * when measuring distance.
 */
export function planSide(
  side: UpDownSide,
  listed: ListedStrike[],
  underlyingPrice: number,
  half: number,
  commissionPerContract: number,
): UpDownLeg[] {
  const outward = listed
    .filter((row) =>
      side === 'CALL'
        ? row.strike > underlyingPrice
        : row.strike < underlyingPrice,
    )
    .sort((a, b) =>
      side === 'CALL' ? a.strike - b.strike : b.strike - a.strike,
    );

  const legs: UpDownLeg[] = [];
  let nearestIndex = -1;
  let lastQuantity = 0;

  for (let index = 0; index < outward.length; index += 1) {
    const row = outward[index];
    if (!(row.bid != null && row.bid > 0)) continue;
    if (!(row.ask != null && row.ask > 0)) continue;

    const quantity = contractsAffordable(half, row.ask, commissionPerContract);
    if (quantity <= lastQuantity) continue;

    if (nearestIndex < 0) nearestIndex = index;
    const costPerContract = round2(row.ask * 100 + commissionPerContract);
    legs.push({
      side,
      symbol: row.symbol,
      strike: row.strike,
      bid: row.bid,
      ask: row.ask,
      quantity,
      costPerContract,
      cost: round2(quantity * (row.ask * 100 + commissionPerContract)),
      strikesFromMoney: index + 1,
      strikesPastNearest: index - nearestIndex,
    });
    lastQuantity = quantity;
    if (legs.length > UP_DOWN_EXTRA_LEVELS) break;
  }

  return legs;
}

function levelLabel(level: number, call: UpDownLeg, put: UpDownLeg): string {
  if (level === 0) return 'Nearest';
  if (call.strikesPastNearest === put.strikesPastNearest) {
    return `+${call.strikesPastNearest}`;
  }
  return `+${call.strikesPastNearest} / +${put.strikesPastNearest}`;
}

export function buildUpDownPlan(input: {
  symbol: string;
  expiration: string;
  amount: number;
  underlyingPrice: number | null;
  quotes: UpDownQuote[];
  commissionPerContract: number;
  asOf?: number;
}): UpDownPlan {
  const half = upDownHalf(input.amount);
  const base: UpDownPlan = {
    symbol: input.symbol.toUpperCase(),
    expiration: input.expiration,
    amount: input.amount,
    half,
    commissionPerContract: input.commissionPerContract,
    underlyingPrice: input.underlyingPrice,
    levels: [],
    reason: null,
    asOf: input.asOf ?? Date.now(),
  };

  const calls: ListedStrike[] = [];
  const puts: ListedStrike[] = [];
  for (const quote of input.quotes) {
    const osi = readOsi(quote.symbol);
    if (!osi || osi.dateKey !== input.expiration) continue;
    (osi.side === 'CALL' ? calls : puts).push({
      symbol: quote.symbol,
      strike: osi.strike,
      bid: quote.bid,
      ask: quote.ask,
    });
  }

  if (!calls.length || !puts.length) {
    return {
      ...base,
      reason: `${base.symbol} has no contracts expiring today`,
    };
  }
  if (!(input.underlyingPrice != null && input.underlyingPrice > 0)) {
    return { ...base, reason: `No ${base.symbol} price yet` };
  }

  const callLegs = planSide(
    'CALL',
    calls,
    input.underlyingPrice,
    half,
    input.commissionPerContract,
  );
  const putLegs = planSide(
    'PUT',
    puts,
    input.underlyingPrice,
    half,
    input.commissionPerContract,
  );

  if (!callLegs.length || !putLegs.length) {
    const missing =
      !callLegs.length && !putLegs.length
        ? 'a call or a put'
        : !callLegs.length
          ? 'a call'
          : 'a put';
    return {
      ...base,
      reason: `$${half.toFixed(2)} a side does not buy ${missing} right now`,
    };
  }

  // The sides step out on their own. When one side runs out of steps it
  // stays on its last one while the other keeps going.
  const count = Math.max(callLegs.length, putLegs.length);
  for (let level = 0; level < count; level += 1) {
    const call = callLegs[Math.min(level, callLegs.length - 1)];
    const put = putLegs[Math.min(level, putLegs.length - 1)];
    base.levels.push({
      level,
      label: levelLabel(level, call, put),
      call,
      put,
      totalCost: round2(call.cost + put.cost),
      contracts: call.quantity + put.quantity,
    });
  }
  return base;
}

export interface UpDownLegRequest {
  symbol: string;
  quantity: number;
  /** Limit price, the ask the desk saw. */
  price: number;
}

/**
 * Checks an UP & DOWN order before anything is sent. Returns the reason it
 * is refused, or null when it may go out.
 */
export function refuseUpDownLegs(input: {
  symbol: string;
  optionRoot: string;
  amount: number;
  legs: UpDownLegRequest[];
  todayEt: string;
  commissionPerContract: number;
}): string | null {
  const { legs } = input;
  if (!Array.isArray(legs) || legs.length !== 2) {
    return 'UP & DOWN takes one call and one put';
  }
  const half = upDownHalf(input.amount);
  const sides = new Set<UpDownSide>();
  const roots = new Set([
    input.symbol.trim().toUpperCase(),
    input.optionRoot.trim().toUpperCase(),
  ]);

  for (const leg of legs) {
    const osi = readOsi(leg.symbol);
    if (!osi) return `"${leg.symbol}" is not an option symbol`;
    if (!roots.has(osi.root)) {
      return `${leg.symbol.trim()} is not a ${input.symbol.toUpperCase()} contract`;
    }
    if (osi.dateKey !== input.todayEt) {
      return `${leg.symbol.trim()} does not expire today (${input.todayEt})`;
    }
    if (!Number.isInteger(leg.quantity) || leg.quantity < 1) {
      return 'Each side needs at least one contract';
    }
    if (!(leg.price > 0)) return 'Each side needs a limit price';
    const cost = leg.quantity * (leg.price * 100 + input.commissionPerContract);
    if (cost > half + 0.005) {
      return `The ${
        osi.side === 'CALL' ? 'call' : 'put'
      } side costs $${cost.toFixed(2)}, over its $${half.toFixed(2)} half`;
    }
    sides.add(osi.side);
  }
  if (sides.size !== 2) return 'UP & DOWN takes one call and one put';
  return null;
}
