import { Transfers1766016000000 } from './1766016000000-transfers';
import { HoldExpiry1766102400000 } from './1766102400000-hold-expiry';
import { OutboxRetentionIndex1766188800000 } from './1766188800000-outbox-retention-index';
import { TransferTraceparent1766275200000 } from './1766275200000-transfer-traceparent';
import { SplitBills1766448000000 } from './1766448000000-split-bills';
import { RetriesExhaustedReason1766534400000 } from './1766534400000-retries-exhausted-reason';

/**
 * Ordered list of all migrations (explicit, so it works under ts-jest and in
 * dist).
 */
export const migrations: (new () => import('typeorm').MigrationInterface)[] = [
  Transfers1766016000000,
  HoldExpiry1766102400000,
  OutboxRetentionIndex1766188800000,
  TransferTraceparent1766275200000,
  SplitBills1766448000000,
  RetriesExhaustedReason1766534400000,
];
