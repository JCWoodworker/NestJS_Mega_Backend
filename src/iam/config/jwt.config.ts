import { registerAs } from '@nestjs/config';

/**
 * 30 days, and the shortest a renewal token is allowed to be.
 *
 * The renewal token used to default to 24 hours, and production sets the
 * access token to 24 hours. Issued together with the same lifetime, they end
 * together: by the time the access token needs renewing, the token that
 * renews it has expired too, and the session ends a day after sign-in. A
 * setting below this is raised to it, so the renewal token always outlives
 * the access token.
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
