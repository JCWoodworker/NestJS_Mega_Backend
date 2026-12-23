import {
  MAX_OPTION_CHARTS,
  planOptionChartChange,
} from './option-chart-set.util';

const A = 'SPY   261222C00720000';
const B = 'SPY   261222P00719000';
const C = 'SPY   270115C00730000';
const D = 'SPY   270115P00700000';
const E = 'SPY   270319C00750000';

describe('planOptionChartChange', () => {
  it('adds a second position without restarting the first', () => {
    expect(planOptionChartChange([A], [A, B])).toEqual({
      next: [A, B],
      remove: [],
      add: [B],
      dropped: [],
    });
  });

  it('removes a closed position and keeps the rest', () => {
    const plan = planOptionChartChange([A, B, C], [A, C]);
    expect(plan.remove).toEqual([B]);
    expect(plan.add).toEqual([]);
    expect(plan.next).toEqual([A, C]);
  });

  it('stops everything on an empty request', () => {
    expect(planOptionChartChange([A, B], [])).toMatchObject({
      next: [],
      remove: [A, B],
      add: [],
    });
    expect(planOptionChartChange([A], [null])).toMatchObject({
      next: [],
      remove: [A],
    });
  });

  it('holds at most four and reports the ones left out', () => {
    const plan = planOptionChartChange([], [A, B, C, D, E]);
    expect(plan.next).toHaveLength(MAX_OPTION_CHARTS);
    expect(plan.next).toEqual([A, B, C, D]);
    expect(plan.dropped).toEqual([E]);
  });

  it('normalizes case and ignores repeats', () => {
    const plan = planOptionChartChange([], [A.toLowerCase(), A, ` ${B} `]);
    expect(plan.next).toEqual([A, B.trim()]);
  });
});
