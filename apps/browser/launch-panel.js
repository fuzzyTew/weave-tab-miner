// apps/browser/launch-panel.js — the first thing a visitor sees: what Arweave is, how much of
// this device to help with, and, once running, what the work has earned. Its methods are
// mixed into BrowserNodeApp (see app.js), so `this` is the app.
import { EarningsEstimate } from '../../src/mining/earnings-estimate.js';
import { SolutionOdds } from '../../src/mining/odds.js';
import { PageView } from './page-view.js';
import { StorageScale } from '../../src/storage/storage-scale.js';

export class LaunchPanel {
  /**
   * Shows the welcome on a first visit (and from the "What is this?" button after): one
   * tap starts mining with a small amount of storage, adjustable, and joins the public
   * cloud if wanted. The earnings bar then ticks: the expected value of the mining so far
   * (EarningsEstimate), and what it buys as permanent storage at today's price.
   */
  static WELCOMED = 'weave-tab-miner.welcomed';
  static EARNED = 'weave-tab-miner.expected-earnings';
  /**
   * Whether the person left this page mining, so a reload resumes it: "yes", or "local-steps"
   * when they chose to mine on steps computed here; cleared when they press Stop.
   */
  static MINING = 'weave-tab-miner.mining';
  static TICK_MS = 1000;
  static RATES_EVERY_MS = 30_000;
  static PRICE_EVERY_MS = 600_000;
  static PRICE_SAMPLE_BYTES = 2 ** 20;
  /**
   * Storage choices on the welcome's slider (StorageScale, as every storage place's): bytes,
   * small first as the default (a newcomer agrees to little), doubling up to 4 TiB, then
   * "max", all the browser allows (StorageAllowance).
   */
  static STORAGE_SCALE = new StorageScale({ withNone: false, withMax: true });

  startLaunchPanel() {
    let saved = 0;
    try {
      saved = Number(localStorage.getItem(LaunchPanel.EARNED) ?? 0) || 0;
    } catch {
      // nothing saved
    }
    this.earnings = new EarningsEstimate({ earnedWinston: saved });
    this.view.elements.launchStorageInput.max = String(LaunchPanel.STORAGE_SCALE.lastPosition);
    this.showLaunchStorage();
    setInterval(() => this.tickEarnings(), LaunchPanel.TICK_MS);
    setInterval(() => this.refreshEarningRates(), LaunchPanel.RATES_EVERY_MS);
    this.refreshEarningRates();
    setInterval(() => this.refreshStoragePrice(), LaunchPanel.PRICE_EVERY_MS);
    this.refreshStoragePrice();
    let welcomed = false;
    try {
      welcomed = localStorage.getItem(LaunchPanel.WELCOMED) === 'yes';
    } catch {
      // treated as a first visit
    }
    if (!welcomed) this.openWelcome();
  }

  openWelcome() {
    this.view.elements.launchDialog.showModal?.();
  }

  /** The welcome's choice, as a storage setting: bytes, or "max". */
  get launchStorageSetting() {
    return LaunchPanel.STORAGE_SCALE.amountAt(Number(this.view.elements.launchStorageInput.value));
  }

  showLaunchStorage() {
    const setting = this.launchStorageSetting;
    const quota = this.storageQuotaBytes;
    this.view.setText('launchStorageValue', setting === 'max' ? `all this browser allows${quota ? ` (now about ${PageView.formatBytes(quota)})` : ''}` : PageView.formatBytes(setting));
  }

  /** The welcome's Start: the chosen storage, the public cloud if ticked (remembered for later starts), and the one-button start. */
  async startFromWelcome() {
    try {
      localStorage.setItem(LaunchPanel.WELCOMED, 'yes');
    } catch {
      // shown again next visit
    }
    this.view.elements.launchDialog.close?.();
    this.setStorageTarget(this.launchStorageSetting);
    this.joinsCloudOnStart = this.view.elements.launchCloudInput.checked;
    await this.quickStart(); // joins the cloud too, when chosen (GroupPanel.joinsCloudOnStart)
  }

  /** What the person last chose about mining: "yes", "local-steps", or null (stopped, or never started). */
  get rememberedMining() {
    try {
      return localStorage.getItem(LaunchPanel.MINING);
    } catch {
      return null;
    }
  }

  set rememberedMining(choice) {
    try {
      if (choice) localStorage.setItem(LaunchPanel.MINING, choice);
      else localStorage.removeItem(LaunchPanel.MINING);
    } catch {
      // a reload will not resume
    }
  }

  /** On load: mining again if the page was left mining, as the person would expect of a reload. */
  resumeMining() {
    if (!this.rememberedMining) return;
    this.view.log('this page was left mining; starting again (Stop ends that)');
    this.quickStart();
  }

  /** Stop pressed by the person: stopped now (a quick start under way ends before mining) and after a reload. */
  stopMining() {
    this.rememberedMining = null;
    if (this.quickStarting) this.quickStartStopped = true;
    this.stop();
    this.refreshShell?.();
  }

  notNowFromWelcome() {
    try {
      localStorage.setItem(LaunchPanel.WELCOMED, 'yes');
    } catch {
      // shown again next visit
    }
    this.view.elements.launchDialog.close?.();
  }

  /** New rates for the estimate: the wait for a solution with what is held now, and the tip block's reward. */
  refreshEarningRates() {
    if (!this.session || !this.storage) return;
    const partitionNumbers = this.storage.partitionsToMine(this.partitionNumber);
    const expectedSecondsPerSolution = this.storage.byteCount ? SolutionOdds.expectedSecondsPerSolution({ storage: this.storage, partitionNumbers, session: this.session }) : Infinity;
    this.earnings.update({ expectedSecondsPerSolution, rewardWinston: this.tipRewardWinston ?? 0n, mining: this.miningForReal });
  }

  async refreshStoragePrice() {
    try {
      const winston = await this.gateway.priceWinston(LaunchPanel.PRICE_SAMPLE_BYTES);
      this.earnings.setPrice(Number(winston) / LaunchPanel.PRICE_SAMPLE_BYTES);
    } catch (error) {
      console.warn('storage price unavailable', error); // storage shows as unknown until it comes
    }
  }

  /** Mining that could earn: on the live chain, with real RandomX and no test settings (a sample replay or eased difficulty earns nothing). */
  get miningForReal() {
    return Boolean(this.running) && this.blockOrigin === 'live' && !this.isTestMode && Boolean(this.usingRealRandomx);
  }

  /** Whose the earnings are: the shared key's are anyone's to spend (its keyfile is public). */
  get earningsOwner() {
    if (!this.identity) return '';
    return this.identity.address === this.sharedKeyAddress() ? ', for the shared account (anyone can spend it)' : ', for this address';
  }

  tickEarnings() {
    if (this.miningForReal !== this.earnings.mining) this.refreshEarningRates(); // started or stopped since the last refresh
    const earned = this.earnings.tick();
    const held = this.storage?.byteCount ?? 0;
    this.view.setText('earnHeld', PageView.formatBytes(held));
    this.view.setText('earnExpected', `${EarningsEstimate.microAr(earned).toFixed(3)} µAR`);
    const bytes = this.earnings.storageBytes;
    this.view.setText('earnStorage', bytes === null ? '…' : PageView.formatBytes(bytes));
    this.view.setText('earnRate', this.earnings.mining && this.earnings.winstonPerSecond ? `${EarningsEstimate.microAr(this.earnings.winstonPerSecond * 3600).toFixed(3)} µAR an hour${this.earningsOwner}` : this.running ? 'not counted: a sample or test settings' : 'not mining');
    if (Math.floor(Date.now() / 1000) % 10 === 0) {
      try {
        localStorage.setItem(LaunchPanel.EARNED, String(earned));
      } catch {
        // kept for this visit only
      }
    }
  }
}
