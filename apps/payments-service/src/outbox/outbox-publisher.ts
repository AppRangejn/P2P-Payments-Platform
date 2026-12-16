import { OutboundMessage } from './outbox-envelope';

export const OUTBOX_PUBLISHER = Symbol('OUTBOX_PUBLISHER');

/**
 * Port between the relay and the broker. The relay depends on this, not on
 * the Kafka client, so the native client is loaded only where the relay runs
 * and the relay logic is testable with a fake.
 */
export interface OutboxPublisher {
  /**
   * Resolves only when the broker acknowledged every message (acks=all);
   * rejects otherwise. Messages of one key are delivered in array order.
   */
  publish(messages: OutboundMessage[]): Promise<void>;
  /** Flushes and disconnects. Safe to call when never connected. */
  close(): Promise<void>;
}
