// The agent's replies as rich text. A model writes Markdown; the transcript
// keeps the reply as the plain text it arrived as, and this draws a second,
// unstored element from it. Parsing is separate from drawing so it can be
// tested without a page, and drawing builds elements one by one: no reply
// text is ever read as HTML.
//
// The subset is what a reply about a circuit uses: paragraphs, headings,
// lists, fenced and inline code, bold, italic, links, quotes, rules and pipe
// tables. Anything else stays as the text it was.

export type Inline =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'strong'; kids: Inline[] }
  | { kind: 'em'; kids: Inline[] }
  | { kind: 'link'; href: string; kids: Inline[] };

export type Block =
  | { kind: 'p'; kids: Inline[] }
  | { kind: 'heading'; level: number; kids: Inline[] }
  | { kind: 'code'; lang: string; text: string }
  | { kind: 'list'; ordered: boolean; start: number; items: Block[][] }
  | { kind: 'quote'; kids: Block[] }
  | { kind: 'table'; head: Inline[][]; rows: Inline[][][] }
  | { kind: 'rule' };

/** A link a reply may carry: the web and mail, nothing that runs. */
export function safeHref(raw: string): string | null {
  const href = raw.trim();
  return /^(https?:\/\/|mailto:)/i.test(href) ? href : null;
}

const text = (value: string): Inline[] => (value ? [{ kind: 'text', text: value }] : []);

/** The inline marks of one run of text. An opening mark with no close stays as written. */
export function parseInline(source: string): Inline[] {
  const out: Inline[] = [];
  let plain = '';
  const flush = () => { out.push(...text(plain)); plain = ''; };
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\\' && i + 1 < source.length && /[\\`*_[\]()#|>~-]/.test(source[i + 1])) { plain += source[i + 1]; i += 2; continue; }
    if (ch === '`') {
      const ticks = /^`+/.exec(source.slice(i))![0];
      const end = source.indexOf(ticks, i + ticks.length);
      if (end !== -1) { flush(); out.push({ kind: 'code', text: source.slice(i + ticks.length, end).replace(/^ (.*) $/s, '$1') }); i = end + ticks.length; continue; }
    }
    if (ch === '*' || ch === '_') {
      const double = source[i + 1] === ch;
      const mark = double ? ch + ch : ch;
      // An underscore inside a word is a name (`carry_in`), not emphasis.
      const inWord = ch === '_' && /\w/.test(source[i - 1] ?? '');
      const end = inWord ? -1 : closing(source, mark, i + mark.length);
      if (end !== -1) {
        flush();
        out.push({ kind: double ? 'strong' : 'em', kids: parseInline(source.slice(i + mark.length, end)) });
        i = end + mark.length;
        continue;
      }
    }
    if (ch === '[') {
      const link = /^\[([^\]\n]*)\]\(([^)\s]+)\)/.exec(source.slice(i));
      const href = link ? safeHref(link[2]) : null;
      if (link && href) { flush(); out.push({ kind: 'link', href, kids: parseInline(link[1]) }); i += link[0].length; continue; }
    }
    plain += ch;
    i += 1;
  }
  flush();
  return out;
}

/** Where `mark` closes a span opened before `from`: next to text on its left, and not inside code. */
function closing(source: string, mark: string, from: number): number {
  if (from >= source.length || /\s/.test(source[from])) return -1;
  for (let i = from; i < source.length; i += 1) {
    if (source[i] === '`') { const end = source.indexOf('`', i + 1); if (end === -1) return -1; i = end; continue; }
    if (!source.startsWith(mark, i) || /\s/.test(source[i - 1])) continue;
    // `*` closing a single mark must not be half of a `**`.
    if (mark.length === 1 && (source[i + 1] === mark || source[i - 1] === mark)) { if (source[i + 1] === mark) i += 1; continue; }
    if (mark === '_' && /\w/.test(source[i + 1] ?? '')) continue;
    return i;
  }
  return -1;
}

const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const ITEM = /^(\s*)([-*+]|(\d{1,9})[.)])\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const TABLE_RULE = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;

const cells = (line: string): string[] => line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((cell) => cell.trim());

/** The blocks of a reply. A fence left open, as while a reply is still arriving, runs to the end. */
export function parseMarkdown(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') { i += 1; continue; }
    const fence = FENCE.exec(line);
    if (fence) {
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !new RegExp(`^\\s{0,3}${fence[1][0]}{${fence[1].length},}\\s*$`).test(lines[i])) { body.push(lines[i]); i += 1; }
      i += 1;
      out.push({ kind: 'code', lang: fence[2], text: body.join('\n') });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) { out.push({ kind: 'heading', level: heading[1].length, kids: parseInline(heading[2]) }); i += 1; continue; }
    if (RULE.test(line)) { out.push({ kind: 'rule' }); i += 1; continue; }
    if (line.includes('|') && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1]) && lines[i + 1].includes('-')) {
      const head = cells(line).map(parseInline);
      const rows: Inline[][][] = [];
      i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
        const row = cells(lines[i]).map(parseInline);
        while (row.length < head.length) row.push([]);
        rows.push(row.slice(0, head.length));
        i += 1;
      }
      out.push({ kind: 'table', head, rows });
      continue;
    }
    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i])) { body.push(QUOTE.exec(lines[i])![1]); i += 1; }
      out.push({ kind: 'quote', kids: parseMarkdown(body.join('\n')) });
      continue;
    }
    const first = ITEM.exec(line);
    if (first) {
      const ordered = first[3] !== undefined;
      const indent = first[1].length;
      const items: string[][] = [];
      while (i < lines.length) {
        const item = ITEM.exec(lines[i]);
        if (item && item[1].length <= indent + 1 && (item[3] !== undefined) === ordered) { items.push([item[4]]); i += 1; continue; }
        // A deeper or continued line belongs to the item above it; a blank line ends the list unless more of it follows.
        if (lines[i].trim() === '') {
          const next = lines[i + 1] ?? '';
          if (items.length && /^\s{2,}\S/.test(next)) { items.at(-1)!.push(''); i += 1; continue; }
          const more = ITEM.exec(next);
          if (more && more[1].length <= indent + 1 && (more[3] !== undefined) === ordered) { i += 1; continue; }
          break;
        }
        if (/^\s{2,}\S/.test(lines[i]) && items.length) { items.at(-1)!.push(lines[i].slice(Math.min(indent + 2, /^\s*/.exec(lines[i])![0].length))); i += 1; continue; }
        if (FENCE.test(lines[i]) || HEADING.test(lines[i]) || RULE.test(lines[i]) || QUOTE.test(lines[i])) break;
        if (items.length) { items.at(-1)![0] += ` ${lines[i].trim()}`; i += 1; continue; }
        break;
      }
      out.push({ kind: 'list', ordered, start: ordered ? Number(first[3]) : 1, items: items.map((item) => parseMarkdown(item.join('\n'))) });
      continue;
    }
    const body: string[] = [];
    while (i < lines.length && lines[i].trim() !== '' && !FENCE.test(lines[i]) && !HEADING.test(lines[i]) && !RULE.test(lines[i]) && !QUOTE.test(lines[i]) && !(body.length && ITEM.test(lines[i]))) {
      body.push(lines[i].trim());
      i += 1;
    }
    out.push({ kind: 'p', kids: parseInline(body.join('\n')) });
  }
  return out;
}

function drawInline(doc: Document, nodes: Inline[]): Node[] {
  return nodes.map((node) => {
    if (node.kind === 'text') return doc.createTextNode(node.text);
    if (node.kind === 'code') { const code = doc.createElement('code'); code.textContent = node.text; return code; }
    const element = doc.createElement(node.kind === 'link' ? 'a' : node.kind);
    if (node.kind === 'link') { element.setAttribute('href', node.href); element.setAttribute('target', '_blank'); element.setAttribute('rel', 'noopener noreferrer'); }
    element.append(...drawInline(doc, node.kids));
    return element;
  });
}

/** The blocks as elements. A heading is drawn two levels down: the panel has its own. */
export function drawMarkdown(doc: Document, blocks: Block[]): Node[] {
  return blocks.map((block) => {
    if (block.kind === 'rule') return doc.createElement('hr');
    if (block.kind === 'code') {
      const pre = doc.createElement('pre');
      const code = doc.createElement('code');
      if (block.lang) pre.dataset.lang = block.lang;
      code.textContent = block.text;
      pre.append(code);
      return pre;
    }
    if (block.kind === 'heading') {
      const heading = doc.createElement(`h${Math.min(6, block.level + 3)}`);
      heading.dataset.level = String(block.level);
      heading.append(...drawInline(doc, block.kids));
      return heading;
    }
    if (block.kind === 'list') {
      const list = doc.createElement(block.ordered ? 'ol' : 'ul');
      if (block.ordered && block.start !== 1) list.setAttribute('start', String(block.start));
      for (const item of block.items) {
        const li = doc.createElement('li');
        // An item that is one paragraph is its text alone, so a tight list stays tight.
        if (item.length === 1 && item[0].kind === 'p') li.append(...drawInline(doc, item[0].kids));
        else li.append(...drawMarkdown(doc, item));
        list.append(li);
      }
      return list;
    }
    if (block.kind === 'quote') { const quote = doc.createElement('blockquote'); quote.append(...drawMarkdown(doc, block.kids)); return quote; }
    if (block.kind === 'table') {
      const wrap = doc.createElement('div');
      wrap.className = 'pg-chat-table';
      const table = doc.createElement('table');
      const head = doc.createElement('tr');
      for (const cell of block.head) { const th = doc.createElement('th'); th.append(...drawInline(doc, cell)); head.append(th); }
      const thead = doc.createElement('thead');
      thead.append(head);
      const tbody = doc.createElement('tbody');
      for (const row of block.rows) {
        const tr = doc.createElement('tr');
        for (const cell of row) { const td = doc.createElement('td'); td.append(...drawInline(doc, cell)); tr.append(td); }
        tbody.append(tr);
      }
      table.append(thead, tbody);
      wrap.append(table);
      return wrap;
    }
    const p = doc.createElement('p');
    p.append(...drawInline(doc, block.kids));
    return p;
  });
}
