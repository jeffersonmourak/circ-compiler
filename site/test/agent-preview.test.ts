// The preview gate's key: what `?agent-preview=on` and `=off` do, what a
// browser without the key gets, and what the build flag accepts.
import { describe, expect, test } from 'bun:test';
import { PREVIEW_KEY, PREVIEW_PARAM, readPreview } from '../src/scripts/agent/preview.ts';
import { agentPreviewGate } from '../src/utils/agent-flag.mjs';

const store = (start: Record<string, string> = {}) => {
  const held = new Map(Object.entries(start));
  return { held, getItem: (key: string) => held.get(key) ?? null, setItem: (key: string, value: string) => { held.set(key, value); }, removeItem: (key: string) => { held.delete(key); } };
};
const PAGE = 'https://circ-lang.org/playground/';

describe('the preview key', () => {
  test('a browser without it does not preview, and its address is left alone', () => {
    const storage = store();
    expect(readPreview(PAGE, storage)).toEqual({ on: false, href: null });
    expect(readPreview(`${PAGE}?signin=ok#share`, storage)).toEqual({ on: false, href: null });
    expect(storage.held.size).toBe(0);
  });

  test('on sets it and takes the parameter out of the address, keeping the rest', () => {
    const storage = store();
    expect(readPreview(`${PAGE}?${PREVIEW_PARAM}=on`, storage)).toEqual({ on: true, href: PAGE });
    expect(storage.held.get(PREVIEW_KEY)).toBe('on');
    expect(readPreview(`${PAGE}?signin=ok&agent-preview=on&x=1#v1.abc`, store())).toEqual({ on: true, href: `${PAGE}?signin=ok&x=1#v1.abc` });
  });

  test('it survives: a later load with no parameter still previews', () => {
    const storage = store();
    readPreview(`${PAGE}?agent-preview=on`, storage);
    expect(readPreview(PAGE, storage)).toEqual({ on: true, href: null });
    // As when the sign-in comes back.
    expect(readPreview(`${PAGE}?signin=ok`, storage)).toEqual({ on: true, href: null });
  });

  test('off clears it and takes the parameter out', () => {
    const storage = store({ [PREVIEW_KEY]: 'on' });
    expect(readPreview(`${PAGE}?agent-preview=off`, storage)).toEqual({ on: false, href: PAGE });
    expect(storage.held.has(PREVIEW_KEY)).toBe(false);
    expect(readPreview(PAGE, storage)).toEqual({ on: false, href: null });
  });

  test('any other value does nothing and stays in the address', () => {
    const storage = store();
    for (const value of ['', '1', 'true', 'ON', 'yes']) expect(readPreview(`${PAGE}?agent-preview=${value}`, storage)).toEqual({ on: false, href: null });
    expect(storage.held.size).toBe(0);
    // Nor does another value in storage count as the key.
    expect(readPreview(PAGE, store({ [PREVIEW_KEY]: 'true' }))).toEqual({ on: false, href: null });
  });

  test('a browser that refuses storage previews for the load that asks, and not after', () => {
    expect(readPreview(`${PAGE}?agent-preview=on`, null)).toEqual({ on: true, href: PAGE });
    expect(readPreview(PAGE, null)).toEqual({ on: false, href: null });
    const refusing = { getItem: (): string | null => { throw new Error('denied'); }, setItem: (): void => { throw new Error('denied'); }, removeItem: (): void => { throw new Error('denied'); } };
    expect(readPreview(`${PAGE}?agent-preview=on`, refusing)).toEqual({ on: true, href: PAGE });
    expect(readPreview(PAGE, refusing)).toEqual({ on: false, href: null });
  });
});

describe('the build flag for the gate', () => {
  test('1 asks for it, and unset or empty does not', () => {
    expect(agentPreviewGate('1')).toBe(true);
    expect(agentPreviewGate(' 1 ')).toBe(true);
    for (const unset of [undefined, null, '', '  ']) expect(agentPreviewGate(unset)).toBe(false);
  });

  test('any other value fails the build: a mistyped value must not show the agent to everyone', () => {
    for (const wrong of ['true', 'on', '0', 'yes', '2']) expect(() => agentPreviewGate(wrong)).toThrow('CIRC_AGENT_PREVIEW must be 1 or unset');
  });
});
