import { RefreshTokens } from './refresh-token-storage.entity';

/** An in-memory stand-in for the refresh_tokens table. */
export function fakeRefreshTokensRepository() {
  let nextId = 1;
  const rows: RefreshTokens[] = [];
  const matches = (row: RefreshTokens, where: Partial<RefreshTokens>) =>
    Object.entries(where).every(([key, value]) => row[key] === value);

  return {
    rows,
    insert: jest.fn(async (row: Partial<RefreshTokens>) => {
      if (rows.some((existing) => existing.tokenId === row.tokenId)) {
        throw Object.assign(new Error('duplicate tokenId'), { code: '23505' });
      }
      rows.push({
        id: nextId++,
        createdAt: new Date(),
        expiresAt: null,
        replacedAt: null,
        ...row,
      } as RefreshTokens);
    }),
    findOneBy: jest.fn(
      async (where: Partial<RefreshTokens>) =>
        rows.find((row) => matches(row, where)) ?? null,
    ),
    find: jest.fn(async ({ where }: { where: Partial<RefreshTokens> }) =>
      rows.filter((row) => matches(row, where)).sort((a, b) => b.id - a.id),
    ),
    update: jest.fn(
      async (where: Partial<RefreshTokens>, patch: Partial<RefreshTokens>) => {
        rows
          .filter((row) => matches(row, where))
          .forEach((row) => Object.assign(row, patch));
      },
    ),
    delete: jest.fn(async (where: Partial<RefreshTokens> | number[]) => {
      const doomed = Array.isArray(where)
        ? (row: RefreshTokens) => where.includes(row.id)
        : (row: RefreshTokens) => matches(row, where);
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        if (doomed(rows[i])) rows.splice(i, 1);
      }
    }),
  };
}
