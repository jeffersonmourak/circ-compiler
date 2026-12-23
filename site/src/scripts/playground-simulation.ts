import { widthMask, type BitValue } from 'circ-renderer/topology';
import type { MemRef, PinRef, SimError, SimFailure, SimSession } from './sim-session.ts';
import { parseRomImage } from '../utils/rom-image.ts';

export const HEX = /^0x(?:0|[1-9a-f][0-9a-f]*)$/;
export const IMAGE_HEX = /^(?:[0-9a-f]{2})*$/;

export function parseHex(value: unknown, width?: number): bigint | null {
  if (typeof value !== 'string' || !HEX.test(value)) return null;
  const parsed = BigInt(value);
  return width === undefined || parsed <= widthMask(width) ? parsed : null;
}

/** How a driven value may be written. Results are always canonical hex. */
export const DRIVE_VALUE = /^(?:0x[0-9a-f]+|0b[01]+|[0-9]+)$/i;
/** How a number is written, said in every refusal of one. */
export const VALUE_FORMAT = 'Write a value as decimal (5), binary (0b101) or hexadecimal (0x5).';

/** A value to drive a pin with: decimal, `0b` binary or `0x` hexadecimal text.
 *  Null for anything else. The width is checked by the caller, which knows the pin. */
export function parseDriveValue(value: unknown): bigint | null {
  if (typeof value !== 'string' || value.length > 80 || !DRIVE_VALUE.test(value)) return null;
  return BigInt(value.toLowerCase());
}

/** The value as it arrived, for a refusal to repeat: quoted, and cut short if long. */
export function received(value: unknown): string {
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 48 ? `${text.slice(0, 45)}...` : text;
}

/** Why `raw` is not a number that fits `width` bits, or null when it is: says
 *  what was received and how a value is written. `subject` opens the sentence
 *  ("Pin a", "Memory table"); `field` names the argument ("value", "defined"). */
export function valueProblem(subject: string, width: number, field: string, raw: unknown): string | null {
  if (typeof raw !== 'string') return `${subject}: the ${field} ${received(raw)} must be a string. ${VALUE_FORMAT}`;
  const parsed = parseDriveValue(raw);
  if (parsed === null) return `${subject}: the ${field} ${received(raw)} is not a number. ${VALUE_FORMAT}`;
  const mask = widthMask(width);
  if (parsed > mask) return `${subject} is ${width} bit${width === 1 ? '' : 's'} wide and takes 0 to ${mask} (0x${mask.toString(16)}); the ${field} ${received(raw)} does not fit. ${VALUE_FORMAT}`;
  return null;
}

/** Why `raw` is not an address of a memory with `addrWidth` address bits, or null when it is. */
export function addressProblem(memory: string, addrWidth: number, raw: unknown): string | null {
  if (typeof raw !== 'string') return `Memory ${memory}: the address ${received(raw)} must be a string. ${VALUE_FORMAT}`;
  const parsed = parseDriveValue(raw);
  if (parsed === null) return `Memory ${memory}: the address ${received(raw)} is not a number. ${VALUE_FORMAT}`;
  const words = 1n << BigInt(addrWidth);
  if (parsed >= words) return `Memory ${memory} has ${words} words, at addresses 0 to ${words - 1n} (0x${(words - 1n).toString(16)}); the address ${received(raw)} is outside it. ${VALUE_FORMAT}`;
  return null;
}

export function canonical(value: bigint, defined: bigint, width: number) {
  const mask = widthMask(width);
  const d = defined & mask;
  return { value: `0x${(value & d & mask).toString(16)}`, defined: `0x${d.toString(16)}`, width };
}

export function signal(value: BitValue, width: number) { return canonical(value.value, value.defined, width); }
export function pinValue(pin: PinRef, value: BitValue) { return { name: pin.name, kind: pin.kind, width: pin.width, state: signal(value, pin.width) }; }
export function memoryShape(mem: MemRef) {
  return { name: mem.name, kind: mem.kind, width: mem.width, addressWidth: mem.addrWidth, words: 2 ** mem.addrWidth, liveAccess: 'root' as const, sourceOwner: null };
}
export function simFailure(error: SimFailure) {
  return { code: 'SIMULATION_REFUSED' as const, message: `Simulation refused ${error.arg}.`, retryable: false, details: { simCode: error.code, arg: error.arg } };
}
export function imageBytes(hex: unknown, mem: Pick<MemRef, 'name' | 'kind' | 'width' | 'addrWidth'>): { ok: true; bytes: Uint8Array; words: number } | { ok: false; message: string } {
  if (typeof hex !== 'string' || !IMAGE_HEX.test(hex)) return { ok: false, message: 'hex must be lowercase whole-byte hexadecimal text.' };
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  const parsed = parseRomImage(hex, mem);
  return parsed.ok ? { ok: true, bytes, words: parsed.words } : { ok: false, message: parsed.message };
}

/** Validation shared by live and disposable sessions. It deliberately does no I/O. */
export function validateDrive(session: SimSession, assignments: readonly { pin: string; value: string; defined?: string }[], queries: readonly string[]) {
  const resolved: { pin: string; value: bigint; defined?: bigint }[] = [];
  for (const assignment of assignments) {
    if (!assignment || typeof assignment.pin !== 'string') return { ok: false as const, message: 'Each assignment needs a pin.' };
    const pin = session.pins.find((item) => item.kind === 'in' && item.name === assignment.pin);
    const output = session.pins.find((item) => item.kind === 'out' && item.name === assignment.pin);
    if (!pin) return { ok: false as const, failure: { ok: false, code: output ? 'E_NOTIN' as SimError : 'E_NOPIN' as SimError, arg: assignment.pin } };
    const value = parseDriveValue(assignment.value);
    const defined = assignment.defined === undefined ? undefined : parseDriveValue(assignment.defined);
    const problem = valueProblem(`Pin ${pin.name}`, pin.width, 'value', assignment.value) ?? (assignment.defined === undefined ? null : valueProblem(`Pin ${pin.name}`, pin.width, 'defined', assignment.defined));
    if (problem !== null) return { ok: false as const, message: problem, failure: { ok: false, code: 'E_WIDTH' as SimError, arg: assignment.pin } };
    resolved.push({ pin: pin.name, value: value!, defined: defined ?? undefined });
  }
  const seen = new Set<string>();
  for (const query of queries) {
    if (typeof query !== 'string' || seen.has(query)) return { ok: false as const, message: 'Queries must be unique pin names.' };
    seen.add(query);
    if (!session.pins.some((pin) => pin.name === query)) return { ok: false as const, failure: { ok: false, code: 'E_NOPIN' as SimError, arg: query } };
  }
  return { ok: true as const, assignments: resolved };
}
