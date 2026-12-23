/** One premium chart per open position, and the desk holds at most four. */
export const MAX_OPTION_CHARTS = 4;

export interface OptionChartChange {
  /** The symbols that should be streaming after the change, in request order. */
  next: string[];
  /** Streaming now and no longer wanted. */
  remove: string[];
  /** Wanted and not streaming yet. */
  add: string[];
  /** Asked for beyond the limit and left out. */
  dropped: string[];
}

/**
 * Works out which `CHART_OPTIONS` keys to add and remove to get from what is
 * streaming to what the desk asked for. Keys already streaming are left alone,
 * so an open position's chart does not restart when another trade is opened.
 */
export function planOptionChartChange(
  current: Iterable<string>,
  requested: ReadonlyArray<string | null | undefined>,
): OptionChartChange {
  const wanted: string[] = [];
  for (const raw of requested) {
    const symbol = typeof raw === 'string' ? raw.toUpperCase().trim() : '';
    if (symbol && !wanted.includes(symbol)) wanted.push(symbol);
  }
  const next = wanted.slice(0, MAX_OPTION_CHARTS);
  const dropped = wanted.slice(MAX_OPTION_CHARTS);
  const now = new Set(current);
  const keep = new Set(next);
  return {
    next,
    remove: [...now].filter((symbol) => !keep.has(symbol)),
    add: next.filter((symbol) => !now.has(symbol)),
    dropped,
  };
}
