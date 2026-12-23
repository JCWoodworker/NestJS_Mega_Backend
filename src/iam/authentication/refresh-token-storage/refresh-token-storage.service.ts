import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { RefreshTokens } from '@iam/authentication/refresh-token-storage/refresh-token-storage.entity';

/**
 * How long a token that has just been exchanged still renews.
 *
 * Two tabs, or a socket reconnect and a REST call, can send the same token
 * within the same second. Without this the slower one was answered 401 and
 * the browser signed the user out.
 */
export const REPLACED_TOKEN_GRACE_MS = 60_000;

/** Signed-in devices kept per user. The oldest is dropped past this. */
export const MAX_SESSIONS_PER_USER = 10;

@Injectable()
export class RefreshTokensService {
  constructor(
    @InjectRepository(RefreshTokens)
    private readonly refreshTokensRepository: Repository<RefreshTokens>,
  ) {}

  /** Stores the token for a new session, or for the next step of one. */
  async insertRefreshToken(
    userId: string,
    tokenId: string,
    expiresAt: Date,
  ): Promise<void> {
    await this.refreshTokensRepository.insert({ userId, tokenId, expiresAt });
    await this.prune(userId);
  }

  /**
   * Spends a token. True when the caller may be given a new pair.
   *
   * A token that was already spent is still accepted inside the grace
   * period. After that its row is gone and it is refused.
   */
  async redeemRefreshToken(userId: string, tokenId: string): Promise<boolean> {
    const row = await this.refreshTokensRepository.findOneBy({
      userId,
      tokenId,
    });
    if (!row) {
      return false;
    }
    if (row.replacedAt) {
      return Date.now() - row.replacedAt.getTime() <= REPLACED_TOKEN_GRACE_MS;
    }
    await this.refreshTokensRepository.update(
      { id: row.id },
      { replacedAt: new Date() },
    );
    return true;
  }

  /** Ends one device's session. */
  async invalidateSession(userId: string, tokenId: string): Promise<void> {
    await this.refreshTokensRepository.delete({ userId, tokenId });
  }

  /** Ends every session for the user: lock, delete, admin sign-out. */
  async invalidateRefreshToken(userId: string): Promise<void> {
    await this.refreshTokensRepository.delete({ userId });
  }

  /**
   * Removes rows that can no longer renew anything, then the oldest
   * sessions past the per-user limit.
   */
  private async prune(userId: string): Promise<void> {
    const rows = await this.refreshTokensRepository.find({
      where: { userId },
      order: { id: 'DESC' },
    });
    const now = Date.now();
    const stale: number[] = [];
    let live = 0;
    for (const row of rows) {
      const expired = row.expiresAt != null && row.expiresAt.getTime() <= now;
      const replacedLongAgo =
        row.replacedAt != null &&
        now - row.replacedAt.getTime() > REPLACED_TOKEN_GRACE_MS;
      if (expired || replacedLongAgo) {
        stale.push(row.id);
        continue;
      }
      if (row.replacedAt) {
        continue;
      }
      live += 1;
      if (live > MAX_SESSIONS_PER_USER) {
        stale.push(row.id);
      }
    }
    if (stale.length) {
      await this.refreshTokensRepository.delete(stale);
    }
  }
}
