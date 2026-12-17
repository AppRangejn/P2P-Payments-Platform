import {
  MetricsController,
  eventsConsumed,
  wsConnections,
} from '../../src/observability/metrics';

describe('MetricsController', () => {
  it('exposes consumer and websocket metrics in Prometheus text format', async () => {
    eventsConsumed.inc({
      topic: 'payments.events.v1',
      type: 'TransferCompleted',
      outcome: 'applied',
    });
    wsConnections.inc();
    const text = await new MetricsController().scrape();
    expect(text).toContain(
      'events_consumed_total{topic="payments.events.v1",type="TransferCompleted",outcome="applied"} 1',
    );
    expect(text).toContain('ws_connections 1');
    expect(text).toContain('process_cpu_user_seconds_total');
  });
});
