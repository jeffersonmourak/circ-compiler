// The workbench's icons: one hand-drawn set on a 24px grid, stroked with
// `currentColor`. Each entry is the inside of an `<svg viewBox="0 0 24 24">`;
// `.pg-icon` in global.css supplies the stroke. Nothing here is fetched, and
// every string is a literal, so `innerHTML` and `set:html` are safe with them.

export const ICONS = {
  library: '<path d="M4 5h6a2 2 0 0 1 2 2v12a2 2 0 0 0-2-2H4z"/><path d="M20 5h-6a2 2 0 0 0-2 2v12a2 2 0 0 1 2-2h6z"/>',
  agent: '<rect x="5" y="8" width="14" height="10" rx="2"/><path d="M12 4v4M9 13h.01M15 13h.01M2 13h3M19 13h3"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1"/>',
  docs: '<path d="M6 3h9l4 4v14H6z"/><path d="M15 3v4h4M9 12h7M9 16h7"/>',
  gallery: '<rect x="4" y="4" width="7" height="7"/><rect x="13" y="4" width="7" height="7"/><rect x="4" y="13" width="7" height="7"/><rect x="13" y="13" width="7" height="7"/>',
  share: '<path d="M12 15V4M8 8l4-4 4 4M5 13v6h14v-6"/>',
  download: '<path d="M12 4v11M8 11l4 4 4-4M5 19h14"/>',
  theme: '<circle cx="12" cy="12" r="8.5"/><path d="M12 3.5v17M12 7.5h7.2M12 12h8.5M12 16.5h7.2"/>',
  more: '<circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/>',
  chevronDown: '<path d="M6 9l6 6 6-6"/>',
  chevronUp: '<path d="M6 15l6-6 6 6"/>',
  chevronRight: '<path d="M9 6l6 6-6 6"/>',
  chevronLeft: '<path d="M15 6l-6 6 6 6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  search: '<circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  warning: '<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17h.01"/>',
  code: '<path d="M8 7l-5 5 5 5M16 7l5 5-5 5"/>',
  circuit: '<circle cx="6" cy="12" r="3"/><circle cx="18" cy="12" r="3"/><path d="M9 12h6"/>',
  panel: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M15 5v14"/>',
  panelLeft: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M9 5v14"/>',
  bench: '<path d="M4 7h10M4 17h6"/><circle cx="17" cy="7" r="3"/><circle cx="13" cy="17" r="3"/>',
  console: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 10l3 2-3 2M12 15h4"/>',
  rename: '<path d="M4 20l1-4L16 5l3 3L8 19z"/>',
  duplicate: '<rect x="8" y="8" width="11" height="11" rx="1.5"/><path d="M5 15V5h10"/>',
} as const;

export type IconName = keyof typeof ICONS;

/** The icon as markup, for a place that builds its DOM by hand. */
export function iconMarkup(name: IconName): string {
  return `<svg class="pg-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${ICONS[name]}</svg>`;
}
