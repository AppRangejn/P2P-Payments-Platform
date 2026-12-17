import { Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { LiveMessage, Targeted } from '../events/live-message';

/** Where the consumer hands live messages after the database commit. */
export const LIVE_PUBLISHER = Symbol('LIVE_PUBLISHER');

export interface LivePublisher {
  /** Best effort: the feed row is already committed, clients catch up on reconnect. */
  publish(items: Targeted[]): Promise<void>;
}

/** Called with messages for a user that has sockets on THIS instance. */
export type Deliver = (userId: string, message: LiveMessage) => void;

/**
 * Cross-instance fan-out (ADR 0002). A Redis channel per user; an instance
 * subscribes while (and only while) it holds a socket of that user, so Redis
 * traffic scales with connected users, not with all events.
 */
export interface FanOut extends LivePublisher {
  setDeliver(deliver: Deliver): void;
  subscribe(userId: string): Promise<void>;
  unsubscribe(userId: string): Promise<void>;
  close(): Promise<void>;
}

const CHANNEL_PREFIX = 'notif:user:';

/** Single process: publish straight to the local sockets. */
export class LocalFanOut implements FanOut {
  private deliver: Deliver = () => undefined;
  setDeliver(deliver: Deliver): void {
    this.deliver = deliver;
  }
  async publish(items: Targeted[]): Promise<void> {
    for (const { userId, message } of items) this.deliver(userId, message);
  }
  async subscribe(): Promise<void> {}
  async unsubscribe(): Promise<void> {}
  async close(): Promise<void> {}
}

export class RedisFanOut implements FanOut {
  private readonly logger = new Logger('RedisFanOut');
  private deliver: Deliver = () => undefined;

  constructor(
    private readonly pub: Redis,
    private readonly sub: Redis,
  ) {
    // The subscriber connection delivers every message of every channel.
    this.sub.on('message', (channel: string, payload: string) => {
      if (!channel.startsWith(CHANNEL_PREFIX)) return;
      try {
        this.deliver(
          channel.slice(CHANNEL_PREFIX.length),
          JSON.parse(payload) as LiveMessage,
        );
      } catch {
        this.logger.warn('dropped an unparsable live message');
      }
    });
    // ioredis reconnects by itself; errors must not crash the process.
    for (const c of [this.pub, this.sub]) {
      c.on('error', (err: Error) =>
        this.logger.warn(`Redis error: ${err.message}`),
      );
    }
  }

  setDeliver(deliver: Deliver): void {
    this.deliver = deliver;
  }

  async publish(items: Targeted[]): Promise<void> {
    await Promise.all(
      items.map(({ userId, message }) =>
        this.pub.publish(CHANNEL_PREFIX + userId, JSON.stringify(message)),
      ),
    );
  }

  async subscribe(userId: string): Promise<void> {
    await this.sub.subscribe(CHANNEL_PREFIX + userId);
  }

  async unsubscribe(userId: string): Promise<void> {
    await this.sub.unsubscribe(CHANNEL_PREFIX + userId);
  }

  async close(): Promise<void> {
    await Promise.allSettled([this.pub.quit(), this.sub.quit()]);
  }
}
