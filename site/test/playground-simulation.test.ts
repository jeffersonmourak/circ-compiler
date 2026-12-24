import { describe, expect, test } from 'bun:test';
import { addressProblem, canonical, imageBytes, parseDriveValue, parseHex, validateDrive, valueProblem } from '../src/scripts/playground-simulation.ts';
import { SimSession } from '../src/scripts/sim-session.ts';
import { AND_GATE, evaluateAnd, stubRuntime } from './sim-stub.ts';

describe('simulation scalar and drive validation', () => {
  test('simulation_scalars_are_lossless_canonical_hex', () => {
    expect(parseHex('0x0')).toBe(0n);
    expect(parseHex('0xffffffffffffffff', 64)).toBe(0xffffffffffffffffn);
    for (const bad of ['0x00', '0X1', '1', '-0x1', '0x', '0x01', 1]) expect(parseHex(bad)).toBeNull();
    expect(canonical(0xffffffffffffffffn, 0xfn, 64)).toEqual({ value: '0xf', defined: '0xf', width: 64 });
    expect(imageBytes('0a0b', { name: 'code', kind: 'rom', width: 8, addrWidth: 2 })).toMatchObject({ ok: true, words: 2 });
    expect(imageBytes('0A', { name: 'code', kind: 'rom', width: 8, addrWidth: 2 }).ok).toBe(false);
  });

  test('drive_validates_all_before_any_write', async () => {
    const runtime = stubRuntime(AND_GATE, evaluateAnd);
    const session = await SimSession.build({ bytes: new Uint8Array([0]), load: async () => runtime });
    const result = validateDrive(session, [{ pin: 'a', value: '0x1' }, { pin: 'b', value: '0x2' }], ['out']);
    expect(result.ok).toBe(false);
    expect(runtime.calls).toEqual([]);
  });

  test('a_driven_value_may_be_decimal_binary_or_hex', () => {
    expect(parseDriveValue('5')).toBe(5n);
    expect(parseDriveValue('0')).toBe(0n);
    expect(parseDriveValue('007')).toBe(7n);
    expect(parseDriveValue('0b101')).toBe(5n);
    expect(parseDriveValue('0B0001')).toBe(1n);
    expect(parseDriveValue('0x5')).toBe(5n);
    expect(parseDriveValue('0xFF')).toBe(255n);
    expect(parseDriveValue('0x0f')).toBe(15n);
    expect(parseDriveValue('18446744073709551615')).toBe(0xffffffffffffffffn);
    for (const bad of ['', '-1', '+1', '1.0', '1e3', '0x', '0b', '0b12', '0o7', 'high', 'true', ' 1', '1 ', '1_000', 1, true, null, undefined, '9'.repeat(81)]) expect(parseDriveValue(bad)).toBeNull();
  });

  test('drive_accepts_each_notation_and_drives_the_same_value', async () => {
    for (const one of ['1', '0b1', '0x1', '0X1', '01']) {
      const runtime = stubRuntime(AND_GATE, evaluateAnd);
      const session = await SimSession.build({ bytes: new Uint8Array([0]), load: async () => runtime });
      const checked = validateDrive(session, [{ pin: 'a', value: one }, { pin: 'b', value: one, defined: one }], ['out']);
      expect(checked.ok).toBe(true);
      if (!checked.ok) return;
      expect(checked.assignments).toEqual([{ pin: 'a', value: 1n, defined: undefined }, { pin: 'b', value: 1n, defined: 1n }]);
      const result = session.eval(checked.assignments, ['out']);
      expect(result.ok && result.values[0]?.value).toMatchObject({ value: 1n, defined: 1n });
    }
  });

  test('a_refused_value_says_what_it_received_and_how_to_write_one', async () => {
    const runtime = stubRuntime(AND_GATE, evaluateAnd);
    const session = await SimSession.build({ bytes: new Uint8Array([0]), load: async () => runtime });
    const format = 'Write a value as decimal (5), binary (0b101) or hexadecimal (0x5).';

    const word = validateDrive(session, [{ pin: 'a', value: 'high' }], ['out']);
    expect(word).toMatchObject({ ok: false, failure: { code: 'E_WIDTH', arg: 'a' } });
    expect(!word.ok && word.message).toBe(`Pin a: the value "high" is not a number. ${format}`);

    const wide = validateDrive(session, [{ pin: 'a', value: '1' }, { pin: 'b', value: '2' }], ['out']);
    expect(wide).toMatchObject({ ok: false, failure: { code: 'E_WIDTH', arg: 'b' } });
    expect(!wide.ok && wide.message).toBe(`Pin b is 1 bit wide and takes 0 to 1 (0x1); the value "2" does not fit. ${format}`);

    const mask = validateDrive(session, [{ pin: 'a', value: '1', defined: '0b11' }], ['out']);
    expect(!mask.ok && mask.message).toBe(`Pin a is 1 bit wide and takes 0 to 1 (0x1); the defined "0b11" does not fit. ${format}`);

    // Not text at all: a caller that skipped the schema still gets the value back.
    const number = validateDrive(session, [{ pin: 'a', value: 1 as unknown as string }], ['out']);
    expect(!number.ok && number.message).toBe(`Pin a: the value 1 must be a string. ${format}`);
    const long = validateDrive(session, [{ pin: 'a', value: 'z'.repeat(200) }], ['out']);
    expect(!long.ok && long.message).toContain(`"${'z'.repeat(44)}...`);
    expect(runtime.calls).toEqual([]);
  });

  test('a_memory_value_and_address_are_refused_in_words', () => {
    const format = 'Write a value as decimal (5), binary (0b101) or hexadecimal (0x5).';
    // An 8-bit memory of 16 words, as the refused pokes in the eval runs addressed it.
    for (const good of ['5', '0x5', '0b101', '15', '0xF']) expect(addressProblem('table', 4, good)).toBeNull();
    for (const good of ['165', '0xA5', '0xa5', '0b10100101', '255']) expect(valueProblem('Memory table', 8, 'value', good)).toBeNull();
    expect(addressProblem('table', 4, '16')).toBe(`Memory table has 16 words, at addresses 0 to 15 (0xf); the address "16" is outside it. ${format}`);
    expect(addressProblem('table', 4, 'five')).toBe(`Memory table: the address "five" is not a number. ${format}`);
    expect(addressProblem('table', 4, 5)).toBe(`Memory table: the address 5 must be a string. ${format}`);
    expect(valueProblem('Memory table', 8, 'value', '256')).toBe(`Memory table is 8 bits wide and takes 0 to 255 (0xff); the value "256" does not fit. ${format}`);
    expect(valueProblem('Memory table', 8, 'defined', '0x1FF')).toBe(`Memory table is 8 bits wide and takes 0 to 255 (0xff); the defined "0x1FF" does not fit. ${format}`);
  });

  test('drive_settles_assignments_in_order', async () => {
    const runtime = stubRuntime(AND_GATE, evaluateAnd);
    const session = await SimSession.build({ bytes: new Uint8Array([0]), load: async () => runtime });
    const checked = validateDrive(session, [{ pin: 'a', value: '0x1' }, { pin: 'a', value: '0x0' }, { pin: 'b', value: '0x1' }], ['out']);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    const result = session.eval(checked.assignments, ['out']);
    expect(result.ok && result.values[0]?.value).toMatchObject({ value: 0n, defined: 1n });
    expect(runtime.calls.filter((call) => call === 'run')).toHaveLength(3);
  });
});
