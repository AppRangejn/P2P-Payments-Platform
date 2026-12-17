import { context, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { TracerProvider } from '@opentelemetry/sdk-trace';
import { DataSource } from 'typeorm';
import { withSpan } from '../../src/observability/trace-context';
import { WalletsService } from '../../src/wallets/wallets.service';
import { createTestApp, createWallet, registerUser, TestApp } from './helpers';

/**
 * ADR 0008: the outbox row stores the trace context of the request that
 * caused the change, and the relay forwards it as a Kafka header (already
 * covered by outbox-envelope tests), so a consumer joins the same trace.
 */
describe('Ledger outbox trace context (integration)', () => {
  const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
  const PARENT = `00-${TRACE_ID}-00f067aa0ba902b7-01`;
  const provider = new TracerProvider();
  let t: TestApp;
  let ds: DataSource;

  beforeAll(async () => {
    context.setGlobalContextManager(
      new AsyncLocalStorageContextManager().enable(),
    );
    trace.setGlobalTracerProvider(provider);
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());
    t = await createTestApp();
    ds = t.app.get(DataSource);
  });
  afterAll(async () => {
    await t?.app.close();
    context.disable();
    trace.disable();
    propagation.disable();
    await provider.shutdown();
  });

  it('stores the active trace on BalanceChanged rows and none when untraced', async () => {
    const token = await registerUser(t.baseUrl);
    const walletId = await createWallet(t.baseUrl, token);
    const [{ owner_id: ownerId }] = await ds.query(
      `SELECT owner_id FROM account_balances WHERE account_id = $1`,
      [walletId],
    );
    const wallets = t.app.get(WalletsService);

    await withSpan('test.request', PARENT, {}, () =>
      wallets.deposit(walletId, ownerId, '5.00', {
        correlationId: '9b2f1c7e-0000-4000-8000-00000000abcd',
      }),
    );
    await wallets.deposit(walletId, ownerId, '1.00', {
      correlationId: '9b2f1c7e-0000-4000-8000-00000000abce',
    });

    const rows = await ds.query(
      `SELECT headers FROM outbox
        WHERE message_key = $1 AND type = 'BalanceChanged' ORDER BY id`,
      [walletId],
    );
    expect(rows).toHaveLength(2);
    expect(rows[0].headers.traceparent).toMatch(
      new RegExp(`^00-${TRACE_ID}-[0-9a-f]{16}-0[01]$`),
    );
    // Untraced work must not invent a context (no active span).
    expect(rows[1].headers).toEqual({});
  });
});
