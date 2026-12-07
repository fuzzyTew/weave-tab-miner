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
   *
   * The API answers at two names, `apiUrls` (console.vast.ai in Vast.ai's docs, cloud.vast.ai
   * in its own examples and the site): a network that cannot reach one (a library's firewall
   * or DNS, seen live while a browser reached cloud.vast.ai) is tried at the next, and the one
   * that answered is asked first from then on. Renting is not safe to send twice, so it moves
   * to the next name only when no connection was made at all (isUnreached).
   */
  static API_URLS = ['https://console.vast.ai/api/v0', 'https://cloud.vast.ai/api/v0'];
  static TERMINAL_STATES = ['exited', 'unknown', 'offline'];

  constructor({ apiKey, apiUrls = VastClient.API_URLS, fetchImpl = globalThis.fetch.bind(globalThis), timeoutMs = 30_000 }) {
    if (!apiKey) throw new Error('a Vast.ai API key is needed (VAST_API_KEY)');
    Object.assign(this, { apiKey, apiUrls: [...apiUrls], fetchImpl, timeoutMs });
  }

  /** Whether `error` (from fetch) failed before any connection: nothing was sent, so sending again anywhere is safe. */
  static isUnreached(error) {
    return ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT', 'EHOSTUNREACH', 'ENETUNREACH'].includes(error?.cause?.code);
  }

  async request(method, path, body = undefined) {
    let response;
    const failures = [];
    for (const apiUrl of [...this.apiUrls]) {
      try {
        response = await this.fetchImpl(`${apiUrl}${path}`, {
          method, signal: AbortSignal.timeout(this.timeoutMs),
          headers: { authorization: `Bearer ${this.apiKey}`, ...(body ? { 'content-type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
        // The name that answered goes first from now on.
        this.apiUrls = [apiUrl, ...this.apiUrls.filter((url) => url !== apiUrl)];
        break;
      } catch (error) {
        failures.push(`${new URL(apiUrl).host}: ${error.message}${error.cause ? ` (${error.cause.message ?? error.cause})` : ''}`);
        // Reads and destroys are safe to send again; anything else only if this one was never sent.
        if (!['GET', 'DELETE'].includes(method) && !VastClient.isUnreached(error)) break;
      }
    }
    if (!response) throw new Error(`Vast.ai ${method} ${path}: ${failures.join('; ')}`);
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

  /**
   * The newest `tail` lines of an instance's log, as Vast.ai's own client fetches them
   * (vast-cli vast.py logs): PUT /instances/request_logs/{id}/ answers a result_url, where the
   * log appears once gathered, polled `attempts` times `waitMs` apart; resolves the text, or
   * null if it never appeared. `fetchImpl` reads the result_url (an unsigned link).
   */
  async instanceLogs(instanceId, { tail = 200, attempts = 30, waitMs = 1000, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
    const { result_url: resultUrl } = await this.request('PUT', `/instances/request_logs/${instanceId}/`, { tail: String(tail) });
    if (!resultUrl) return null;
    for (let attempt = 0; attempt < attempts; attempt++) {
      await sleep(waitMs);
      const response = await this.fetchImpl(resultUrl, { signal: AbortSignal.timeout(this.timeoutMs) }).catch(() => null);
      if (response?.ok) return (await response.text()).replace(/\n\s*\n/g, '\n');
    }
    return null;
  }
}
