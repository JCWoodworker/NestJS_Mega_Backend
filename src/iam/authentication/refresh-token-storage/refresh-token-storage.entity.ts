import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * One row per signed-in device.
 *
 * This used to be one row per user, so signing in on a phone ended the
 * session on the laptop, and two tabs renewing at the same moment signed
 * each other out.
 */
@Entity()
export class RefreshTokens {
  @PrimaryGeneratedColumn()
  id: number;

  @Index('IDX_refresh_tokens_userId')
  @Column()
  userId: string;

  @Index('UQ_refresh_tokens_tokenId', { unique: true })
  @Column()
  tokenId: string;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  createdAt: Date;

  /** Null on rows written before this column existed. */
  @Column({ type: 'timestamptz', nullable: true })
  expiresAt: Date | null;

  /**
   * Set when this token was exchanged for a new one. The row is kept for a
   * short grace period so a second request that was already on its way with
   * the same token is renewed too instead of being signed out.
   */
  @Column({ type: 'timestamptz', nullable: true })
  replacedAt: Date | null;
}
