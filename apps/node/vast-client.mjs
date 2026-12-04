// apps/node/vast-client.mjs — the few calls of Vast.ai's REST API a fill launcher needs, over
// fetch (Vast.ai's own libraries are Python): search offers, rent one, read an instance, destroy.

export class VastClient {
  /**
   * `apiKey` is a Vast.ai API key (from the environment, never the command line). The
   * calls (docs.vast.ai/api-reference): POST /bundles/ searches offers with a filter object
   * ({ field: { eq | gte | lte: value } }, order, limit); PUT /asks/<offer>/ rents one,
   * answering `new_contract`, the instance's id; GET /instances/<id>/ reads its
   * `actual_status` (null while provisioned, loading, running; exited, unknown and offline
   * never reach running); DELETE /instances/<id>/ destroys it, ending every charge.
   * A machine that is only stopped still pays for its disk, so the launcher only destroys.
   * Rented as runtype "ssh", the mode in which Vast.ai runs `onstart` after the container starts.
   */
  static API_URL = 'https://console.vast.ai/api/v0';
  static TERMINAL_STATES = ['exited', 'unknown', 'offline'];

  constructor({ apiKey, apiUrl = VastClient.API_URL, fetchImpl = globalThis.fetch.bind(globalThis), timeoutMs = 30_000 }) {
    if (!apiKey) throw new Error('a Vast.ai API key is needed (VAST_API_KEY)');
    Object.assign(this, { apiKey, apiUrl, fetchImpl, timeoutMs });
  }

  async request(method, path, body = undefined) {
    let response;
    try {
      response = await this.fetchImpl(`${this.apiUrl}${path}`, {
        method, signal: AbortSignal.timeout(this.timeoutMs),
        headers: { authorization: `Bearer ${this.apiKey}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (error) {
      throw new Error(`Vast.ai ${method} ${path}: ${error.message}${error.cause ? ` (${error.cause.message ?? error.cause})` : ''}`);
    }
    const text = await response.text();
    if (!response.ok) throw new Error(`Vast.ai ${method} ${path}: HTTP ${response.status}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : {};
  }

  /** Offers matching `filter` (Vast.ai's search object), as Vast.ai lists them. */
  async searchOffers(filter) {
    return (await this.request('POST', '/bundles/', filter)).offers ?? [];
  }

  /** Rents `offerId` with `image`, `diskGb` and the `onstart` script (at most 4048 characters); resolves the instance id. */
  async createInstance(offerId, { image, diskGb, onstart, label = 'weave-fill' }) {
    if (onstart.length > 4048) throw new Error(`the start script is ${onstart.length} characters; Vast.ai takes at most 4048`);
    const answer = await this.request('PUT', `/asks/${offerId}/`, { image, disk: diskGb, onstart, label, runtype: 'ssh' });
    if (!answer.success || !answer.new_contract) throw new Error(`Vast.ai did not rent offer ${offerId}: ${JSON.stringify(answer).slice(0, 300)}`);
    return answer.new_contract;
  }

  /** The instance's record ({ actual_status, dph_total, … }), or null once it is gone. */
  async instance(instanceId) {
    try {
      return (await this.request('GET', `/instances/${instanceId}/`)).instances ?? null;
    } catch (error) {
      if (/HTTP 404/.test(error.message)) return null;
      throw error;
    }
  }

  async destroy(instanceId) {
    await this.request('DELETE', `/instances/${instanceId}/`);
  }
}
