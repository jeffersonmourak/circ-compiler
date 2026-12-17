// The size of a share link, both ways: what the Share button will make, and
// what the page will open. A link is refused for its length before a byte is
// decoded, and for what it unpacks to once inflation passes the store's limit.
import { describe, expect, test } from 'bun:test';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { Window } from 'happy-dom';
import {
  SHARE_CAP, SHARE_SOURCE_BYTES, decodeShare, decodeShareImages, encodeShare, readHash, shareChars, toBase64Url, tooLargeMessage,
  webStreamsCodec, type DeflateCodec,
} from '../src/utils/share-link.ts';
import { MAX_SOURCE_BYTES, buildCatalogue, defaultEnvelope, resolveInitial } from '../src/utils/playground-store.ts';
import { SAP1_FRAGMENT } from '../src/content/sap1-link.ts';
import { examples } from '../src/content/examples.ts';
import { tour } from '../src/content/tour.ts';
import { showShareRefusal } from '../src/scripts/share-refusal.ts';

let inflatedTo = 0;
const zlibCodec: DeflateCodec = {
  deflateRaw: async (bytes) => new Uint8Array(deflateRawSync(bytes)),
  // Honours the limit as the browser codec does: it stops past it and
  // answers with more than the limit. zlib stops by throwing, so the stand-in
  // answers with a buffer one byte over.
  inflateRaw: async (bytes, limit) => {
    let out: Uint8Array;
    try {
      out = new Uint8Array(inflateRawSync(bytes, limit === undefined ? {} : { maxOutputLength: limit + 1 }));
    } catch (err) {
      if (limit === undefined || (err as { code?: string }).code !== 'ERR_BUFFER_TOO_LARGE') throw err;
      out = new Uint8Array(limit + 1);
    }
    inflatedTo = out.length;
    return out;
  },
};
const deflated = (text: string) => toBase64Url(new Uint8Array(deflateRawSync(new TextEncoder().encode(text))));

/** Printable noise from a seeded generator: it does not compress away. */
function noise(length: number): string {
  let seed = 20261217;
  let out = '';
  for (let i = 0; i < length; i += 1) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    out += String.fromCharCode(33 + (seed % 90));
  }
  return out;
}

describe('the cap', () => {
  test('is 16,384 characters, and the source bound is the store\'s', () => {
    expect(SHARE_CAP).toBe(16384);
    expect(SHARE_SOURCE_BYTES).toBe(MAX_SOURCE_BYTES);
  });

  test('a link exactly at the cap is made, and opens', async () => {
    // Plain base64url is four characters for three bytes: 12,288 bytes of
    // source are 16,384 characters exactly.
    const source = noise((SHARE_CAP / 4) * 3);
    const link = await encodeShare(source, null);
    expect(link.ok && link.chars).toBe(SHARE_CAP);
    if (!link.ok) return;
    expect(shareChars(readHash(link.fragment))).toBe(SHARE_CAP);
    expect(await decodeShare(link.fragment, zlibCodec)).toEqual({ ok: true, key: 'src0', source });
  });

  test('one character over is not made, and is not opened', async () => {
    const source = noise((SHARE_CAP / 4) * 3 + 1);
    const link = await encodeShare(source, null);
    expect(link).toEqual({ ok: false, reason: 'too-large', key: 'src0', chars: SHARE_CAP + 2, cap: SHARE_CAP });
    // Hand-made, or from a build with a higher cap: refused on arrival.
    const fragment = `#src0=${toBase64Url(new TextEncoder().encode(source))}`;
    expect(await decodeShare(fragment, zlibCodec)).toEqual({ ok: false, reason: 'too-large', what: 'link', size: SHARE_CAP + 2, limit: SHARE_CAP });
  });

  test('images, panels and faces count on arrival as they do when made', async () => {
    const source = noise((SHARE_CAP / 4) * 3 - 30);
    const body = toBase64Url(new TextEncoder().encode(source));
    expect(body.length).toBe(SHARE_CAP - 40);
    const face = 'digit.circ:seven-segment';
    const fits = `#src0=${body}&ui=live,data&face=${face}`;
    expect(shareChars(readHash(fits))).toBe(SHARE_CAP - 40 + 9 + face.length);
    expect((await decodeShare(fits, zlibCodec)).ok).toBe(true);
    const over = `#src0=${body}&ui=live,data,clock,pin:clock&face=${face}`;
    expect(await decodeShare(over, zlibCodec)).toMatchObject({ ok: false, reason: 'too-large', what: 'link' });
    // The check comes first: a link that is too long is not decoded at all.
    inflatedTo = -1;
    expect(await decodeShare(`#src=${'A'.repeat(SHARE_CAP + 1)}`, zlibCodec)).toMatchObject({ reason: 'too-large', what: 'link', size: SHARE_CAP + 1 });
    expect(inflatedTo).toBe(-1);
  });

  test('a short link that inflates past the store\'s limit is refused, and inflation stops there', async () => {
    // A megabyte of one line: a few hundred characters of link.
    const bomb = deflated('input a\n'.repeat(131072));
    expect(bomb.length).toBeLessThan(4096);
    inflatedTo = 0;
    expect(await decodeShare(`#src=${bomb}`, zlibCodec)).toEqual({ ok: false, reason: 'too-large', what: 'source', limit: MAX_SOURCE_BYTES });
    // No megabyte was produced.
    expect(inflatedTo).toBeLessThanOrEqual(MAX_SOURCE_BYTES + 1);
  });

  test('the store\'s limit itself is allowed; one byte more is not', async () => {
    const line = 'input a\n';
    const exact = line.repeat(MAX_SOURCE_BYTES / line.length);
    expect(new TextEncoder().encode(exact).length).toBe(MAX_SOURCE_BYTES);
    expect(await decodeShare(`#src=${deflated(exact)}`, zlibCodec)).toEqual({ ok: true, key: 'src', source: exact });
    expect(await decodeShare(`#src=${deflated(`${exact}\n`)}`, zlibCodec)).toEqual({ ok: false, reason: 'too-large', what: 'source', limit: MAX_SOURCE_BYTES });
    // A codec that ignores the limit is caught by the same check.
    const careless: DeflateCodec = { ...zlibCodec, inflateRaw: async (bytes) => new Uint8Array(inflateRawSync(bytes)) };
    expect(await decodeShare(`#src=${deflated(`${exact}\n`)}`, careless)).toEqual({ ok: false, reason: 'too-large', what: 'source', limit: MAX_SOURCE_BYTES });
  });

  test('the browser codec stops inflating past the limit', async () => {
    const codec = webStreamsCodec();
    // bun has no `deflate-raw` stream on some versions; the page's codec is
    // then null and the zlib codec above stands for it.
    if (!codec) return;
    const bytes = new Uint8Array(deflateRawSync(new TextEncoder().encode('input a\n'.repeat(131072))));
    const out = await codec.inflateRaw(bytes, MAX_SOURCE_BYTES);
    expect(out.length).toBeGreaterThan(MAX_SOURCE_BYTES);
    expect(out.length).toBeLessThan(1048576);
    expect((await codec.inflateRaw(bytes)).length).toBe(1048576);
  });

  test('memory images are bounded too', async () => {
    const images = toBase64Url(new Uint8Array(deflateRawSync(new TextEncoder().encode(`{"a.circ":{"m":"${'00'.repeat(3 * 1024 * 1024)}"}}`))));
    expect(await decodeShareImages(`#src0=aQ&img=${images}`, zlibCodec)).toEqual({ ok: false, reason: 'too-large' });
  });

  test('nothing shipped is near either bound, and every old link still opens', async () => {
    for (const source of [...examples.map((e) => e.source), ...tour.map((t) => t.source)]) {
      const link = await encodeShare(source, zlibCodec);
      expect(link.ok).toBe(true);
      if (link.ok) expect(await decodeShare(link.fragment, zlibCodec)).toEqual({ ok: true, key: 'src', source });
    }
    // The longest link in the wild, made under the old cap of 8192.
    expect(shareChars(readHash(SAP1_FRAGMENT))).toBeLessThanOrEqual(8192);
    const sap1 = await decodeShare(SAP1_FRAGMENT, zlibCodec);
    expect(sap1.ok).toBe(true);
    expect((await decodeShareImages(SAP1_FRAGMENT, zlibCodec)).ok).toBe(true);
  });
});

describe('what the reader is told', () => {
  const catalogue = buildCatalogue(examples, tour);
  const defaultId = catalogue[0].id;
  const tooLong = { ok: false, reason: 'too-large', what: 'link', size: 20001, limit: SHARE_CAP } as const;
  const tooBig = { ok: false, reason: 'too-large', what: 'source', limit: MAX_SOURCE_BYTES } as const;

  test('the sentence names the size and the limit', () => {
    expect(tooLargeMessage(tooLong)).toBe('This share link is too large to open: it is 20,001 characters, and the limit is 16,384.');
    expect(tooLargeMessage(tooBig)).toBe('This share link is too large to open: its circuit is more than 32 KiB of source.');
  });

  test('a refused link is flagged, and the note says what is open in its place', () => {
    const last = resolveInitial({ intent: readHash('#src=AAA'), decoded: tooLong, env: { ...defaultEnvelope(), activeId: 'example:half-adder' }, catalogue, defaultId });
    expect(last.outcome.kind).toBe('active');
    expect(last.refused).toBe(true);
    expect(last.note).toBe('This share link is too large to open: it is 20,001 characters, and the limit is 16,384. The last project is open instead.');

    const first = resolveInitial({ intent: readHash('#src=AAA'), decoded: tooBig, env: defaultEnvelope(), catalogue, defaultId });
    expect(first.outcome.kind).toBe('default');
    expect(first.refused).toBe(true);
    expect(first.note).toBe('This share link is too large to open: its circuit is more than 32 KiB of source. The first example is open instead.');

    const pick = resolveInitial({ intent: readHash('#src=AAA&pick=tour:5'), decoded: tooLong, env: defaultEnvelope(), catalogue, defaultId });
    expect(pick.outcome.kind).toBe('pick');
    expect(pick.refused).toBe(true);
    expect(pick.note).toContain('The linked example is open instead.');
  });

  test('any other failure, and any success, is not a refusal', () => {
    const bad = resolveInitial({ intent: readHash('#src=AAA'), decoded: { ok: false, reason: 'bad-deflate' }, env: defaultEnvelope(), catalogue, defaultId });
    expect(bad.refused).toBe(false);
    expect(bad.note).toBe('That share link could not be decoded; opened the first example instead.');
    const ok = resolveInitial({ intent: readHash('#src=AAA'), decoded: { ok: true, key: 'src', source: 'input a\n' }, env: defaultEnvelope(), catalogue, defaultId });
    expect(ok.refused).toBe(false);
    expect(resolveInitial({ intent: {}, decoded: null, env: defaultEnvelope(), catalogue, defaultId }).refused).toBe(false);
  });

  test('the banner shows the sentence as an alert until it is dismissed', () => {
    const window = new Window();
    const previous = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = window.document;
    try {
      const banner = window.document.createElement('div') as unknown as HTMLElement;
      banner.hidden = true;
      showShareRefusal(banner, tooLargeMessage(tooLong));
      expect(banner.hidden).toBe(false);
      expect(banner.getAttribute('role')).toBe('alert');
      expect(banner.textContent).toContain('This share link is too large to open: it is 20,001 characters, and the limit is 16,384.');
      // The headline is set apart from the detail, with the warning mark before it.
      expect(banner.querySelector('strong')?.textContent).toBe('This share link is too large to open');
      expect(banner.querySelector('.pg-banner-icon svg')).not.toBeNull();
      (banner.querySelector('button') as unknown as { click(): void }).click();
      expect(banner.hidden).toBe(true);
      expect(banner.textContent).toBe('');
      expect(banner.getAttribute('role')).toBeNull();
    } finally {
      (globalThis as { document?: unknown }).document = previous;
    }
  });
});
