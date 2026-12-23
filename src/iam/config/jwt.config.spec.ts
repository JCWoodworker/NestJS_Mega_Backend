import jwtConfig from './jwt.config';

describe('JWT Config', () => {
  const OLD_ENV = process.env;

  beforeEach(() => {
    jest.resetModules();
    process.env = { ...OLD_ENV };
  });

  afterAll(() => {
    process.env = OLD_ENV;
  });

  it('should load all JWT configuration values from environment', () => {
    process.env.JWT_SECRET = 'test-secret';
    process.env.JWT_TOKEN_AUDIENCE = 'test-audience';
    process.env.JWT_TOKEN_ISSUER = 'test-issuer';
    process.env.JWT_ACCESS_TOKEN_TTL = '7200';
    process.env.JWT_REFRESH_TOKEN_TTL = '5184000';

    const config = jwtConfig();

    expect(config).toEqual({
      secret: 'test-secret',
      audience: 'test-audience',
      issuer: 'test-issuer',
      accessTokenTtl: 7200,
      refreshTokenTtl: 5184000,
    });
  });

  it('should use default values for TTL when environment variables are not set', () => {
    delete process.env.JWT_ACCESS_TOKEN_TTL;
    delete process.env.JWT_REFRESH_TOKEN_TTL;

    const config = jwtConfig();

    expect(config.accessTokenTtl).toBe(3600); // Default 1 hour
    expect(config.refreshTokenTtl).toBe(2592000); // Default 30 days
  });

  it('should handle invalid TTL values by using defaults', () => {
    process.env.JWT_ACCESS_TOKEN_TTL = 'invalid';
    process.env.JWT_REFRESH_TOKEN_TTL = 'invalid';

    const config = jwtConfig();

    expect(config.accessTokenTtl).toBe(3600);
    expect(config.refreshTokenTtl).toBe(2592000);
  });

  it('should allow empty values for optional fields', () => {
    // Clear all JWT-related environment variables
    delete process.env.JWT_SECRET;
    delete process.env.JWT_TOKEN_AUDIENCE;
    delete process.env.JWT_TOKEN_ISSUER;
    delete process.env.JWT_ACCESS_TOKEN_TTL;
    delete process.env.JWT_REFRESH_TOKEN_TTL;

    const config = jwtConfig();

    expect(config).toEqual({
      secret: undefined,
      audience: undefined,
      issuer: undefined,
      accessTokenTtl: 3600,
      refreshTokenTtl: 2592000,
    });
  });

  it('raises a renewal lifetime shorter than 30 days to 30 days', () => {
    process.env.JWT_ACCESS_TOKEN_TTL = '86400';
    process.env.JWT_REFRESH_TOKEN_TTL = '86400';

    const config = jwtConfig();

    expect(config.accessTokenTtl).toBe(86400);
    expect(config.refreshTokenTtl).toBe(2592000);
  });

  it('should parse numeric strings as integers for TTL values', () => {
    process.env.JWT_ACCESS_TOKEN_TTL = '7200';
    process.env.JWT_REFRESH_TOKEN_TTL = '5184000';

    const config = jwtConfig();

    expect(typeof config.accessTokenTtl).toBe('number');
    expect(typeof config.refreshTokenTtl).toBe('number');
    expect(config.accessTokenTtl).toBe(7200);
    expect(config.refreshTokenTtl).toBe(5184000);
  });
});
