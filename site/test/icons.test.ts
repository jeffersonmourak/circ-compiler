import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ICONS, iconMarkup } from '../src/scripts/icons.ts';

describe('the workbench icon set', () => {
  test('every icon is shapes only: no script, no colour, no size of its own', () => {
    for (const [name, body] of Object.entries(ICONS)) {
      expect(body, name).toMatch(/^(<(path|rect|circle)\b[^<>]*\/>)+$/);
      expect(body, name).not.toMatch(/stroke=|style=|on\w+=|href/);
      // The one filled shape allowed is a dot; nothing names a colour but currentColor.
      expect(body.replace(/fill="currentColor"/g, ''), name).not.toContain('fill=');
    }
  });

  test('markup is a decorative 24px-grid svg', () => {
    const svg = iconMarkup('search');
    expect(svg).toStartWith('<svg class="pg-icon" viewBox="0 0 24 24" aria-hidden="true"');
    expect(svg).toContain(ICONS.search);
  });

  test('the playground draws its chrome from the set, not from glyphs', () => {
    const src = readFileSync(resolve(import.meta.dir, '..', 'src', 'components', 'Playground.astro'), 'utf8');
    expect(src.includes('viewBox="0 0 16 16"')).toBe(false);
    for (const glyph of ['✎', '⧉', '⌕', '▾', '▸', '◂', '▴', '⚠', '＋']) expect(src.includes(glyph), glyph).toBe(false);
  });
});
