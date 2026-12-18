import {
  Column,
  Entity,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { User } from '../../auth/entities/user.entity';

// Legacy, read-only: after the event-sourcing refactor the data lives in the
// ledger (account_balances + events); the backfill migration renamed the
// table to `wallets_legacy`. Kept only because the starter's User entity
// declares the relation (auth module stays untouched).
@Entity('wallets_legacy')
export class Wallet {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @ManyToOne(() => User, (user) => user.wallets)
  owner: User;

  @Column()
  ownerId: string;

  @Column({ default: 'USD' })
  currency: string;

  // NOTE (starter code): the balance is stored as a plain field that is
  // updated directly. This is a deliberate simplification of the starter
  // project; the ledger's event-sourced projection (CQRS) supersedes it.
  @Column('numeric', { precision: 18, scale: 2, default: 0 })
  balance: string;
}
