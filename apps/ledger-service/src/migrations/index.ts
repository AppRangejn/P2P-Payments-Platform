import { Baseline1765843200000 } from './1765843200000-baseline';
import { LedgerEventStore1765929600000 } from './1765929600000-ledger-event-store';
import { BackfillLegacyWallets1765929600001 } from './1765929600001-backfill-legacy-wallets';
import { OutboxRetentionIndex1765929600002 } from './1765929600002-outbox-retention-index';
import { LowercaseUserEmails1765929600003 } from './1765929600003-lowercase-user-emails';

/** Ordered list of all migrations (explicit, so it works under ts-jest and in dist). */
export const migrations = [
  Baseline1765843200000,
  LedgerEventStore1765929600000,
  BackfillLegacyWallets1765929600001,
  OutboxRetentionIndex1765929600002,
  LowercaseUserEmails1765929600003,
];
