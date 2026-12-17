import { ServiceUnavailableException } from '@nestjs/common';
import { HealthController } from '../src/health.controller';

describe('HealthController', () => {
  it('answers ok when the database responds to SELECT 1', async () => {
    const query = jest.fn().mockResolvedValue([{ '?column?': 1 }]);
    const res = await new HealthController({ query } as never).check();
    expect(res.status).toBe('ok');
    expect(query).toHaveBeenCalledWith('SELECT 1');
  });

  it('answers 503 (not 200, not a leaked driver error) when the database is down', async () => {
    const query = jest.fn().mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.5:5432'));
    const err = await new HealthController({ query } as never).check().catch((e) => e);
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(JSON.stringify(err.getResponse())).not.toContain('ECONNREFUSED');
  });

  it('answers 503 when the database hangs instead of waiting forever', async () => {
    const query = jest.fn().mockReturnValue(new Promise(() => undefined));
    const ctl = new HealthController({ query } as never, 50);
    await expect(ctl.check()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
