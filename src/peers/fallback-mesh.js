// src/peers/fallback-mesh.js — several meshes as one: a direct link where there is one, a relay
// where there is not.

export class FallbackMesh {
  /**
   * The mesh shape (see MemoryMeshHub) over `meshes`, in order of preference (say a
   * WebRtcMesh, then a RelayMesh): a message to a peer goes by the first mesh linked to
   * it, one to everyone reaches each peer once, by its best mesh. Messages arriving on
   * more than one are passed up as they come; AuthenticatedMesh above drops any second
   * copy as a replay. All meshes must share one `selfId`.
   */
  constructor({ meshes }) {
    this.meshes = meshes;
    this.selfId = meshes[0].selfId;
    if (meshes.some((mesh) => mesh.selfId !== this.selfId)) throw new Error('every mesh must be joined under the same id');
  }

  peerIds() {
    return [...new Set(this.meshes.flatMap((mesh) => mesh.peerIds()))];
  }

  /** The first mesh linked to `peerId`, or undefined. */
  meshFor(peerId) {
    return this.meshes.find((mesh) => mesh.peerIds().includes(peerId));
  }

  send(to, message) {
    const targets = to === null ? this.peerIds() : [to];
    return Promise.all(targets.map((peerId) => {
      const mesh = this.meshFor(peerId);
      if (!mesh) throw new Error(`no mesh reaches ${peerId.slice(0, 12)}…`);
      return mesh.send(peerId, message);
    }));
  }

  onMessage(handler) {
    this.meshes.forEach((mesh) => mesh.onMessage(handler));
  }

  onPeers(handler) {
    this.meshes.forEach((mesh) => mesh.onPeers(() => handler(this.peerIds())));
  }

  close() {
    this.meshes.forEach((mesh) => mesh.close());
  }
}
