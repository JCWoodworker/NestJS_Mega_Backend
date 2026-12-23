import { UnauthorizedException } from '@nestjs/common';

import { AuthenticationService } from './authentication.service';
import { fakeRefreshTokensRepository } from './refresh-token-storage/refresh-token-storage.fake';
import { RefreshTokensService } from './refresh-token-storage/refresh-token-storage.service';

const SECRET = 'test-secret';

function build(
  options: {
    user?: Record<string, unknown> | null;
    verifyAsyncImpl?: (token: string) => unknown;
  } = {},
) {
  const usersRepository = {
    findOneBy: jest.fn().mockResolvedValue(options.user ?? null),
    findOneByOrFail: jest.fn().mockImplementation(async () => {
      if (!options.user) throw new Error('not found');
      return options.user;
    }),
    update: jest.fn().mockResolvedValue(undefined),
  };
  const jwtService = {
    signAsync: jest.fn().mockResolvedValue('signed-token'),
    verifyAsync: jest.fn().mockImplementation(
      options.verifyAsyncImpl ??
        (async () => {
          throw new Error('no verifyAsync stub provided');
        }),
    ),
  };
  const emailService = { sendVerificationEmail: jest.fn() };

  const service = new AuthenticationService(
    usersRepository as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    jwtService as never,
    {} as never,
    emailService as never,
    { secret: SECRET, issuer: undefined, audience: undefined } as never,
  );

  return { service, usersRepository, jwtService, emailService };
}

describe('AuthenticationService — email verification', () => {
  describe('verifyEmail', () => {
    it('marks the user verified on a valid token', async () => {
      const { service, usersRepository } = build({
        user: { id: 'user-1', email: 'a@b.com', isEmailVerified: false },
        verifyAsyncImpl: async () => ({
          sub: 'user-1',
          purpose: 'email-verify',
        }),
      });

      const result = await service.verifyEmail('token');

      expect(result).toEqual({ email: 'a@b.com' });
      expect(usersRepository.update).toHaveBeenCalledWith('user-1', {
        isEmailVerified: true,
      });
    });

    /** Idempotent by design: clicking an old or already-used link twice
     * should not error, since email clients sometimes prefetch links. */
    it('does not re-write an already-verified user', async () => {
      const { service, usersRepository } = build({
        user: { id: 'user-1', email: 'a@b.com', isEmailVerified: true },
        verifyAsyncImpl: async () => ({
          sub: 'user-1',
          purpose: 'email-verify',
        }),
      });

      await service.verifyEmail('token');

      expect(usersRepository.update).not.toHaveBeenCalled();
    });

    it('rejects a token with the wrong purpose', async () => {
      const { service } = build({
        user: { id: 'user-1', email: 'a@b.com', isEmailVerified: false },
        verifyAsyncImpl: async () => ({
          sub: 'user-1',
          purpose: 'password-reset',
        }),
      });

      await expect(service.verifyEmail('token')).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('rejects an expired or malformed token', async () => {
      const { service } = build({
        verifyAsyncImpl: async () => {
          throw new Error('jwt expired');
        },
      });

      await expect(service.verifyEmail('token')).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('rejects a well-formed token for a user that no longer exists', async () => {
      const { service } = build({
        user: null,
        verifyAsyncImpl: async () => ({
          sub: 'deleted-user',
          purpose: 'email-verify',
        }),
      });

      await expect(service.verifyEmail('token')).rejects.toThrow(
        UnauthorizedException,
      );
    });
  });

  describe('resendVerificationEmail', () => {
    it('sends a fresh token to an unverified user', async () => {
      const { service, emailService, jwtService } = build({
        user: { id: 'user-1', email: 'a@b.com', isEmailVerified: false },
      });

      const result = await service.resendVerificationEmail('user-1');

      expect(jwtService.signAsync).toHaveBeenCalled();
      expect(emailService.sendVerificationEmail).toHaveBeenCalledWith(
        'a@b.com',
        'signed-token',
      );
      expect(result.message).toMatch(/sent/i);
    });

    /** No point re-sending, and it means one less inbox notification for
     * someone who already finished the flow. */
    it('no-ops for an already-verified user without sending mail', async () => {
      const { service, emailService } = build({
        user: { id: 'user-1', email: 'a@b.com', isEmailVerified: true },
      });

      const result = await service.resendVerificationEmail('user-1');

      expect(emailService.sendVerificationEmail).not.toHaveBeenCalled();
      expect(result.message).toMatch(/already verified/i);
    });
  });

  describe('touchLastLogin', () => {
    it('stamps lastLoginAt for the given user', async () => {
      const { service, usersRepository } = build();

      await service.touchLastLogin('user-1');

      expect(usersRepository.update).toHaveBeenCalledWith(
        'user-1',
        expect.objectContaining({ lastLoginAt: expect.any(Date) }),
      );
    });
  });
});

describe('AuthenticationService — sessions', () => {
  const user = {
    id: 'user-1',
    email: 'trader@example.com',
    role: 'basic',
    isEmailVerified: true,
  };

  function buildSessions() {
    const repository = fakeRefreshTokensRepository();
    const storage = new RefreshTokensService(repository as never);
    const usersRepository = {
      findOneBy: jest.fn().mockResolvedValue(user),
      update: jest.fn(),
    };
    // Tokens are plain JSON here: what matters is which stored row each one
    // names, not the signature.
    const jwtService = {
      signAsync: jest.fn(async (payload: object) => JSON.stringify(payload)),
      verifyAsync: jest.fn(async (token: string) => JSON.parse(token)),
    };
    const allowlist = { assertCanAuthenticate: jest.fn() };
    const businessAccess = { find: jest.fn().mockResolvedValue([]) };
    const service = new AuthenticationService(
      usersRepository as never,
      businessAccess as never,
      {} as never,
      storage as never,
      {} as never,
      jwtService as never,
      allowlist as never,
      {} as never,
      {
        secret: SECRET,
        accessTokenTtl: 3600,
        refreshTokenTtl: 30 * 24 * 60 * 60,
      } as never,
    );
    return { service, repository, usersRepository, allowlist };
  }

  it('keeps two devices signed in, each renewing on its own', async () => {
    const { service } = buildSessions();
    const laptop = await service.generateTokens(user as never);
    const phone = await service.generateTokens(user as never);

    const laptopNext = await service.refreshTokens({
      refreshToken: laptop.tokens.refreshToken,
    });
    const phoneNext = await service.refreshTokens({
      refreshToken: phone.tokens.refreshToken,
    });

    expect(laptopNext.authData.tokens.refreshToken).not.toBe(
      laptop.tokens.refreshToken,
    );
    // The renewed tokens renew again.
    await expect(
      service.refreshTokens({
        refreshToken: laptopNext.authData.tokens.refreshToken,
      }),
    ).resolves.toBeDefined();
    await expect(
      service.refreshTokens({
        refreshToken: phoneNext.authData.tokens.refreshToken,
      }),
    ).resolves.toBeDefined();
  });

  it('renews both of two simultaneous requests carrying the same token', async () => {
    const { service } = buildSessions();
    const session = await service.generateTokens(user as never);

    const [first, second] = await Promise.all([
      service.refreshTokens({ refreshToken: session.tokens.refreshToken }),
      service.refreshTokens({ refreshToken: session.tokens.refreshToken }),
    ]);

    expect(first.authData.tokens.accessToken).toBeDefined();
    expect(second.authData.tokens.accessToken).toBeDefined();
  });

  it('answers 401 to a token whose session was signed out', async () => {
    const { service } = buildSessions();
    const session = await service.generateTokens(user as never);
    const { sid } = JSON.parse(session.tokens.accessToken);

    await service.signOut(user.id, sid);

    await expect(
      service.refreshTokens({ refreshToken: session.tokens.refreshToken }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('signs out one device and leaves the other signed in', async () => {
    const { service } = buildSessions();
    const laptop = await service.generateTokens(user as never);
    const phone = await service.generateTokens(user as never);

    await service.signOut(user.id, JSON.parse(laptop.tokens.accessToken).sid);

    await expect(
      service.refreshTokens({ refreshToken: phone.tokens.refreshToken }),
    ).resolves.toBeDefined();
  });

  it('ends every session when signing out with a token that has no session id', async () => {
    const { service, repository } = buildSessions();
    await service.generateTokens(user as never);
    await service.generateTokens(user as never);

    await service.signOut(user.id);

    expect(repository.rows).toHaveLength(0);
  });

  it('does not report a database fault as a refused token', async () => {
    const { service, usersRepository } = buildSessions();
    const session = await service.generateTokens(user as never);
    usersRepository.findOneBy.mockRejectedValueOnce(new Error('db down'));

    await expect(
      service.refreshTokens({ refreshToken: session.tokens.refreshToken }),
    ).rejects.not.toBeInstanceOf(UnauthorizedException);
  });

  it('gives the renewal token a lifetime of 30 days', async () => {
    const { service, repository } = buildSessions();
    await service.generateTokens(user as never);

    const days =
      (repository.rows[0].expiresAt.getTime() - Date.now()) / 86_400_000;
    expect(Math.round(days)).toBe(30);
  });
});
