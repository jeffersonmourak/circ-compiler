// A share link is the one artefact of this playground a stranger can hand you,
// so every malformed shape is a value rather than a throw, and every shipped
// source is proved to survive the round trip byte for byte.
//
// `CompressionStream` is undefined under bun, so the deflate path is driven
// with a `node:zlib` codec of the same format.
import { describe, expect, test } from 'bun:test';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import {
  SHARE_CAP,
  decodeShare,
  decodeShareImages,
  decodeShareUi,
  encodeShare,
  encodeShareUi,
  fromBase64Url,
  readHash,
  shareUrl,
  toBase64Url,
  webStreamsCodec,
  type DeflateCodec,
  type ShareImages,
} from '../src/utils/share-link.ts';
import { examples } from '../src/content/examples.ts';
import { tour } from '../src/content/tour.ts';
import { SAP1_FRAGMENT } from '../src/content/sap1-link.ts';
import { entryIndex, fromSource } from '../src/scripts/file-tabs.ts';

const zlibCodec: DeflateCodec = {
  deflateRaw: async (bytes) => new Uint8Array(deflateRawSync(bytes)),
  inflateRaw: async (bytes) => new Uint8Array(inflateRawSync(bytes)),
};

const sources = [...examples.map((e) => e.source), ...tour.map((t) => t.source)];

/** A seeded generator, so the incompressible payload is the same every run. */
function incompressible(length: number): string {
  let seed = 20260909;
  let out = '';
  for (let i = 0; i < length; i += 1) {
    // `Math.imul` keeps the product exact; a float product drops its low
    // bits, and the sequence it gives repeats and deflates to a fraction.
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    out += String.fromCharCode(33 + ((seed >>> 16) % 90));
  }
  return out;
}

describe('base64url', () => {
  test('round-trips arbitrary bytes with no padding', () => {
    for (const size of [0, 1, 2, 3, 255, 40000]) {
      const bytes = new Uint8Array(size);
      for (let i = 0; i < size; i += 1) bytes[i] = (i * 7 + 13) % 256;
      const encoded = toBase64Url(bytes);
      expect(encoded).toMatch(/^[A-Za-z0-9_-]*$/);
      expect(encoded).not.toContain('=');
      expect(Array.from(fromBase64Url(encoded)!)).toEqual(Array.from(bytes));
    }
  });

  test('returns null, never throws, on a bad alphabet', () => {
    for (const bad of ['!!', 'a b', '====', 'a+b', 'a/b', 'é']) {
      expect(fromBase64Url(bad)).toBeNull();
    }
  });
});

describe('encodeShare', () => {
  test('picks #src= when a codec is present', async () => {
    const r = await encodeShare('input a\n', zlibCodec);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.key).toBe('src');
    expect(r.fragment.startsWith('#src=')).toBe(true);
    expect(r.chars).toBe(r.payload.length);
  });

  test('falls back to #src0= with a null codec', async () => {
    const source = 'input a\n';
    const r = await encodeShare(source, null);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.key).toBe('src0');
    expect(r.fragment.startsWith('#src0=')).toBe(true);
    // Plain base64url of the UTF-8 bytes, nothing more.
    expect(r.payload).toBe(toBase64Url(new TextEncoder().encode(source)));
  });

  test('refuses past the cap on both paths, with an incompressible payload', async () => {
    // A compressible payload cannot prove the deflate path's refusal, so this
    // one is drawn from a seeded generator over the printable ASCII range.
    const noisy = incompressible(24000);
    const deflated = await encodeShare(noisy, zlibCodec);
    expect(deflated.ok).toBe(false);
    if (deflated.ok) return;
    expect(deflated.reason).toBe('too-large');
    expect(deflated.cap).toBe(SHARE_CAP);
    expect(deflated.chars).toBeGreaterThan(SHARE_CAP);

    const plain = await encodeShare(noisy, null);
    expect(plain.ok).toBe(false);
    if (plain.ok) return;
    expect(plain.chars).toBeGreaterThan(SHARE_CAP);
  });

  test('the complement: a repetitive payload passes deflated and fails plain', async () => {
    // This is why the cap case above has to be incompressible.
    const repetitive = 'not n(in=a)\n'.repeat(40960 / 12);
    const deflated = await encodeShare(repetitive, zlibCodec);
    expect(deflated.ok).toBe(true);
    if (deflated.ok) expect(deflated.chars).toBeLessThan(500);

    const plain = await encodeShare(repetitive, null);
    expect(plain.ok).toBe(false);
    if (!plain.ok) expect(plain.reason).toBe('too-large');
  });

  test('a codec that throws degrades to the plain key', async () => {
    const broken: DeflateCodec = {
      deflateRaw: async () => { throw new Error('nope'); },
      inflateRaw: async () => { throw new Error('nope'); },
    };
    const r = await encodeShare('input a\n', broken);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.key).toBe('src0');
  });
});

describe('decodeShare', () => {
  test('reports every malformed payload as a value', async () => {
    expect(await decodeShare('#src=!!', zlibCodec)).toEqual({ ok: false, reason: 'bad-base64' });

    const notDeflate = toBase64Url(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    expect(await decodeShare(`#src=${notDeflate}`, zlibCodec)).toEqual({ ok: false, reason: 'bad-deflate' });

    // Valid deflate whose payload is not valid UTF-8.
    const badUtf8 = toBase64Url(new Uint8Array(deflateRawSync(Buffer.from([0xff, 0xfe, 0xff]))));
    expect(await decodeShare(`#src=${badUtf8}`, zlibCodec)).toEqual({ ok: false, reason: 'bad-utf8' });

    expect(await decodeShare('#src=AAAA', null)).toEqual({ ok: false, reason: 'no-codec' });
    expect(await decodeShare('#zz=1', zlibCodec)).toEqual({ ok: false, reason: 'unknown-key' });
    expect(await decodeShare('', zlibCodec)).toEqual({ ok: false, reason: 'no-key' });
    expect(await decodeShare('#', zlibCodec)).toEqual({ ok: false, reason: 'no-key' });
  });

  test('a plain key needs no codec', async () => {
    const r = await encodeShare('input a\n', null);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(await decodeShare(r.fragment, null)).toEqual({ ok: true, key: 'src0', source: 'input a\n' });
  });
});

describe('readHash', () => {
  test('reports every key it found', () => {
    expect(readHash('#src=AAA')).toEqual({ src: { key: 'src', payload: 'AAA' } });
    expect(readHash('#src0=BBB')).toEqual({ src: { key: 'src0', payload: 'BBB' } });
    // `#src=` wins over `#src0=`.
    expect(readHash('#src=A&src0=B').src).toEqual({ key: 'src', payload: 'A' });
    expect(readHash('#pick=tour:5')).toEqual({ pick: 'tour:5' });
    // Both are kept, so a failed decode can still reach the pick.
    const both = readHash('#src=A&pick=tour:5');
    expect(both.src).toEqual({ key: 'src', payload: 'A' });
    expect(both.pick).toBe('tour:5');
    // A leading # is optional.
    expect(readHash('pick=example:half-adder')).toEqual({ pick: 'example:half-adder' });
    // Nothing this phase reads.
    expect(readHash('')).toEqual({});
    expect(readHash('#')).toEqual({});
    expect(readHash('#other=1')).toEqual({ unknown: ['other'] });
  });

  test('a percent-encoded pick id is decoded', () => {
    expect(readHash('#pick=example%3Ahalf-adder').pick).toBe('example:half-adder');
  });
});

describe('shareUrl', () => {
  test('replaces the fragment and keeps path and query', () => {
    expect(shareUrl('https://x.dev/circ/playground?a=1#old', '#src=AAA')).toBe(
      'https://x.dev/circ/playground?a=1#src=AAA',
    );
    expect(shareUrl('https://x.dev/playground', '#src0=B')).toBe('https://x.dev/playground#src0=B');
  });

  test('a malformed href is returned unchanged rather than throwing', () => {
    expect(shareUrl('not a url', '#src=A')).toBe('not a url');
  });
});

describe('webStreamsCodec', () => {
  test('is null where the globals are absent', () => {
    // Under bun both globals are undefined, which is exactly the browser case
    // the `#src0=` fallback exists for.
    expect(webStreamsCodec()).toBeNull();
  });
});

describe('every shipped source survives a share round-trip under the cap', () => {
  test('through #src= and through #src0=', async () => {
    expect(sources).toHaveLength(21);
    for (const source of sources) {
      const deflated = await encodeShare(source, zlibCodec);
      expect(deflated.ok).toBe(true);
      if (!deflated.ok) continue;
      expect(deflated.chars).toBeLessThanOrEqual(SHARE_CAP);
      expect(await decodeShare(deflated.fragment, zlibCodec)).toEqual({
        ok: true,
        key: 'src',
        source,
      });

      const plain = await encodeShare(source, null);
      expect(plain.ok).toBe(true);
      if (!plain.ok) continue;
      expect(plain.chars).toBeLessThanOrEqual(SHARE_CAP);
      expect(await decodeShare(plain.fragment, null)).toEqual({ ok: true, key: 'src0', source });
    }
  });

  test('deflate is the shorter key for every shipped source', async () => {
    for (const source of sources) {
      const deflated = await encodeShare(source, zlibCodec);
      const plain = await encodeShare(source, null);
      if (!deflated.ok || !plain.ok) throw new Error('unexpected refusal');
      expect(deflated.chars).toBeLessThan(plain.chars);
    }
  });
});

describe('kept memory images in a link', () => {
  const source = 'input a\noutput q(in = a)\n';
  const images = { 'ram.circ': { cells: 'e02f7460' }, 'main.circ': { code: '0102', lut: 'ff' } };

  test('a link with none is the link it always was', async () => {
    const plain = await encodeShare(source, zlibCodec);
    const nothing: (ShareImages | undefined)[] = [undefined, {}, { 'main.circ': {} }, { 'main.circ': { code: '' } }];
    for (const none of nothing) {
      const result = await encodeShare(source, zlibCodec, SHARE_CAP, none);
      expect(result.ok && result.fragment).toBe(plain.ok && plain.fragment);
      expect(result.ok && result.imageChars).toBe(0);
    }
    expect(await decodeShareImages(plain.ok ? plain.fragment : '', zlibCodec)).toEqual({ ok: false, reason: 'no-key' });
  });

  test('images round-trip beside the source, deflated and plain', async () => {
    for (const codec of [zlibCodec, null]) {
      const result = await encodeShare(source, codec, SHARE_CAP, images);
      if (!result.ok) throw new Error('expected a link');
      expect(result.fragment).toContain(codec ? '&img=' : '&img0=');
      expect(result.chars).toBe(result.payload.length + result.imageChars);
      expect(result.imageChars).toBeGreaterThan(0);
      expect(await decodeShare(result.fragment, codec)).toMatchObject({ ok: true, source });
      expect(await decodeShareImages(result.fragment, codec)).toEqual({ ok: true, images });
    }
  });

  test('one project makes one link, whatever order its images are held in', async () => {
    const a = await encodeShare(source, zlibCodec, SHARE_CAP, images);
    const b = await encodeShare(source, zlibCodec, SHARE_CAP, { 'main.circ': { lut: 'ff', code: '0102' }, 'ram.circ': { cells: 'e02f7460' } });
    expect(a.ok && a.fragment).toBe(b.ok && b.fragment);
  });

  test('the cap is on the source and the images together', async () => {
    const alone = await encodeShare(source, null);
    if (!alone.ok) throw new Error('expected a link');
    const over = await encodeShare(source, null, alone.chars + 10, images);
    expect(over).toMatchObject({ ok: false, reason: 'too-large', cap: alone.chars + 10 });
    expect(!over.ok && over.chars).toBeGreaterThan(alone.chars + 10);
  });

  test('readHash keeps img beside src, and img beats img0', () => {
    expect(readHash('#src=AA&img=BB')).toEqual({ src: { key: 'src', payload: 'AA' }, img: { key: 'img', payload: 'BB' } });
    expect(readHash('#src=AA&img0=CC&img=BB').img).toEqual({ key: 'img', payload: 'BB' });
    expect(readHash('#src=AA&img0=CC').img).toEqual({ key: 'img0', payload: 'CC' });
    expect(readHash('#src=AA&img=BB').unknown).toBeUndefined();
  });

  test('a stranger\'s images are a value, never a throw, and never half used', async () => {
    const pack = (text: string) => `#src0=AA&img0=${toBase64Url(new TextEncoder().encode(text))}`;
    expect(await decodeShareImages('#src0=AA&img0=***')).toEqual({ ok: false, reason: 'bad-base64' });
    expect(await decodeShareImages('#src0=AA&img=AAAA', zlibCodec)).toEqual({ ok: false, reason: 'bad-deflate' });
    expect(await decodeShareImages('#src0=AA&img=AAAA', null)).toEqual({ ok: false, reason: 'no-codec' });
    for (const bad of ['{', '[]', '"x"', '{"a.circ":"01"}', '{"a.circ":{"m":1}}', '{"a.circ":{"m":"0g"}}', '{"a.circ":{"m":"012"}}', '{"a.circ":{"m":"01"},"b.circ":{"n":"AB"}}']) {
      expect(await decodeShareImages(pack(bad))).toEqual({ ok: false, reason: 'bad-json' });
    }
  });
});

describe('open panels in a link', () => {
  const source = 'input a\noutput q(in = a)\n';

  test('a link with no panel state is the link it always was', async () => {
    const bare = await encodeShare(source, zlibCodec);
    for (const ui of [undefined, {}, { view: 'live' as const }, { view: 'live' as const, data: false, clock: false, drawer: false }]) {
      const link = await encodeShare(source, zlibCodec, SHARE_CAP, undefined, ui);
      if (!bare.ok || !link.ok) throw new Error('encode failed');
      expect(link.fragment).toBe(bare.fragment);
      expect(link.uiChars).toBe(0);
    }
    if (!bare.ok) throw new Error('encode failed');
    expect(readHash(bare.fragment).ui).toBeUndefined();
    expect(decodeShareUi(readHash(bare.fragment).ui)).toEqual({});
  });

  test('each panel is written and read back on its own', () => {
    const cases: [Parameters<typeof encodeShareUi>[0], string][] = [
      [{ data: true }, 'data'],
      [{ clock: true }, 'clock'],
      [{ drawer: true }, 'drawer'],
      [{ view: 'truth' }, 'truth'],
      [{ view: 'schematic' }, 'schematic'],
      [{ view: 'live', data: true }, 'live,data'],
      [{ data: true, base: 'decimal' }, 'data,dec'],
      [{ base: 'binary' }, 'bin'],
      [{ base: 'hex' }, 'hex'],
      [{ clock: true, pin: 'clk', hz: 0.5 }, 'clock,pin:clk,hz:0.5'],
      [{ view: 'live', data: true, clock: true, pin: 'clock', hz: 200, drawer: true }, 'live,data,clock,pin:clock,hz:200,drawer'],
    ];
    for (const [ui, text] of cases) {
      expect(encodeShareUi(ui)).toBe(text);
      expect(decodeShareUi(text)).toEqual(ui!);
    }
  });

  test('the panels ride after the source and the images, and round-trip', async () => {
    const ui = { view: 'live' as const, data: true, clock: true, pin: 'clock', hz: 200 };
    const link = await encodeShare(source, zlibCodec, SHARE_CAP, { 'ram.circ': { cells: 'e0' } }, ui);
    if (!link.ok) throw new Error('encode failed');
    expect(link.fragment).toEndWith('&ui=live,data,clock,pin:clock,hz:200');
    expect(link.uiChars).toBe(32);
    expect(link.chars).toBe(link.payload.length + link.imageChars + 32);
    const intent = readHash(link.fragment);
    expect(intent.unknown).toBeUndefined();
    expect(decodeShareUi(intent.ui)).toEqual(ui);
    expect(await decodeShare(link.fragment, zlibCodec)).toMatchObject({ ok: true, source });
    expect(await decodeShareImages(link.fragment, zlibCodec)).toEqual({ ok: true, images: { 'ram.circ': { cells: 'e0' } } });
  });

  test('a bad value is dropped on its own, and nothing throws', () => {
    expect(decodeShareUi('live,data,bogus,clock')).toEqual({ view: 'live', data: true, clock: true });
    expect(decodeShareUi('DATA,Clock, data')).toEqual({});
    expect(decodeShareUi('data,octal,DEC,decimal')).toEqual({ data: true });
    expect(encodeShareUi({ data: true, base: 'octal' as never })).toBe('data');
    expect(decodeShareUi('hz:0,hz:1e3,hz:-5,hz:200000,hz:abc,hz:')).toEqual({});
    // Up to the compiled engine's maximum; the panel clamps to the engine in use.
    expect(decodeShareUi('hz:20000')).toEqual({ hz: 20000 });
    expect(decodeShareUi('hz:100000')).toEqual({ hz: 100000 });
    expect(decodeShareUi('hz:10000,pin:9lives,pin:a-b,pin:')).toEqual({ hz: 10000 });
    expect(decodeShareUi('pin:a b,pin:<script>,data')).toEqual({ data: true });
    expect(decodeShareUi('live%2Cdata')).toEqual({ view: 'live', data: true });
    expect(decodeShareUi('%E0%A4%A,data')).toEqual({ data: true });
    expect(decodeShareUi('')).toEqual({});
    expect(decodeShareUi(',,,')).toEqual({});
    expect(decodeShareUi('schematic,truth')).toEqual({ view: 'truth' });
    // What cannot be read back is not written either.
    expect(encodeShareUi({ clock: true, pin: 'a b', hz: 1e9 })).toBe('clock');
    expect(encodeShareUi({ clock: true, hz: Number.NaN })).toBe('clock');
    expect(encodeShareUi({ view: 'sideways' as never })).toBe('');
  });

  test('the engine rides as one token, and only the compiled one is written', () => {
    expect(encodeShareUi({ engine: 'compiled' })).toBe('compiled');
    expect(encodeShareUi({ view: 'live', data: true, engine: 'compiled' })).toBe('live,data,compiled');
    // The event engine is the default: a link says nothing of it.
    expect(encodeShareUi({ engine: 'event' })).toBe('');
    expect(encodeShareUi({ view: 'live', data: true, engine: 'event' })).toBe('live,data');
    expect(decodeShareUi('live,data,compiled')).toEqual({ view: 'live', data: true, engine: 'compiled' });
    expect(decodeShareUi('event')).toEqual({ engine: 'event' });
    // An engine nobody ships, a wrong case, a key-value spelling: nothing.
    expect(decodeShareUi('fast')).toEqual({});
    expect(decodeShareUi('Compiled,COMPILED,engine:compiled,compiled2')).toEqual({});
    expect(decodeShareUi('data,turbo,clock')).toEqual({ data: true, clock: true });
    expect(encodeShareUi({ data: true, engine: 'fast' as never })).toBe('data');
  });

  test('a link with bad panels still opens its source', async () => {
    const link = await encodeShare(source, zlibCodec);
    if (!link.ok) throw new Error('encode failed');
    const hash = `${link.fragment}&ui=bogus,hz:nope`;
    expect(readHash(hash).unknown).toBeUndefined();
    expect(await decodeShare(hash, zlibCodec)).toMatchObject({ ok: true, source });
    expect(decodeShareUi(readHash(hash).ui)).toEqual({});
  });

  test('the cap is on the source, the images and the panels together', async () => {
    const fits = await encodeShare(source, null);
    if (!fits.ok) throw new Error('encode failed');
    const ui = { data: true, clock: true };
    const text = encodeShareUi(ui);
    expect(await encodeShare(source, null, fits.chars + text.length, undefined, ui)).toMatchObject({ ok: true, chars: fits.chars + text.length });
    expect(await encodeShare(source, null, fits.chars + text.length - 1, undefined, ui)).toEqual({
      ok: false, reason: 'too-large', key: 'src0', chars: fits.chars + text.length, cap: fits.chars + text.length - 1,
    });
  });
});

describe('the entry file in a link', () => {
  const two = '// half.circ\ninput a\ninput b\noutput s = a xor b\n\n// main.circ\nimport "half.circ" as half\ninput x\ninput y\noutput z = half(x, y).s\n';

  test('a link names the entry it is given, and the reader opens on it', async () => {
    const encoded = await encodeShare(two, zlibCodec, SHARE_CAP, undefined, undefined, '', 'half.circ');
    if (!encoded.ok) throw new Error('expected a link');
    expect(encoded.fragment.endsWith('&entry=half.circ')).toBe(true);
    expect(encoded.entryChars).toBe('half.circ'.length);
    const intent = readHash(encoded.fragment);
    expect(intent.entry).toBe('half.circ');
    const decoded = await decodeShare(encoded.fragment, zlibCodec);
    if (!decoded.ok) throw new Error('expected a source');
    const tabs = fromSource(decoded.source);
    expect(tabs.files[entryIndex(tabs, intent.entry)].name).toBe('half.circ');
  });

  test('a link with no entry is the link it always was', async () => {
    const plain = await encodeShare(two, zlibCodec);
    const none = await encodeShare(two, zlibCodec, SHARE_CAP, undefined, undefined, '', undefined);
    if (!plain.ok || !none.ok) throw new Error('expected links');
    expect(none.fragment).toBe(plain.fragment);
    expect(none.fragment).not.toContain('entry=');
    expect(none.chars).toBe(plain.chars);
  });

  test('the entry counts toward the cap', async () => {
    const plain = await encodeShare(two, zlibCodec);
    if (!plain.ok) throw new Error('expected a link');
    const over = await encodeShare(two, zlibCodec, plain.chars + 'half.circ'.length - 1, undefined, undefined, '', 'half.circ');
    expect(over.ok).toBe(false);
    const fits = await encodeShare(two, zlibCodec, plain.chars + 'half.circ'.length, undefined, undefined, '', 'half.circ');
    expect(fits.ok).toBe(true);
  });

  test('a name the marker format cannot hold is neither written nor read', async () => {
    for (const bad of ['', 'half', 'a/b.circ', 'half.circ&pick=x', '<builtin>/xor.circ', 'half.circ ']) {
      const encoded = await encodeShare(two, zlibCodec, SHARE_CAP, undefined, undefined, '', bad);
      if (!encoded.ok) throw new Error('expected a link');
      expect(encoded.fragment).not.toContain('entry=');
    }
    // Read back, `&` ends a key, so that one is not a name a reader can see.
    for (const bad of ['', 'half', 'a/b.circ', '<builtin>/xor.circ', 'half.circ%20', '../half.circ']) {
      expect(readHash(`#src0=AAAA&entry=${bad}`).entry).toBeUndefined();
    }
  });

  test('an entry the project does not have falls back to the last file', () => {
    const tabs = fromSource(two);
    expect(entryIndex(tabs, 'gone.circ')).toBe(1);
    expect(entryIndex(tabs, undefined)).toBe(1);
    expect(entryIndex(tabs, null)).toBe(1);
  });
});

describe('links made before the entry key existed still open', () => {
  // Written by hand in the format the site shipped before `entry`: plain
  // base64url under `src0`, then the panels. Nothing here is produced by the
  // encoder under test.
  const OLD_PLAIN = '#src0=Ly8gaGFsZi5jaXJjCmlucHV0IGEKaW5wdXQgYgpvdXRwdXQgcyA9IGEgeG9yIGIKCi8vIG1haW4uY2lyYwppbXBvcnQgImhhbGYuY2lyYyIgYXMgaGFsZgppbnB1dCB4CmlucHV0IHkKb3V0cHV0IHogPSBoYWxmKHgsIHkpLnMK&ui=truth,data,hex';

  test('a hand-written old link decodes, keeps its panels, and opens on the last file', async () => {
    const intent = readHash(OLD_PLAIN);
    expect(intent.entry).toBeUndefined();
    expect(intent.unknown).toBeUndefined();
    expect(decodeShareUi(intent.ui)).toEqual({ view: 'truth', data: true, base: 'hex' });
    const decoded = await decodeShare(OLD_PLAIN, zlibCodec);
    if (!decoded.ok) throw new Error('expected a source');
    const tabs = fromSource(decoded.source);
    expect(tabs.files.map((file) => file.name)).toEqual(['half.circ', 'main.circ']);
    expect(tabs.files[entryIndex(tabs, intent.entry)].name).toBe('main.circ');
  });

  test('the committed SAP-1 link, generated before the key existed, opens as it did', async () => {
    const intent = readHash(SAP1_FRAGMENT);
    expect(intent.entry).toBeUndefined();
    expect(intent.unknown).toBeUndefined();
    expect(intent.img).toBeDefined();
    expect(intent.face).toBeDefined();
    const decoded = await decodeShare(SAP1_FRAGMENT, zlibCodec);
    if (!decoded.ok) throw new Error('expected a source');
    const tabs = fromSource(decoded.source);
    expect(tabs.files.length).toBeGreaterThan(1);
    expect(entryIndex(tabs, intent.entry)).toBe(tabs.files.length - 1);
    const images = await decodeShareImages(SAP1_FRAGMENT, zlibCodec);
    expect(images?.ok).toBe(true);
  });
});
