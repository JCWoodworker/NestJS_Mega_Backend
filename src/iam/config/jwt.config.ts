import { registerAs } from '@nestjs/config';

/**
 * 30 days, and the shortest a renewal token is allowed to be.
 *
 * A setting below this is raised to it. Production and preprod set 7 days
 * (read 2026-12-23), and the default used to be 24 hours, the same as the
 * access token there: a renewal token that ends with the access token
 * leaves nothing to renew with.
 */
export const MIN_REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;

export default registerAs('jwt', () => {
  const parseWithDefault = (
    value: string | undefined,
    defaultValue: number,
  ): number => {
    const parsed = parseInt(value ?? '', 10);
    return isNaN(parsed) ? defaultValue : parsed;
  };

  return {
    secret: process.env.JWT_SECRET,
    audience: process.env.JWT_TOKEN_AUDIENCE,
    issuer: process.env.JWT_TOKEN_ISSUER,
    // Don't forget to use schema validation here instead of a default value
    // We want to be forced to set environment variables in production
    accessTokenTtl: parseWithDefault(process.env.JWT_ACCESS_TOKEN_TTL, 3600),
    refreshTokenTtl: Math.max(
      parseWithDefault(
        process.env.JWT_REFRESH_TOKEN_TTL,
        MIN_REFRESH_TOKEN_TTL_SECONDS,
      ),
      MIN_REFRESH_TOKEN_TTL_SECONDS,
    ),
  };
});
