import {
  CURRENT_SCHEMA_VERSION,
  DomainError,
  upcast,
  UpcasterRegistry,
} from '../../src/ledger/domain';

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    if (err instanceof DomainError) return err.code;
    throw err;
  }
  return undefined;
}

describe('event schema versioning (upcasters)', () => {
  it('passes a current-version event through unchanged', () => {
    const payload = { reason: 'fraud review' };
    expect(
      upcast({ type: 'AccountBlocked', schemaVersion: 1, payload }),
    ).toEqual({ type: 'AccountBlocked', payload });
  });

  /**
   * Simulates two historical changes of HoldPlaced:
   *  v1 { amount: number in major units }  ->  v2 { amountMinor: string }
   *  v2 (no reference)                     ->  v3 { reference: 'legacy' }
   * A v1 event stored years ago must come out in the v3 shape.
   */
  const registry: UpcasterRegistry = {
    HoldPlaced: {
      1: (p: { holdId: string; amount: string; expiresAt: string }) => ({
        holdId: p.holdId,
        amountMinor: (BigInt(p.amount) * 100n).toString(),
        expiresAt: p.expiresAt,
      }),
      2: (p: object) => ({ ...p, reference: 'legacy' }),
    },
  };
  const versions = { ...CURRENT_SCHEMA_VERSION, HoldPlaced: 3 };

  it('chains upcasters so an old event reaches the current shape', () => {
    const stored = {
      type: 'HoldPlaced',
      schemaVersion: 1,
      payload: {
        holdId: 'h1',
        amount: '25',
        expiresAt: '2030-01-01T00:00:00.000Z',
      },
    };
    const frozen = JSON.stringify(stored);

    expect(upcast(stored, registry, versions)).toEqual({
      type: 'HoldPlaced',
      payload: {
        holdId: 'h1',
        amountMinor: '2500',
        expiresAt: '2030-01-01T00:00:00.000Z',
        reference: 'legacy',
      },
    });
    // The stored record is never rewritten.
    expect(JSON.stringify(stored)).toBe(frozen);
  });

  it('starts the chain at the stored version (v2 only needs the last step)', () => {
    expect(
      upcast(
        {
          type: 'HoldPlaced',
          schemaVersion: 2,
          payload: { holdId: 'h1', amountMinor: '1', expiresAt: 'x' },
        },
        registry,
        versions,
      ).payload,
    ).toEqual({
      holdId: 'h1',
      amountMinor: '1',
      expiresAt: 'x',
      reference: 'legacy',
    });
  });

  it('fails loudly when a step of the chain is missing', () => {
    expect(
      codeOf(() =>
        upcast(
          { type: 'HoldPlaced', schemaVersion: 1, payload: {} },
          {},
          versions,
        ),
      ),
    ).toBe('UNKNOWN_EVENT_VERSION');
  });

  it('refuses events written by a newer version of the service', () => {
    expect(
      codeOf(() =>
        upcast({ type: 'HoldPlaced', schemaVersion: 2, payload: {} }),
      ),
    ).toBe('UNKNOWN_EVENT_VERSION');
  });

  it.each([0, -1, 1.5])(
    'refuses an invalid schema version %s',
    (schemaVersion) => {
      expect(
        codeOf(() =>
          upcast({ type: 'HoldPlaced', schemaVersion, payload: {} }),
        ),
      ).toBe('UNKNOWN_EVENT_VERSION');
    },
  );

  it.each(['toString', '__proto__', 'constructor', 'hasOwnProperty'])(
    'refuses Object.prototype member %j as an event type',
    (type) => {
      expect(
        codeOf(() => upcast({ type, schemaVersion: 1, payload: {} })),
      ).toBe('UNKNOWN_EVENT_TYPE');
    },
  );

  it('gives upcasters a copy, so a mutating upcaster cannot alter the stored record', () => {
    const stored = { type: 'HoldPlaced', schemaVersion: 1, payload: { a: 1 } };
    const mutating: UpcasterRegistry = {
      HoldPlaced: {
        1: (p: { a: number }) => {
          p.a = 999;
          return p;
        },
      },
    };
    upcast(stored, mutating, { ...CURRENT_SCHEMA_VERSION, HoldPlaced: 2 });
    expect(stored.payload).toEqual({ a: 1 });
  });

  it('refuses an unknown event type', () => {
    expect(
      codeOf(() =>
        upcast({ type: 'MoneyPrinted', schemaVersion: 1, payload: {} }),
      ),
    ).toBe('UNKNOWN_EVENT_TYPE');
  });
});
