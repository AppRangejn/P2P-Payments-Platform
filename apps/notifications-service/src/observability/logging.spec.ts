import pino from 'pino';
import { Writable } from 'node:stream';
import { loggerParams } from './logging';

function capture() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(JSON.parse(String(chunk)));
      cb();
    },
  });
  return { lines, stream };
}

describe('logger configuration', () => {
  const opts = loggerParams('notifications-service')
    .pinoHttp as pino.LoggerOptions & {
    serializers?: {
      req: (req: Record<string, unknown>) => Record<string, unknown>;
    };
  };

  it('redacts credentials and tags the service', () => {
    const { lines, stream } = capture();
    const log = pino({ ...opts, level: 'info' }, stream);
    log.info(
      {
        req: {
          headers: {
            authorization: 'Bearer secret-token',
            cookie: 'sid=1',
            'idempotency-key': 'key-123',
            'x-correlation-id': 'c1',
          },
        },
      },
      'hello',
    );
    expect(lines[0].service).toBe('notifications-service');
    const headers = (lines[0].req as { headers: Record<string, string> })
      .headers;
    expect(headers.authorization).toBe('[redacted]');
    expect(headers.cookie).toBe('[redacted]');
    expect(headers['idempotency-key']).toBe('[redacted]');
    expect(headers['x-correlation-id']).toBe('c1');
    expect(JSON.stringify(lines[0])).not.toContain('secret-token');
  });

  it('never logs the request body or the query string', () => {
    const req = opts.serializers!.req({
      id: 1,
      method: 'POST',
      url: '/transfers?token=abc',
      headers: {},
      body: { amount: '10.00' },
    });
    expect(req.url).toBe('/transfers');
    expect(req).not.toHaveProperty('body');
  });
});
