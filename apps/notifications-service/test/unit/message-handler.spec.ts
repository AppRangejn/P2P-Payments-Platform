import { PermanentError } from '../../src/events/envelope';
import { Targeted } from '../../src/events/live-message';
import { Processed } from '../../src/consumer/event-processor';
import {
  Delivery,
  MessageHandler,
  retryDelayMs,
} from '../../src/consumer/message-handler';

const delivery: Delivery = {
  topic: 'payments.events.v1',
  partition: 0,
  offset: '41',
  key: 'k',
  value: Buffer.from('{}'),
  headers: { 'event-id': 'e1' },
};
const applied: Processed = {
  outcome: 'applied',
  type: 'TransferCompleted',
  live: [],
};
const oneLive: Targeted[] = [
  { userId: 'u', message: { type: 'balance.changed' } as never },
];

function make(opts: {
  process: jest.Mock;
  dlq?: jest.Mock;
  publish?: jest.Mock;
  stopAfterSleeps?: number;
}) {
  let sleeps = 0;
  const sleep = jest.fn(async () => {
    sleeps++;
  });
  const dlq = opts.dlq ?? jest.fn().mockResolvedValue(undefined);
  const publish = opts.publish ?? jest.fn().mockResolvedValue(undefined);
  const handler = new MessageHandler(
    { process: opts.process },
    { send: dlq },
    { publish },
    () => opts.stopAfterSleeps !== undefined && sleeps >= opts.stopAfterSleeps,
    { maxDelayMs: 1000, sleep, random: () => 0.5, publishTimeoutMs: 50 },
  );
  return { handler, dlq, publish, sleep };
}

describe('MessageHandler', () => {
  it('once stopping, later messages are aborted without being processed', async () => {
    const process = jest.fn().mockResolvedValue(applied);
    const { handler } = make({ process, stopAfterSleeps: 0 });
    await expect(handler.handle(delivery)).resolves.toBe('aborted');
    expect(process).not.toHaveBeenCalled();
  });

  it('done after a successful process; live messages are published once', async () => {
    const process = jest.fn().mockResolvedValue({ ...applied, live: oneLive });
    const { handler, publish, dlq } = make({ process });
    await expect(handler.handle(delivery)).resolves.toBe('done');
    expect(process).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith(oneLive);
    expect(dlq).not.toHaveBeenCalled();
  });

  it('a transient failure is retried on the SAME message until it succeeds (never skipped)', async () => {
    const process = jest
      .fn()
      .mockRejectedValueOnce(new Error('db down'))
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValue(applied);
    const { handler, sleep, dlq } = make({ process });
    await expect(handler.handle(delivery)).resolves.toBe('done');
    expect(process).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(dlq).not.toHaveBeenCalled();
  });

  it('a permanent error goes to the DLQ with its reason and the offset may be committed', async () => {
    const process = jest
      .fn()
      .mockRejectedValue(new PermanentError('bad', 'invalid_payload'));
    const { handler, dlq } = make({ process });
    await expect(handler.handle(delivery)).resolves.toBe('done');
    expect(process).toHaveBeenCalledTimes(1); // not retried
    expect(dlq).toHaveBeenCalledWith(delivery, 'invalid_payload', 'bad');
  });

  it('an unavailable DLQ is retried: a poison message is neither lost nor skipped', async () => {
    const process = jest
      .fn()
      .mockRejectedValue(new PermanentError('bad', 'invalid_json'));
    const dlq = jest
      .fn()
      .mockRejectedValueOnce(new Error('kafka down'))
      .mockResolvedValue(undefined);
    const { handler } = make({ process, dlq });
    await expect(handler.handle(delivery)).resolves.toBe('done');
    expect(dlq).toHaveBeenCalledTimes(2);
  });

  it('while stopping, a transient failure aborts WITHOUT a verdict to commit', async () => {
    const process = jest.fn().mockRejectedValue(new Error('db down'));
    const { handler } = make({ process, stopAfterSleeps: 1 });
    await expect(handler.handle(delivery)).resolves.toBe('aborted');
  });

  it('a failing or hanging live push never blocks or fails the message', async () => {
    const process = jest.fn().mockResolvedValue({ ...applied, live: oneLive });
    const failing = make({
      process,
      publish: jest.fn().mockRejectedValue(new Error('redis down')),
    });
    await expect(failing.handler.handle(delivery)).resolves.toBe('done');
    const hanging = make({
      process,
      publish: jest.fn(() => new Promise<void>(() => undefined)),
    });
    await expect(hanging.handler.handle(delivery)).resolves.toBe('done');
  });

  it('does not publish anything for a duplicate', async () => {
    const process = jest.fn().mockResolvedValue({
      outcome: 'duplicate',
      type: 'TransferCompleted',
      live: [],
    });
    const { handler, publish } = make({ process });
    await handler.handle(delivery);
    expect(publish).not.toHaveBeenCalled();
  });
});

describe('retryDelayMs', () => {
  it('grows exponentially, is capped, jittered and always positive', () => {
    expect(retryDelayMs(0, 1000, () => 0.999)).toBeLessThanOrEqual(200);
    expect(retryDelayMs(3, 1000, () => 0.999)).toBeLessThanOrEqual(1000);
    expect(retryDelayMs(50, 1000, () => 0.999)).toBeLessThanOrEqual(1000);
    expect(retryDelayMs(5, 1000, () => 0)).toBeGreaterThanOrEqual(1);
  });
});
