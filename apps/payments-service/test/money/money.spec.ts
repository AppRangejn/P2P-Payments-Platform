import {
  InvalidAmountError,
  MAX_OPERATION_MINOR,
  formatMinor,
  parseAmount,
} from '../../src/money/money';

// Vectors mirror ledger-service/test/ledger/money.spec.ts. Payments and
// ledger parse the same text independently; a drift between them would turn
// into FX/amount mismatches at capture time, so keep both files equal.
describe('money: decimal string <-> bigint minor units (mirrors ledger)', () => {
  it.each([
    ['20.00', 2000n],
    ['20', 2000n],
    ['20.5', 2050n],
    ['0.01', 1n],
    ['1000000000.00', MAX_OPERATION_MINOR],
  ])('parses %s as %s minor units', (input, expected) => {
    expect(parseAmount(input, 'USD')).toBe(expected);
  });

  it.each([
    ['0'],
    ['0.00'],
    ['-1.00'],
    ['1.001'],
    ['1e3'],
    [' 1.00'],
    ['01.00'],
    ['1.'],
    ['.5'],
    ['1,00'],
    ['NaN'],
    ['1000000000.01'],
    ['1'.repeat(40)],
  ])('rejects %j', (input) => {
    expect(() => parseAmount(input, 'USD')).toThrow(InvalidAmountError);
  });

  it.each([[20], [null], [undefined], [{}]])(
    'rejects non-string input %j (JSON numbers are floats)',
    (input) => {
      expect(() => parseAmount(input, 'USD')).toThrow(InvalidAmountError);
    },
  );

  it.each([
    [2000n, '20.00'],
    [1n, '0.01'],
    [0n, '0.00'],
    [-5n, '-0.05'],
    [-123456n, '-1234.56'],
    [10n ** 15n, '10000000000000.00'],
  ])('formats %s as %s', (minor, expected) => {
    expect(formatMinor(minor, 'EUR')).toBe(expected);
  });

  it('keeps bigint precision beyond Number.MAX_SAFE_INTEGER', () => {
    expect(formatMinor(9007199254740993n, 'USD')).toBe('90071992547409.93');
  });
});
