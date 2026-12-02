// apps/browser/help-panel.js — the Help view's documents: the protocol, the group-mining
// design and hosting, from docs/, embedded in the page when it is built. Its methods are
// mixed into BrowserNodeApp (see app.js), so `this` is the app.
import { BundledResources } from './resources.js';
import { MarkdownView } from './markdown-view.js';

export class HelpPanel {
  /** The documents offered, by file name, in the order shown, with what each is for. */
  static DOCUMENTS = [
    ['PROTOCOL.md', 'The protocol: how members share work, form the pool key and sign, and the threshold library'],
    ['HOSTING.md', 'Hosting: buckets (B2, R2), the Node miner, a cloud server, a relay'],
    ['GROUP-MINING.md', 'Group mining: the design, its reasons and measurements'],
  ];

  startHelp() {
    const list = this.view.elements.helpDocuments;
    for (const [name, label] of HelpPanel.DOCUMENTS) {
      const button = Object.assign(document.createElement('button'), { type: 'button', textContent: label });
      button.dataset.document = name;
      button.addEventListener('click', () => this.showDocument(name));
      list.append(button);
    }
  }

  /** Shows a document from docs/ in the Help view (and opens the view). */
  showDocument(name) {
    const documents = BundledResources.helpDocuments();
    const text = documents[name];
    const target = this.view.elements.helpDocument;
    this.markdownView ??= new MarkdownView({ onDocumentLink: (other) => this.showDocument(other) });
    target.replaceChildren(text ? this.markdownView.render(text) : Object.assign(document.createElement('p'), { textContent: `${name} is not in this build of the page.` }));
    for (const button of this.view.elements.helpDocuments.querySelectorAll('button')) button.setAttribute('aria-pressed', String(button.dataset.document === name));
    location.hash = 'help';
    target.scrollIntoView({ block: 'start' });
  }
}
