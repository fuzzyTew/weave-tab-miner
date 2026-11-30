// apps/browser/group-panel.js — linking this tab with other devices (PeerSession): invite
// codes, who is linked, and a hello to check the links. Mining together with a group key
// builds on these links. Its methods are mixed into BrowserNodeApp (see app.js), so `this`
// is the app.
import { PeerSession } from '../../src/peers/peer-session.js';
import { Secp256k1Key } from '../../src/wallet/secp256k1-key.js';

export class GroupPanel {
  /** This tab's peer session, made on first use with a member key of its own (kept in memory, like the page's other keys). */
  get peerSession() {
    if (!this.peerSessionMade) {
      this.peerSessionMade = new PeerSession({ identity: Secp256k1Key.generate() });
      this.peerSessionMade.onLinksChanged(() => this.refreshGroupPanel());
      this.peerSessionMade.onMessage(({ from, message }) => {
        if (message?.kind === 'hello') this.setGroupStatus(`${GroupPanel.shortId(from)} says hello.`);
      });
      this.view.setText('memberId', GroupPanel.shortId(this.peerSessionMade.selfId));
    }
    return this.peerSessionMade;
  }

  static shortId(memberId) {
    return `${memberId.slice(0, 10)}…`;
  }

  setGroupStatus(text) {
    this.view.setText('groupStatus', text);
  }

  async makeInviteCode() {
    this.setGroupStatus('Making an invite code (a second or two)…');
    this.view.elements.groupCodeOut.value = await this.peerSession.invite();
    this.setGroupStatus('Send this code to the other device; paste its reply code below.');
  }

  async useGroupCode() {
    const code = this.view.elements.groupCodeIn.value.trim();
    if (!code) return this.setGroupStatus('Paste a code first.');
    try {
      const result = await this.peerSession.useCode(code);
      this.view.elements.groupCodeIn.value = '';
      if (result.reply) {
        this.view.elements.groupCodeOut.value = result.reply;
        this.setGroupStatus('That was an invite: send this reply code back. You link once they paste it.');
      } else {
        this.setGroupStatus(`Linking to ${GroupPanel.shortId(result.linked)}…`);
      }
    } catch (error) {
      this.setGroupStatus(`That code did not work: ${error.message}`);
    }
  }

  async sayHello() {
    if (!this.peerSession.linkedMembers().length) return this.setGroupStatus('No devices linked yet.');
    await this.peerSession.send(null, { kind: 'hello' });
    this.setGroupStatus(`Said hello to ${this.peerSession.linkedMembers().length} linked device(s).`);
  }

  refreshGroupPanel() {
    const linked = this.peerSession.linkedMembers();
    this.view.setText('groupLinked', linked.length ? linked.map(GroupPanel.shortId).join(', ') : 'none yet');
  }
}
