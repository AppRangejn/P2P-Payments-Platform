import { randomUUID } from 'crypto';
import { TestSocket } from '../support/ws-client';
import {
  TestApp,
  TestTopics,
  createTestApp,
  createTopics,
  eventually,
  get,
} from './helpers';
import { TestProducer, statusPayload } from './producer';
import { USER_A, USER_B, USER_C } from '../support/tokens';

/**
 * End to end: Kafka event -> consumer (instance 1) -> Postgres + Redis
 * fan-out -> WebSocket of a user connected to ANOTHER instance (instance 2).
 */
describe('Realtime (integration: Kafka + Postgres + Redis + WebSocket)', () => {
  const producer = new TestProducer();
  let topics: TestTopics;
  let consumerApp: TestApp; // runs the consumer, no sockets used
  let socketApp: TestApp; // hosts the sockets (consumer disabled)
  const sockets: TestSocket[] = [];

  beforeAll(async () => {
    topics = await createTopics();
    await producer.connect();
    consumerApp = await createTestApp({ topics, consumer: true, redis: true });
    socketApp = await createTestApp({
      topics,
      redis: true,
      keepDatabase: true,
      issuer: consumerApp.issuer,
    });
  }, 60000);
  afterAll(async () => {
    sockets.forEach((s) => s.ws.terminate());
    await producer.disconnect();
    await socketApp?.close();
    await consumerApp?.close();
  });

  async function connect(userId: string): Promise<TestSocket> {
    const s = await TestSocket.open(socketApp.wsUrl);
    sockets.push(s);
    s.send({ type: 'auth', token: socketApp.tokenFor(userId) });
    await s.nextMessage(0);
    return s;
  }

  const completed = (
    transferId: string,
    owner: string,
    recipient: string | null,
  ) =>
    producer.envelope(
      'TransferCompleted',
      transferId,
      statusPayload({
        transferId,
        ownerId: owner,
        recipientUserId: recipient,
        credit: { amount: '9.20', currency: 'EUR' },
      }),
    );

  it('pushes to the owner and the recipient across instances, and to nobody else', async () => {
    const owner = await connect(USER_A);
    const recipient = await connect(USER_B);
    const stranger = await connect(USER_C);
    const transferId = randomUUID();
    await producer.send(
      topics.payments,
      transferId,
      completed(transferId, USER_A, USER_B),
    );

    await owner.until(() => owner.messages.length >= 3, 30000);
    await recipient.until(() => recipient.messages.length >= 2, 30000);
    const ownerTypes = owner.messages
      .slice(1)
      .map((m) => m.type)
      .sort();
    expect(ownerTypes).toEqual(['activity', 'transfer.status']);
    const status = owner.messages.find((m) => m.type === 'transfer.status');
    expect(status).toMatchObject({
      transferId,
      state: 'COMPLETED',
      terminal: true,
    });
    expect(recipient.messages[1]).toMatchObject({
      type: 'activity',
      item: {
        type: 'transfer.received',
        payload: { amount: '9.20', currency: 'EUR' },
      },
    });
    // The recipient does not get the sender's saga status; the stranger nothing.
    expect(recipient.messages.some((m) => m.type === 'transfer.status')).toBe(
      false,
    );
    await new Promise((r) => setTimeout(r, 300));
    expect(stranger.messages).toHaveLength(1); // only `ready`
  }, 60000);

  it('BalanceChanged reaches only the account owner', async () => {
    const owner = await connect(USER_A);
    const other = await connect(USER_B);
    await producer.send(
      topics.ledger,
      randomUUID(),
      producer.envelope('BalanceChanged', randomUUID(), {
        accountId: randomUUID(),
        ownerId: USER_A,
        currency: 'USD',
        postedMinor: '5000',
        heldMinor: '1000',
        availableMinor: '4000',
        streamVersion: 12,
        causes: [],
      }),
    );
    await owner.until(
      () => owner.messages.some((m) => m.type === 'balance.changed'),
      30000,
    );
    expect(
      owner.messages.find((m) => m.type === 'balance.changed'),
    ).toMatchObject({
      currency: 'USD',
      availableMinor: '4000',
      streamVersion: 12,
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(other.messages.some((m) => m.type === 'balance.changed')).toBe(
      false,
    );
  }, 60000);

  it('reconnect: resume replays exactly the rows missed while offline', async () => {
    const user = randomUUID();
    const first = await connect(user);
    const cursor = (first.messages[0] as { lastActivityId: string })
      .lastActivityId;
    first.ws.close();
    await first.closed();

    // Three transfers complete while the user is offline.
    const missed: string[] = [];
    for (let i = 0; i < 3; i++) {
      const id = randomUUID();
      missed.push(id);
      await producer.send(topics.payments, id, completed(id, user, null));
    }
    await eventually(
      async () => {
        const r = await get(
          socketApp.baseUrl,
          `/activity?after=${cursor}`,
          socketApp.tokenFor(user),
        );
        return r.body.items.length === 3 && r.body;
      },
      30000,
      'missed rows stored',
    );

    const again = await connect(user);
    again.send({ type: 'resume', afterId: cursor });
    const replay = (await again.nextMessage(1)) as {
      type: string;
      items: Array<{ transferId: string }>;
      hasMore: boolean;
    };
    expect(replay.type).toBe('replay');
    expect(replay.items.map((i) => i.transferId)).toEqual(missed);
    expect(replay.hasMore).toBe(false);

    // Resuming again from the new end replays nothing (no duplicates).
    const last = (replay.items as unknown as Array<{ id: string }>).at(-1)!.id;
    again.send({ type: 'resume', afterId: last });
    const empty = (await again.nextMessage(2)) as { items: unknown[] };
    expect(empty.items).toEqual([]);
  }, 60000);

  it("a socket with a token for user A can never read user B's feed via resume", async () => {
    const victim = randomUUID();
    const id = randomUUID();
    await producer.send(topics.payments, id, completed(id, victim, null));
    await eventually(
      async () =>
        (await get(socketApp.baseUrl, '/activity', socketApp.tokenFor(victim)))
          .body.items.length === 1,
      30000,
      'victim row',
    );
    const attacker = await connect(randomUUID());
    attacker.send({ type: 'resume', afterId: '0', userId: victim });
    // Extra fields make the message invalid (strict protocol): closed, nothing leaked.
    await expect(attacker.closed()).resolves.toBe(4400);
    expect(attacker.messages.some((m) => m.type === 'replay')).toBe(false);
  }, 60000);
});
