// The built gallery page, driven through its own script.
//
// The script is small enough that Astro inlines it, so it is taken from the
// page and run against a happy-dom copy of that same page. Run after
// `bun run build`; without a build the suite skips.

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Window } from 'happy-dom';
import { examples } from '../src/content/examples.ts';

const PAGE = resolve(import.meta.dir, '..', 'dist', 'gallery', 'index.html');
const html = existsSync(PAGE) ? readFileSync(PAGE, 'utf8') : null;

function open(hash = '') {
  const window = new Window({ url: `http://localhost/gallery${hash}` });
  window.document.write(html!.replace(/<script\b[\s\S]*?<\/script>/g, ''));
  const script = [...html!.matchAll(/<script type="module">([\s\S]*?)<\/script>/g)]
    .map((m) => m[1])
    .find((text) => text.includes('.gal-card'));
  if (!script) throw new Error('the gallery page carries no gallery script');
  const doc = window.document;
  // happy-dom has no layout, so there is nothing to scroll to.
  (window.HTMLElement.prototype as unknown as { scrollIntoView(): void }).scrollIntoView = () => {};
  new Function('window', 'document', 'location', 'CSS', 'navigator', 'setTimeout', script)(
    window, doc, window.location, { escape: (s: string) => s }, window.navigator, () => 0,
  );
  const ids = (selector: string) => Array.from(doc.querySelectorAll(selector), (el) => el.id);
  const click = (selector: string) => (doc.querySelector(selector) as unknown as HTMLElement).click();
  const type = (value: string) => {
    const input = doc.querySelector('.gal-search input') as unknown as HTMLInputElement;
    input.value = value;
    input.dispatchEvent(new window.Event('input') as unknown as Event);
  };
  return { doc, ids, click, type };
}

describe.skipIf(html === null)('the built gallery', () => {
  test('every example is a card with its own expansion, all closed', () => {
    const { doc, ids } = open();
    expect(ids('.gal-card')).toEqual(examples.map((ex) => ex.slug));
    expect(ids('.gal-x:not([hidden])')).toEqual([]);
    expect(doc.querySelectorAll('.gal-x')).toHaveLength(examples.length);
    expect(doc.querySelector('.gal-count')?.textContent).toBe(`${examples.length} circuits`);
    // Each card links into the playground by id, script or no script.
    for (const ex of examples) {
      expect(doc.querySelector(`#${ex.slug} .gal-open`)?.getAttribute('href')).toContain(`#pick=example:${ex.slug}`);
    }
  });

  test('one card is open at a time, and its buttons say so', () => {
    const { doc, ids, click } = open();
    click('#half-adder .gal-expand');
    expect(ids('.gal-x:not([hidden])')).toEqual(['gal-x-half-adder']);
    expect(doc.querySelector('#half-adder .gal-expand')?.getAttribute('aria-expanded')).toBe('true');
    expect(doc.querySelector('#half-adder .gal-expand-label')?.textContent).toBe('Collapse');
    click('#full-adder .gal-expand');
    expect(ids('.gal-x:not([hidden])')).toEqual(['gal-x-full-adder']);
    expect(doc.querySelector('#half-adder .gal-expand')?.getAttribute('aria-expanded')).toBe('false');
    expect(doc.querySelector('#half-adder')?.hasAttribute('data-open')).toBe(false);
    // The same button closes it, and so does the panel's own.
    click('#full-adder .gal-expand');
    expect(ids('.gal-x:not([hidden])')).toEqual([]);
    click('#full-adder .gal-expand');
    click('#gal-x-full-adder .gal-x-close');
    expect(ids('.gal-x:not([hidden])')).toEqual([]);
  });

  test('previous and next walk the cards in page order and stop at the ends', () => {
    const { doc, ids, click } = open();
    const first = examples[0].slug;
    click(`#${first} .gal-expand`);
    const prev = doc.querySelector(`#gal-x-${first} [data-step="-1"]`) as unknown as HTMLButtonElement;
    expect(prev.disabled).toBe(true);
    click(`#gal-x-${first} [data-step="1"]`);
    expect(ids('.gal-x:not([hidden])')).toEqual([`gal-x-${ids('.gal-card')[1]}`]);
  });

  test('search and filters hide cards, empty tiers and a hidden card\'s expansion', () => {
    const { doc, ids, click, type } = open();
    click('#inverter-chain .gal-expand');
    type('adder');
    const adders = examples.filter((ex) => /adder/i.test(`${ex.title} ${ex.lede} ${ex.slug}`)).map((ex) => ex.slug);
    expect(ids('.gal-card:not([hidden])')).toEqual(adders);
    expect(doc.querySelector('.gal-count')?.textContent).toBe(`${adders.length} of ${examples.length}`);
    expect(ids('.gal-x:not([hidden])')).toEqual([]);
    expect(doc.querySelector('.gal-tier[data-level="intro"]')?.hasAttribute('hidden')).toBe(true);

    click('.gal-chip[data-level="advanced"]');
    expect(doc.querySelector('.gal-chip[data-level="advanced"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(doc.querySelector('.gal-chip[data-level="all"]')?.getAttribute('aria-pressed')).toBe('false');
    for (const id of ids('.gal-card:not([hidden])')) {
      expect(examples.find((ex) => ex.slug === id)?.level).toBe('advanced');
    }

    type('no such circuit');
    expect(ids('.gal-card:not([hidden])')).toEqual([]);
    expect(doc.querySelector('.gal-empty')?.hasAttribute('hidden')).toBe(false);
    click('.gal-clear');
    expect(ids('.gal-card:not([hidden])')).toEqual(examples.map((ex) => ex.slug));
    expect(doc.querySelector('.gal-empty')?.hasAttribute('hidden')).toBe(true);

    click('.gal-chip[data-tag="Memory"]');
    expect(ids('.gal-card:not([hidden])')).toEqual(examples.filter((ex) => /^\s*(rom|ram)\b/m.test(ex.source)).map((ex) => ex.slug));
  });

  test('a link to one circuit opens it', () => {
    const { ids } = open('#sr-latch');
    expect(ids('.gal-x:not([hidden])')).toEqual(['gal-x-sr-latch']);
  });
});
