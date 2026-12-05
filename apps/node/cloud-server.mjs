// apps/node/cloud-server.mjs — a mining cloud's meeting point: relays members' messages (for
// those no direct link reaches), and keeps the cloud's public log, so the cloud outlasts every
// browser closing and a member coming back picks up where it left off.
//
//   node apps/node/cloud.mjs [--port 8787] [--data cloud-log.jsonl] [--name "a cloud"]
//                                   [--stun stun:stun.example.org:3478,...]
//
// It needs a public address for members elsewhere to reach it, and https (behind a proxy
// such as Caddy) for pages served over https to call it. It holds no keys and can read no
// member's sealed messages; it can drop or withhold, so run several where that matters.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { Bytes } from '../../src/core/bytes.js';
import { Secp256k1 } from '../../src/core/secp256k1.js';
import { CloudLog } from '../../src/group/cloud-log.js';
import { CommandLine } from './command-line.mjs';

export class CloudServer {
  /**
   * `dataFile` keeps the log, one event per line, read back on start (null: memory only).
   * `iceServers` are STUN or TURN servers to suggest to members for direct links.
   * `maxEventsPerMinute` limits each author's log events; `maxMessageBytes` each relayed
   * message (a block request with its chunks is about half a megabyte); `listenSkewMs`
   * how old or early a listen request's signed time may be.
   */
  constructor({ dataFile = null, name = 'a weave mining cloud', iceServers = [], maxEventsPerMinute = 30, maxMessageBytes = 4 * 2 ** 20, listenSkewMs = 120_000, now = () => Date.now() }) {
    Object.assign(this, { dataFile, name, iceServers, maxEventsPerMinute, maxMessageBytes, listenSkewMs, now });
    this.log = new CloudLog();
    this.listeners = new Map(); // member id -> response stream
    this.recentEvents = new Map(); // author -> times of its recent events
    this.server = createServer((request, response) => this.handle(request, response).catch((error) => this.reply(response, 500, { error: error.message })));
  }

  /** Reads the log file back, if there is one. */
  async load() {
    if (!this.dataFile || !existsSync(this.dataFile)) return 0;
    const lines = readFileSync(this.dataFile, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) await this.log.add(JSON.parse(line));
    return lines.length;
  }

  listen(port = 0, host = '0.0.0.0') {
    return new Promise((resolve) => this.server.listen(port, host, () => resolve(this.server.address().port)));
  }

  close() {
    for (const stream of this.listeners.values()) stream.end();
    this.listeners.clear();
    return new Promise((resolve) => this.server.close(resolve));
  }

  reply(response, status, body) {
    response.writeHead(status, { ...CloudServer.CORS, 'content-type': 'application/json' }).end(JSON.stringify(body));
  }

  static CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type, accept' };

  async readBody(request, limit) {
    const parts = [];
    let size = 0;
    for await (const part of request) {
      size += part.length;
      if (size > limit) throw new Error(`the body is over ${limit} bytes`);
      parts.push(part);
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  }

  async handle(request, response) {
    const url = new URL(request.url, 'http://cloud');
    const route = `${request.method} ${url.pathname}`;
    if (request.method === 'OPTIONS') return response.writeHead(204, CloudServer.CORS).end();
    if (route === 'GET /cloud/info') return this.reply(response, 200, { name: this.name, iceServers: this.iceServers, listening: this.listeners.size, events: this.log.events.length });
    if (route === 'GET /cloud/log') return this.reply(response, 200, { events: this.log.since(Number(url.searchParams.get('since') ?? 0)), total: this.log.events.length });
    if (route === 'POST /cloud/log') return this.addEvent(await this.readBody(request, 16_384), response);
    if (route === 'GET /relay/listen') return this.openStream(url.searchParams, response);
    if (route === 'POST /relay/send') return this.relay(await this.readBody(request, this.maxMessageBytes), response);
    return this.reply(response, 404, { error: 'no such route' });
  }

  async addEvent(event, response) {
    let author = null;
    try {
      author = JSON.parse(event.signed).author;
    } catch {
      return this.reply(response, 400, { error: 'not an event' });
    }
    const recent = (this.recentEvents.get(author) ?? []).filter((at) => this.now() - at < 60_000);
    if (recent.length >= this.maxEventsPerMinute) return this.reply(response, 429, { error: 'too many events this minute' });
    const problem = await this.log.add(event);
    if (problem) return this.reply(response, problem === 'already held' ? 200 : 400, { error: problem });
    this.recentEvents.set(author, [...recent, this.now()]);
    if (this.dataFile) appendFileSync(this.dataFile, `${JSON.stringify(event)}\n`);
    return this.reply(response, 200, { total: this.log.events.length });
  }

  /** A member's event stream, once it proves the id is its own (a fresh signature over "listen <id> <time>"). */
  openStream(params, response) {
    const member = params.get('member') ?? '';
    const at = Number(params.get('at'));
    try {
      if (Math.abs(this.now() - at) > this.listenSkewMs) throw new Error('the signed time is too far from now');
      const key = Secp256k1.recoverPublicKey(new TextEncoder().encode(`listen ${member} ${at}`), Bytes.fromBase64Url(params.get('signature') ?? ''));
      if (Bytes.toHex(key) !== member) throw new Error('the signature is not the member\'s');
    } catch (error) {
      return this.reply(response, 403, { error: error.message });
    }
    this.listeners.get(member)?.end(); // a member listens once: a newer stream replaces the old
    response.writeHead(200, { ...CloudServer.CORS, 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    this.listeners.set(member, response);
    const heartbeat = setInterval(() => response.write(': still here\n\n'), 20_000);
    response.on('close', () => {
      clearInterval(heartbeat);
      if (this.listeners.get(member) === response) {
        this.listeners.delete(member);
        this.announceListeners();
      }
    });
    this.announceListeners();
  }

  push(response, event) {
    response.write(`data: ${JSON.stringify(event)}\n\n`);
  }

  announceListeners() {
    const listening = [...this.listeners.keys()];
    for (const stream of this.listeners.values()) this.push(stream, { listening });
  }

  /** Passes a signed envelope on: to its member, or to every listener but the sender. Forgeries are dropped here, before costing anyone else. */
  relay({ from, to, message }, response) {
    try {
      const claims = JSON.parse(message.signed);
      const key = Secp256k1.recoverPublicKey(new TextEncoder().encode(message.signed), Bytes.fromBase64Url(message.signature));
      if (claims.from !== from || Bytes.toHex(key) !== from) throw new Error('the envelope is not signed by its sender');
    } catch (error) {
      return this.reply(response, 400, { error: error.message });
    }
    const targets = to === null ? [...this.listeners.keys()].filter((member) => member !== from) : [to];
    let delivered = 0;
    for (const member of targets) {
      const stream = this.listeners.get(member);
      if (stream) {
        this.push(stream, { from, message });
        delivered++;
      }
    }
    return this.reply(response, delivered || to === null ? 200 : 404, { delivered });
  }

  /** The command's options and their defaults (CommandLine). */
  static OPTIONS = { stun: '', data: 'cloud-log.jsonl', name: 'a weave mining cloud', port: '8787' };

  static async main(argv) {
    const options = CommandLine.parse(argv, CloudServer.OPTIONS);
    const iceServers = options.stun.split(',').filter(Boolean).map((urls) => ({ urls }));
    const server = new CloudServer({ dataFile: options.data, name: options.name, iceServers });
    const loaded = await server.load();
    const port = await server.listen(Number(options.port));
    console.log(`cloud server on port ${port}: ${loaded} log events read back from ${server.dataFile}`);
  }
}

