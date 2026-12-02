// apps/browser/markdown-view.js — shows the repository's documents (docs/*.md) in the page's
// Help view: the markdown they use, built as DOM nodes (never HTML from the text, so a
// document cannot run anything).

export class MarkdownView {
  /**
   * Covers what docs/ uses: headings, paragraphs, bulleted and numbered lists (continued
   * lines joining their item), fenced code, tables, and inline `code`, **bold**, *emphasis*
   * and [links](url). A link to another document by its file name (HOSTING.md) calls
   * `onDocumentLink(name)` instead of leaving the page. Approximation: nested lists render
   * flat, which docs/ does not rely on.
   */
  constructor({ onDocumentLink = () => {} } = {}) {
    this.onDocumentLink = onDocumentLink;
  }

  /** The document `text` as a fragment of elements. */
  render(text) {
    const fragment = document.createDocumentFragment();
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    for (let index = 0; index < lines.length;) {
      const line = lines[index];
      if (!line.trim()) {
        index++;
      } else if (line.startsWith('```')) {
        const code = [];
        for (index++; index < lines.length && !lines[index].startsWith('```'); index++) code.push(lines[index]);
        index++;
        const pre = document.createElement('pre');
        pre.append(Object.assign(document.createElement('code'), { textContent: code.join('\n') }));
        fragment.append(pre);
      } else if (/^#{1,6} /.test(line)) {
        const level = Math.min(6, line.match(/^#+/)[0].length + 1); // the page's own h1 sits above
        fragment.append(this.inline(document.createElement(`h${level}`), line.replace(/^#+ /, '')));
        index++;
      } else if (line.startsWith('|')) {
        const rows = [];
        for (; index < lines.length && lines[index].startsWith('|'); index++) rows.push(lines[index]);
        fragment.append(this.table(rows));
      } else if (/^\s*([-*]|\d+\.) /.test(line)) {
        const ordered = /^\s*\d+\. /.test(line);
        const list = document.createElement(ordered ? 'ol' : 'ul');
        while (index < lines.length && /^\s*([-*]|\d+\.) /.test(lines[index])) {
          let item = lines[index].replace(/^\s*([-*]|\d+\.) /, '');
          for (index++; index < lines.length && /^\s{2,}\S/.test(lines[index]) && !/^\s*([-*]|\d+\.) /.test(lines[index]); index++) item += ` ${lines[index].trim()}`;
          list.append(this.inline(document.createElement('li'), item));
        }
        fragment.append(list);
      } else {
        const paragraph = [];
        for (; index < lines.length && lines[index].trim() && !/^(#|```|\||\s*([-*]|\d+\.) )/.test(lines[index]); index++) paragraph.push(lines[index].trim());
        fragment.append(this.inline(document.createElement('p'), paragraph.join(' ')));
      }
    }
    return fragment;
  }

  table(rows) {
    const cells = (row) => row.replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim());
    const table = document.createElement('table');
    const [head, , ...body] = rows; // the second row is the |---| rule
    const headRow = table.createTHead().insertRow();
    for (const cell of cells(head)) headRow.append(this.inline(document.createElement('th'), cell));
    const tbody = table.createTBody();
    for (const row of body) {
      const tableRow = tbody.insertRow();
      for (const cell of cells(row)) tableRow.append(this.inline(document.createElement('td'), cell));
    }
    const wrap = Object.assign(document.createElement('div'), { className: 'table-wrap' });
    wrap.append(table);
    return wrap;
  }

  /** Fills `element` with `text`'s inline markup: code first (its contents stay as written), then links, bold and emphasis. */
  inline(element, text) {
    const pattern = /`([^`]+)`|\[([^\]]+)\]\(([^)]+)\)|\*\*([^*]+)\*\*|\*([^*]+)\*/g;
    let last = 0;
    for (const match of text.matchAll(pattern)) {
      element.append(text.slice(last, match.index));
      const [, code, linkText, href, bold, emphasis] = match;
      if (code !== undefined) element.append(Object.assign(document.createElement('code'), { textContent: code }));
      else if (linkText !== undefined) element.append(this.link(linkText, href));
      else if (bold !== undefined) element.append(this.inline(document.createElement('strong'), bold));
      else element.append(this.inline(document.createElement('em'), emphasis));
      last = match.index + match[0].length;
    }
    element.append(text.slice(last));
    return element;
  }

  link(text, href) {
    const anchor = this.inline(document.createElement('a'), text);
    if (/^[A-Z-]+\.md$/.test(href)) {
      anchor.href = `#help`;
      anchor.addEventListener('click', (event) => {
        event.preventDefault();
        this.onDocumentLink(href);
      });
    } else if (/^https?:\/\//.test(href)) {
      Object.assign(anchor, { href, target: '_blank', rel: 'noopener' });
    } else {
      anchor.href = `https://github.com/fuzzyTew/weave-tab-miner/blob/main/docs/${href}`; // a repository path
      Object.assign(anchor, { target: '_blank', rel: 'noopener' });
    }
    return anchor;
  }
}
