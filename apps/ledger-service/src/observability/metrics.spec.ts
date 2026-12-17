import { MetricsController } from './metrics';

describe('MetricsController', () => {
  it('exposes default process metrics in Prometheus text format', async () => {
    const text = await new MetricsController().scrape();
    expect(text).toContain('process_cpu_user_seconds_total');
    expect(text).toContain('nodejs_eventloop_lag_seconds');
  });
});
