import { fakeRefreshTokensRepository } from './refresh-token-storage.fake';
import {
  MAX_SESSIONS_PER_USER,
  REPLACED_TOKEN_GRACE_MS,
  RefreshTokensService,
} from './refresh-token-storage.service';

const IN_30_DAYS = () => new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

describe('RefreshTokensService', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  function build() {
    const repository = fakeRefreshTokensRepository();
    const service = new RefreshTokensService(repository as never);
    return { service, repository };
  }

  it('keeps a second device signed in when a first one signs in', async () => {
    const { service } = build();
    await service.insertRefreshToken('user', 'laptop', IN_30_DAYS());
    await service.insertRefreshToken('user', 'phone', IN_30_DAYS());

    await expect(service.redeemRefreshToken('user', 'laptop')).resolves.toBe(
      true,
    );
    await expect(service.redeemRefreshToken('user', 'phone')).resolves.toBe(
      true,
    );
  });

  it('refuses a token that was never issued, or belongs to someone else', async () => {
    const { service } = build();
    await service.insertRefreshToken('user', 'laptop', IN_30_DAYS());

    await expect(service.redeemRefreshToken('user', 'made-up')).resolves.toBe(
      false,
    );
    await expect(service.redeemRefreshToken('other', 'laptop')).resolves.toBe(
      false,
    );
  });

  it('accepts a replaced token again inside the grace period', async () => {
    const { service } = build();
    await service.insertRefreshToken('user', 'laptop', IN_30_DAYS());

    await expect(service.redeemRefreshToken('user', 'laptop')).resolves.toBe(
      true,
    );
    await expect(service.redeemRefreshToken('user', 'laptop')).resolves.toBe(
      true,
    );
  });

  it('refuses a replaced token after the grace period', async () => {
    jest.useFakeTimers();
    const { service } = build();
    await service.insertRefreshToken('user', 'laptop', IN_30_DAYS());
    await service.redeemRefreshToken('user', 'laptop');

    jest.advanceTimersByTime(REPLACED_TOKEN_GRACE_MS + 1000);

    await expect(service.redeemRefreshToken('user', 'laptop')).resolves.toBe(
      false,
    );
  });

  it('removes a replaced token once its grace period has passed', async () => {
    jest.useFakeTimers();
    const { service, repository } = build();
    await service.insertRefreshToken('user', 'first', IN_30_DAYS());
    await service.redeemRefreshToken('user', 'first');
    jest.advanceTimersByTime(REPLACED_TOKEN_GRACE_MS + 1000);

    await service.insertRefreshToken('user', 'second', IN_30_DAYS());

    expect(repository.rows.map((row) => row.tokenId)).toEqual(['second']);
  });

  it('drops the oldest device past the per-user limit', async () => {
    const { service, repository } = build();
    for (let i = 0; i <= MAX_SESSIONS_PER_USER; i += 1) {
      await service.insertRefreshToken('user', `device-${i}`, IN_30_DAYS());
    }

    const kept = repository.rows.map((row) => row.tokenId);
    expect(kept).toHaveLength(MAX_SESSIONS_PER_USER);
    expect(kept).not.toContain('device-0');
    expect(kept).toContain(`device-${MAX_SESSIONS_PER_USER}`);
  });

  it('ends one device on sign-out and every device on a lock', async () => {
    const { service, repository } = build();
    await service.insertRefreshToken('user', 'laptop', IN_30_DAYS());
    await service.insertRefreshToken('user', 'phone', IN_30_DAYS());
    await service.insertRefreshToken('other', 'tablet', IN_30_DAYS());

    await service.invalidateSession('user', 'laptop');
    expect(repository.rows.map((row) => row.tokenId)).toEqual([
      'phone',
      'tablet',
    ]);

    await service.invalidateRefreshToken('user');
    expect(repository.rows.map((row) => row.tokenId)).toEqual(['tablet']);
  });
});
