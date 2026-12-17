import {
  MetricsController,
  sagaStepDuration,
  transfersFinished,
} from './metrics';

describe('MetricsController', () => {
  it('exposes saga metrics in Prometheus text format', async () => {
    sagaStepDuration.observe({ step: 'hold', outcome: 'ok' }, 0.02);
    transfersFinished.inc({ state: 'COMPLETED' });
    const text = await new MetricsController().scrape();
    expect(text).toContain('saga_step_duration_seconds_bucket');
    expect(text).toContain('transfers_finished_total{state="COMPLETED"} 1');
    expect(text).toContain('process_cpu_user_seconds_total');
  });
});
