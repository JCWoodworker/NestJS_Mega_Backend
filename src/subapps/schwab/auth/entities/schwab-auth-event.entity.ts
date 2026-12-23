import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

export type SchwabAuthEventKind =
  /** The user finished Schwab's consent screen. Starts the 7-day clock. */
  | 'connected'
  /** Schwab answered a refresh with a refusal. The login is kept and retried. */
  | 'refresh_refused'
  /** A refresh got no usable answer: timeout, 5xx, network. */
  | 'refresh_failed'
  /** A refresh worked again after one of the two above. */
  | 'refresh_recovered'
  /** The stored login was given up on. The user has to reconnect. */
  | 'reauth_required';

/**
 * What happened to a user's Schwab login, and what Schwab said.
 *
 * Exists so "why did I have to reconnect" can be answered from the database.
 * Before this the only record was the dyno log, which is gone in a day.
 * `detail` is Schwab's status and error text. It never holds a token.
 */
@Entity('schwab_auth_events')
@Index('IDX_schwab_auth_events_user_created', ['userId', 'createdAt'])
export class SchwabAuthEvent {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', name: 'user_id' })
  userId: string;

  @Column({ type: 'varchar', length: 32 })
  kind: SchwabAuthEventKind;

  @Column({ type: 'text', nullable: true })
  detail: string | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt: Date;
}
