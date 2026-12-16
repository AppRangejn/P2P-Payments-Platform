import {
  decideCaptureTransfer,
  decideExpireHold,
  decidePlaceHold,
  decideReleaseHold,
} from '../../src/ledger/application/hold-commands';
import {
  HoldRecord,
  HoldStatus,
  UnitOfWork,
} from '../../src/ledger/application/unit-of-work';
import {
  AccountKind,
  AccountState,
  Currency,
  DomainError,
  DomainErrorCode,
  postingOf,
} from '../../src/ledger/domain';

/**
 * Pure decisions of the internal hold API (ADR 0004): ownership, the
 * outcome-idempotent release, and capture as ONE zero-sum journal entry.
 */
const NOW = new Date('2026-12-16T12:00:00.000Z');
const LATER = new Date('2026-12-16T12:15:00.000Z');
const ALICE = 'user-alice';
const BOB = 'user-bob';
const HOLD = 'hold-1';

function account(
  accountId: string,
  opts: {
    kind?: AccountKind;
    owner?: string | null;
    currency?: Currency;
    posted?: bigint;
    hold?: bigint;
    status?: 'active' | 'blocked';
  } = {},
): AccountState {
  const hold = opts.hold ?? 0n;
  return {
    accountId,
    kind: opts.kind ?? 'user',
    currency: opts.currency ?? 'USD',
    ownerId: opts.owner === undefined ? ALICE : opts.owner,
    status: opts.status ?? 'active',
    postedMinor: opts.posted ?? 0n,
    heldMinor: hold,
    activeHolds: new Map(
      hold > 0n
        ? [[HOLD, { amountMinor: hold, expiresAt: LATER, reference: 't-1' }]]
        : [],
    ),
    version: 2,
  };
}

const sender = (hold = 5000n, extra: Parameters<typeof account>[1] = {}) =>
  account('acc-alice', { posted: 10000n, hold, ...extra });
const recipient = (extra: Parameters<typeof account>[1] = {}) =>
  account('acc-bob', { owner: BOB, ...extra });
const fx = (id: string, currency: Currency) =>
  account(id, { kind: 'fx', owner: null, currency });

function holdRecord(status: HoldStatus = 'active'): HoldRecord {
  return { holdId: HOLD, accountId: 'acc-alice', status };
}

function codeOf(fn: () => unknown): DomainErrorCode | undefined {
  try {
    fn();
  } catch (err) {
    if (err instanceof DomainError) return err.code;
    throw err;
  }
  return undefined;
}

/** Signed sum of the postings per currency; every entry must net to zero. */
function sumsByCurrency(uow: UnitOfWork): Map<string, bigint> {
  const sums = new Map<string, bigint>();
  for (const { event } of uow.appended) {
    const p = postingOf(event);
    if (p) sums.set(p.currency, (sums.get(p.currency) ?? 0n) + p.amountMinor);
  }
  return sums;
}

describe('internal hold decisions', () => {
  describe('place', () => {
    const input = {
      actorUserId: ALICE,
      holdId: 'hold-new',
      accountId: 'acc-alice',
      currency: 'USD' as Currency,
      amountMinor: 3000n,
      expiresAt: LATER,
      reference: 'transfer:1',
      now: NOW,
    };

    it('reserves money on the actor own account', () => {
      const uow = new UnitOfWork([sender(0n)]);
      const view = decidePlaceHold(uow, input);
      expect(view).toEqual({
        holdId: 'hold-new',
        accountId: 'acc-alice',
        status: 'active',
        amount: '30.00',
        currency: 'USD',
      });
      expect(uow.require('acc-alice').heldMinor).toBe(3000n);
      expect(uow.postings()).toEqual([]); // a hold moves no money
    });

    it('answers 404-style for a foreign, system or unknown account', () => {
      expect(
        codeOf(() =>
          decidePlaceHold(new UnitOfWork([sender(0n)]), {
            ...input,
            actorUserId: BOB,
          }),
        ),
      ).toBe('ACCOUNT_NOT_FOUND');
      expect(
        codeOf(() =>
          decidePlaceHold(
            new UnitOfWork([account('acc-alice', { kind: 'fx', owner: null })]),
            input,
          ),
        ),
      ).toBe('ACCOUNT_NOT_FOUND');
      expect(codeOf(() => decidePlaceHold(new UnitOfWork([]), input))).toBe(
        'ACCOUNT_NOT_FOUND',
      );
    });

    it('rejects a reused hold id, a wrong currency and too little money', () => {
      expect(
        codeOf(() =>
          decidePlaceHold(
            new UnitOfWork(
              [sender(0n)],
              [{ ...holdRecord('released'), holdId: 'hold-new' }],
            ),
            input,
          ),
        ),
      ).toBe('HOLD_ALREADY_EXISTS');
      expect(
        codeOf(() =>
          decidePlaceHold(new UnitOfWork([sender(0n)]), {
            ...input,
            currency: 'EUR',
          }),
        ),
      ).toBe('CURRENCY_MISMATCH');
      expect(
        codeOf(() => decidePlaceHold(new UnitOfWork([sender(8000n)]), input)),
      ).toBe('INSUFFICIENT_FUNDS'); // 100.00 posted, 80.00 already held
    });
  });

  describe('release', () => {
    const input = {
      actorUserId: ALICE,
      holdId: HOLD,
      reason: 'saga_compensation',
    };

    it('gives reserved money back', () => {
      const uow = new UnitOfWork([sender()], [holdRecord()]);
      expect(decideReleaseHold(uow, input)).toEqual({
        holdId: HOLD,
        status: 'released',
      });
      expect(uow.require('acc-alice').heldMinor).toBe(0n);
    });

    it.each(['released', 'expired'] as const)(
      'is a no-op success for an already %s hold (retry with a new key)',
      (status) => {
        const uow = new UnitOfWork([sender(0n)], [holdRecord(status)]);
        expect(decideReleaseHold(uow, input)).toEqual({ holdId: HOLD, status });
        expect(uow.appended).toHaveLength(0);
      },
    );

    it('refuses to report a captured hold as released', () => {
      const uow = new UnitOfWork([sender(0n)], [holdRecord('captured')]);
      expect(codeOf(() => decideReleaseHold(uow, input))).toBe(
        'HOLD_ALREADY_CAPTURED',
      );
    });

    it('hides unknown and foreign holds the same way', () => {
      expect(
        codeOf(() => decideReleaseHold(new UnitOfWork([sender()]), input)),
      ).toBe('HOLD_NOT_FOUND');
      expect(
        codeOf(() =>
          decideReleaseHold(new UnitOfWork([sender()], [holdRecord()]), {
            ...input,
            actorUserId: BOB,
          }),
        ),
      ).toBe('HOLD_NOT_FOUND');
    });
  });

  describe('capture', () => {
    const base = {
      actorUserId: ALICE,
      holdId: HOLD,
      entryId: 'entry-1',
      recipientId: 'acc-bob',
      now: NOW,
    };

    it('moves exactly the held amount to the recipient in one zero-sum entry', () => {
      const uow = new UnitOfWork([sender(), recipient()], [holdRecord()]);
      const view = decideCaptureTransfer(uow, base);
      expect(view.debited).toEqual({
        accountId: 'acc-alice',
        amount: '50.00',
        currency: 'USD',
      });
      expect(view.credited).toEqual({
        accountId: 'acc-bob',
        amount: '50.00',
        currency: 'USD',
      });
      expect(uow.require('acc-alice')).toMatchObject({
        postedMinor: 5000n,
        heldMinor: 0n,
      });
      expect(uow.require('acc-bob').postedMinor).toBe(5000n);
      expect(sumsByCurrency(uow)).toEqual(new Map([['USD', 0n]]));
      expect(() => uow.postings()).not.toThrow(); // the real gate agrees
      expect(new Set(uow.postings().map((p) => p.entryId))).toEqual(
        new Set(['entry-1']),
      );
    });

    it('converts through the fx accounts with zero per currency', () => {
      const uow = new UnitOfWork(
        [
          sender(),
          recipient({ currency: 'UAH' }),
          fx('fx-usd', 'USD'),
          fx('fx-uah', 'UAH'),
        ],
        [holdRecord()],
      );
      const view = decideCaptureTransfer(uow, {
        ...base,
        credit: { amountMinor: 206250n, currency: 'UAH', rate: '41.25' },
        fxSenderSideId: 'fx-usd',
        fxRecipientSideId: 'fx-uah',
      });
      expect(view.credited).toEqual({
        accountId: 'acc-bob',
        amount: '2062.50',
        currency: 'UAH',
      });
      expect(uow.require('fx-usd').postedMinor).toBe(5000n);
      expect(uow.require('fx-uah').postedMinor).toBe(-206250n);
      expect(uow.require('acc-bob').postedMinor).toBe(206250n);
      expect(sumsByCurrency(uow)).toEqual(
        new Map([
          ['USD', 0n],
          ['UAH', 0n],
        ]),
      );
      expect(uow.postings()).toHaveLength(4);
    });

    it.each<
      [
        string,
        () => UnitOfWork,
        Partial<Parameters<typeof decideCaptureTransfer>[1]>,
        DomainErrorCode,
      ]
    >([
      [
        'blocked recipient',
        () =>
          new UnitOfWork(
            [sender(), recipient({ status: 'blocked' })],
            [holdRecord()],
          ),
        {},
        'ACCOUNT_BLOCKED',
      ],
      [
        'unknown recipient',
        () => new UnitOfWork([sender()], [holdRecord()]),
        {},
        'ACCOUNT_NOT_FOUND',
      ],
      [
        'system recipient',
        () => new UnitOfWork([sender(), fx('acc-bob', 'USD')], [holdRecord()]),
        {},
        'ACCOUNT_NOT_FOUND',
      ],
      [
        'currency mismatch without conversion',
        () =>
          new UnitOfWork(
            [sender(), recipient({ currency: 'EUR' })],
            [holdRecord()],
          ),
        {},
        'CURRENCY_MISMATCH',
      ],
      [
        'conversion into the same currency',
        () =>
          new UnitOfWork(
            [sender(), recipient(), fx('fx-a', 'USD'), fx('fx-b', 'USD')],
            [holdRecord()],
          ),
        {
          credit: { amountMinor: 5000n, currency: 'USD', rate: '1' },
          fxSenderSideId: 'fx-a',
          fxRecipientSideId: 'fx-b',
        },
        'CURRENCY_MISMATCH',
      ],
      [
        'transfer to itself',
        () => new UnitOfWork([sender()], [holdRecord()]),
        { recipientId: 'acc-alice' },
        'SAME_ACCOUNT',
      ],
      [
        'already captured hold',
        () =>
          new UnitOfWork([sender(0n), recipient()], [holdRecord('captured')]),
        {},
        'HOLD_ALREADY_CAPTURED',
      ],
      [
        'released hold',
        () =>
          new UnitOfWork([sender(0n), recipient()], [holdRecord('released')]),
        {},
        'HOLD_NOT_ACTIVE',
      ],
      [
        'foreign hold',
        () => new UnitOfWork([sender(), recipient()], [holdRecord()]),
        { actorUserId: BOB },
        'HOLD_NOT_FOUND',
      ],
    ])('rejects %s', (_name, makeUow, override, code) => {
      const uow = makeUow();
      expect(
        codeOf(() => decideCaptureTransfer(uow, { ...base, ...override })),
      ).toBe(code);
    });

    // Money-safety review: an abandoned saga's late retry must not move money.
    it('refuses to capture a hold past its expiry, even before the expiry job ran', () => {
      const uow = new UnitOfWork([sender(), recipient()], [holdRecord()]);
      expect(
        codeOf(() => decideCaptureTransfer(uow, { ...base, now: LATER })),
      ).toBe('HOLD_EXPIRED');
      // ...and the compensation still works for it.
      expect(
        decideReleaseHold(uow, {
          actorUserId: ALICE,
          holdId: HOLD,
          reason: 'saga_timeout',
        }).status,
      ).toBe('released');
    });

    it.each([
      ['an inverted rate', '206250', '0.0242'],
      ['major units sent as minor', '2062', '41.25'],
      ['off by one minor unit', '206251', '41.25'],
    ])(
      'rejects a converted credit that does not match the rate (%s)',
      (_name, amount, rate) => {
        const uow = new UnitOfWork(
          [
            sender(),
            recipient({ currency: 'UAH' }),
            fx('fx-usd', 'USD'),
            fx('fx-uah', 'UAH'),
          ],
          [holdRecord()],
        );
        expect(
          codeOf(() =>
            decideCaptureTransfer(uow, {
              ...base,
              credit: { amountMinor: BigInt(amount), currency: 'UAH', rate },
              fxSenderSideId: 'fx-usd',
              fxRecipientSideId: 'fx-uah',
            }),
          ),
        ).toBe('FX_AMOUNT_MISMATCH');
      },
    );
  });
});

describe('hold expiry decision (background job)', () => {
  const AFTER = new Date(LATER.getTime() + 1000);

  it('closes an overdue hold and frees the reserved money', () => {
    const uow = new UnitOfWork([sender(5000n)], [holdRecord()]);
    const view = decideExpireHold(uow, { holdId: HOLD, now: AFTER });
    expect(view).toEqual({
      holdId: HOLD,
      outcome: 'expired',
      status: 'expired',
    });
    const after = uow.require('acc-alice');
    expect(after.heldMinor).toBe(0n);
    expect(after.postedMinor).toBe(10000n); // nothing was debited
    expect(uow.appended.map((e) => e.event.type)).toEqual(['HoldExpired']);
    expect(sumsByCurrency(uow).size).toBe(0); // no postings: not a money move
  });

  it('expires exactly at the deadline', () => {
    const uow = new UnitOfWork([sender(5000n)], [holdRecord()]);
    expect(decideExpireHold(uow, { holdId: HOLD, now: LATER }).outcome).toBe(
      'expired',
    );
  });

  it('leaves a hold that is not due yet alone', () => {
    const uow = new UnitOfWork([sender(5000n)], [holdRecord()]);
    const view = decideExpireHold(uow, { holdId: HOLD, now: NOW });
    expect(view).toEqual({
      holdId: HOLD,
      outcome: 'not_due',
      status: 'active',
    });
    expect(uow.appended).toEqual([]);
  });

  it.each<HoldStatus>(['captured', 'released', 'expired'])(
    'is a no-op for a hold that is already %s (lost the race)',
    (status) => {
      // Closed holds are not in the account state, only in the record.
      const uow = new UnitOfWork([sender(0n)], [holdRecord(status)]);
      const view = decideExpireHold(uow, { holdId: HOLD, now: AFTER });
      expect(view).toEqual({ holdId: HOLD, outcome: 'already_closed', status });
      expect(uow.appended).toEqual([]);
    },
  );

  it('reports an unknown hold', () => {
    const uow = new UnitOfWork([sender(5000n)], []);
    expect(
      codeOf(() => decideExpireHold(uow, { holdId: HOLD, now: AFTER })),
    ).toBe('HOLD_NOT_FOUND');
  });

  it('cannot be captured after the job closed it, and capture past the deadline is refused first', () => {
    const uow = new UnitOfWork([sender(5000n), recipient()], [holdRecord()]);
    decideExpireHold(uow, { holdId: HOLD, now: AFTER });
    const capture = {
      actorUserId: ALICE,
      holdId: HOLD,
      entryId: 'entry-1',
      recipientId: 'acc-bob',
      now: AFTER,
    };
    // The record still says active in this unit, but the state does not.
    expect(codeOf(() => decideCaptureTransfer(uow, capture))).toBe(
      'HOLD_NOT_ACTIVE',
    );
  });

  it('fails loudly when the row is active but the account state has no such hold', () => {
    const uow = new UnitOfWork([sender(0n)], [holdRecord()]);
    expect(
      codeOf(() => decideExpireHold(uow, { holdId: HOLD, now: AFTER })),
    ).toBe('INVALID_EVENT_SEQUENCE');
  });
});
