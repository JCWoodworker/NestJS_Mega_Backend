import { UnauthorizedException } from '@nestjs/common';
import { of } from 'rxjs';

import {
  classifySchwabAuthFailure,
  SchwabReauthRequiredError,
  SchwabRefreshRefusedError,
} from './schwab-auth-failure.util';
import { SchwabAuthService } from './schwab-auth.service';
import { encryptToken } from './token-encryption.util';

const KEY = 'test-encryption-key';

const DAY_MS = 24 * 60 * 60 * 1000;

function tokenRow(
  userId: string,
  accessToken: string,
  expiresInMs: number,
  authorizedAt: Date | null = null,
) {
  return {
    id: `row-${userId}`,
    userId,
    accessToken: encryptToken(accessToken, KEY),
    refreshToken: encryptToken(`refresh-${userId}`, KEY),
    accessTokenExpiresAt: new Date(Date.now() + expiresInMs),
    refreshTokenExpiresAt: new Date(Date.now() + 7 * DAY_MS),
    authorizedAt,
    updatedAt: new Date(),
  };
}

type Row = ReturnType<typeof tokenRow>;

/** Schwab's refusal of a refresh token, as the token endpoint sends it. */
function refusal() {
  return {
    response: {
      status: 400,
      data: {
        error: 'invalid_grant',
        error_description: 'Refresh token is invalid, expired or revoked',
      },
    },
  };
}

function freshTokens(suffix: string) {
  return of({
    data: {
      access_token: `access-${suffix}`,
      refresh_token: `refresh-${suffix}`,
      expires_in: 1800,
      token_type: 'Bearer',
    },
  });
}

function build(rows: Record<string, Row>) {
  // `save` and `delete` change `rows`, as the table would, so a later read
  // sees what an earlier refresh wrote.
  const repository = {
    findOneBy: jest.fn(({ userId }) => Promise.resolve(rows[userId] ?? null)),
    find: jest.fn(() => Promise.resolve(Object.values(rows))),
    save: jest.fn((row) => {
      const existing = Object.values(rows).find((r) => r.id === row.id);
      const saved = {
        ...(existing ?? { id: `row-${row.userId}` }),
        ...row,
        updatedAt: new Date(),
      };
      rows[row.userId] = saved;
      return Promise.resolve(saved);
    }),
    delete: jest.fn(({ id }) => {
      for (const [userId, row] of Object.entries(rows)) {
        if (row.id === id) delete rows[userId];
      }
      return Promise.resolve({});
    }),
  };
  const events: {
    userId: string;
    kind: string;
    detail: string | null;
    createdAt: Date;
  }[] = [];
  const eventRepository = {
    insert: jest.fn((event) => {
      events.push({ ...event, createdAt: new Date() });
      return Promise.resolve({});
    }),
    findOne: jest.fn(({ where }) =>
      Promise.resolve(
        [...events].reverse().find((e) => e.userId === where.userId) ?? null,
      ),
    ),
    delete: jest.fn(() => Promise.resolve({})),
  };
  const httpService = { post: jest.fn() };
  const ordersService = { listAccounts: jest.fn() };
  const accountResolver = { invalidate: jest.fn() };
  const config = {
    clientId: 'client',
    clientSecret: 'secret',
    tokenEncryptionKey: KEY,
    tokenUrl: 'https://example.test/token',
    authorizeUrl: 'https://example.test/authorize',
    redirectUri: 'https://example.test/callback',
    redirectSuccessUrl: 'https://example.test/done',
    refreshBufferSeconds: 300,
    accountHash: 'OWNER_ENV_HASH',
    ownerUserId: 'owner',
  };

  const service = new SchwabAuthService(
    repository as any,
    eventRepository as any,
    httpService as any,
    ordersService as any,
    accountResolver as any,
    config as any,
  );

  return { service, repository, httpService, ordersService, events, rows };
}

afterEach(() => {
  jest.useRealTimers();
});

describe('SchwabAuthService multi-tenant isolation', () => {
  it('returns each user their own access token', async () => {
    const { service } = build({
      'user-a': tokenRow('user-a', 'token-a', 60 * 60 * 1000),
      'user-b': tokenRow('user-b', 'token-b', 60 * 60 * 1000),
    });

    await expect(service.getValidAccessToken('user-a')).resolves.toBe(
      'token-a',
    );
    await expect(service.getValidAccessToken('user-b')).resolves.toBe(
      'token-b',
    );
  });

  it('does not serve a cached token to a different user', async () => {
    const { service } = build({
      'user-a': tokenRow('user-a', 'token-a', 60 * 60 * 1000),
      'user-b': tokenRow('user-b', 'token-b', 60 * 60 * 1000),
    });

    // Warm user-a's cache first; a process-wide cache would then hand
    // 'token-a' to user-b.
    await service.getValidAccessToken('user-a');
    await expect(service.getValidAccessToken('user-b')).resolves.toBe(
      'token-b',
    );
  });

  it('throws when the requesting user has not connected Schwab', async () => {
    const { service } = build({
      'user-a': tokenRow('user-a', 'token-a', 60 * 60 * 1000),
    });
    await expect(service.getValidAccessToken('user-b')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  /**
   * The single-flight guard must be keyed by user. A shared promise would
   * resolve both callers to whichever refresh landed first, authenticating
   * one user with the other's Schwab credentials.
   */
  it('keeps the single-flight refresh guard per user', async () => {
    const { service, httpService } = build({
      'user-a': tokenRow('user-a', 'stale-a', -1000),
      'user-b': tokenRow('user-b', 'stale-b', -1000),
    });

    httpService.post.mockImplementation((_url, body: string) => {
      const sent = new URLSearchParams(body).get('refresh_token');
      const user = sent === 'refresh-user-a' ? 'user-a' : 'user-b';
      return of({
        data: {
          access_token: `fresh-${user}`,
          refresh_token: `rotated-${user}`,
          expires_in: 1800,
          token_type: 'Bearer',
        },
      });
    });

    const [a, b] = await Promise.all([
      service.getValidAccessToken('user-a'),
      service.getValidAccessToken('user-b'),
    ]);

    expect(a).toBe('fresh-user-a');
    expect(b).toBe('fresh-user-b');
    expect(httpService.post).toHaveBeenCalledTimes(2);
  });

  it('collapses concurrent refreshes for the same user into one call', async () => {
    const { service, httpService } = build({
      'user-a': tokenRow('user-a', 'stale-a', -1000),
    });

    httpService.post.mockReturnValue(
      of({
        data: {
          access_token: 'fresh-a',
          refresh_token: 'rotated-a',
          expires_in: 1800,
          token_type: 'Bearer',
        },
      }),
    );

    const [first, second] = await Promise.all([
      service.getValidAccessToken('user-a'),
      service.getValidAccessToken('user-a'),
    ]);

    expect(first).toBe('fresh-a');
    expect(second).toBe('fresh-a');
    expect(httpService.post).toHaveBeenCalledTimes(1);
  });

  it('persists the rotated refresh token, not the spent one', async () => {
    const { service, repository, httpService } = build({
      'user-a': tokenRow('user-a', 'stale-a', -1000),
    });

    httpService.post.mockReturnValue(
      of({
        data: {
          access_token: 'fresh-a',
          refresh_token: 'rotated-a',
          expires_in: 1800,
          token_type: 'Bearer',
        },
      }),
    );

    await service.getValidAccessToken('user-a');

    const saved = repository.save.mock.calls[0][0];
    expect(saved.userId).toBe('user-a');
    expect(saved.refreshToken).not.toEqual(encryptToken('refresh-user-a', KEY));
  });

  /**
   * Schwab spends the refresh token we send, so a 200 without a replacement
   * leaves us holding a dead string. It must fail loudly here rather than
   * as an opaque crypto TypeError days later on the next refresh.
   */
  it('fails loudly when Schwab omits the rotated refresh token', async () => {
    const { service, httpService, repository } = build({
      'user-a': tokenRow('user-a', 'stale-a', -1000),
    });

    httpService.post.mockReturnValue(
      of({ data: { access_token: 'fresh-a', expires_in: 1800 } }),
    );

    await expect(service.getValidAccessToken('user-a')).rejects.toThrow(
      /missing access_token or refresh_token/,
    );
    expect(repository.save).not.toHaveBeenCalled();
    expect(repository.delete).toHaveBeenCalledWith({ id: 'row-user-a' });
  });

  it('rotates an unexpired access token when forceRefresh is asked', async () => {
    const { service, httpService } = build({
      'user-a': tokenRow('user-a', 'still-good', 60 * 60 * 1000),
    });
    httpService.post.mockReturnValue(
      of({
        data: {
          access_token: 'rotated-access',
          refresh_token: 'rotated-refresh',
          expires_in: 1800,
          token_type: 'Bearer',
        },
      }),
    );

    await expect(service.forceRefresh('user-a')).resolves.toBe(
      'rotated-access',
    );
    expect(httpService.post).toHaveBeenCalled();
  });

  it('gives up on the login when the trader API keeps nesting invalid_grant under unsupported_token_type', async () => {
    jest.useFakeTimers();
    const { service, repository, httpService } = build({
      'user-a': tokenRow('user-a', 'stale-a', -1000),
    });
    httpService.post.mockImplementation(() => {
      throw {
        response: {
          data: {
            error: 'unsupported_token_type',
            error_description:
              '400 Bad Request: "{"error_description":"Refresh token is invalid, expired or revoked","error":"invalid_grant"}"',
          },
        },
      };
    });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(service.getValidAccessToken('user-a')).rejects.toBeDefined();
      jest.advanceTimersByTime(61_000);
    }

    expect(repository.delete).toHaveBeenCalledWith({ id: 'row-user-a' });
  });

  it('gives up on only the offending user', async () => {
    jest.useFakeTimers();
    const { service, repository, httpService } = build({
      'user-a': tokenRow('user-a', 'stale-a', -1000),
      'user-b': tokenRow('user-b', 'token-b', 60 * 60 * 1000),
    });

    httpService.post.mockImplementation(() => {
      throw refusal();
    });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(service.getValidAccessToken('user-a')).rejects.toBeDefined();
      jest.advanceTimersByTime(61_000);
    }

    expect(repository.delete).toHaveBeenCalledWith({ id: 'row-user-a' });
    await expect(service.getValidAccessToken('user-b')).resolves.toBe(
      'token-b',
    );
  });
});

describe('SchwabAuthService refused refresh', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  it('keeps the login after one refusal', async () => {
    const { service, repository, httpService, events } = build({
      'user-a': tokenRow('user-a', 'stale-a', -1000),
    });
    httpService.post.mockImplementation(() => {
      throw refusal();
    });

    await expect(service.getValidAccessToken('user-a')).rejects.toBeInstanceOf(
      SchwabRefreshRefusedError,
    );

    expect(repository.delete).not.toHaveBeenCalled();
    expect(events.map((e) => e.kind)).toEqual(['refresh_refused']);
    await expect(service.getConnectionStatus('user-a')).resolves.toEqual(
      expect.objectContaining({
        connected: true,
        lastRefreshError: expect.objectContaining({
          message: expect.stringContaining('invalid_grant'),
        }),
      }),
    );
  });

  it('does not ask Schwab again until a minute has passed', async () => {
    const { service, httpService } = build({
      'user-a': tokenRow('user-a', 'stale-a', -1000),
    });
    httpService.post.mockImplementation(() => {
      throw refusal();
    });

    await expect(service.getValidAccessToken('user-a')).rejects.toBeDefined();
    jest.advanceTimersByTime(30_000);
    await expect(service.getValidAccessToken('user-a')).rejects.toBeInstanceOf(
      SchwabRefreshRefusedError,
    );
    await expect(service.forceRefresh('user-a')).rejects.toBeInstanceOf(
      SchwabRefreshRefusedError,
    );

    expect(httpService.post).toHaveBeenCalledTimes(1);
  });

  it('carries on when the retry works', async () => {
    const { service, repository, httpService, events } = build({
      'user-a': tokenRow('user-a', 'stale-a', -1000),
    });
    httpService.post.mockImplementationOnce(() => {
      throw refusal();
    });
    httpService.post.mockReturnValue(freshTokens('a2'));

    await expect(service.getValidAccessToken('user-a')).rejects.toBeDefined();
    jest.advanceTimersByTime(61_000);

    await expect(service.getValidAccessToken('user-a')).resolves.toBe(
      'access-a2',
    );
    expect(repository.delete).not.toHaveBeenCalled();
    expect(events.map((e) => e.kind)).toEqual([
      'refresh_refused',
      'refresh_recovered',
    ]);
    await expect(service.getConnectionStatus('user-a')).resolves.toEqual(
      expect.objectContaining({ connected: true, lastRefreshError: null }),
    );
  });

  it('does not give up on three refusals inside two minutes', async () => {
    const { service, repository, httpService } = build({
      'user-a': tokenRow('user-a', 'stale-a', -1000),
    });
    httpService.post.mockImplementation(() => {
      throw refusal();
    });

    // A restart clears the one-minute wait but not the two-minute rule, so
    // the wait is stepped over here by hand.
    await expect(service.getValidAccessToken('user-a')).rejects.toBeDefined();
    jest.advanceTimersByTime(60_000);
    await expect(service.getValidAccessToken('user-a')).rejects.toBeDefined();
    (service as any).refusals.get('user-a').nextAttemptAt = 0;
    await expect(service.getValidAccessToken('user-a')).rejects.toBeDefined();

    expect(httpService.post).toHaveBeenCalledTimes(3);
    expect(repository.delete).not.toHaveBeenCalled();
  });

  it('gives up after three refusals over two minutes and says to reconnect', async () => {
    const { service, repository, httpService, events } = build({
      'user-a': tokenRow('user-a', 'stale-a', -1000),
    });
    httpService.post.mockImplementation(() => {
      throw refusal();
    });

    await expect(service.getValidAccessToken('user-a')).rejects.toBeInstanceOf(
      SchwabRefreshRefusedError,
    );
    jest.advanceTimersByTime(60_000);
    await expect(service.getValidAccessToken('user-a')).rejects.toBeInstanceOf(
      SchwabRefreshRefusedError,
    );
    jest.advanceTimersByTime(60_000);
    const final = await service.getValidAccessToken('user-a').catch((e) => e);

    expect(final).toBeInstanceOf(SchwabReauthRequiredError);
    expect(classifySchwabAuthFailure(final)).toBe('dead_refresh');
    expect(repository.delete).toHaveBeenCalledWith({ id: 'row-user-a' });
    expect(events.map((e) => e.kind)).toEqual([
      'refresh_refused',
      'refresh_refused',
      'reauth_required',
    ]);
    await expect(service.getConnectionStatus('user-a')).resolves.toEqual(
      expect.objectContaining({
        connected: false,
        reauthBy: null,
        lastRefreshError: expect.objectContaining({
          message: expect.stringContaining('invalid_grant'),
        }),
      }),
    );
  });

  it('gives up at once when the 7-day date has arrived', async () => {
    const { service, repository, httpService } = build({
      'user-a': tokenRow(
        'user-a',
        'stale-a',
        -1000,
        new Date(Date.now() - 7 * DAY_MS),
      ),
    });
    httpService.post.mockImplementation(() => {
      throw refusal();
    });

    await expect(service.getValidAccessToken('user-a')).rejects.toBeInstanceOf(
      SchwabReauthRequiredError,
    );
    expect(repository.delete).toHaveBeenCalledWith({ id: 'row-user-a' });
  });

  it('does not count a timeout or a 5xx against the login', async () => {
    const { service, repository, httpService, events } = build({
      'user-a': tokenRow('user-a', 'stale-a', -1000),
    });
    httpService.post.mockImplementation(() => {
      throw { response: { status: 503, data: 'upstream unavailable' } };
    });

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(service.getValidAccessToken('user-a')).rejects.toBeDefined();
      jest.advanceTimersByTime(61_000);
    }

    expect(httpService.post).toHaveBeenCalledTimes(5);
    expect(repository.delete).not.toHaveBeenCalled();
    // One event, not five: they are spaced five minutes apart.
    expect(events.map((e) => e.kind)).toEqual(['refresh_failed']);
  });

  it('keeps a token out of the recorded error text', async () => {
    const { service, httpService, events } = build({
      'user-a': tokenRow('user-a', 'stale-a', -1000),
    });
    const secret = 'A'.repeat(64);
    httpService.post.mockImplementation(() => {
      throw {
        response: {
          status: 400,
          data: { error: 'invalid_grant', error_description: `bad ${secret}` },
        },
      };
    });

    await expect(service.getValidAccessToken('user-a')).rejects.toBeDefined();

    expect(events[0].detail).not.toContain(secret);
    expect(events[0].detail).toContain('invalid_grant');
  });
});

describe('SchwabAuthService stale row', () => {
  /**
   * The row a caller read before waiting can be out of date by the time it
   * gets to refresh. The refresh has to use what is stored now.
   */
  it('redeems the refresh token stored now, not the one read earlier', async () => {
    const { service, httpService, repository } = build({
      'user-a': tokenRow('user-a', 'stale-a', -1000),
      'user-b': tokenRow('user-b', 'stale-b', -1000),
    });
    const sent: string[] = [];
    httpService.post.mockImplementation((_url: string, body: string) => {
      sent.push(new URLSearchParams(body).get('refresh_token'));
      return freshTokens(`n${sent.length}`);
    });

    // The cron reads every row up front, then works through them. While it
    // is busy with user-a, a request refreshes user-b.
    repository.find.mockImplementationOnce(async () => {
      const snapshot = [
        { ...(await repository.findOneBy({ userId: 'user-a' })) },
        { ...(await repository.findOneBy({ userId: 'user-b' })) },
      ];
      await service.forceRefresh('user-b');
      return snapshot;
    });
    await service.proactivelyRefreshIfNearExpiry();

    // user-b's first token was redeemed once, by the request. The cron saw
    // the row had been refreshed and did not redeem it a second time.
    expect(sent.filter((t) => t === 'refresh-user-b')).toHaveLength(1);
    expect(sent).toEqual(['refresh-user-b', 'refresh-user-a']);
  });

  it('redeems the replacement when a second forced refresh follows the first', async () => {
    const { service, httpService } = build({
      'user-a': tokenRow('user-a', 'stale-a', -1000),
    });
    const sent: string[] = [];
    httpService.post.mockImplementation((_url: string, body: string) => {
      sent.push(new URLSearchParams(body).get('refresh_token'));
      return freshTokens(`n${sent.length}`);
    });

    await service.forceRefresh('user-a');
    await service.forceRefresh('user-a');

    expect(sent).toEqual(['refresh-user-a', 'refresh-n1']);
  });
});

describe('SchwabAuthService 7-day date', () => {
  it('starts the clock when the user authorizes', async () => {
    const { service, httpService, rows, events } = build({});
    httpService.post.mockReturnValue(freshTokens('new'));
    const state = new URL(
      service.buildAuthorizationUrl('user-a'),
    ).searchParams.get('state');

    await service.handleCallback('code', state);

    const status = await service.getConnectionStatus('user-a');
    expect(status.connected).toBe(true);
    const days = (new Date(status.reauthBy).getTime() - Date.now()) / DAY_MS;
    expect(days).toBeCloseTo(7, 2);
    expect(rows['user-a'].authorizedAt).toBeInstanceOf(Date);
    expect(events.map((e) => e.kind)).toEqual(['connected']);
  });

  it('does not move the date when the token is refreshed', async () => {
    const authorizedAt = new Date(Date.now() - 3 * DAY_MS);
    const { service, httpService, repository, rows } = build({
      'user-a': tokenRow('user-a', 'stale-a', -1000, authorizedAt),
    });
    const before = rows['user-a'].refreshTokenExpiresAt.getTime();
    httpService.post.mockReturnValue(freshTokens('a2'));

    await service.getValidAccessToken('user-a');

    const saved = repository.save.mock.calls[0][0];
    expect(saved).not.toHaveProperty('authorizedAt');
    expect(saved).not.toHaveProperty('refreshTokenExpiresAt');
    expect(rows['user-a'].refreshTokenExpiresAt.getTime()).toBe(before);
    const status = await service.getConnectionStatus('user-a');
    expect(new Date(status.reauthBy).getTime()).toBe(
      authorizedAt.getTime() + 7 * DAY_MS,
    );
  });

  it('reports no date for a login authorized before dates were recorded', async () => {
    const { service } = build({
      'user-a': tokenRow('user-a', 'token-a', 60 * 60 * 1000),
    });

    await expect(service.getConnectionStatus('user-a')).resolves.toEqual(
      expect.objectContaining({ connected: true, reauthBy: null }),
    );
  });
});

describe('SchwabAuthService OAuth state', () => {
  it('round-trips the userId through the encrypted state', async () => {
    const { service, repository, httpService } = build({});

    const url = service.buildAuthorizationUrl('user-a');
    const state = new URL(url).searchParams.get('state');

    httpService.post.mockReturnValue(
      of({
        data: {
          access_token: 'fresh-a',
          refresh_token: 'rotated-a',
          expires_in: 1800,
          token_type: 'Bearer',
        },
      }),
    );

    await service.handleCallback('code', state);

    expect(repository.save).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-a' }),
    );
  });

  it('rejects a state with no userId', async () => {
    const { service } = build({});
    const forged = encryptToken(
      JSON.stringify({ codeVerifier: 'v', exp: Date.now() + 10_000 }),
      KEY,
    );

    await expect(service.handleCallback('code', forged)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });
});

describe('SchwabAuthService connection status', () => {
  it('reports per-user connection state', async () => {
    const { service, ordersService } = build({
      'user-a': tokenRow('user-a', 'token-a', 60 * 60 * 1000),
    });
    ordersService.listAccounts.mockResolvedValue([{ hashValue: 'HASH_A' }]);

    await expect(service.getConnectionStatus('user-a')).resolves.toEqual(
      expect.objectContaining({ connected: true, accountHash: 'HASH_A' }),
    );
    await expect(service.getConnectionStatus('user-b')).resolves.toEqual({
      connected: false,
      expiresAt: null,
      accountHash: null,
      reauthBy: null,
      lastRefreshError: null,
    });
  });

  /**
   * SCHWAB_ACCOUNT_HASH is a single deployment-wide value, so honouring it
   * here would report the owner's brokerage account to every signed-in user.
   */
  it('ignores the deployment-wide account hash env var', async () => {
    const { service, ordersService } = build({
      'user-a': tokenRow('user-a', 'token-a', 60 * 60 * 1000),
    });
    ordersService.listAccounts.mockResolvedValue([{ hashValue: 'HASH_A' }]);

    const status = await service.getConnectionStatus('user-a');
    expect(status.accountHash).toBe('HASH_A');
    expect(status.accountHash).not.toBe('OWNER_ENV_HASH');
  });
});
