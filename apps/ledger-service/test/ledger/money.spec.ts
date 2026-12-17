import {
  convertMinor,
  DomainError,
  formatMinor,
  MAX_OPERATION_MINOR,
  parseAmount,
  parseMinor,
} from '../../src/ledger/domain';

describe('money: decimal string <-> bigint minor units', () => {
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
    ['0', 'zero'],
    ['0.00', 'zero'],
    ['-1.00', 'negative'],
    ['1.001', 'more decimals than the currency has (no silent rounding)'],
    ['1e3', 'exponent notation'],
    [' 1.00', 'whitespace'],
    ['01.00', 'leading zero'],
    ['1.', 'dangling dot'],
    ['.5', 'missing integer part'],
    ['1,00', 'comma separator'],
    ['NaN', 'not a number'],
    ['1000000000.01', 'above the per-operation limit'],
    ['1'.repeat(40), 'absurdly long input'],
  ])('rejects %j (%s)', (input) => {
    expect(() => parseAmount(input, 'USD')).toThrow(DomainError);
  });

  it.each([[20], [null], [undefined], [{}]])(
    'rejects non-string input %j (JSON numbers are floats)',
    (input) => {
      expect(() => parseAmount(input, 'USD')).toThrow(DomainError);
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

  it('round-trips without loss beyond Number.MAX_SAFE_INTEGER precision', () => {
    // 2^53 + 1 cannot be represented by a JS number; bigint keeps it exact.
    const minor = 9007199254740993n;
    expect(formatMinor(minor, 'USD')).toBe('90071992547409.93');
    expect(parseMinor(minor.toString())).toBe(minor);
  });

  it('parseMinor accepts stored integers and rejects anything else', () => {
    expect(parseMinor('-150')).toBe(-150n);
    expect(() => parseMinor('1.5')).toThrow(DomainError);
    expect(() => parseMinor('')).toThrow(DomainError);
    expect(() => parseMinor('1'.repeat(20))).toThrow(DomainError);
  });
});

describe('money: FX conversion (one rounding rule: floor to the minor unit)', () => {
  it.each([
    // amount (minor), from, to, rate, expected (minor)
    [5000n, 'USD', 'UAH', '41.25', 206250n], // exact
    [1n, 'USD', 'UAH', '0.5', 0n], // 0.005 UAH -> floors to 0
    [1n, 'USD', 'UAH', '0.49', 0n], // 0.0049 -> rounds down
    [10000n, 'UAH', 'EUR', '0.0215', 215n],
    [333n, 'EUR', 'USD', '1.085', 361n], // 3.33 * 1.085 = 3.61305
    [MAX_OPERATION_MINOR, 'USD', 'UAH', '999999999999.999999999999', 10n ** 23n - 1n], // bigint: no overflow,
  ] as const)('%p %s -> %s at %s = %p', (amount, from, to, rate, expected) => {
    expect(convertMinor(amount, from, to, rate)).toBe(expected);
  });

  it.each(['0', '0.000', '-1', '1e3', '1.', '.5', '01.2', '1.1234567890123', ''])(
    'rejects the rate %p',
    (rate) => {
      expect(() => convertMinor(100n, 'USD', 'UAH', rate)).toThrow(DomainError);
    },
  );
});
