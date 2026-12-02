// apps/browser/quick-start-panel.js — one button that takes a visitor from nothing to mining:
// an identity, sources that answer, the live block, some packed data, and a VDF source.
// Its methods are mixed into BrowserNodeApp (see app.js), so `this` is the app.
import { VdfServerClient } from '../../src/network/vdf-client.js';
import { PeerAccess } from '../../src/network/peers.js';
import { ConsensusConstants } from '../../src/core/constants.js';
import { PageView } from './page-view.js';
import { MiningIdentity } from '../../src/mining/identity.js';

export class QuickStartPanel {
  // Packed data to fetch when nothing is held yet: 64 chunks (16 MiB), a few minutes of
  // fetching and about half a minute of packing, after which more can be added any time.
  static QUICK_START_CHUNKS = 64;

  /** One line per stage in the quick-start list: ✓ done, ✗ stopped there, … under way. */
  quickStartStage(text, state = 'working') {
    const list = this.view.elements.quickStartStages;
    const item = document.createElement('li');
    item.className = `quick-start-${state}`;
    item.textContent = `${{ working: '…', done: '✓', failed: '✗', note: '·' }[state]} ${text}`;
    const previous = list.lastElementChild;
    if (previous?.classList.contains('quick-start-working')) {
      // A finished stage is replaced by its result; one followed by the next stage is marked done.
      if (state === 'working') {
        previous.className = 'quick-start-done';
        previous.textContent = previous.textContent.replace(/^… /, '✓ ').replace(/…$/, '');
      } else {
        previous.remove();
      }
    }
    list.append(item);
  }

  /**
   * Picks the first VDF server that answers. Returns false when none does: steps computed here
   * fall far behind the network, so the caller asks the person before mining on them, unless
   * they already chose to (rememberedMining "local-steps").
   */
  async chooseVdfServer() {
    this.quickStartStage('Looking for a VDF server…');
    const client = new VdfServerClient({ baseUrls: this.vdfServerCandidates(), log: () => {} });
    if (await client.findServer()) {
      this.view.elements.vdfModeServer.checked = true;
      this.view.elements.localStepsWarning.hidden = true;
      this.quickStartStage(`VDF steps from ${client.serverUrl}`, 'done');
      return true;
    }
    if (this.rememberedMining === 'local-steps') {
      this.view.elements.vdfModeLocal.checked = true;
      this.quickStartStage('No VDF server answered; computing steps in this tab, as chosen before (they fall behind the network)', 'note');
      return true;
    }
    this.quickStartStage('No VDF server answered; mining waits for your choice (see the warning above)', 'failed');
    this.showLocalStepsWarning();
    return false;
  }

  /** The warning shown instead of mining on steps computed here, listing what would fix it on this page. */
  showLocalStepsWarning() {
    const fixes = [];
    if (PeerAccess.blockedReason()) {
      fixes.push('Allow "insecure content" for this site in the browser\'s site settings, then reload: the public VDF servers speak plain http, which an https page cannot reach otherwise.');
      fixes.push('Or save this page and open the saved file: a downloaded copy can reach them directly.');
    }
    fixes.push('Move to a network that reaches the VDF servers; some networks block them.');
    fixes.push('Not built yet: a peer in the cloud with a VDF server or an open Arweave node could pass its steps on to everyone else.');
    const list = this.view.elements.localStepsFixes;
    list.replaceChildren(...fixes.map((text) => Object.assign(document.createElement('li'), { textContent: text })));
    this.view.elements.localStepsWarning.hidden = false;
    this.view.log('quick start: no VDF server answered; not mining on steps computed here until asked', 'warn');
  }

  /** The person chose to mine on steps computed in this tab, knowing they fall behind. */
  async mineWithLocalSteps() {
    this.rememberedMining = 'local-steps';
    this.view.elements.localStepsWarning.hidden = true;
    this.view.elements.vdfModeLocal.checked = true;
    if (this.running) this.stop();
    await this.start();
    this.quickStartStage('Mining on VDF steps computed in this tab, which uses a whole CPU core and falls behind the network', 'note');
  }

  /**
   * Mines for the identity already chosen if it is a real one, otherwise for the shared key.
   * Each stage reuses what earlier visits left (tested sources, saved chunks) and says what
   * it chose, so the person can see why and change any part in the other views.
   */
  async quickStart() {
    const button = this.view.elements.quickStartButton;
    button.disabled = true;
    this.quickStarting = true;
    this.quickStartStopped = false; // set by Stop, which ends the quick start before it mines
    this.refreshShell();
    this.rememberedMining ??= 'yes'; // a reload resumes until the person presses Stop
    this.joinCloudOnStart();
    this.view.elements.quickStartStages.replaceChildren();
    try {
      if (this.running) this.stop();

      if (this.poolKeyAddress && this.identity?.address !== this.poolKeyAddress) await this.setIdentity(MiningIdentity.fromAddress(this.poolKeyAddress), 'the cloud\'s pool key');
      else if (!this.identity || this.identity.verificationOnly) await this.useSharedKey();
      this.quickStartStage(`Mining for ${this.identity.wallet && this.identity.address === this.sharedKeyAddress() ? 'the shared key' : 'your address'} ${this.identity.address.slice(0, 8)}…`, 'done');

      if (!this.sourcesTested) {
        this.quickStartStage('Testing gateways and nodes…');
        await this.testSources();
        this.sourcesTested = true;
      }
      this.quickStartStage('Fetching the current block…');
      if (!(await this.loadLiveBlock())) {
        this.quickStartStage('Could not reach Arweave from this network. Open Help, then Notes, under "If this network blocks Arweave": another network, a hotspot, or your own gateway in Settings, under Sources.', 'failed');
        return;
      }
      this.quickStartStage(`Current block ${this.session.height.toLocaleString()}, partition ${this.partitionNumber}`, 'done');

      await this.randomxReady;
      const savedElsewhere = (await this.store.addresses()).filter(({ address }) => address !== this.identity.address);
      if (this.storage.bytesInPartition(this.partitionNumber) === 0 && savedElsewhere.length === 0) {
        const chunkCount = Math.min(QuickStartPanel.QUICK_START_CHUNKS, this.chunksToReachTarget() || QuickStartPanel.QUICK_START_CHUNKS);
        this.quickStartStage(`Fetching and packing ${chunkCount} chunks (${PageView.formatBytes(chunkCount * ConsensusConstants.DATA_CHUNK_SIZE)}) to start with…`);
        await this.holdChunks({ chunkCount });
      }
      const heldChunks = this.storage.chunkCount;
      if (savedElsewhere.length) this.quickStartStage(`Chunks saved for ${savedElsewhere.length} other address${savedElsewhere.length === 1 ? '' : 'es'} will be repacked for this one first`, 'note');
      if (!heldChunks && !savedElsewhere.length) {
        this.quickStartStage('No chunks could be fetched. Network has a source test; Hold data can try again.', 'failed');
        return;
      }
      this.quickStartStage(`Holding ${heldChunks} chunk${heldChunks === 1 ? '' : 's'}`, 'done');

      if (this.network.stepsComputedHere) {
        this.view.elements.vdfModeLocal.checked = true;
        this.quickStartStage(`VDF steps computed in this tab, which keep up on a ${this.network.name}`, 'done');
      } else if (!(await this.chooseVdfServer())) {
        return;
      }
      if (this.quickStartStopped) {
        this.quickStartStage('Stopped, as asked', 'failed');
        return;
      }
      await this.start();
      this.quickStartStage('Mining. The wait and what limits it are under "Why the wait is this long".', 'done');
      const blocker = this.publishBlocker();
      this.quickStartStage(blocker ? `A solution would not be published: ${blocker}` : 'Getting ready to publish any solution as a block (see "Publishing" in Mining).', blocker ? 'note' : 'done');
    } catch (error) {
      this.quickStartStage(`Stopped: ${error.message.split('\n')[0]}`, 'failed');
      this.view.log(`quick start: ${error.message}`, 'error');
    } finally {
      button.disabled = false;
      this.quickStarting = false;
      this.refreshShell();
    }
    // Its first batch held, keep filling toward the places' amounts in the background.
    if (!this.quickStartStopped) this.fillStorageInBackground();
  }
}
