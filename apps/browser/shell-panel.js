// apps/browser/shell-panel.js — the app's frame, as a desktop P2P client has one: a top bar with
// the state and one Start/Stop, a sidebar of views (one shown at a time, named in the address
// after #, so each can be linked to), a status bar, and the appearance settings. Its methods
// are mixed into BrowserNodeApp (see app.js), so `this` is the app.
import { EarningsEstimate } from '../../src/mining/earnings-estimate.js';
import { PageView } from './page-view.js';

export class ShellPanel {
  /**
   * The views, in sidebar order; the first is shown when the address names none. The
   * shell refreshes its readouts every REFRESH_MS from the app's own state, not from
   * other elements' text.
   */
  static VIEWS = ['overview', 'account', 'storage', 'mining', 'peers', 'wallet', 'activity', 'settings', 'help'];
  static REFRESH_MS = 1000;
  static THEME = 'weave-tab-miner.theme';

  startShell() {
    addEventListener('hashchange', () => this.showView(this.viewInAddress()));
    this.showView(this.viewInAddress());
    this.applyTheme(this.savedTheme());
    this.view.elements.themeSelect.value = this.savedTheme();
    this.view.elements.themeSelect.addEventListener('change', (event) => this.chooseTheme(event.target.value));
    setInterval(() => this.refreshShell(), ShellPanel.REFRESH_MS);
    this.refreshShell();
  }

  /** The view the address names after #, or the first; other anchors (#something-else) leave the view as it is. */
  viewInAddress() {
    const name = location.hash.slice(1);
    return ShellPanel.VIEWS.includes(name) ? name : this.openView ?? ShellPanel.VIEWS[0];
  }

  showView(name) {
    this.openView = name;
    for (const view of document.querySelectorAll('[data-view]')) view.hidden = view.dataset.view !== name;
    for (const link of document.querySelectorAll('[data-nav]')) {
      if (link.dataset.nav === name) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    if (this.view.elements.appState) this.refreshShell();
  }

  /** The top bar's one button: the one-button start when stopped, Stop when starting or mining. */
  toggleMiningFromTopBar() {
    if (this.running || (this.quickStarting && !this.quickStartStopped)) this.stopMining();
    else if (!this.quickStarting) this.quickStart();
  }

  /** "stopped", "starting" (the one-button start at work) or "mining". */
  get shellState() {
    if (this.running) return 'mining';
    // A quick start told to stop finishes its current stage quietly, then ends without mining.
    return this.quickStarting && !this.quickStartStopped ? 'starting' : 'stopped';
  }

  refreshShell() {
    const state = this.shellState;
    const pill = this.view.elements.appState;
    pill.dataset.state = state;
    pill.textContent = state[0].toUpperCase() + state.slice(1);
    const button = this.view.elements.topStartButton;
    button.textContent = state === 'stopped' ? 'Start' : 'Stop';
    button.disabled = Boolean(this.quickStarting && this.quickStartStopped); // until the stopped start has ended

    const height = this.session ? this.session.height.toLocaleString() : '—';
    const held = PageView.formatBytes(this.storage?.byteCount ?? 0);
    const peers = this.peerSessionMade?.linkedMembers().length ?? 0; // read only: reading peerSession would make one
    this.view.setText('topHeight', height);
    this.view.setText('statusState', state);
    this.view.setText('statusHeight', height);
    this.view.setText('statusStep', this.session ? this.session.latestStepNumber.toLocaleString() : '—');
    this.view.setText('statusPeers', String(peers));
    this.view.setText('statusHeld', held);
    this.view.setText('statusEarned', `${EarningsEstimate.microAr(this.earnings?.earnedWinston ?? 0).toFixed(3)} µAR`);
    this.view.setText('navStorage', held);
    this.view.setText('navMining', this.running ? `${this.stepsMined.toLocaleString()} steps` : '');
    this.view.setText('navPeers', peers ? String(peers) : '');
  }

  savedTheme() {
    try {
      return localStorage.getItem(ShellPanel.THEME) ?? 'system';
    } catch {
      return 'system';
    }
  }

  /** "system" follows the device's light or dark setting; "light" and "dark" override it (the stylesheet's :root[data-theme]). */
  applyTheme(theme) {
    if (theme === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
  }

  chooseTheme(theme) {
    this.applyTheme(theme);
    try {
      localStorage.setItem(ShellPanel.THEME, theme);
    } catch {
      // kept for this visit only
    }
  }
}
